import { $, local, toast } from "./core.js";
import { aiReadingReturn } from "./ai-setup-guard.js";

const THEME_BAR = {
  paper: { bg: "#FAF8F4", lightIcons: true },
  sepia: { bg: "#F3EBDC", lightIcons: true },
  night: { bg: "#181A1F", lightIcons: false },
};

let speechSeq = 0;
let activeSpeech = null;
let themeObserver = null;

export function getHostPlatform() {
  if (window.easySinkHost) {
    return window.easySinkHost.platform === "ios" ? "ios" : "android";
  }
  if (window.webkit?.messageHandlers?.easySinkHost) return "ios";
  if (window.wiseReaderDesktop) return "macos";
  return "web";
}

export function isMobileHost() {
  const platform = getHostPlatform();
  return platform === "android" || platform === "ios";
}

export function hasHostSpeech() {
  return Boolean(window.easySinkHost && typeof window.easySinkHost.speak === "function");
}

export function cancelHostSpeech() {
  if (activeSpeech) {
    const pending = activeSpeech;
    activeSpeech = null;
    pending.resolve();
  }
  if (window.easySinkHost && typeof window.easySinkHost.stopSpeech === "function") {
    try {
      window.easySinkHost.stopSpeech();
    } catch {}
  }
}

export function speakWithHost(text, { lang = "en-US", rate = 1 } = {}) {
  if (!hasHostSpeech()) {
    return Promise.reject(new Error("当前宿主未提供原生语音"));
  }
  cancelHostSpeech();
  const id = `tts-${++speechSeq}`;
  return new Promise((resolve, reject) => {
    activeSpeech = { id, resolve, reject };
    try {
      window.easySinkHost.speak(id, String(text), String(lang), Number(rate) || 1);
    } catch (err) {
      activeSpeech = null;
      reject(err instanceof Error ? err : new Error("原生朗读启动失败"));
    }
  });
}

export function syncHostTheme() {
  const host = window.easySinkHost;
  if (!host || typeof host.setThemeColor !== "function") return;
  const theme = document.documentElement.dataset.theme || local.get("theme", "paper") || "paper";
  const spec = THEME_BAR[theme] || THEME_BAR.paper;
  try {
    host.setThemeColor(spec.bg, Boolean(spec.lightIcons));
  } catch {}
}

export function syncHostImmersive(active) {
  const host = window.easySinkHost;
  if (!host || typeof host.setImmersive !== "function") return;
  try {
    host.setImmersive(Boolean(active));
  } catch {}
}

function applyInsets(raw) {
  if (!raw || typeof raw !== "object") return;
  const root = document.documentElement;
  const top = Math.max(0, Number(raw.top) || 0);
  const bottom = Math.max(0, Number(raw.bottom) || 0);
  const left = Math.max(0, Number(raw.left) || 0);
  const right = Math.max(0, Number(raw.right) || 0);
  root.style.setProperty("--host-inset-top", `${top}px`);
  root.style.setProperty("--host-inset-bottom", `${bottom}px`);
  root.style.setProperty("--host-inset-left", `${left}px`);
  root.style.setProperty("--host-inset-right", `${right}px`);
}

function decodeBase64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let idx = 0; idx < binary.length; idx++) {
    bytes[idx] = binary.charCodeAt(idx);
  }
  return bytes;
}

function openSharedImport(ctx, payload) {
  if (!payload || typeof payload !== "object") return;
  const text = String(payload.url || payload.text || "").trim();
  const title = String(payload.title || "").trim();
  if (payload.base64 && payload.filename) {
    ctx.importText();
    queueMicrotask(() => {
      const input = $("#upload-file") || $("#import-file");
      if (!input) {
        toast("无法打开文件导入入口", { error: true });
        return;
      }
      try {
        const bytes = decodeBase64ToBytes(String(payload.base64));
        const file = new File([bytes], String(payload.filename), {
          type: String(payload.mimeType || "application/octet-stream"),
        });
        const transfer = new DataTransfer();
        transfer.items.add(file);
        input.files = transfer.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      } catch (err) {
        toast(err?.message || "读取分享文件失败", { error: true });
      }
    });
    return;
  }
  if (text) {
    ctx.importText({ text, title });
  }
}

export function installHostBridge(ctx) {
  const platform = getHostPlatform();
  const mobile = platform === "android" || platform === "ios";
  document.documentElement.dataset.hostPlatform = platform;
  document.documentElement.dataset.mobileHost = mobile ? "true" : "false";

  if (mobile && window.easySinkHost) {
    try {
      const initial = window.easySinkHost.getInsets?.();
      if (initial) applyInsets(JSON.parse(initial));
    } catch {}
    syncHostTheme();
    if (!themeObserver) {
      themeObserver = new MutationObserver(() => syncHostTheme());
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
    }
  }

  window.__easySinkApplyInsets = (insets) => applyInsets(insets);

  window.__easySinkSpeechEvent = (id, state, detail) => {
    if (!activeSpeech || activeSpeech.id !== id) return;
    const pending = activeSpeech;
    if (state === "done" || state === "cancelled") {
      activeSpeech = null;
      pending.resolve();
    } else if (state === "error") {
      activeSpeech = null;
      pending.reject(new Error(detail || "本机朗读失败，请重试"));
    }
  };

  window.__easySinkVolumeTurn = (direction) => {
    const step = Number(direction) > 0 ? 1 : -1;
    if (document.querySelector("dialog[open]")) return false;
    const activeEl = document.activeElement;
    if (activeEl && activeEl.closest('input, textarea, select, [contenteditable="true"]')) {
      return false;
    }
    const reader = ctx.reader;
    const pages = reader?.pages;
    if (!reader || !pages || reader.scope?.signal.aborted) return false;
    if (reader.focus?.isOpen?.()) return false;
    void pages.adjacent(step, "volume-key", { allowOpenCard: true });
    return true;
  };

  window.__easySinkHandleBack = () => {
    const gestureSheet = document.getElementById("easysink-gestures-sheet");
    if (gestureSheet) {
      gestureSheet.querySelector("[data-rg-close]")?.click();
      return true;
    }
    const openModal = document.querySelector("dialog[open]");
    if (openModal) {
      openModal.close();
      return true;
    }
    const reader = ctx.reader;
    if (reader && !reader.scope?.signal.aborted) {
      if (reader.popElement) {
        reader.closePop();
        return true;
      }
      if (reader.selection) {
        reader.clearSelection();
        return true;
      }
      const panel = $("#tool-panel");
      if (panel && !panel.hidden) {
        const closeBtn = $("#close-tools") || $("#chrome-dismiss");
        closeBtn?.click();
        return true;
      }
      const chrome = $("#reader-chrome");
      if (chrome && !chrome.hidden) {
        $("#chrome-dismiss")?.click();
        return true;
      }
      if (reader.focus?.isOpen?.()) {
        reader.focus.close?.();
        return true;
      }
      const coach = document.getElementById("easysink-coach");
      if (coach) {
        coach.querySelector("[data-coach-dismiss]")?.click();
        return true;
      }
      ctx.navigate(ctx.returnToStudyHash || "#/");
      return true;
    }
    const hash = location.hash.replace(/^#\/?/, "");
    if (hash === "ai" && aiReadingReturn()) {
      history.back();
      return true;
    }
    if (hash && hash !== "history") {
      ctx.navigate("#/");
      return true;
    }
    return false;
  };

  window.__easySinkReceiveShare = (payload) => openSharedImport(ctx, payload);

  if (mobile && typeof window.easySinkHost?.consumePendingShare === "function") {
    queueMicrotask(() => {
      try {
        const raw = window.easySinkHost.consumePendingShare();
        if (raw) openSharedImport(ctx, JSON.parse(raw));
      } catch {}
    });
  }
}
