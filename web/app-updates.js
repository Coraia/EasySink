// In-app web overlay updates (Android embedded runtime only): the UI bundle
// lives in a writable runtime directory, so small overlay zips can refresh the
// whole interface without re-downloading the full APK.
import { e, api } from "./core.js";
import { getHostPlatform } from "./host-bridge.js";
import { getCompactTurnMs, setCompactTurnMs } from "./study-page-turn.js";

const CUSTOM_MANIFEST_URL = (() => {
  try {
    const raw = localStorage.getItem("easysink:overlay-manifest-url");
    return raw && /^https?:\/\//.test(raw) ? raw : "";
  } catch {
    return "";
  }
})();
const MANIFEST_URLS = [
  ...(CUSTOM_MANIFEST_URL ? [CUSTOM_MANIFEST_URL] : []),
  "https://github.com/Coraia/EasySink/releases/download/web-overlay/web-overlay-manifest.json",
];

function fmtBuild(value) {
  return value > 0 ? `#${value}` : "基础版";
}

export async function renderAppUpdateCard(scope, slot) {
  if (getHostPlatform() !== "android" || !slot) return;
  let build;
  try {
    build = await api("/app/build", { signal: scope.signal });
  } catch (err) {
    if (err.name === "AbortError") return;
    return;
  }
  if (scope.signal.aborted || !build?.embedded) return;

  const curMs = getCompactTurnMs();
  const presets = [360, 480, 560, 750, 1200, 2000];
  slot.insertAdjacentHTML(
    "beforeend",
    `<section class="card" id="app-update-card">
      <div class="row between">
        <div>
          <h2>应用更新</h2>
          <p class="muted" id="app-update-version">界面构建 ${e(fmtBuild(build.overlay_build))} · 应用基础 ${e(fmtBuild(build.apk_build))}</p>
        </div>
        <button type="button" id="app-update-check">检查更新</button>
      </div>
      <p class="save-state" id="app-update-status" role="status">界面小更新只需几 MB，无需重新下载完整安装包。</p>
      <div id="turn-speed-debug" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border)">
        <div class="row between" style="margin-bottom:8px">
          <strong style="font-size:14px">翻页速度调试（实时生效）</strong>
          <span class="muted" id="turn-speed-label">${curMs} ms</span>
        </div>
        <div class="row" style="flex-wrap:wrap;gap:6px;margin-bottom:8px">
          ${presets.map((ms) => `<button type="button" class="text-button" data-turn-ms="${ms}" aria-pressed="${ms === curMs}">${ms === 560 ? "560ms 默认" : ms === 2000 ? "2000ms 慢放" : `${ms}ms`}</button>`).join("")}
        </div>
        <input type="range" id="turn-speed-range" min="250" max="2500" step="50" value="${Math.min(2500, Math.max(250, curMs))}" style="width:100%" aria-label="翻页动画时长（毫秒）" />
      </div>
    </section>`,
  );

  const status = slot.querySelector("#app-update-status");
  const checkBtn = slot.querySelector("#app-update-check");
  const version = slot.querySelector("#app-update-version");
  const speedLabel = slot.querySelector("#turn-speed-label");
  const speedRange = slot.querySelector("#turn-speed-range");
  const speedBtns = [...slot.querySelectorAll("[data-turn-ms]")];
  const applySpeed = (ms) => {
    const saved = setCompactTurnMs(ms);
    if (speedLabel) speedLabel.textContent = `${saved} ms`;
    if (speedRange) speedRange.value = String(Math.min(2500, Math.max(250, saved)));
    for (const btn of speedBtns) {
      btn.setAttribute("aria-pressed", String(Number(btn.dataset.turnMs) === saved));
    }
  };
  for (const btn of speedBtns) {
    scope.on(btn, "click", () => applySpeed(Number(btn.dataset.turnMs)));
  }
  if (speedRange) {
    scope.on(speedRange, "input", () => applySpeed(Number(speedRange.value)));
  }

  scope.on(checkBtn, "click", async () => {
    checkBtn.disabled = true;
    try {
      let result;
      let lastError;
      for (let i = 0; i < MANIFEST_URLS.length; i += 1) {
        status.textContent = i === 0 ? "正在检查更新…" : "主通道不可用，改用备用通道…";
        try {
          result = await api("/app/check-update", {
            method: "POST",
            body: { url: MANIFEST_URLS[i] },
            signal: scope.signal,
          });
          break;
        } catch (err) {
          if (err.name === "AbortError") throw err;
          lastError = err;
        }
      }
      if (!result) throw lastError;
      if (scope.signal.aborted) return;
      if (!result.update_available) {
        status.textContent = "已是最新界面 ✓";
        return;
      }
      status.textContent = `发现界面更新 #${result.overlay_build}${result.notes ? " · " + result.notes : ""}，正在下载…`;
      let installed;
      try {
        installed = await api("/app/install-overlay", {
          method: "POST",
          body: { url: result.zip_url },
          signal: scope.signal,
        });
      } catch (err) {
        if (err.name === "AbortError" || !result.zip_fallback_url) throw err;
        status.textContent = "主通道不可用，改用备用通道下载…";
        installed = await api("/app/install-overlay", {
          method: "POST",
          body: { url: result.zip_fallback_url },
          signal: scope.signal,
        });
      }
      if (scope.signal.aborted) return;
      version.textContent = `界面构建 #${installed.overlay_build}`;
      if (installed.live_reload) {
        status.textContent = "更新完成，正在刷新…";
        setTimeout(() => {
          const hash = window.location.hash || "#/";
          window.location.replace(`/?v=${installed.overlay_build}${hash}`);
        }, 500);
      } else {
        status.textContent = `已安装 #${installed.overlay_build}，请完全关闭并重开 EasySink 使新版界面生效`;
      }
    } catch (err) {
      if (err.name !== "AbortError") {
        status.textContent = `更新失败：${err.message}`;
      }
      return;
    } finally {
      checkBtn.disabled = false;
    }
  });
}
