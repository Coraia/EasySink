import { $, $$, e, devToolsEnabled } from "./core.js";

export const STUDY_TABS = [
  { id: "now", label: "此刻", href: "#/" },
  { id: "catalog", label: "目录", href: "#/library" },
  { id: "notes", label: "批注", href: "#/notes" },
  { id: "vocabulary", label: "词汇", href: "#/vocabulary" },
  { id: "records", label: "书目", href: "#/records" },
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

function renderTabsHtml(ctx, { activeTab = "now", emptyMode = false } = {}) {
  const tabs = emptyMode ? [STUDY_TABS[0]] : STUDY_TABS;
  const mainHtml = tabs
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
 * Returns handles to leftPage, rightPage, bookEl, and stageEl.
 */
export function mountStudyBook(
  ctx,
  {
    activeTab = "now",
    bookClass = "",
    emptyMode = false,
    leftHtml = "",
    rightHtml = "",
    ariaLabel = "书房",
  } = {},
) {
  const cls = ["study-book", bookClass].filter(Boolean).join(" ");
  ctx.root.innerHTML = `<div class="study-stage" data-study-view="${e(activeTab)}">
    <div class="study-book-wrap">
      <div class="${cls}" role="region" aria-label="${e(ariaLabel)}">
        <div class="study-page study-page-left">${leftHtml}</div>
        <div class="study-spine" aria-hidden="true"></div>
        <div class="study-page study-page-right">${rightHtml}</div>
      </div>
      ${renderTabsHtml(ctx, { activeTab, emptyMode })}
    </div>
  </div>`;
  return {
    stage: $(".study-stage", ctx.root),
    book: $(".study-book", ctx.root),
    left: $(".study-page-left", ctx.root),
    right: $(".study-page-right", ctx.root),
    tabs: $(".study-tabs", ctx.root),
  };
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
