import { $, api, e, toast } from "./core.js";

const MAX_EVENTS = 200;
const events = [];
let installed = false;

function isoNow() {
  return new Date().toISOString();
}

/**
 * Append a compact, privacy-safe event to the in-memory ring buffer.
 * Never pass book prose, user notes, or credentials into `msg` or `data`.
 */
export function logDiag(cat, msg, data = null) {
  const entry = {
    ts: isoNow(),
    cat: String(cat || "ui").slice(0, 32),
    msg: String(msg || "").slice(0, 220),
  };
  if (data && typeof data === "object") {
    const clean = {};
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined || v === null || v === "") continue;
      if (typeof v === "number") {
        clean[k] = Number.isInteger(v) ? v : Number(v.toFixed(3));
      } else if (typeof v === "boolean") {
        clean[k] = v;
      } else {
        clean[k] = String(v).slice(0, 80);
      }
    }
    if (Object.keys(clean).length) entry.data = clean;
  }
  events.push(entry);
  if (events.length > MAX_EVENTS) events.shift();
}

export function getDiagEvents() {
  return events.slice();
}

export function installDiagLog() {
  if (installed) return;
  installed = true;
  logDiag("boot", "diag_installed", {
    vw: window.innerWidth,
    vh: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
    hash: location.hash || "#/",
  });

  window.addEventListener("error", (ev) => {
    logDiag("js.error", ev.message || "window error", {
      src: (ev.filename || "").split("/").slice(-1)[0],
      line: ev.lineno || 0,
      col: ev.colno || 0,
    });
  });

  window.addEventListener("unhandledrejection", (ev) => {
    const reason = ev.reason;
    const msg = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason || "rejected");
    logDiag("js.rejection", msg);
  });

  window.addEventListener("hashchange", () => {
    logDiag("nav", "hashchange", { hash: (location.hash || "#/").slice(0, 80) });
  });

  const origError = console.error.bind(console);
  console.error = (...args) => {
    try {
      const txt = args
        .map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === "string" ? a : String(a)))
        .join(" ")
        .slice(0, 220);
      logDiag("console.error", txt);
    } catch {
      // Never break console.error itself.
    }
    origError(...args);
  };
}

function collectDeviceInfo() {
  let insets = "";
  try {
    insets = window.easySinkHost?.getInsets?.() || "";
  } catch {
    insets = "";
  }
  const urlVer = new URLSearchParams(location.search).get("v") || "";
  return {
    build: urlVer ? `b${urlVer}` : "",
    route: location.hash || "#/",
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    dpr: window.devicePixelRatio || 1,
    insets,
    theme: document.documentElement.dataset.theme || "paper",
    online: navigator.onLine,
    userAgent: navigator.userAgent,
  };
}

export async function exportDiagnosticBundle(note = "") {
  let hostLogs = "";
  try {
    hostLogs = window.easySinkHost?.getDiagnosticLogs?.() || "";
  } catch {
    hostLogs = "";
  }
  return api("/diagnostics/export-log", {
    method: "POST",
    body: {
      note: String(note || "").trim().slice(0, 1500),
      device_info: collectDeviceInfo(),
      client_events: getDiagEvents(),
      host_logs: hostLogs,
    },
  });
}

function downloadTextFile(filename, text) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function copyTextSafe(text) {
  if (typeof window.easySinkHost?.copyTextToClipboard === "function") {
    const ok = window.easySinkHost.copyTextToClipboard("EasySink 诊断日志", text);
    if (ok) return true;
  }
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/**
 * Clean one-tap Diagnostic Log Export sheet summoned from 「我的 → 反馈与导出日志」.
 */
export function openDiagnosticExportSheet() {
  const existing = document.getElementById("easysink-diag-sheet");
  if (existing) existing.remove();

  const isAndroid = typeof window.easySinkHost?.shareDiagnosticLog === "function";
  const overlay = document.createElement("div");
  overlay.className = "rg-backdrop";
  overlay.id = "easysink-diag-sheet";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "反馈与导出日志");

  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (ev) => {
    if (ev.key === "Escape") close();
  };
  document.addEventListener("keydown", onKey);

  overlay.innerHTML = `
    <div class="rg-sheet diag-sheet">
      <div class="rg-sheet-head">
        <h2>反馈与导出日志</h2>
        <button type="button" class="rg-close-btn" data-diag-close aria-label="关闭">关闭</button>
      </div>
      <p class="diag-desc">把刚才遇到的问题与诊断日志发给我们，方便快速定位原因。</p>
      <textarea id="diag-note-input" class="diag-note-input" rows="3" placeholder="可选：简单写一句刚才发生了什么（例如：搜 Crime and Punishment 点导入失败）…"></textarea>
      <p class="diag-privacy">隐私说明：仅包含版本号、设备型号、操作记录与连接状态，<strong>不包含书籍正文、个人笔记与 API 密钥</strong>。</p>
      <div class="diag-actions">
        <button type="button" class="primary" id="diag-share-btn">${isAndroid ? "分享日志文件（飞书 / 微信）" : "下载日志文件"}</button>
        <button type="button" id="diag-copy-btn">复制日志文本</button>
      </div>
      <div class="diag-status" id="diag-export-status" role="status" aria-live="polite"></div>
    </div>`;

  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) close();
  });
  $("[data-diag-close]", overlay)?.addEventListener("click", close);

  const noteInput = $("#diag-note-input", overlay);
  const shareBtn = $("#diag-share-btn", overlay);
  const copyBtn = $("#diag-copy-btn", overlay);
  const statusEl = $("#diag-export-status", overlay);

  const setBusy = (busy) => {
    if (shareBtn) shareBtn.disabled = busy;
    if (copyBtn) copyBtn.disabled = busy;
  };

  shareBtn?.addEventListener("click", async () => {
    setBusy(true);
    if (statusEl) statusEl.textContent = "正在打包诊断日志…";
    try {
      const bundle = await exportDiagnosticBundle(noteInput?.value || "");
      const kb = Math.max(1, Math.round((bundle.size_bytes || 0) / 1024));
      if (isAndroid) {
        const shared = window.easySinkHost.shareDiagnosticLog(bundle.filename, bundle.text);
        if (shared) {
          if (statusEl) statusEl.textContent = `已生成 ${bundle.filename}（${kb} KB），请在系统面板选择飞书或微信发送`;
          toast("已拉起系统分享，可选择飞书或微信发送日志");
        } else {
          const copied = await copyTextSafe(bundle.text);
          if (statusEl) statusEl.textContent = copied ? "系统分享不可用，已自动复制到剪贴板" : "分享失败，请点「复制日志文本」";
        }
      } else {
        downloadTextFile(bundle.filename, bundle.text);
        if (statusEl) statusEl.textContent = `已下载 ${bundle.filename}（${kb} KB · ${bundle.line_count} 行）`;
        toast(`已下载诊断日志 ${bundle.filename}`);
      }
    } catch (err) {
      if (statusEl) statusEl.textContent = `导出失败：${e(err?.message || "请稍后重试")}`;
      toast(err?.message || "日志导出失败", { error: true });
    } finally {
      setBusy(false);
    }
  });

  copyBtn?.addEventListener("click", async () => {
    setBusy(true);
    if (statusEl) statusEl.textContent = "正在生成日志…";
    try {
      const bundle = await exportDiagnosticBundle(noteInput?.value || "");
      const ok = await copyTextSafe(bundle.text);
      const kb = Math.max(1, Math.round((bundle.size_bytes || 0) / 1024));
      if (ok) {
        if (statusEl) statusEl.textContent = `已复制 ${bundle.line_count} 行日志（${kb} KB），直接粘贴即可发送`;
        toast("已复制诊断日志，可直接粘贴发送");
      } else {
        if (statusEl) statusEl.textContent = "复制受限，请改用「分享日志文件」";
      }
    } catch (err) {
      if (statusEl) statusEl.textContent = `生成失败：${e(err?.message || "请稍后重试")}`;
      toast(err?.message || "日志生成失败", { error: true });
    } finally {
      setBusy(false);
    }
  });

  document.body.append(overlay);
  return { close };
}
