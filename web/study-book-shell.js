import { $, e, devToolsEnabled, studyTabTurnEnabled } from "./core.js";
import { createPageTurner, liftSpread, turnDirection } from "./study-page-turn.js";
import {
  ensureShellDefs,
  measureShellMetrics,
  renderBookShellSvgs,
} from "./study-book-geometry.js";

export const STUDY_TABS = [
  {
    id: "now",
    label: "此刻",
    href: "#/",
    icon: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>',
  },
  {
    id: "catalog",
    label: "书架",
    href: "#/library",
    icon: '<path d="M4 21V5a2 2 0 0 1 2-2h12v18"/><path d="M4 21h16"/><path d="M9 3v18M14 3v18"/>',
  },
  {
    id: "notes",
    label: "批注",
    phoneLabel: "笔记",
    href: "#/notes",
    icon: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  },
  {
    id: "vocabulary",
    label: "词汇",
    href: "#/vocabulary",
    icon: '<path d="M4 19V6a2 2 0 0 1 2-2h14v15H6a2 2 0 0 0-2 2Z"/><path d="M9 8h7M9 12h5"/>',
  },
  {
    id: "records",
    label: "记录",
    href: "#/records",
    icon: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  },
];

export const CHILDREN_TAB = {
  id: "children",
  label: "绘本",
  href: "#/children",
  icon: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5s1.2 1.5 3.5 1.5 3.5-1.5 3.5-1.5"/><path d="M9 9.5h.01M15 9.5h.01"/>',
};

export const ME_TAB = {
  id: "me",
  label: "我的",
  href: "#/profile",
  icon: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
};

const compactViewport = () =>
  window.matchMedia?.("(max-width: 959px)")?.matches ?? false;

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
  const tabInner = (tab) => {
    const icon = tab.icon
      ? `<svg class="study-tab-icon" viewBox="0 0 24 24" aria-hidden="true">${tab.icon}</svg>`
      : "";
    const phoneLabel = tab.phoneLabel && tab.phoneLabel !== tab.label
      ? `<span class="study-tab-label is-phone">${tab.phoneLabel}</span>`
      : "";
    return `${icon}<span class="study-tab-label">${tab.label}</span>${phoneLabel}`;
  };
  if (compactViewport()) {
    const phoneOrder = [
      STUDY_TABS[0], // now (此刻)
      STUDY_TABS[1], // catalog (书架)
      STUDY_TABS[3], // vocabulary (词汇)
      STUDY_TABS[2], // notes (笔记)
      ME_TAB,        // me (我的)
    ];
    const phoneHtml = phoneOrder
      .map((tab) => {
        const active =
          tab.id === "me"
            ? activeTab === "me" || activeTab === "settings" || activeTab === "records"
            : tab.id === activeTab;
        const disabled = tab.id !== "me" && isTabDisabled(ctx, tab.id);
        const cls = [
          "study-tab",
          tab.id === "me" ? "study-tab-me" : "",
          active ? "is-active" : "",
          disabled ? "is-disabled" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return `<a class="${cls}" href="${tab.href}" data-study-tab="${tab.id}" aria-current="${active ? "page" : "false"}">${tabInner(tab)}</a>`;
      })
      .join("");
    return `<nav class="study-tabs" aria-label="书房导航">${phoneHtml}</nav>`;
  }
  const mainHtml = STUDY_TABS
    .map((tab) => {
      const active = tab.id === activeTab;
      const disabled = isTabDisabled(ctx, tab.id);
      return `<a class="study-tab${active ? " is-active" : ""}${disabled ? " is-disabled" : ""}" href="${tab.href}" data-study-tab="${tab.id}" aria-current="${active ? "page" : "false"}">${tabInner(tab)}</a>`;
    })
    .join("");
  const childActive = activeTab === "children";
  const childHtml = `<a class="study-tab study-tab-children${childActive ? " is-active" : ""}" href="${CHILDREN_TAB.href}" data-study-tab="children" aria-current="${childActive ? "page" : "false"}">${tabInner(CHILDREN_TAB)}</a>`;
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
    stageClass = "",
    bookClass = "",
    leftHtml = "",
    rightHtml = "",
    ariaLabel = "书房",
  } = {},
) {
  const previousView = $(".study-stage", ctx.root)?.dataset.studyView;
  const compact = compactViewport();
  const direction = studyTabTurnEnabled()
    ? turnDirection(previousView, activeTab, { compact })
    : 0;
  const lifted = direction ? liftSpread($(".study-book", ctx.root)) : null;
  const stageCls = ["study-stage", stageClass].filter(Boolean).join(" ");
  const cls = ["study-book", bookClass].filter(Boolean).join(" ");
  ctx.root.innerHTML = `<div class="${stageCls}" data-study-view="${e(activeTab)}">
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

  // Same-view mounts (first entry, re-render) settle with a short paper fade
  // so the page still feels physical.
  if (!direction && previousView && previousView !== activeTab) {
    const settle = [
      { opacity: 0, transform: "translateY(6px)" },
      { opacity: 1, transform: "none" },
    ];
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!reduced && compact) {
      const anim = $(".study-book", ctx.root)?.animate(settle, { duration: 220, easing: "ease-out" });
      ctx.scope?.cleanup(() => anim?.cancel());
    }
  }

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
  const phone = compactViewport();
  const navItems = [
    { key: "profile", label: "阅读偏好", href: "#/profile" },
    { key: "ai", label: "AI 与语音", href: "#/ai" },
    { key: "labs", label: phone ? "插件" : "插件与功能", href: "#/labs" },
  ];
  if (ctx.enabled("pdf")) {
    navItems.push({ key: "pdf-recycle", label: phone ? "已删 PDF" : "回收站", href: "#/pdf-recycle" });
  }
  const devOn = devToolsEnabled();
  const leftNav = `
    <div class="study-settings-index">
      <div class="study-page-kicker">${compactViewport() ? "我的" : "书房设置"}</div>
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
  const body = $(".study-settings-body", shell.right);
  const topSearch = $("#shelf-search");
  if (topSearch && body && ctx.scope) {
    let obs = null;
    const applySettingsFilter = () => {
      obs?.disconnect();
      try {
        const q = topSearch.value.trim().toLowerCase();
        body.querySelectorAll("[data-search-hidden]").forEach((el) => {
          el.removeAttribute("data-search-hidden");
        });
        body.querySelector(".settings-search-empty")?.remove();
        if (!q) return;

        const searchText = (el) => {
          if (!el) return "";
          const parts = [el.textContent || ""];
          el.querySelectorAll('input:not([type="password"]), textarea').forEach((inp) => {
            if (inp.value) parts.push(inp.value);
            if (inp.placeholder) parts.push(inp.placeholder);
          });
          el.querySelectorAll("select").forEach((sel) => {
            for (const opt of sel.selectedOptions || []) parts.push(opt.textContent || "");
          });
          return parts.join(" ").toLowerCase();
        };
        const matches = (el) => searchText(el).includes(q);
        let visibleCards = 0;
        const cards = [...body.querySelectorAll(".card")];
        for (const card of cards) {
          if (card.classList.contains("my-hub-card")) {
            const items = [
              ...card.querySelectorAll(".my-theme-row, .my-quick-tile, .my-children-row"),
            ];
            let cardHits = 0;
            for (const item of items) {
              const hit = matches(item);
              if (!hit) item.setAttribute("data-search-hidden", "true");
              else cardHits += 1;
            }
            const grid = card.querySelector(".my-quick-grid");
            if (grid) {
              const anyTile = [...grid.querySelectorAll(".my-quick-tile")].some(
                (t) => t.getAttribute("data-search-hidden") !== "true",
              );
              if (!anyTile) grid.setAttribute("data-search-hidden", "true");
            }
            const sourcesPanel = card.querySelector("#my-sources-panel");
            if (sourcesPanel && !sourcesPanel.hidden) {
              if (matches(sourcesPanel)) cardHits += 1;
              else sourcesPanel.setAttribute("data-search-hidden", "true");
            }
            if (cardHits === 0) card.setAttribute("data-search-hidden", "true");
            else visibleCards += 1;
            continue;
          }
          const isFormCard =
            card.tagName === "FORM" ||
            Boolean(card.querySelector('input:not(.switch), textarea, select:not([data-row-select])')) &&
              !card.querySelector(".setting-row ~ .setting-row");
          if (isFormCard) {
            if (matches(card)) visibleCards += 1;
            else card.setAttribute("data-search-hidden", "true");
            continue;
          }
          const rows = [...card.querySelectorAll(".setting-row, .plugin-row, .list-item")];
          if (rows.length) {
            const headingMatch = matches(card.querySelector(":scope > h2, :scope > h3, :scope > .row h2, :scope > .row h3"));
            let rowHits = 0;
            for (const row of rows) {
              const hit = headingMatch || matches(row);
              if (!hit) row.setAttribute("data-search-hidden", "true");
              else rowHits += 1;
            }
            if (rowHits === 0) card.setAttribute("data-search-hidden", "true");
            else visibleCards += 1;
          } else if (matches(card)) {
            visibleCards += 1;
          } else {
            card.setAttribute("data-search-hidden", "true");
          }
        }
        if (cards.length > 0 && visibleCards === 0) {
          const empty = document.createElement("div");
          empty.className = "m-empty-box settings-search-empty";
          empty.innerHTML = `<p>没有找到与「${e(topSearch.value.trim())}」匹配的设置项。</p>`;
          body.append(empty);
        }
      } finally {
        if (!ctx.scope.signal.aborted) obs?.observe(body, { childList: true, subtree: true });
      }
    };

    ctx.scope.on(topSearch, "input", applySettingsFilter);
    obs = new MutationObserver(() => {
      if (topSearch.value.trim()) applySettingsFilter();
    });
    obs.observe(body, { childList: true, subtree: true });
    ctx.scope.cleanup(() => obs.disconnect());
  }
  return {
    ...shell,
    body,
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
 * The spread swings open around its spine like a turning leaf before the reader mounts.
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
  book.style.transformOrigin = "left center";
  const opening = book.animate(
    [
      { transform: "perspective(1400px) rotateY(0deg) scale(1)", opacity: 1 },
      { transform: "perspective(1400px) rotateY(-16deg) scale(1.015)", opacity: 0.96, offset: 0.55 },
      { transform: "perspective(1400px) rotateY(-26deg) scale(1.03)", opacity: 0 },
    ],
    {
      duration: 230,
      easing: "cubic-bezier(0.32, 0.72, 0.24, 1)",
      fill: "forwards",
    },
  );
  scope?.cleanup(() => opening.cancel());
  opening.finished.then(go, () => {});
}
