import AVFoundation
import Security
import UIKit
import WebKit

private struct BootSpec: Decodable {
    let url: String
    let port: Int
    let cookie_name: String
    let python: String
}

final class EasySinkViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, AVSpeechSynthesizerDelegate {
    private static let prefsThemeKey = "easysink_ios_theme"
    private static let bridgeHandlerName = "easySinkHost"

    private let bootStart = CACurrentMediaTime()
    private var webView: WKWebView!
    private var splashView: UIView!
    private var splashStatusLabel: UILabel!
    private var splashDismissed = false

    private var backendOrigin: String?
    private var sessionToken: String = ""
    private var currentStatusBarStyle: UIStatusBarStyle = .darkContent
    private var immersiveActive = false

    private let synthesizer = AVSpeechSynthesizer()
    private var activeSpeechId: String?

    override var preferredStatusBarStyle: UIStatusBarStyle {
        currentStatusBarStyle
    }

    override var prefersStatusBarHidden: Bool {
        immersiveActive
    }

    override var prefersHomeIndicatorAutoHidden: Bool {
        immersiveActive
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        synthesizer.delegate = self

        let savedTheme = UserDefaults.standard.string(forKey: Self.prefsThemeKey) ?? "paper"
        applyThemePalette(theme: savedTheme)

        setupWebView()
        setupSplashOverlay(theme: savedTheme)
        startEmbeddedBackend()
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        pushInsetsToWeb()
    }

    private func themeHex(_ theme: String) -> String {
        switch theme {
        case "night": return "#232B27"
        case "sepia": return "#F8EEDB"
        default: return "#FFFEFA"
        }
    }

    private func applyThemePalette(theme: String) {
        let hex = themeHex(theme)
        let color = UIColor(hex: hex) ?? .systemBackground
        view.backgroundColor = color
        webView?.backgroundColor = color
        webView?.scrollView.backgroundColor = color
        currentStatusBarStyle = (theme == "night") ? .lightContent : .darkContent
        setNeedsStatusBarAppearanceUpdate()
    }

    private func setupWebView() {
        let contentController = WKUserContentController()
        contentController.add(self, name: Self.bridgeHandlerName)

        // Inject window.easySinkHost at document start so web/host-bridge.js sees identical API to Android.
        let bridgeScriptSource = """
        (function() {
          const post = (method, args) => {
            try {
              window.webkit.messageHandlers.easySinkHost.postMessage({ method, args: args || {} });
            } catch (_) {}
          };
          let cachedInsets = { top: 0, bottom: 0, left: 0, right: 0 };
          window.__easySinkSetCachedInsets = (obj) => { cachedInsets = obj || cachedInsets; };
          window.easySinkHost = {
            platform: "ios",
            getInsets() { return JSON.stringify(cachedInsets); },
            setThemeColor(bgHex, lightIcons) { post("setThemeColor", { bgHex, lightIcons: !!lightIcons }); },
            setImmersive(active) { post("setImmersive", { active: !!active }); },
            haptic(kind) { post("haptic", { kind: String(kind || "light") }); },
            speak(id, text, lang, rate) { post("speak", { id: String(id), text: String(text), lang: String(lang || "en-US"), rate: Number(rate || 1) }); },
            stopSpeech() { post("stopSpeech", {}); },
            notifyFirstPaintReady() { post("notifyFirstPaintReady", {}); },
            saveHomeSnapshot(theme, docId) { post("saveHomeSnapshot", { theme: String(theme || "paper"), docId: String(docId || "") }); },
            consumePendingShare() { return ""; }
          };
        })();
        """
        contentController.addUserScript(
            WKUserScript(source: bridgeScriptSource, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )

        let config = WKWebViewConfiguration()
        config.userContentController = contentController
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.javaScriptCanOpenWindowsAutomatically = false

        let wv = WKWebView(frame: view.bounds, configuration: config)
        wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = false
        wv.isOpaque = true
        wv.backgroundColor = view.backgroundColor
        wv.scrollView.backgroundColor = view.backgroundColor
        wv.scrollView.bounces = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        if #available(iOS 16.4, *) {
            wv.isInspectable = true
        }
        #endif

        view.addSubview(wv)
        self.webView = wv
    }

    private func setupSplashOverlay(theme: String) {
        let overlay = UIView(frame: view.bounds)
        overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        overlay.backgroundColor = UIColor(hex: themeHex(theme)) ?? .systemBackground

        let stack = UIStackView()
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false

        let title = UILabel()
        title.text = "EasySink"
        title.font = UIFont(name: "Georgia", size: 28) ?? UIFont.systemFont(ofSize: 28, weight: .medium)
        title.textColor = (theme == "night") ? UIColor(hex: "#E7EADF") : UIColor(hex: "#282F2A")

        let status = UILabel()
        status.text = "正在打开本地书房…"
        status.font = UIFont.systemFont(ofSize: 13)
        status.textColor = (theme == "night") ? UIColor(hex: "#ACB7AC") : UIColor(hex: "#687168")

        stack.addArrangedSubview(title)
        stack.addArrangedSubview(status)
        overlay.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
        ])

        view.addSubview(overlay)
        self.splashView = overlay
        self.splashStatusLabel = status
    }

    private func dismissSplash() {
        guard !splashDismissed else { return }
        splashDismissed = true
        UIView.animate(withDuration: 0.18, animations: {
            self.splashView.alpha = 0
        }, completion: { _ in
            self.splashView.isHidden = true
            self.splashView.removeFromSuperview()
        })
    }

    private func generateToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 24)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private func startEmbeddedBackend() {
        let token = generateToken()
        self.sessionToken = token

        let bundleRoot = Bundle.main.bundleURL.appendingPathComponent("app", isDirectory: true)
        let dictDir = bundleRoot.appendingPathComponent("data", isDirectory: true)
        let fm = FileManager.default
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let userDataDir = appSupport.appendingPathComponent("EasySink", isDirectory: true)
        try? fm.createDirectory(at: userDataDir, withIntermediateDirectories: true)

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            do {
                let rawJson = try EasySinkPythonBridge.startBackend(
                    withAppRoot: bundleRoot.path,
                    userDataDir: userDataDir.path,
                    dictDir: dictDir.path,
                    token: token
                )
                guard let data = rawJson.data(using: .utf8) else {
                    throw NSError(domain: "EasySink", code: 2, userInfo: [NSLocalizedDescriptionKey: "Invalid boot JSON"])
                }
                let spec = try JSONDecoder().decode(BootSpec.self, from: data)
                let elapsedMs = Int((CACurrentMediaTime() - self.bootStart) * 1000)
                NSLog("[EasySink-iOS] EASYSINK_BACKEND_READY url=%@ python=%@ elapsed_ms=%d", spec.url, spec.python, elapsedMs)
                DispatchQueue.main.async {
                    self.loadBackend(spec: spec, token: token)
                }
            } catch {
                NSLog("[EasySink-iOS] Backend startup failed: %@", error.localizedDescription)
                DispatchQueue.main.async {
                    self.splashStatusLabel.text = "启动失败：\(error.localizedDescription)"
                    self.splashStatusLabel.numberOfLines = 0
                    self.splashStatusLabel.textAlignment = .center
                }
            }
        }
    }

    private func loadBackend(spec: BootSpec, token: String) {
        self.backendOrigin = spec.url
        guard let url = URL(string: spec.url) else { return }

        let cookieProps: [HTTPCookiePropertyKey: Any] = [
            .domain: "127.0.0.1",
            .path: "/",
            .name: spec.cookie_name,
            .value: token,
            .secure: false,
            .version: 0,
        ]
        if let cookie = HTTPCookie(properties: cookieProps) {
            webView.configuration.websiteDataStore.httpCookieStore.setCookie(cookie) { [weak self] in
                guard let self else { return }
                self.webView.load(URLRequest(url: url))
            }
        } else {
            webView.load(URLRequest(url: url))
        }
    }

    private func pushInsetsToWeb() {
        guard webView != nil else { return }
        let insets = view.safeAreaInsets
        let json = "{\"top\":\(Int(insets.top.rounded())),\"bottom\":\(Int(insets.bottom.rounded())),\"left\":\(Int(insets.left.rounded())),\"right\":\(Int(insets.right.rounded()))}"
        let js = "window.__easySinkSetCachedInsets?.(\(json)); window.__easySinkApplyInsets?.(\(json));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pushInsetsToWeb()
        let elapsedMs = Int((CACurrentMediaTime() - bootStart) * 1000)
        NSLog("[EasySink-iOS] EASYSINK_PAGE_READY elapsed_ms=%d", elapsedMs)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) { [weak self] in
            self?.dismissSplash()
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let targetURL = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if let origin = backendOrigin, targetURL.absoluteString.hasPrefix(origin) {
            decisionHandler(.allow)
            return
        }
        if targetURL.scheme == "http" || targetURL.scheme == "https" {
            UIApplication.shared.open(targetURL, options: [:], completionHandler: nil)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.bridgeHandlerName,
              let body = message.body as? [String: Any],
              let method = body["method"] as? String else {
            return
        }
        let args = body["args"] as? [String: Any] ?? [:]

        switch method {
        case "notifyFirstPaintReady":
            dismissSplash()

        case "setThemeColor":
            if let hex = args["bgHex"] as? String, let color = UIColor(hex: hex) {
                view.backgroundColor = color
                webView.backgroundColor = color
                webView.scrollView.backgroundColor = color
            }
            let lightIcons = args["lightIcons"] as? Bool ?? true
            currentStatusBarStyle = lightIcons ? .darkContent : .lightContent
            setNeedsStatusBarAppearanceUpdate()

        case "setImmersive":
            immersiveActive = args["active"] as? Bool ?? false
            setNeedsStatusBarAppearanceUpdate()
            setNeedsUpdateOfHomeIndicatorAutoHidden()

        case "saveHomeSnapshot":
            if let theme = args["theme"] as? String, !theme.isEmpty {
                UserDefaults.standard.set(theme, forKey: Self.prefsThemeKey)
                applyThemePalette(theme: theme)
            }

        case "haptic":
            let kind = args["kind"] as? String ?? "light"
            switch kind {
            case "medium":
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            case "selection":
                UISelectionFeedbackGenerator().selectionChanged()
            default:
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }

        case "speak":
            let id = args["id"] as? String ?? ""
            let text = args["text"] as? String ?? ""
            let lang = args["lang"] as? String ?? "en-US"
            let rate = args["rate"] as? Double ?? 1.0
            startSpeech(id: id, text: text, lang: lang, rate: rate)

        case "stopSpeech":
            stopSpeech()

        default:
            break
        }
    }

    // MARK: - Native AVSpeechSynthesizer TTS

    private func startSpeech(id: String, text: String, lang: String, rate: Double) {
        stopSpeech()
        activeSpeechId = id
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = AVSpeechSynthesisVoice(language: lang) ?? AVSpeechSynthesisVoice(language: "en-US")
        let scaled = Float(AVSpeechUtteranceDefaultSpeechRate * Float(max(0.5, min(2.0, rate))))
        utterance.rate = max(AVSpeechUtteranceMinimumSpeechRate, min(AVSpeechUtteranceMaximumSpeechRate, scaled))
        synthesizer.speak(utterance)
    }

    private func stopSpeech() {
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        if let id = activeSpeechId {
            activeSpeechId = nil
            emitSpeechEvent(id: id, state: "cancelled")
        }
    }

    private func emitSpeechEvent(id: String, state: String) {
        let escapedId = id.replacingOccurrences(of: "\"", with: "\\\"")
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(
                "window.__easySinkSpeechEvent?.(\"\(escapedId)\", \"\(state)\");",
                completionHandler: nil
            )
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        if let id = activeSpeechId {
            activeSpeechId = nil
            emitSpeechEvent(id: id, state: "done")
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        if let id = activeSpeechId {
            activeSpeechId = nil
            emitSpeechEvent(id: id, state: "cancelled")
        }
    }
}

private extension UIColor {
    convenience init?(hex: String) {
        var raw = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.hasPrefix("#") { raw.removeFirst() }
        guard raw.count == 6, let value = UInt64(raw, radix: 16) else { return nil }
        self.init(
            red: CGFloat((value >> 16) & 0xFF) / 255.0,
            green: CGFloat((value >> 8) & 0xFF) / 255.0,
            blue: CGFloat(value & 0xFF) / 255.0,
            alpha: 1.0
        )
    }
}
