import { $, api, e, toast } from "./core.js";

function friendlySourceError(err, fallback) {
  const raw = String(err?.message || "").trim();
  if (
    !raw ||
    !/[\u4e00-\u9fff]/.test(raw) ||
    /\bHTTP\s*\d{3}\b|\b[45]\d{2}\b|Not Found|Bad Gateway|Traceback|Exception|Timeout|httpx|SSL|error code|插件|上游/i.test(raw)
  ) {
    return fallback;
  }
  return raw;
}

function renderStarsHtml(currentRating, bookId) {
  const val = Number(currentRating) || 0;
  return `<div class="edition-stars" data-rating-book="${bookId}" role="radiogroup" aria-label="给此版本质量打分（1到5星）">
    <span class="edition-stars-label">${val ? `已评 ${val} 星` : "给这版打分"}</span>
    <span class="edition-stars-row">${[1, 2, 3, 4, 5]
      .map(
        (n) =>
          `<button type="button" class="edition-star-btn${n <= val ? " is-on" : ""}" data-star="${n}" aria-label="${n} 星" aria-pressed="${n <= val}">★</button>`,
      )
      .join("")}</span>
  </div>`;
}

function wireStars(container, scope, bookId, onRated) {
  const group = container.querySelector(`[data-rating-book="${bookId}"]`);
  if (!group) return;
  const buttons = [...group.querySelectorAll("[data-star]")];
  const label = group.querySelector(".edition-stars-label");
  for (const btn of buttons) {
    scope.on(btn, "click", async () => {
      const rating = Number(btn.dataset.star);
      buttons.forEach((b) => (b.disabled = true));
      try {
        const res = await api(`/books/${bookId}/edition-rating`, {
          method: "POST",
          body: { rating },
        });
        if (scope.signal.aborted) return;
        buttons.forEach((b) => {
          const on = Number(b.dataset.star) <= rating;
          b.classList.toggle("is-on", on);
          b.setAttribute("aria-pressed", String(on));
        });
        if (label) label.textContent = `已评 ${rating} 星`;
        const commHint =
          typeof res?.community_rating === "number"
            ? `（全网均分 ${res.community_rating.toFixed(1)} · ${res.community_rating_count || 1} 人）`
            : "";
        toast(`已为该版本评分 ${rating} ★${commHint}`);
        onRated?.(res);
      } catch (err) {
        if (!scope.signal.aborted) toast(err?.message || "评分保存失败", { error: true });
      } finally {
        if (!scope.signal.aborted) buttons.forEach((b) => (b.disabled = false));
      }
    });
  }
}

/**
 * Unified single-point book search widget mounted at the top of the import dialog.
 * Searches Standard Ebooks, CCEL (native EPUB + ThML→EPUB), and synced Gutenberg,
 * ranks results by quality & local ratings, and runs automatic quality audit on import.
 */
export function mountBookSourceSearch(
  slot,
  ctx,
  dialog,
  scope,
  { initialQuery = "", replaceBookId = null } = {},
) {
  let controller = null;
  let importController = null;
  let healthController = null;
  let results = [];
  let sourcesMeta = null;
  let resolvedQuery = null;
  let failedKeys = new Set();
  let pluginsList = [];
  let directoryList = [];
  let lastHealthState = null;
  let pluginsOpen = false;
  let lastImported = null;
  let busyKey = "";
  let importProgress = null;

  const abortInflight = () => {
    if (controller) {
      controller.abort();
      controller = null;
    }
  };
  const abortImport = () => {
    if (importController) {
      importController.abort();
      importController = null;
    }
  };
  const abortHealth = () => {
    if (healthController) {
      healthController.abort();
      healthController = null;
    }
  };
  scope.cleanup(() => {
    abortInflight();
    abortImport();
    abortHealth();
  });

  slot.innerHTML = `<section class="book-source-search" id="book-source-search" aria-label="按书名或作者搜书导入">
    <div class="book-source-head">
      <div>
        <strong>搜书直接导入</strong>
        <span class="book-source-sub">${replaceBookId ? "正在为当前书籍寻找更佳版本" : "搜书名或作者，一键加入书房"}</span>
      </div>
      <button type="button" class="book-source-plugin-btn" id="book-source-plugins-toggle" aria-expanded="false">书源设置</button>
    </div>
    <div class="book-source-health" id="book-source-health" role="status" aria-live="polite" hidden></div>
    <div class="book-source-plugins" id="book-source-plugins-panel" hidden></div>
    <div class="book-source-bar">
      <input type="search" id="book-search-input" placeholder="搜书名或作者，如 Systematic Theology Berkhof…" aria-label="搜索书名或作者" value="${e(initialQuery)}" autocomplete="off" />
      <button type="button" id="book-search-btn" class="primary">搜书</button>
    </div>
    <div class="book-source-picks" id="book-search-picks"${initialQuery.trim() ? " hidden" : ""}>
      <span class="book-source-picks-label">试试：</span>
      <button type="button" class="book-source-pick" data-pick="Systematic Theology Berkhof">Systematic Theology</button>
      <button type="button" class="book-source-pick" data-pick="Pride and Prejudice">Pride and Prejudice</button>
      <button type="button" class="book-source-pick" data-pick="Meditations Marcus Aurelius">Meditations</button>
    </div>
    <div class="book-source-status" id="book-search-status" role="status" aria-live="polite"></div>
    <div class="book-source-imported" id="book-search-imported" hidden></div>
    <div class="book-source-results" id="book-search-results"></div>
  </section>`;

  const pluginsToggleBtn = $("#book-source-plugins-toggle", slot);
  const pluginsPanel = $("#book-source-plugins-panel", slot);
  const healthEl = $("#book-source-health", slot);
  const input = $("#book-search-input", slot);
  const searchBtn = $("#book-search-btn", slot);
  const picksEl = $("#book-search-picks", slot);
  const statusEl = $("#book-search-status", slot);
  const importedEl = $("#book-search-imported", slot);
  const resultsEl = $("#book-search-results", slot);

  const renderPluginsPanel = () => {
    if (!pluginsPanel) return;
    pluginsPanel.hidden = !pluginsOpen;
    if (pluginsToggleBtn) {
      pluginsToggleBtn.setAttribute("aria-expanded", String(pluginsOpen));
      pluginsToggleBtn.classList.toggle("is-open", pluginsOpen);
    }
    if (!pluginsOpen) return;

    const rowsHtml = pluginsList.length
      ? pluginsList
          .map((p) => {
            const tag = p.kind === "builtin" ? "内置书源" : p.kind === "opds" ? "OPDS 书库" : "第三方插件";
            const removeBtn = p.removable
              ? `<button type="button" class="text-button book-plugin-remove" data-plugin-remove="${e(p.plugin_id)}">移除</button>`
              : "";
            return `<div class="book-plugin-item">
              <div class="book-plugin-info">
                <div class="book-plugin-title">
                  <span>${e(p.name)}</span>
                  <span class="book-source-badge is-source">${e(tag)}</span>
                </div>
                <div class="book-plugin-summary">${e(p.summary || "")}</div>
              </div>
              <div class="book-plugin-acts">
                <button type="button" class="book-plugin-toggle${p.enabled ? " is-on" : ""}" data-plugin-toggle="${e(p.plugin_id)}" data-enabled="${p.enabled ? "1" : "0"}">${p.enabled ? "已启用" : "已停用"}</button>
                ${removeBtn}
              </div>
            </div>`;
          })
          .join("")
      : `<p class="book-plugin-empty">正在读取书库连接…</p>`;

    const dirHtml = directoryList.length
      ? `<div class="book-plugins-section-title">发现推荐书源（一键添加）</div>
        <div class="book-plugins-list">${directoryList
          .map(
            (d) => `<div class="book-plugin-item is-featured">
              <div class="book-plugin-info">
                <div class="book-plugin-title">
                  <span>${e(d.name)}</span>
                  <span class="book-source-badge">${e(d.tag || "推荐")}</span>
                </div>
                <div class="book-plugin-summary">${e(d.summary || "")}</div>
              </div>
              <div class="book-plugin-acts">
                ${
                  d.installed
                    ? `<span class="book-plugin-installed">已添加</span>`
                    : `<button type="button" class="primary book-plugin-quick-add" data-quick-install="${e(d.url)}">一键添加</button>`
                }
              </div>
            </div>`,
          )
          .join("")}</div>`
      : "";

    pluginsPanel.innerHTML = `<div class="book-plugins-head">
        <strong>书源设置</strong>
        <button type="button" class="text-button" id="book-plugins-recheck">检查连接</button>
      </div>
      <div class="book-plugins-list">${rowsHtml}</div>
      ${dirHtml}
      <div class="book-plugin-add">
        <input type="url" id="source-plugin-url" placeholder="粘贴书库地址…" aria-label="添加外部书源地址" autocomplete="off" />
        <button type="button" id="source-plugin-install-btn" class="primary">添加</button>
      </div>
      <details class="book-plugins-note"><summary>支持的书库格式</summary><p style="margin:6px 0 0">支持 EasySink 书源地址与个人书库（Calibre-Web / NAS / OPDS 图书馆）。外部书源可随时停用或移除。</p></details>`;

    const recheckBtn = $("#book-plugins-recheck", pluginsPanel);
    if (recheckBtn) scope.on(recheckBtn, "click", () => void probeHealth({ force: true }));

    for (const btn of pluginsPanel.querySelectorAll("[data-quick-install]")) {
      scope.on(btn, "click", async () => {
        const url = btn.dataset.quickInstall;
        btn.disabled = true;
        btn.textContent = "添加中…";
        try {
          const data = await api("/sources/plugins/install", { method: "POST", body: { url } });
          if (scope.signal.aborted) return;
          pluginsList = data.plugins || pluginsList;
          directoryList = data.directory || directoryList;
          renderPluginsPanel();
          void probeHealth();
          toast(`已添加书源「${data.plugin?.name || "新书源"}」`);
        } catch (err) {
          if (!scope.signal.aborted) {
            btn.disabled = false;
            btn.textContent = "一键添加";
            toast(err?.message || "添加失败，请稍后重试", { error: true });
          }
        }
      });
    }

    for (const btn of pluginsPanel.querySelectorAll("[data-plugin-toggle]")) {
      scope.on(btn, "click", async () => {
        const pid = btn.dataset.pluginToggle;
        const nextEnabled = btn.dataset.enabled !== "1";
        btn.disabled = true;
        try {
          const data = await api(`/sources/plugins/${encodeURIComponent(pid)}`, {
            method: "PATCH",
            body: { enabled: nextEnabled },
          });
          if (scope.signal.aborted) return;
          pluginsList = data.plugins || pluginsList;
          directoryList = data.directory || directoryList;
          renderPluginsPanel();
          void probeHealth();
          toast(nextEnabled ? "已启用书库连接" : "已停用书库连接");
        } catch (err) {
          if (!scope.signal.aborted) {
            btn.disabled = false;
            toast(err?.message || "切换失败", { error: true });
          }
        }
      });
    }

    for (const btn of pluginsPanel.querySelectorAll("[data-plugin-remove]")) {
      scope.on(btn, "click", async () => {
        const pid = btn.dataset.pluginRemove;
        btn.disabled = true;
        try {
          const data = await api(`/sources/plugins/${encodeURIComponent(pid)}`, { method: "DELETE" });
          if (scope.signal.aborted) return;
          pluginsList = data.plugins || [];
          directoryList = data.directory || directoryList;
          renderPluginsPanel();
          void probeHealth();
          toast("已移除书库连接");
        } catch (err) {
          if (!scope.signal.aborted) {
            btn.disabled = false;
            toast(err?.message || "移除失败", { error: true });
          }
        }
      });
    }

    const urlInput = $("#source-plugin-url", pluginsPanel);
    const addBtn = $("#source-plugin-install-btn", pluginsPanel);
    const installPlugin = async () => {
      const url = (urlInput?.value || "").trim();
      if (!url) {
        toast("请先输入书库清单链接或 OPDS 地址", { error: true });
        return;
      }
      addBtn.disabled = true;
      addBtn.textContent = "添加中…";
      try {
        const data = await api("/sources/plugins/install", {
          method: "POST",
          body: { url },
        });
        if (scope.signal.aborted) return;
        pluginsList = data.plugins || pluginsList;
        directoryList = data.directory || directoryList;
        renderPluginsPanel();
        void probeHealth();
        toast(`已添加书库连接「${data.plugin?.name || "新书库"}」`);
      } catch (err) {
        if (!scope.signal.aborted) {
          addBtn.disabled = false;
          addBtn.textContent = "添加";
          toast(err?.message || "书库连接添加失败", { error: true });
        }
      }
    };
    if (addBtn) scope.on(addBtn, "click", installPlugin);
    if (urlInput) {
      scope.on(urlInput, "keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          void installPlugin();
        }
      });
    }
  };

  const getOfficialRelay = () =>
    directoryList.find((d) => d.id === "official-public-direct" && !d.installed && d.url) || null;

  const enableOfficialRelay = async (btn) => {
    const official = getOfficialRelay();
    if (!official) {
      await openPluginCenter(true);
      return;
    }
    const prevText = btn ? btn.textContent : "";
    if (btn) {
      btn.disabled = true;
      btn.textContent = "启用中…";
    }
    try {
      const data = await api("/sources/plugins/install", { method: "POST", body: { url: official.url } });
      if (scope.signal.aborted) return;
      pluginsList = data.plugins || pluginsList;
      directoryList = data.directory || directoryList;
      renderPluginsPanel();
      toast(`已启用「${data.plugin?.name || official.name}」`);
      void probeHealth();
      if (input.value.trim().length >= 2) {
        void runSearch();
      }
    } catch (err) {
      if (!scope.signal.aborted) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevText || "一键启用直连";
        }
        toast(err?.message || "启用失败，请稍后重试", { error: true });
      }
    }
  };

  const loadPlugins = async () => {
    try {
      const data = await api("/sources/plugins", { signal: scope.signal });
      if (scope.signal.aborted) return;
      pluginsList = data.plugins || [];
      directoryList = data.directory || [];
      renderPluginsPanel();
      if (lastHealthState) renderHealth(lastHealthState);
    } catch {
      // Non-fatal if offline-mocked tests omit /sources/plugins.
    }
  };

  const openPluginCenter = async (focusAdd = false) => {
    pluginsOpen = true;
    renderPluginsPanel();
    if (!pluginsList.length) await loadPlugins();
    if (focusAdd) {
      queueMicrotask(() => $("#source-plugin-url", pluginsPanel)?.focus());
    }
  };

  if (pluginsToggleBtn) {
    scope.on(pluginsToggleBtn, "click", () => {
      pluginsOpen = !pluginsOpen;
      renderPluginsPanel();
      if (pluginsOpen && !pluginsList.length) void loadPlugins();
    });
  }

  const renderHealth = (state) => {
    if (!healthEl) return;
    if (state === "checking" || !state || state === "error") {
      healthEl.hidden = true;
      healthEl.className = "book-source-health";
      healthEl.innerHTML = "";
      return;
    }
    lastHealthState = state;
    const entries = Object.values(state.sources || {});
    if (!entries.length) {
      healthEl.hidden = false;
      healthEl.className = "book-source-health is-warn";
      healthEl.innerHTML = `<span class="book-source-health-text"><i class="book-source-dot is-warn"></i>当前未启用任何书源</span><button type="button" class="text-button" id="book-health-open-plugins">去启用</button>`;
      const btn = $("#book-health-open-plugins", healthEl);
      if (btn) scope.on(btn, "click", () => void openPluginCenter(false));
      return;
    }
    const okList = entries.filter((s) => s.ok);
    if (state.all_ok || state.external_ok > 0 || okList.length > 0) {
      // When healthy sources are ready, stay completely silent—show only book results.
      healthEl.hidden = true;
      healthEl.className = "book-source-health";
      healthEl.innerHTML = "";
    } else {
      healthEl.hidden = false;
      const official = getOfficialRelay();
      const hint = "当前网络无法直连公版书库，推荐一键启用官方直连或导入本地文件";
      healthEl.className = "book-source-health is-warn";
      if (official) {
        healthEl.innerHTML = `<span class="book-source-health-text"><i class="book-source-dot is-warn"></i>${e(hint)}</span><span class="book-source-health-acts"><button type="button" class="primary book-plugin-quick-add" id="book-health-quick-relay">一键启用直连</button><button type="button" class="text-button" id="book-health-open-plugins">更多设置</button></span>`;
        const quickBtn = $("#book-health-quick-relay", healthEl);
        if (quickBtn) scope.on(quickBtn, "click", () => void enableOfficialRelay(quickBtn));
        const moreBtn = $("#book-health-open-plugins", healthEl);
        if (moreBtn) scope.on(moreBtn, "click", () => void openPluginCenter(true));
      } else {
        healthEl.innerHTML = `<span class="book-source-health-text"><i class="book-source-dot is-warn"></i>${e(hint)}</span><button type="button" class="text-button" id="book-health-open-plugins">书源设置</button>`;
        const btn = $("#book-health-open-plugins", healthEl);
        if (btn) scope.on(btn, "click", () => void openPluginCenter(true));
      }
    }
  };

  const probeHealth = async ({ force = false } = {}) => {
    abortHealth();
    healthController = new AbortController();
    const signal = healthController.signal;
    renderHealth("checking");
    try {
      const data = await api(force ? "/sources/health?force=true" : "/sources/health", { signal });
      if (scope.signal.aborted || signal.aborted) return;
      renderHealth(data);
    } catch (err) {
      if (err?.name === "AbortError" || scope.signal.aborted) return;
      renderHealth("error");
    }
  };

  const renderImportedCard = () => {
    if (!lastImported) {
      importedEl.hidden = true;
      importedEl.innerHTML = "";
      return;
    }
    const { book_id, title, author, format_label, quality, chapters } = lastImported;
    const firstDocId = chapters?.[0]?.doc_id || null;
    importedEl.hidden = false;
    importedEl.innerHTML = `<div class="book-source-done">
      <div class="book-source-done-head">
        <div>
          <span class="book-source-badge is-recommended">已入书房</span>
          <span class="book-source-badge">${e(format_label || "EPUB")}</span>
          <strong>${e(title)}</strong>${author ? ` <span class="muted">· ${e(author)}</span>` : ""}
        </div>
        <div class="book-source-done-actions">
          <button type="button" class="primary" data-open-imported="${book_id}">开始阅读 →</button>
          <a class="button" href="#/library" data-goto-library>去书架</a>
        </div>
      </div>
      <p class="book-source-quality-line">本机体检：${e(quality?.quality_summary || "导入成功")}</p>
      ${renderStarsHtml(quality?.rating, book_id)}
    </div>`;
    const openBtn = importedEl.querySelector(`[data-open-imported="${book_id}"]`);
    if (openBtn) {
      scope.on(openBtn, "click", () => {
        dialog?.close?.();
        if (!dialog) ctx.returnToStudyHash = "#/";
        ctx.navigate(firstDocId ? `#/read/${firstDocId}` : `#/book/${book_id}`);
      });
    }
    const libLink = importedEl.querySelector("[data-goto-library]");
    if (libLink) {
      scope.on(libLink, "click", () => dialog?.close?.());
    }
    importedEl.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    wireStars(importedEl, scope, book_id, (updated) => {
      if (lastImported && lastImported.book_id === book_id) {
        lastImported.quality = { ...lastImported.quality, rating: updated.rating };
      }
      for (const r of results) {
        if (r.existing_book_id === book_id) r.local_rating = updated.rating;
      }
      renderResults();
    });
  };

  const renderStatus = (message = "") => {
    if (message) {
      statusEl.innerHTML = `<span>${e(message)}</span>`;
      return;
    }
    if (!sourcesMeta) {
      statusEl.innerHTML = "";
      return;
    }
    const parts = [];
    let anyFailed = false;
    for (const [sid, meta] of Object.entries(sourcesMeta)) {
      if (!meta || typeof meta !== "object") continue;
      const lbl =
        meta.label ||
        (sid === "standard_ebooks" ? "Standard Ebooks" : sid === "ccel" ? "CCEL" : sid === "gutenberg" ? "Gutenberg" : sid);
      if (meta.ok === false) {
        anyFailed = true;
        parts.push(`${lbl} 暂不可用`);
      } else if (sid === "gutenberg") {
        if (meta.synced) parts.push(`Gutenberg (${meta.count})`);
        else if (meta.live) parts.push(`Gutenberg 在线 (${meta.count})`);
        else parts.push("Gutenberg 未同步");
      } else {
        parts.push(`${lbl} (${meta.count ?? 0})`);
      }
    }
    const retryHint = anyFailed
      ? ' <button type="button" class="text-button" id="book-search-retry">重试</button>'
      : "";
    const syncHint =
      sourcesMeta.gutenberg && !sourcesMeta.gutenberg.synced && !sourcesMeta.gutenberg.live
        ? ' <button type="button" class="text-button" id="book-search-sync-gb">同步 Gutenberg 目录</button>'
        : "";
    if (results.length && !resolvedQuery) {
      statusEl.innerHTML = "";
      return;
    }
    const summaryText = resolvedQuery
      ? `已匹配英文原名《${resolvedQuery}》`
      : anyFailed
        ? "部分书库暂时连接较慢"
        : "未找到匹配书籍";
    statusEl.innerHTML = `<span>${e(summaryText)}</span>${!results.length ? retryHint : ""}`;
    const retryBtn = $("#book-search-retry", statusEl);
    if (retryBtn) {
      scope.on(retryBtn, "click", () => void runSearch());
    }
    const syncBtn = $("#book-search-sync-gb", statusEl);
    if (syncBtn) {
      scope.on(syncBtn, "click", async () => {
        syncBtn.disabled = true;
        syncBtn.textContent = "同步中…";
        try {
          await api("/public-domain/gutenberg/sync", { method: "POST" });
          if (!scope.signal.aborted) await runSearch();
        } catch (err) {
          if (!scope.signal.aborted) {
            toast(err?.message || "Gutenberg 目录同步失败", { error: true });
            syncBtn.disabled = false;
            syncBtn.textContent = "重试同步";
          }
        }
      });
    }
  };

  const updateProgressDom = () => {
    if (!busyKey || !importProgress) return;
    const wrap = resultsEl.querySelector(".book-source-progress");
    if (!wrap) return;
    const labelEl = wrap.querySelector(".book-source-progress-label");
    const pctEl = wrap.querySelector(".book-source-progress-pct");
    const barEl = wrap.querySelector(".book-source-progress-bar");
    const pct = typeof importProgress.percent === "number" ? Math.max(0, Math.min(100, Math.round(importProgress.percent))) : null;
    if (labelEl) labelEl.textContent = importProgress.label || "正在导入…";
    if (pctEl) pctEl.textContent = pct !== null ? `${pct}%` : "";
    if (barEl) {
      barEl.classList.toggle("is-indeterminate", pct === null);
      barEl.style.width = pct !== null ? `${Math.max(3, pct)}%` : "";
    }
    const track = wrap.querySelector(".book-source-progress-track");
    if (track) {
      if (pct !== null) track.setAttribute("aria-valuenow", String(pct));
      else track.removeAttribute("aria-valuenow");
    }
  };

  const renderResults = () => {
    if (!results.length) {
      if (sourcesMeta) {
        resultsEl.innerHTML = `<p class="book-source-empty">开放书源未找到《${e(input.value.trim())}》（若是现代版权书，可直接点下方「选择文件」导入你的本地 EPUB / PDF）。</p>`;
      } else {
        resultsEl.innerHTML = "";
      }
      return;
    }
    resultsEl.innerHTML = results
      .map((item) => {
        const key = `${item.source_id}:${item.edition_key}`;
        const isBusy = busyKey === key;
        const refStars = item.quality_tier === 1 ? "★★★★★" : item.quality_tier === 2 ? "★★★★☆" : "★★★★";
        const commCount = Number(item.community_rating_count) || 0;
        const starBadge = item.local_rating
          ? `<span class="book-source-badge is-star">★ ${item.local_rating}</span>`
          : typeof item.community_rating === "number"
            ? `<span class="book-source-badge is-star" title="全网书友实测评分">★ ${item.community_rating.toFixed(1)}${commCount ? ` (${commCount})` : ""}</span>`
            : `<span class="book-source-badge is-ref-star" title="来源预估品质，导入后可亲自评 1–5 星">参考 ${refStars}</span>`;
        const badges = [
          item.recommended ? '<span class="book-source-badge is-recommended">推荐</span>' : "",
          `<span class="book-source-badge">${e(item.format_label)}</span>`,
          `<span class="book-source-badge is-source">${e(item.source_label)}</span>`,
          starBadge,
        ]
          .filter(Boolean)
          .join("");
        const metaTail = item.quality_summary
          ? ` · ${e(item.quality_summary)}`
          : !item.local_rating
            ? " · 导入后可评分"
            : "";
        const actionHtml = isBusy
          ? `<button type="button" class="book-source-cancel-btn" data-source-cancel>取消</button>`
          : item.existing_book_id && !replaceBookId
            ? `<button type="button" data-open-existing="${item.existing_book_id}">已在书架 →</button>`
            : `<button type="button" class="${item.recommended ? "primary" : ""}" data-source-import="${e(key)}" ${busyKey ? "disabled" : ""}>${
                replaceBookId ? "换为此版" : "导入书房"
              }</button>`;
        const pct = isBusy && typeof importProgress?.percent === "number"
          ? Math.max(0, Math.min(100, Math.round(importProgress.percent)))
          : null;
        const progressHtml = isBusy
          ? `<div class="book-source-progress" role="status" aria-live="polite">
              <div class="book-source-progress-row">
                <span class="book-source-progress-label">${e(importProgress?.label || "正在连接书源…")}</span>
                <span class="book-source-progress-pct">${pct !== null ? `${pct}%` : ""}</span>
              </div>
              <div class="book-source-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100"${pct !== null ? ` aria-valuenow="${pct}"` : ""}>
                <div class="book-source-progress-bar${pct === null ? " is-indeterminate" : ""}"${pct !== null ? ` style="width:${Math.max(3, pct)}%"` : ""}></div>
              </div>
            </div>`
          : "";
        return `<article class="book-source-card${item.recommended ? " is-recommended" : ""}${isBusy ? " is-importing" : ""}">
          <div class="book-source-card-top">
            <div class="book-source-card-main">
              <div class="book-source-badges">${badges}</div>
              <div class="book-source-title">${e(item.title)}</div>
              <div class="book-source-meta">${e(item.author || "未知作者")}${metaTail}</div>
            </div>
            <div class="book-source-card-act">${actionHtml}</div>
          </div>
          ${progressHtml}
        </article>`;
      })
      .join("");

    const cancelBtn = resultsEl.querySelector("[data-source-cancel]");
    if (cancelBtn) {
      scope.on(cancelBtn, "click", () => {
        abortImport();
      });
    }
    for (const btn of resultsEl.querySelectorAll("[data-open-existing]")) {
      scope.on(btn, "click", () => {
        const bid = Number(btn.dataset.openExisting);
        dialog?.close?.();
        ctx.navigate(`#/book/${bid}`);
      });
    }
    const startImportForItem = async (item) => {
      const key = `${item.source_id}:${item.edition_key}`;
      if (!item || busyKey) return;
      abortImport();
      importController = new AbortController();
      const signal = importController.signal;
      const importId = `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      busyKey = key;
      importProgress = { stage: "connecting", percent: 5, label: "正在获取电子书…" };
      renderResults();
      renderStatus("");

      let polling = true;
      const pollLoop = (async () => {
        while (polling && !signal.aborted && !scope.signal.aborted) {
          await new Promise((r) => setTimeout(r, 180));
          if (!polling || signal.aborted || scope.signal.aborted) break;
          try {
            const p = await api(`/sources/import-progress?import_id=${encodeURIComponent(importId)}`, { signal });
            if (!polling || signal.aborted || scope.signal.aborted) break;
            if (p && p.stage && p.stage !== "idle") {
              importProgress = p;
              updateProgressDom();
            }
          } catch {
            // Ignore transient polling failures; the POST response is authoritative.
          }
        }
      })();

      const normTitle = String(item.title || "").trim().toLowerCase();
      // Pass same-book alternate channels so backend auto-fails over silently in one tap
      // without ever making the user manually pick another source channel.
      const fallbacks = results
        .filter(
          (r) =>
            `${r.source_id}:${r.edition_key}` !== key &&
            !failedKeys.has(`${r.source_id}:${r.edition_key}`) &&
            String(r.title || "").trim().toLowerCase() === normTitle,
        )
        .slice(0, 6)
        .map((r) => ({
          source_id: r.source_id,
          edition_key: r.edition_key,
          title: r.title || "",
          author: r.author || "",
        }));

      try {
        const res = await api("/sources/import", {
          method: "POST",
          signal,
          body: {
            source_id: item.source_id,
            edition_key: item.edition_key,
            title: item.title,
            author: item.author,
            replace_book_id: replaceBookId || null,
            import_id: importId,
            fallbacks,
          },
        });
        polling = false;
        if (scope.signal.aborted || signal.aborted) return;
        failedKeys.delete(key);
        importProgress = { stage: "done", percent: 100, label: "导入完成" };
        updateProgressDom();
        // Mark the winning edition (and clicked card) as imported; if auto-failover
        // succeeded via a healthier channel, drop the dead original card cleanly.
        const winKey = `${res.source_id || item.source_id}:${res.edition_key || item.edition_key}`;
        if (res.failover_used && winKey !== key) {
          results = results.filter((r) => `${r.source_id}:${r.edition_key}` !== key);
          const winItem = results.find((r) => `${r.source_id}:${r.edition_key}` === winKey);
          if (winItem) {
            winItem.existing_book_id = res.book_id;
            winItem.format_label = res.format_label || winItem.format_label;
            winItem.quality_summary = res.quality?.quality_summary || "";
          }
        } else {
          item.existing_book_id = res.book_id;
          item.format_label = res.format_label || item.format_label;
          item.quality_summary = res.quality?.quality_summary || "";
        }
        lastImported = res;
        if (dialog) ctx.refresh();
        renderStatus("");
        renderImportedCard();
        toast(`《${res.title}》已导入书房（${res.quality?.chapter_count || 0} 章）`);
      } catch (err) {
        polling = false;
        if (scope.signal.aborted) return;
        if (err?.name === "AbortError" || signal.aborted) {
          renderStatus("已取消导入");
          toast("已取消导入");
        } else {
          failedKeys.add(key);
          for (const fb of fallbacks) {
            failedKeys.add(`${fb.source_id}:${fb.edition_key}`);
          }
          // Remove dead/unusable cards from view so users are never shown broken channels.
          const remaining = results.filter((r) => !failedKeys.has(`${r.source_id}:${r.edition_key}`));
          if (remaining.length) results = remaining;
          busyKey = "";
          importProgress = null;
          importController = null;
          const friendlyErr = friendlySourceError(
            err,
            "这本书当前所有可用书库暂时都无法下载，请稍后再试或导入本地文件",
          );
          const official = getOfficialRelay();
          if (official) {
            statusEl.innerHTML = `<span>${e(friendlyErr)}</span> <button type="button" class="primary book-plugin-quick-add" id="book-err-quick-relay">一键启用官方直连</button>`;
            const quickBtn = $("#book-err-quick-relay", statusEl);
            if (quickBtn) scope.on(quickBtn, "click", () => void enableOfficialRelay(quickBtn));
          } else {
            renderStatus(friendlyErr);
          }
          toast(friendlyErr, { error: true });
          void probeHealth();
        }
      } finally {
        polling = false;
        if (busyKey === key) {
          busyKey = "";
          importProgress = null;
          importController = null;
        }
        await pollLoop.catch(() => {});
        if (!scope.signal.aborted && !busyKey) {
          renderResults();
        }
      }
    };

    for (const btn of resultsEl.querySelectorAll("[data-source-import]")) {
      scope.on(btn, "click", () => {
        const key = btn.dataset.sourceImport;
        const item = results.find((r) => `${r.source_id}:${r.edition_key}` === key);
        if (item) void startImportForItem(item);
      });
    }
  };

  const runSearch = async () => {
    const q = input.value.trim();
    if (q.length < 2) {
      renderStatus("请输入至少 2 个字符的书名或作者");
      return;
    }
    abortInflight();
    if (picksEl) picksEl.hidden = true;
    controller = new AbortController();
    const signal = controller.signal;
    searchBtn.disabled = true;
    searchBtn.textContent = "搜索中…";
    renderStatus("正在搜索…");
    try {
      const data = await api(`/sources/search?q=${encodeURIComponent(q)}`, { signal });
      if (scope.signal.aborted || signal.aborted) return;
      results = data.results || [];
      sourcesMeta = data.sources || {};
      resolvedQuery = data.resolved_query || null;
      failedKeys = new Set();
      renderStatus("");
      renderResults();
    } catch (err) {
      if (err?.name === "AbortError" || scope.signal.aborted) return;
      renderStatus(friendlySourceError(err, "暂时无法连接书库，请稍后重试"));
    } finally {
      if (!scope.signal.aborted) {
        searchBtn.disabled = false;
        searchBtn.textContent = "搜书";
      }
    }
  };

  scope.on(searchBtn, "click", runSearch);
  if (picksEl) {
    for (const pick of picksEl.querySelectorAll("[data-pick]")) {
      scope.on(pick, "click", () => {
        input.value = pick.dataset.pick || "";
        void runSearch();
      });
    }
  }
  scope.on(input, "keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void runSearch();
    }
  });

  queueMicrotask(() => {
    void loadPlugins();
    void probeHealth();
  });
  if (initialQuery.trim().length >= 2) {
    queueMicrotask(() => void runSearch());
  }
}

/**
 * Edition quality summary + 1–5 star rating + "换一个版本" card on #/book/:id.
 */
export async function mountBookEditionQuality(slot, ctx, scope, book) {
  if (!slot || !book?.id) return;
  let info;
  try {
    info = await api(`/books/${book.id}/edition-quality`, { signal: scope.signal });
  } catch (err) {
    if (err?.name === "AbortError" || scope.signal.aborted) return;
    return;
  }
  if (scope.signal.aborted) return;
  slot.innerHTML = `<section class="card edition-quality-card" id="edition-quality-card">
    <div class="row between wrap">
      <div class="edition-quality-info">
        <div class="book-source-badges">
          <span class="book-source-badge">${e(info.format_label || "EPUB")}</span>
          <span class="book-source-badge is-source">本机体检 ${e(info.quality_score)}/100</span>
        </div>
        <p class="book-source-quality-line">${e(info.quality_summary || "")}</p>
      </div>
      <button type="button" class="text-button" id="edition-switch-btn">换一个版本 ↻</button>
    </div>
    ${renderStarsHtml(info.rating, book.id)}
  </section>`;

  wireStars(slot, scope, book.id);
  const switchBtn = $("#edition-switch-btn", slot);
  if (switchBtn) {
    scope.on(switchBtn, "click", () => {
      const q = [book.title, book.author].filter(Boolean).join(" ").trim();
      ctx.importText({ searchQuery: q, replaceBookId: book.id });
    });
  }
}
