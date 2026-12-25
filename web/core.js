export const $ = (q, root = document) => root.querySelector(q);
export const $$ = (q, root = document) => [...root.querySelectorAll(q)];
export const storagePlace = () =>
  window.easySinkHost ? "手机" : window.wiseReaderDesktop?.nativeTrackpad ? "本机" : "此浏览器";
export const e = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
let evidenceObserver = null;
export function setEvidenceObserver(observer) {
  evidenceObserver = observer;
  return () => { if (evidenceObserver === observer) evidenceObserver = null; };
}
export async function api(
  path,
  { method = "GET", body, signal, keepalive = false, cache } = {},
) {
  const observer = evidenceObserver;
  if (method === "GET" && body === undefined && !observer && window.__wrPrefetch && Object.hasOwn(window.__wrPrefetch, path)) {
    const prefetched = window.__wrPrefetch[path];
    delete window.__wrPrefetch[path];
    try {
      const hit = await prefetched;
      if (hit !== null && !signal?.aborted) return hit;
    } catch { /* fall through to live fetch */ }
  }
  let capture = null;
  try { capture = observer?.begin(path, method, body); } catch { /* optional */ }
  const options = { method, signal, credentials: "same-origin", keepalive, ...(cache ? { cache } : {}) };
  if (body !== undefined) {
    options.body = body instanceof FormData ? body : JSON.stringify(body);
    if (!(body instanceof FormData))
      options.headers = { "Content-Type": "application/json" };
  }
  if (capture) options.headers = {...options.headers,
    "X-WR-Evidence-Epoch": capture.epoch, "X-WR-Operation": capture.op, "X-WR-Session": capture.session};
  const finish = (payload, error) => { try { observer?.end(capture, payload, error); } catch { /* optional */ } };
  let r;
  try { r = await fetch("/api" + path, options); }
  catch (error) { finish(null, error); throw error; }
  let parseFailed = false;
  const payload = await r
    .json()
    .catch(() => { parseFailed = true; return { detail: "服务返回了无法识别的数据" }; });
  if (!r.ok) {
    const err = new Error(
      typeof payload.detail === "string"
        ? payload.detail
        : typeof payload.detail?.message === "string"
          ? payload.detail.message
          : "输入格式不正确，请检查后重试",
    );
    err.status = r.status;
    err.code = typeof payload.detail?.code === "string" ? payload.detail.code : null;
    finish(null, err);
    throw err;
  }
  finish(payload, parseFailed ? new Error("结果无法解析，采集状态未知") : null);
  return payload;
}
export class Scope {
  constructor() {
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.cleanups = [];
  }
  on(el, event, fn, options = {}) {
    el?.addEventListener(event, fn, { ...options, signal: this.signal });
  }
  cleanup(fn) {
    this.cleanups.push(fn);
    return fn;
  }
  interval(fn, ms) {
    const id = setInterval(() => {
      if (!this.signal.aborted) fn();
    }, ms);
    this.cleanup(() => clearInterval(id));
    return id;
  }
  dispose() {
    this.controller.abort();
    for (const fn of this.cleanups.reverse())
      try {
        fn();
      } catch (err) {
        console.error(err);
      }
    this.cleanups = [];
  }
}
export const local = {
  get(key, fallback = null) {
    try {
      return JSON.parse(localStorage.getItem("wr2:" + key)) ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem("wr2:" + key, JSON.stringify(value));
      window.wiseReaderDesktop?.persistLocal?.(key, JSON.stringify(value));
      return true;
    } catch {
      toast("本地存储空间不足，草稿未能保存。请复制内容。", { error: true });
      return false;
    }
  },
  remove(key) {
    localStorage.removeItem("wr2:" + key);
    window.wiseReaderDesktop?.persistLocal?.(key, null);
  },
};
const TOAST_ENABLED_KEY = "toast-enabled";
export const toastEnabled = () => local.get(TOAST_ENABLED_KEY, true) !== false;
export function setToastEnabled(enabled) {
  const next = Boolean(enabled);
  local.set(TOAST_ENABLED_KEY, next);
  window.dispatchEvent(
    new CustomEvent("wr:toast-pref-change", { detail: { enabled: next } }),
  );
}

const STUDY_TAB_TURN_KEY = "study-tab-turn";
export const studyTabTurnEnabled = () => {
  const saved = local.get(STUDY_TAB_TURN_KEY, null);
  if (typeof saved === "boolean") return saved;
  return !(window.matchMedia?.("(max-width: 959px)")?.matches ?? false);
};
export function setStudyTabTurnEnabled(enabled) {
  const next = Boolean(enabled);
  local.set(STUDY_TAB_TURN_KEY, next);
  window.dispatchEvent(
    new CustomEvent("wr:tab-turn-pref-change", { detail: { enabled: next } }),
  );
}

const DEV_TOOLS_KEY = "dev-tools";
export const devToolsEnabled = () => local.get(DEV_TOOLS_KEY, false) === true;
export function syncDevTools() {
  const on = devToolsEnabled();
  document.body?.classList.toggle("dev-tools-enabled", on);
  $$("[data-dev-only]").forEach((el) => {
    el.hidden = !on;
  });
  return on;
}
export function setDevToolsEnabled(enabled) {
  const next = Boolean(enabled);
  local.set(DEV_TOOLS_KEY, next);
  syncDevTools();
  window.dispatchEvent(
    new CustomEvent("wr:dev-tools-change", { detail: { enabled: next } }),
  );
}

export const NON_SOURCE_SELECTOR =
  ".gloss,.annotation-gloss-space,.bookmark-marker,.note-marker";

export function* sourceTextNodes(block) {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let offset = +block.dataset.start;
  let node;
  while ((node = walker.nextNode())) {
    if (node.parentElement.closest(NON_SOURCE_SELECTOR)) continue;
    const end = offset + node.textContent.length;
    yield { node, start: offset, end };
    offset = end;
  }
}

let toastTimer = 0;
let toastRemaining = 0;
let toastStartedAt = 0;
let toastPaused = false;
let toastBound = false;

function scheduleToastHide(el, ms) {
  clearTimeout(toastTimer);
  toastTimer = 0;
  toastRemaining = Math.max(0, ms);
  if (toastPaused || el.hidden) return;
  toastStartedAt = performance.now();
  toastTimer = setTimeout(() => {
    toastTimer = 0;
    toastRemaining = 0;
    el.hidden = true;
  }, toastRemaining);
}

function bindToastHover(el) {
  if (toastBound || !el) return;
  toastBound = true;
  el.addEventListener("mouseenter", () => {
    if (el.hidden) return;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = 0;
      toastRemaining = Math.max(
        0,
        toastRemaining - (performance.now() - toastStartedAt),
      );
    }
    toastPaused = true;
  });
  el.addEventListener("mouseleave", () => {
    if (!toastPaused) return;
    toastPaused = false;
    if (el.hidden) return;
    if (toastRemaining <= 0) {
      el.hidden = true;
      return;
    }
    scheduleToastHide(el, toastRemaining);
  });
}

export function haptic(kind = "tick") {
  if (typeof window.easySinkHost?.haptic === "function") {
    window.easySinkHost.haptic(kind);
  }
}

export function toast(message, actionOrOptions) {
  const el = $("#toast");
  if (!el) return;
  bindToastHover(el);
  const opts =
    actionOrOptions && typeof actionOrOptions === "object"
      ? actionOrOptions
      : {};
  const action =
    opts.action ||
    (typeof opts.label === "string" && typeof opts.run === "function"
      ? opts
      : null);
  const isError = Boolean(opts.error);
  const isUndo = Boolean(opts.undo) || action?.label === "撤销";
  const isForce = Boolean(opts.force) || isUndo;
  if (!isError && !isForce && !toastEnabled()) return;

  clearTimeout(toastTimer);
  toastTimer = 0;
  const duration =
    typeof opts.duration === "number"
      ? opts.duration
      : isUndo
        ? 4500
        : action
          ? 3500
          : 2000;
  el.dataset.toastKind = isError ? "error" : "info";
  el.classList.toggle("is-wide", Boolean(opts.wide));
  const text = document.createElement("span");
  text.className = "toast-message";
  text.textContent = message;
  el.replaceChildren(text);
  if (action) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = action.label;
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await action.run();
        if (btn.isConnected) {
          clearTimeout(toastTimer);
          toastTimer = 0;
          toastPaused = false;
          el.hidden = true;
        }
      } catch (err) {
        if (btn.isConnected) {
          el.dataset.toastKind = "error";
          text.textContent = "操作失败，可重试：" + err.message;
          el.querySelector("[data-toast-mute]")?.remove();
          el.hidden = false;
          clearTimeout(toastTimer);
          toastTimer = 0;
          toastPaused = false;
        }
      } finally {
        btn.disabled = false;
      }
    };
    el.append(btn);
  }
  const showMute = !isError && !isForce && opts.muteButton !== false;
  if (showMute) {
    const mute = document.createElement("button");
    mute.type = "button";
    mute.className = "toast-mute";
    mute.dataset.toastMute = "";
    mute.textContent = "不再提示";
    mute.onclick = () => {
      setToastEnabled(false);
      toast("已关闭底部日常提示，可在「更多」或「设置」中重新开启", {
        force: true,
        duration: 2400,
        muteButton: false,
      });
    };
    el.append(mute);
  }
  el.hidden = false;
  toastPaused = isForce ? false : el.matches(":hover");
  if (toastPaused) {
    toastRemaining = duration;
  } else {
    scheduleToastHide(el, duration);
  }
}
export function errorBox(err) {
  return `<div class="notice error" role="alert">${e(err.message || err)}</div>`;
}
export function date(value) {
  return value
    ? new Date(value).toLocaleDateString("zh-CN", {
        month: "short",
        day: "numeric",
      })
    : "";
}
export async function busy(button, fn, label = "保存中…") {
  if (button.disabled) return;
  const previous = button.textContent;
  const previousBusy = button.getAttribute("aria-busy");
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.textContent = label;
  try {
    return await fn();
  } catch (err) {
    if (err.name !== "AbortError") toast(err.message, { error: true });
    throw err;
  } finally {
    button.disabled = false;
    if (previousBusy === null) button.removeAttribute("aria-busy");
    else button.setAttribute("aria-busy", previousBusy);
    button.textContent = previous;
  }
}
export function openDialog(title, html, mount) {
  const d = $("#dialog");
  d.innerHTML = `<div class="dialog-head"><h2>${e(title)}</h2><button class="icon-button" aria-label="关闭">×</button></div>${html}`;
  $(".dialog-head button", d).onclick = () => d.close();
  d.showModal();
  mount?.(d);
  return d;
}
export function escapeEditing(ev) {
  return (
    ev.target.closest('input,textarea,select,[contenteditable="true"]') ||
    ev.metaKey ||
    ev.ctrlKey ||
    ev.altKey
  );
}
