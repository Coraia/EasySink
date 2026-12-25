import { $, e, api, local, busy, openDialog, errorBox } from "./core.js";
import { fetchStatsSummary } from "./study-api.js";

const asset = "/static/assets/picturebook-lookdev-v2/";

export function openChildrenPlan(ctx) {
  openDialog(
    "家长确认与少儿阅读计划",
    `<div class="children-plan">
      <div class="children-parent-exit">
        <p>为避免孩子误触离开绘本空间，请长按 1 秒返回书房（键盘用户可直接按 Enter 确认）。</p>
        <button type="button" class="primary cs-hold-btn" id="cs-parent-return">长按 1 秒返回书房</button>
        <div class="cs-hold-status" id="cs-hold-status" role="status"></div>
      </div>
      <div class="children-plan-status">
        <strong>少儿阅读 · 当前开放体验</strong>
        <p>普通书房和绘本空间分别整理。孩子的故事与续读位置，留在绘本空间里。现有故事的完整章节、插画、词注和发音均可使用。</p>
      </div>
      <h3>少儿阅读计划</h3>
      <p>我们计划将少儿阅读作为单独解锁的增值功能。价格和购买方式确定后，会在这里提供入口。</p>
      <p class="muted">购买功能尚未开放；当前无需购买即可继续阅读。</p>
      <button type="button" id="children-plan-close">继续留在绘本空间</button>
    </div>`,
    (dialog) => {
      const closeBtn = $("#children-plan-close", dialog);
      const holdBtn = $("#cs-parent-return", dialog);
      const status = $("#cs-hold-status", dialog);
      let timer = null;

      const finishReturn = () => {
        clearTimeout(timer);
        timer = null;
        dialog.close();
        if (ctx?.navigate) ctx.navigate("#/");
        else location.hash = "#/";
      };

      const cancelHold = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
          holdBtn.classList.remove("is-holding");
          status.textContent = "按住满 1 秒即可返回书房";
        }
      };

      holdBtn.addEventListener("pointerdown", () => {
        clearTimeout(timer);
        holdBtn.classList.add("is-holding");
        status.textContent = "继续按住…";
        timer = setTimeout(finishReturn, 1000);
      });
      holdBtn.addEventListener("pointerup", cancelHold);
      holdBtn.addEventListener("pointerleave", cancelHold);
      holdBtn.addEventListener("pointercancel", cancelHold);
      holdBtn.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          finishReturn();
        }
      });

      closeBtn.onclick = () => {
        clearTimeout(timer);
        dialog.close();
      };
      dialog.addEventListener("close", () => clearTimeout(timer), { once: true });
    },
  );
}

export function installReadingSpaces(ctx) {
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = new URL("./reading-spaces.css", import.meta.url).href;
  document.head.append(css);
  for (const route of ["living-book", "fox-story"]) {
    ctx.route(route, async (scope, id) => {
      const { mountFoxReading } = await import("./picturebook-fox-reading.js");
      if (!scope.signal.aborted) await mountFoxReading(ctx, scope, id);
    });
  }
  ctx.route("children", (scope) => mountChildrenShelf(ctx, scope));
}

async function mountChildrenShelf(ctx, scope) {
  const statsEnabled = ctx.enabled("stats");
  let catalog;
  let statsResult;
  try {
    [catalog, statsResult] = await Promise.all([
      api("/picturebook/shelf", { signal: scope.signal }),
      statsEnabled
        ? fetchStatsSummary({ days: 1, space: "children", signal: scope.signal })
            .then((res) => ({ ok: true, res }))
            .catch((err) => {
              if (err?.name === "AbortError") throw err;
              return { ok: false, err };
            })
        : Promise.resolve({ ok: true, res: { available: false, data: null } }),
    ]);
  } catch (err) {
    if (err?.name === "AbortError" || scope.signal.aborted) return;
    document.body.classList.add("children-space");
    scope.cleanup(() => document.body.classList.remove("children-space"));
    ctx.setView(
      `<section class="children-shelf" data-children-shelf-error>
        <header class="cs-head">
          <a class="cs-back-link" href="#/">← 回到书房</a>
        </header>
        <div class="card" style="max-width:520px;margin:24px auto;">
          ${errorBox(err)}
          <p class="muted" style="margin-top:10px;">若在 Android 端遇到绘本资源缺失，请更新到最新安装包以恢复本地绘本画册。</p>
        </div>
      </section>`,
    );
    return;
  }
  if (scope.signal.aborted) return;

  document.body.classList.add("children-space");
  local.set("children-last-used-at", Date.now());
  scope.cleanup(() => document.body.classList.remove("children-space"));

  const entries = (catalog.books || []).map((book) => {
    const remembered = local.get(`children-book-chapter:${book.book_id}`);
    const chapter =
      (book.chapters || []).find((c) => c.doc_id === remembered) ||
      book.chapters?.[0];
    return { ...book, chapter };
  });
  const book = entries[0];

  // Today's reading badge:
  // - stats disabled OR old backend 404 => hidden (never fake 0 minutes)
  // - upgraded backend 200 => show real minutes (or "开始今天的绘本时光" when 0)
  // - 5xx / network error => show explicit error notice
  let badgeHtml = "";
  let statsErrorHtml = "";
  if (statsEnabled) {
    if (!statsResult.ok) {
      statsErrorHtml = `<div class="cs-stats-error" data-children-stats-error>${errorBox(statsResult.err)}</div>`;
    } else if (statsResult.res.available) {
      const secs = Number(statsResult.res.data?.today_seconds || 0);
      const mins = secs > 0 ? Math.max(1, Math.round(secs / 60)) : 0;
      const text =
        mins > 0
          ? `今天一起读了 <strong>${mins}</strong> 分钟`
          : "开始今天的绘本时光";
      badgeHtml = `<div class="cs-today-badge" data-children-today-badge>
        <svg class="cs-badge-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H11v17H4.5A2.5 2.5 0 0 0 2 22V5.5zM22 5.5A2.5 2.5 0 0 0 19.5 3H13v17h6.5a2.5 2.5 0 0 1 2.5 2V5.5z" />
        </svg>
        <span>${text}</span>
      </div>`;
    }
  }

  ctx.root.innerHTML = `
    <main class="children-shelf" data-children-space="true">
      <header class="cs-header">
        <a class="cs-brand" href="#/children">
          <img class="easysink-brand-icon" src="/static/assets/brand/easysink-icon.svg" width="32" height="32" alt="">
          <span>EasySink</span>
        </a>
        <div class="cs-header-right">
          ${badgeHtml}
          <button type="button" class="cs-parent" id="cs-parent" aria-label="家长确认">
            <svg class="cs-lock-icon" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="5" y="11" width="14" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 8 0v4" />
            </svg>
            <span>家长</span>
          </button>
        </div>
      </header>
      ${statsErrorHtml}
      ${
        book
          ? `<section class="cs-spread" aria-label="当前绘本预览" data-children-open="${e(book.catalog_id)}" role="button" tabindex="0">
              <div class="cs-spread-left">
                <div class="cs-art" aria-hidden="true">
                  <img class="cs-meadow" src="${asset}meadow.webp" alt="">
                  <img class="cs-prince" src="${asset}prince.webp" alt="">
                  <img class="cs-fox" src="${asset}fox.webp" alt="">
                </div>
              </div>
              <div class="cs-spread-spine" aria-hidden="true"></div>
              <div class="cs-spread-right">
                <div class="cs-story-excerpt">
                  <p>The little fox found a <mark class="cs-word-rose">rose</mark> in the field.</p>
                  <p>“What a beautiful rose!” he said.</p>
                  <p>They became <mark class="cs-word-friends">friends</mark> and talked every day.</p>
                </div>
                <div class="cs-spread-foot">
                  <span class="cs-spread-book-title">${e(book.title)}${book.chapter ? ` · ${e(book.chapter.title)}` : ""}</span>
                  <button type="button" class="primary" data-children-open="${e(book.catalog_id)}">${book.chapter ? "继续读故事 →" : "翻开这本绘本 →"}</button>
                </div>
              </div>
            </section>`
          : ""
      }
      <section class="cs-shelf-section" aria-label="我们的绘本">
        <h2 class="cs-shelf-heading">我们的绘本</h2>
        <div class="cs-books-row">
          ${entries
            .map(
              (b) => `
              <button type="button" class="cs-book-tile" data-children-open="${e(b.catalog_id)}">
                <div class="cs-book-cover" aria-hidden="true">
                  <span class="cs-book-cover-title">${e(b.english_title || b.title)}</span>
                  <img src="${asset}fox.webp" alt="">
                </div>
                <span class="cs-book-name">${e(b.title)}</span>
              </button>`,
            )
            .join("")}
          <div class="cs-empty-slot" aria-label="新绘本在路上">
            <span class="cs-wooden-plaque">新绘本在路上</span>
          </div>
        </div>
      </section>
    </main>`;

  scope.on($("#cs-parent", ctx.root), "click", () => openChildrenPlan(ctx));
  const openStory = (trigger) => {
    const selected = entries.find(
      (b) => b.catalog_id === trigger.dataset.childrenOpen,
    );
    if (!selected) return;
    // The whole spread is clickable, but busy() rewrites textContent: only the
    // inner action button may enter the busy state or the artwork is wiped.
    const button = trigger.matches("button")
      ? trigger
      : trigger.querySelector("button[data-children-open]");
    const open = async () => {
      let docId = selected.chapter?.doc_id;
      if (!docId) {
        const installed = await api("/picturebook/little-prince/install", {
          method: "POST",
          signal: scope.signal,
        });
        docId = installed.doc_id;
      }
      if (!scope.signal.aborted) ctx.navigate(`#/living-book/${docId}`);
    };
    (button ? busy(button, open, "正在打开故事…") : open()).catch((err) => {
      if (err?.name !== "AbortError") console.error("Open picturebook failed", err);
    });
  };

  scope.on(ctx.root, "click", (event) => {
    const button = event.target.closest("[data-children-open]");
    if (!button) return;
    openStory(button);
  });
  scope.on(ctx.root, "keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const spread = event.target.closest(".cs-spread[data-children-open]");
    if (!spread || event.target.closest("button")) return;
    event.preventDefault();
    openStory(spread);
  });
}
