import { setReadingAction } from "../reading-action-icons.js";
import { sameSelection } from "../source-selection.js";
import { $, $$, api, local } from "../core.js";

function chunks(text, limit = 1200) {
  const out = [];
  let value = "";
  for (const token of text.match(/\S+\s*|\s+/g) || []) {
    if (value.length + token.length > limit && value) {
      out.push(value);
      value = "";
    }
    if (token.length > limit) {
      for (let i = 0; i < token.length; i += limit)
        out.push(token.slice(i, i + limit));
    } else value += token;
  }
  if (value.trim()) out.push(value);
  return out;
}
export function install(ctx) {
  return ctx.hook("read", async (r) => {
    // Speech discovery can spawn an OS process; never await it to open a book.
    let config,
      configRequest,
      engine = "pending";
    const loadConfig = () => {
      if (config) return Promise.resolve(config);
      if (configRequest) return configRequest;
      configRequest = api("/speech/status", { signal: r.scope.signal })
        .then((value) => {
          if (r.scope.signal.aborted) return;
          config = value;
          engine =
            config.mode === "natural"
              ? "natural"
              : config.mode === "browser"
                ? "browser"
                : config.local.available && !hasHostSpeech()
                  ? "local"
                  : "browser";
          controls();
          return config;
        })
        .catch((error) => {
          configRequest = null;
          engine = "unavailable";
          controls();
          throw error;
        });
      return configRequest;
    };
    let generation = 0,
      controller,
      audio,
      url,
      cancelPlayback,
      mode = "idle",
      anchor = null,
      source;
    const stopButton = document.createElement("button");
    stopButton.id = "reading-speech-stop";
    stopButton.type = "button";
    stopButton.hidden = true;
    $("#reading-end").before(stopButton);
    const same = (a) => sameSelection(a, anchor);
    const active = () => ["loading", "playing"].includes(mode);
    const controls = () => {
      if (r.scope.signal.aborted) return;
      $(".reader").dataset.audioState = mode;
      $(".reader").dataset.speechEngine = engine;
      stopButton.hidden = !active();
      stopButton.textContent = mode === "loading" ? "取消朗读" : "停止朗读";
      const update = (button, value, idle) => {
        if (!button) return;
        const own = active() && same(value);
        const label = own
          ? mode === "loading"
            ? "取消朗读"
            : "停止朗读"
          : idle;
        if (button.closest("#reading-selection")) setReadingAction(button, own ? "stop" : "sound", own ? "停止" : "朗读", label);
        else button.textContent = label;
        button.setAttribute("aria-pressed", String(own));
      };
      update($("#tool-tts"), anchor, "朗读");
      update($('[data-selection-action="speech"]'), r.selection, "朗读选区");
      $$("[data-read-block]").forEach((button) => {
        const b = r.doc.blocks.find((b) => b.id === button.dataset.readBlock);
        update(button, r.paragraphAnchor(b.id), "听这一段");
      });
      const word = r.popElement && $("[data-word-speak]", r.popElement);
      if (word) {
        const own = active() && same(r.popAnchor);
        const label = own
          ? mode === "loading"
            ? "取消发音"
            : "停止发音"
          : "听发音";
        setReadingAction(word, own ? "stop" : "sound", own ? "停止" : "发音", label);
        word.setAttribute("aria-pressed", String(own));
      }
    };
    const clean = () => {
      cancelPlayback?.();
      cancelPlayback = null;
      controller?.abort();
      controller = null;
      if (audio) {
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        audio = null;
      }
      if (url) {
        URL.revokeObjectURL(url);
        url = null;
      }
      window.speechSynthesis?.cancel();
      cancelHostSpeech();
    };
    const stop = () => {
      generation++;
      clean();
      mode = "stopped";
      controls();
    };
    const speak = async (a, from) => {
      stop();
      anchor = { ...a };
      source = from;
      const ticket = generation;
      if (!a.quote?.trim()) return;
      mode = "loading";
      controls();
      try {
        await loadConfig();
        if (ticket !== generation || r.scope.signal.aborted) return;
        const parts = chunks(a.quote, engine === "browser" ? 220 : 1200);
        for (const text of parts) {
          if (ticket !== generation || r.scope.signal.aborted) return;
          if (engine === "browser") {
            if (hasHostSpeech()) {
              mode = "playing";
              controls();
              await speakWithHost(text, {
                lang: "en-US",
                rate: local.get("speech-rate", 1),
              });
              continue;
            }
            if (!window.speechSynthesis || !window.SpeechSynthesisUtterance)
              throw Error("当前设备没有可用的本机语音，请在系统设置中启用语音服务，或在 AI 与语音中选择其他方式");
            await new Promise((resolve, reject) => {
              cancelPlayback = resolve;
              const u = new SpeechSynthesisUtterance(text);
              u.lang = "en-US";
              u.rate = local.get("speech-rate", 1);
              const voices = window.speechSynthesis.getVoices();
              u.voice =
                voices.find((v) => v.voiceURI === local.get("speech-voice")) ||
                voices.find(
                  (v) =>
                    v.lang === "en-US" &&
                    /natural|enhanced|samantha/i.test(v.name),
                ) ||
                voices.find((v) => v.lang === "en-US") ||
                null;
              u.onend = resolve;
              u.onerror = (ev) =>
                reject(
                  Error(
                    ["canceled", "interrupted"].includes(ev.error)
                      ? "已停止"
                      : "本机朗读失败，请重试",
                  ),
                );
              mode = "playing";
              controls();
              window.speechSynthesis.speak(u);
            });
          } else {
            if (engine === "natural" && !config.available)
              throw Error("自然语音未启用，请先配置，或改用本地语音");
            controller = new AbortController();
            const response = await fetch(
              engine === "local" ? "/api/speech/local" : "/api/speech",
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  text,
                  voice: engine === "local" ? config.local_voice : config.voice,
                }),
                signal: controller.signal,
                credentials: "same-origin",
              },
            );
            if (!response.ok) {
              const err = await response.json().catch(() => ({}));
              throw Error(err.detail || "语音暂不可用");
            }
            const blob = await response.blob();
            if (ticket !== generation || r.scope.signal.aborted) return;
            if (url) URL.revokeObjectURL(url);
            url = URL.createObjectURL(blob);
            audio = new Audio(url);
            audio.playbackRate = local.get("speech-rate", 1);
            const ended = new Promise((resolve, reject) => {
              cancelPlayback = resolve;
              audio.onended = resolve;
              audio.onerror = () => reject(Error("音频无法播放，请重试"));
            });
            await audio.play();
            if (ticket !== generation) return;
            mode = "playing";
            controls();
            await ended;
          }
        }
        if (ticket === generation) {
          mode = "ended";
          clean();
          controls();
        }
      } catch (err) {
        if (ticket !== generation || r.scope.signal.aborted) return;
        mode = "error";
        clean();
        controls();
        if (err.name !== "AbortError") r.status(err.message, { error: true });
      }
    };
    const toggle = (a, from) => {
      if (active() && same(a)) stop();
      else speak(a, from);
    };
    r.speech = { toggleWord: (a) => toggle(a, "word"), stop };
    r.scope.on(stopButton, "click", stop);
    r.tool("tts", "朗读", () => {
      const a =
        r.selection ||
        (() => {
          const f = r.pages.pages[r.pages.index][0],
            b = r.doc.blocks.find((b) => b.id === f.id);
          return r.paragraphAnchor(b.id);
        })();
      r.focus.close();
      toggle(a);
    });
    r.selectionAction("speech", "朗读选区", toggle);
    r.scope.on($("#article"), "click", (ev) => {
      const button = ev.target.closest("[data-read-block]");
      if (!button) return;
      r.closePop();
      const b = r.doc.blocks.find((b) => b.id === button.dataset.readBlock);
      toggle(r.paragraphAnchor(b.id));
    });
    r.on("before-page", stop);
    r.on("before-selection", (ev) => {
      if (source !== "word" || !ev.detail?.clearing) stop();
    });
    for (const event of ["draw", "selection-render", "speech-controls"])
      r.on(event, controls);
    r.scope.cleanup(stop);
    controls();
    loadConfig().catch(() => {});
  });
}
import { cancelHostSpeech, hasHostSpeech, speakWithHost } from "../host-bridge.js";
