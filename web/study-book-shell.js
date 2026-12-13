import { $, e, devToolsEnabled } from "./core.js";
import { createPageTurner, liftSpread, turnDirection } from "./study-page-turn.js";
import {
  ensureShellDefs,
  measureShellMetrics,
  renderBookShellSvgs,
} from "./study-book-geometry.js";

export const STUDY_TABS = [
  { id: "now", label: "此刻", href: "#/" },
  { id: "catalog", label: "书架", href: "#/library" },
  { id: "notes", label: "批注", href: "#/notes" },
  { id: "vocabulary", label: "词汇", href: "#/vocabulary" },
  { id: "records", label: "记录", href: "#/records" },
];

export const CHILDREN_TAB = {
  id: "children",
  label: "绘本",
  href: "#/children",
};

export function isTabDisabled(ctx, tabId) {
  if (tabId === "notes") {
    return (
      !ctx.enabled("notes") &&
      !ctx.enabled("collections") &&
      !ctx.enabled("bookmarks")
    );
  }
  if (tabId === "vocabulary") return !ctx.enabled("collections");
  if (tabId === "records") return !ctx.enabled("stats");
  return false;
}

function renderTabsHtml(ctx, activeTab) {
  const mainHtml = STUDY_TABS
    .map((tab) => {
      const active = tab.id === activeTab;
      const disabled = isTabDisabled(ctx, tab.id);
      return `<a class="study-tab${active ? " is-active" : ""}${disabled ? " is-disabled" : ""}" href="${tab.href}" data-study-tab="${tab.id}" aria-current="${active ? "page" : "false"}">${tab.label}</a>`;
    })
    .join("");
  const childActive = activeTab === "children";
  const childHtml = `<a class="study-tab study-tab-children${childActive ? " is-active" : ""}" href="${CHILDREN_TAB.href}" data-study-tab="children" aria-current="${childActive ? "page" : "false"}">${CHILDREN_TAB.label}</a>`;
  return `<nav class="study-tabs" aria-label="书房导航">${mainHtml}<span class="study-tab-gap" aria-hidden="true"></span>${childHtml}</nav>`;
}

/**
 * Mount the unified Book-within-a-Book open spread container into ctx.root.
 * When the previous spread was another study tab, its pages turn over onto
 * the new one. `shell.turn(direction, redraw)` turns pages within a view.
 */
export function mountStudyBook(
  ctx,
  {
    activeTab = "now",
    bookClass = "",
    leftHtml = "",
    rightHtml = "",
    ariaLabel = "书房",
  } = {},
) {
  const previousView = $(".study-stage", ctx.root)?.dataset.studyView;
  const direction = turnDirection(previousView, activeTab);
  const lifted = direction ? liftSpread($(".study-book", ctx.root)) : null;
  const cls = ["study-book", bookClass].filter(Boolean).join(" ");
  ctx.root.innerHTML = `<div class="study-stage" data-study-view="${e(activeTab)}">
    <div class="study-book-wrap">
      <svg class="study-shell-svg is-decks" aria-hidden="true" focusable="false"></svg>
      <svg class="study-shell-svg is-inactive" aria-hidden="true" focusable="false"></svg>
      <svg class="study-shell-svg is-active-page" aria-hidden="true" focusable="false"></svg>
      <div class="${cls}" role="region" aria-label="${e(ariaLabel)}">
        <div class="study-page study-page-left">${leftHtml}</div>
        <div class="study-spine" aria-hidden="true"></div>
        <div class="study-page study-page-right">${rightHtml}</div>
      </div>
      ${renderTabsHtml(ctx, activeTab)}
    </div>
  </div>`;
  const wrap = $(".study-book-wrap", ctx.root);
  ensureShellDefs();

  const svgLayers = {
    decksSvg: $(".study-shell-svg.is-decks", wrap),
    inactiveSvg: $(".study-shell-svg.is-inactive", wrap),
    activePageSvg: $(".study-shell-svg.is-active-page", wrap),
  };

  let lastMetricsKey = "";
  const syncShellSvg = () => {
    const metrics = measureShellMetrics(wrap);
    if (!metrics) {
      if (lastMetricsKey !== "collapsed") {
        lastMetricsKey = "collapsed";
        svgLayers.decksSvg.innerHTML = "";
        svgLayers.inactiveSvg.innerHTML = "";
        svgLayers.activePageSvg.innerHTML = "";
      }
      return;
    }
    const key = [
      metrics.width.toFixed(1),
      metrics.height.toFixed(1),
      metrics.leftX.toFixed(1),
      metrics.topY.toFixed(1),
      metrics.spineX.toFixed(1),
      metrics.rightX.toFixed(1),
      metrics.bottomY.toFixed(1),
      ...metrics.tabs.map((t) => `${t.id}:${t.y.toFixed(1)}:${t.h.toFixed(1)}:${t.protrude.toFixed(1)}:${t.active ? 1 : 0}${t.disabled ? "d" : ""}`),
    ].join("|");
    if (key === lastMetricsKey) return;
    lastMetricsKey = key;
    renderBookShellSvgs(svgLayers, metrics, activeTab);
  };

  syncShellSvg();

  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(syncShellSvg);
    observer.observe(wrap);
    const bookEl = $(".study-book", wrap);
    if (bookEl) observer.observe(bookEl);
    ctx.scope?.cleanup(() => observer.disconnect());
  }

  for (const tabEl of wrap.querySelectorAll(".study-tab:not(.is-active)")) {
    const tabId = tabEl.dataset.studyTab;
    const setHovered = (on) => {
      const group = svgLayers.inactiveSvg.querySelector(`[data-shell-tab="${tabId}"]`);
      group?.classList.toggle("is-hovered", on);
    };
    tabEl.addEventListener("mouseenter", () => setHovered(true));
    tabEl.addEventListener("mouseleave", () => setHovered(false));
  }

  const shell = {
    stage: $(".study-stage", ctx.root),
    book: $(".study-book", ctx.root),
    left: $(".study-page-left", ctx.root),
    right: $(".study-page-right", ctx.root),
    tabs: $(".study-tabs", ctx.root),
    syncShellSvg,
  };
  const turner = createPageTurner(shell, ctx.scope, lifted && { lifted, direction });
  shell.turn = turner.turn;
  return shell;
}

/**
 * Mount the Settings double-page spread (narrow 28% left index + 72% right form pane).
 * Regular users directly see "插件与功能 (#/labs)" and "AI 与语音 (#/ai)" here.
 */
export function mountSettingsBook(ctx, activeKey = "profile") {
  const navItems = [
    { key: "profile", label: "阅读偏好", href: "#/profile" },
    { key: "ai", label: "AI 与语音", href: "#/ai" },
    { key: "labs", label: "插件与功能", href: "#/labs" },
  ];
  if (ctx.enabled("pdf")) {
    navItems.push({ key: "pdf-recycle", label: "回收站", href: "#/pdf-recycle" });
  }
  const devOn = devToolsEnabled();
  const leftNav = `
    <div class="study-settings-index">
      <div class="study-page-kicker">书房设置</div>
      <nav class="study-settings-nav" aria-label="设置分组">
        ${navItems
          .map(
            (item) =>
              `<a class="study-settings-link${item.key === activeKey ? " is-active" : ""}" href="${item.href}" data-settings-nav="${item.key}" aria-current="${item.key === activeKey ? "page" : "false"}">${item.label}</a>`,
          )
          .join("")}
        <a class="study-settings-link${activeKey === "evidence" ? " is-active" : ""}" href="#/evidence" data-settings-nav="evidence" data-dev-only ${devOn ? "" : "hidden"} aria-current="${activeKey === "evidence" ? "page" : "false"}">本机阅读证据</a>
      </nav>
    </div>`;

  const shell = mountStudyBook(ctx, {
    activeTab: "settings",
    bookClass: "study-book-settings",
    leftHtml: leftNav,
    rightHtml: '<div class="study-settings-body"></div>',
    ariaLabel: "书房设置",
  });
  return {
    ...shell,
    body: $(".study-settings-body", shell.right),
  };
}

/**
 * Quiet spread for a tab while the library holds no books yet: the left page
 * says what will gather here, the right page offers the first import.
 */
export function renderEmptyShelfSpread(ctx, scope, { activeTab, kicker, detail }) {
  const shell = mountStudyBook(ctx, {
    activeTab,
    bookClass: "study-book-empty",
    leftHtml: `
      <div class="study-page-kicker">${e(kicker)}</div>
      <p class="study-empty-detail">${e(detail)}</p>`,
    rightHtml: `
      <div class="study-empty-right">
        <p class="study-empty-invite">这本书房还空着。</p>
        <button type="button" class="study-plate-button" data-study-import>＋ 放进第一本书</button>
      </div>`,
    ariaLabel: kicker,
  });
  scope.on($("[data-study-import]", shell.right), "click", () => ctx.importText());
}

/**
 * Render a quiet paper-page notice when a tab's backing plugin(s) are disabled.
 */
export function renderPluginDisabledSpread(
  ctx,
  {
    activeTab,
    kicker,
    heading = "这个功能已关闭",
    detail,
    rightNote = "在书房设置的「插件与功能」里随时重新开启，原有数据会完整保留。",
  },
) {
  mountStudyBook(ctx, {
    activeTab,
    bookClass: "study-book-disabled",
    leftHtml: `
      <div class="study-disabled-panel">
        <div class="study-page-kicker">${e(kicker)}</div>
        <h2>${e(heading)}</h2>
        <p class="study-muted">${e(detail)}</p>
        <div class="study-disabled-actions">
          <a class="button primary" href="#/labs">前往设置开启</a>
        </div>
      </div>`,
    rightHtml: `
      <div class="study-colophon-empty">
        <p>${e(rightNote)}</p>
      </div>`,
    ariaLabel: kicker,
  });
}

/**
 * Lightweight, reduced-motion-aware transition when entering a book from the study spread.
 */
export function navigateToReading(ctx, docId, jumpAnchor = null, scope = null) {
  if (scope?.signal.aborted) return;
  const go = () => {
    if (jumpAnchor) ctx.jump(docId, jumpAnchor);
    else ctx.navigate(`#/read/${docId}`);
  };
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  const book = $(".study-book", ctx.root);
  if (reduced || !book) {
    go();
    return;
  }
  if (book.classList.contains("is-opening-reader")) return;
  book.classList.add("is-opening-reader");
  const timer = setTimeout(go, 120);
  scope?.cleanup(() => clearTimeout(timer));
}
