import { e, api } from "./core.js";

/**
 * Reusable Project Gutenberg official offline catalog search & explicit-confirm EPUB import widget.
 */
export function mountGutenbergCatalog(
  container,
  scope,
  {
    initialQuery = "",
    initialAuthor = "",
    initialLanguage = "",
    bindBookId = null,
    autoSearchWhenSynced = false,
    onImported = () => {},
  } = {},
) {
  let status = { synced: false, updated_at: null, book_count: 0 };
  let activeController = null;
  let busyAction = "";
  let downloadingId = null;
  let lastResult = null;
  let errorText = "";
  let liveProgress = null;

  const abortActive = () => {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };
  scope.cleanup(abortActive);

  container.innerHTML = `<div class="gutenberg-catalog">
    <div class="row between wrap gutenberg-head">
      <div>
        <div class="eyebrow">Project Gutenberg 官方公版目录</div>
        <p class="meta gutenberg-status-line" role="status" aria-live="polite">正在检查本机离线目录…</p>
      </div>
      <div class="row wrap gutenberg-sync-actions">
        <button type="button" class="gutenberg-sync-btn">同步官方离线目录</button>
        <button type="button" class="gutenberg-cancel-btn" hidden>取消</button>
      </div>
    </div>
    <div class="row wrap gutenberg-search-row">
      <input type="search" class="gutenberg-query" placeholder="输入英文书名、作者或 Gutenberg 编号…" aria-label="检索 Project Gutenberg 公版目录" value="${e(initialQuery)}">
      <button type="button" class="gutenberg-search-btn">检索公版目录</button>
    </div>
    <p class="meta gutenberg-feedback" role="status" aria-live="polite"></p>
    <div class="gutenberg-results"></div>
  </div>`;

  const statusLine = container.querySelector(".gutenberg-status-line");
  const syncBtn = container.querySelector(".gutenberg-sync-btn");
  const cancelBtn = container.querySelector(".gutenberg-cancel-btn");
  const queryInput = container.querySelector(".gutenberg-query");
  const searchBtn = container.querySelector(".gutenberg-search-btn");
  const feedbackEl = container.querySelector(".gutenberg-feedback");
  const resultsEl = container.querySelector(".gutenberg-results");

  const formatUpdated = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("zh-CN");
  };

  const formatBytes = (n) => {
    const value = Number(n) || 0;
    if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
    if (value >= 1024) return `${Math.round(value / 1024)} KB`;
    return `${value} B`;
  };

  const progressLabel = () => {
    if (!liveProgress?.value) return "";
    const { stage, bytes_done, bytes_total } = liveProgress.value;
    if (stage === "connecting") return "正在连接官方站点…";
    if (stage === "importing") return "下载完成，正在导入书房…";
    if (stage === "downloading") {
      if (bytes_total) {
        const percent = Math.max(0, Math.min(100, Math.round((bytes_done / bytes_total) * 100)));
        return `已下载 ${formatBytes(bytes_done)} / ${formatBytes(bytes_total)}（${percent}%）`;
      }
      return bytes_done > 0 ? `已下载 ${formatBytes(bytes_done)}…` : "正在下载…";
    }
    return "";
  };

  const pollProgress = async (kind, ident) => {
    const key = `${kind}:${ident}`;
    while (!scope.signal.aborted) {
      if (!activeController || liveProgress?.key !== key) return;
      try {
        const entry = await api(`/public-domain/progress?kind=${kind}&ident=${encodeURIComponent(String(ident))}`, {
          signal: scope.signal,
        });
        if (scope.signal.aborted || !activeController || liveProgress?.key !== key) return;
        liveProgress.value = entry;
        render();
      } catch (err) {
        if (err.name === "AbortError") return;
      }
      await new Promise((r) => setTimeout(r, 450));
    }
  };

  const startProgress = (kind, ident) => {
    liveProgress = { key: `${kind}:${ident}`, value: null };
    void pollProgress(kind, ident);
  };

  const stopProgress = () => {
    liveProgress = null;
  };

  const render = () => {
    if (scope.signal.aborted) return;
    const busy = Boolean(busyAction);
    const progress = progressLabel();
    if (status.synced) {
      const updated = formatUpdated(status.updated_at);
      statusLine.textContent = `本机离线目录已就绪：共 ${status.book_count.toLocaleString()} 本公版文本书${updated ? `（更新于 ${updated}）` : ""}，检索全程不联网。`;
      syncBtn.textContent = busyAction === "sync" ? progress || "正在同步目录…" : "更新离线目录";
    } else {
      statusLine.textContent = "尚未同步官方离线目录（pg_catalog.csv.gz，约 5.6 MB，仅存本机，同步后离线检索）。";
      syncBtn.textContent = busyAction === "sync" ? progress || "正在同步目录…" : "同步官方离线目录";
    }
    if (busyAction === "sync" && progress) {
      statusLine.textContent = `正在同步官方离线目录：${progress}`;
    }
    syncBtn.disabled = busy;
    cancelBtn.hidden = !busy;
    queryInput.disabled = busy;
    searchBtn.disabled = busy || !status.synced;
    feedbackEl.textContent = errorText;
    feedbackEl.classList.toggle("gutenberg-error", Boolean(errorText));

    if (!lastResult) {
      resultsEl.innerHTML = "";
      return;
    }
    if (!lastResult.synced) {
      resultsEl.innerHTML = '<p class="meta">请先点击「同步官方离线目录」，再检索候选公版书目。</p>';
      return;
    }
    const items = Array.isArray(lastResult.items) ? lastResult.items : [];
    const seLink = lastResult.standard_ebooks_url
      ? `<a class="gutenberg-ext-link" href="${e(lastResult.standard_ebooks_url)}" target="_blank" rel="noopener noreferrer">前往 Standard Ebooks 手动检索 ↗</a>`
      : "";

    if (!items.length) {
      resultsEl.innerHTML = `<div class="gutenberg-empty">
        <strong>${e(lastResult.empty_message || "公版库未找到")}</strong>
        <p class="meta">当前官方离线目录中未找到匹配候选；可调整关键词重试，或在浏览器中手动查阅其他公版源。${seLink ? ` ${seLink}` : ""}</p>
      </div>`;
      return;
    }

    const actionLabel = bindBookId ? "下载并关联导入" : "导入这本书";
    resultsEl.innerHTML = `<div class="gutenberg-list">${items
      .map((item) => {
        const isThisDownloading = busyAction === "import" && downloadingId === item.gutenberg_id;
        const metaParts = [
          item.authors || "作者未详",
          item.language ? item.language.toUpperCase() : "",
          item.issued ? `收录 ${item.issued}` : "",
        ].filter(Boolean);
        return `<article class="gutenberg-candidate" data-gutenberg-id="${item.gutenberg_id}">
          <div class="row between wrap gutenberg-candidate-head">
            <div>
              <div class="gutenberg-candidate-title">${e(item.title)}</div>
              <div class="meta">${e(metaParts.join(" · "))}</div>
            </div>
            <button type="button" class="button primary gutenberg-import-btn" data-gutenberg-id="${item.gutenberg_id}" ${busy ? "disabled" : ""}>${
              isThisDownloading ? progress || "正在下载 EPUB…" : actionLabel
            }</button>
          </div>
          <div class="meta gutenberg-candidate-edition">
            <span>${e(item.edition_label)}</span>
            · <a class="gutenberg-ext-link" href="${e(item.ebook_url)}" target="_blank" rel="noopener noreferrer">官方版本页 ↗</a>
          </div>
          <p class="meta gutenberg-license-note">${e(item.license_notice)}</p>
        </article>`;
      })
      .join("")}</div>
      ${seLink ? `<p class="meta gutenberg-se-hint">需要其他精排公版版本？${seLink}</p>` : ""}`;
  };

  const runSearch = async ({ useInitialAuthor = false } = {}) => {
    if (!status.synced || busyAction) return;
    const q = queryInput.value.trim();
    if (!q) {
      lastResult = null;
      errorText = "";
      render();
      return;
    }
    errorText = "";
    const params = new URLSearchParams({ q, limit: "10" });
    if (useInitialAuthor && initialAuthor) params.set("author", initialAuthor);
    if (initialLanguage) params.set("language", initialLanguage);
    try {
      const res = await api(`/public-domain/gutenberg/search?${params.toString()}`, {
        signal: scope.signal,
      });
      if (scope.signal.aborted) return;
      status = {
        synced: Boolean(res.synced),
        updated_at: res.updated_at || null,
        book_count: Number(res.book_count || 0),
      };
      lastResult = res;
    } catch (err) {
      if (err.name !== "AbortError") errorText = err.message;
    }
    render();
  };

  scope.on(cancelBtn, "click", () => {
    abortActive();
    busyAction = "";
    downloadingId = null;
    stopProgress();
    errorText = "已取消操作";
    render();
  });

  scope.on(syncBtn, "click", async () => {
    if (busyAction) return;
    abortActive();
    activeController = new AbortController();
    busyAction = "sync";
    errorText = "";
    startProgress("sync", "");
    render();
    try {
      const res = await api("/public-domain/gutenberg/sync", {
        method: "POST",
        signal: activeController.signal,
      });
      if (scope.signal.aborted) return;
      status = {
        synced: Boolean(res.synced),
        updated_at: res.updated_at || null,
        book_count: Number(res.book_count || 0),
      };
      stopProgress();
      busyAction = "";
      activeController = null;
      render();
      if (queryInput.value.trim()) {
        await runSearch({ useInitialAuthor: Boolean(initialQuery && queryInput.value.trim() === initialQuery.trim()) });
      }
    } catch (err) {
      if (!scope.signal.aborted) {
        errorText = err.name === "AbortError" ? "目录同步已取消" : err.message;
        busyAction = "";
        activeController = null;
        render();
      }
    }
  });

  scope.on(searchBtn, "click", () => {
    void runSearch({ useInitialAuthor: false });
  });

  scope.on(queryInput, "keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void runSearch({ useInitialAuthor: false });
    }
  });

  scope.on(resultsEl, "click", async (ev) => {
    const btn = ev.target.closest(".gutenberg-import-btn");
    if (!btn || busyAction) return;
    const gid = Number(btn.dataset.gutenbergId);
    if (!Number.isInteger(gid) || gid <= 0) return;
    abortActive();
    activeController = new AbortController();
    busyAction = "import";
    downloadingId = gid;
    errorText = "";
    startProgress("import", gid);
    render();
    try {
      const payload = { gutenberg_id: gid };
      if (bindBookId) payload.bind_book_id = Number(bindBookId);
      const res = await api("/public-domain/gutenberg/import", {
        method: "POST",
        body: payload,
        signal: activeController.signal,
      });
      if (scope.signal.aborted) return;
      stopProgress();
      busyAction = "";
      downloadingId = null;
      activeController = null;
      render();
      onImported(res);
    } catch (err) {
      if (!scope.signal.aborted) {
        errorText = err.name === "AbortError" ? "公版 EPUB 下载已取消" : err.message;
        stopProgress();
        busyAction = "";
        downloadingId = null;
        activeController = null;
        render();
      }
    }
  });

  const loadStatus = async () => {
    try {
      const res = await api("/public-domain/gutenberg/status", { signal: scope.signal });
      if (scope.signal.aborted) return;
      status = {
        synced: Boolean(res.synced),
        updated_at: res.updated_at || null,
        book_count: Number(res.book_count || 0),
      };
      render();
      if (status.synced && autoSearchWhenSynced && queryInput.value.trim()) {
        await runSearch({ useInitialAuthor: true });
      }
    } catch (err) {
      if (!scope.signal.aborted && err.name !== "AbortError") {
        errorText = err.message;
        render();
      }
    }
  };

  void loadStatus();
  return { loadStatus, runSearch };
}
