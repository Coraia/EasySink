import { openReadingAI } from "./ai-setup-guard.js";
import { $, api, e, local, toast, toastEnabled, setToastEnabled, devToolsEnabled } from "./core.js";

const JUMP_RETURN_MAX_TURNS = 3;
const JUMP_RETURN_TTL_MS = 5 * 60 * 1000;

const icons = {
  outline: '<path d="M4 5h16M4 12h16M4 19h16"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  notes: '<path d="M5 3h11l3 3v15H5zM8 8h8M8 12h8M8 16h5"/>',
  collections: '<path d="M6 3h12v18l-6-4-6 4zM9 7h6M9 10h6"/>',
  progress:
    '<path d="M3 9h5m4 0h9M3 16v2m6-2v2m6-2v2m6-2v2"/><circle cx="10" cy="9" r="2"/>',
  appearance:
    '<circle cx="12" cy="12" r="4"/><path d="M12 1v2M12 21v2M1 12h2M21 12h2M4 4l2 2M18 18l2 2M4 20l2-2M18 6l2-2"/>',
  typography: '<path d="M4 20L12 4l8 16M7 14h10"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  fullscreen: '<path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5"/>',
  finish: '<path d="M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM8 12l3 3 5-6"/>',
};
export const readerToolLabels = {
  outline: "目录",
  notes: "笔记",
  progress: "进度",
  appearance: "样式",
  more: "更多",
};
export const readerIcon = (id) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${icons[id] || icons.more}</svg>`;

export function readerShell(d, progressEnabled, returnHref = "#/") {
  const sourceRange = d.pdf ? `来源 PDF 第 ${d.pdf.start_page}–${d.pdf.end_page} 页` : "";
  const caption = d.pdf ? `阅读版 · ${sourceRange}` : d.title;
  let source = "";
  if (!d.pdf && d.availability === "ready" && d.source) {
    const value = d.source.final_url;
    try {
      const url = new URL(value);
      if (typeof value === "string" && ["https:", "http:"].includes(url.protocol) &&
          !url.username && !url.password && !/[\u0000-\u0020\u007f\\]/.test(value)) {
        const details = [["作者", d.source.author], ["发布", d.source.published_at], ["抓取", d.source.fetched_at]]
          .filter(([, v]) => typeof v === "string" && v.length).map(([label, v]) => `${label}：${e(v)}`).join(" · ");
        source = `<span class="reading-url-source" style="display:block;white-space:normal;overflow-wrap:anywhere">来源：<a href="${e(value)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${e(value)}</a>${details ? `<span style="display:block">${details}</span>` : ""}</span>`;
      }
    } catch { /* Invalid source metadata must never become a navigation target. */ }
  }
  return `<div class="reader paged-reader" data-document-id="${d.id}" data-chrome="closed">
    <button id="show-tools" class="reader-top-zone" aria-label="显示阅读工具" aria-expanded="false"></button>
    <div id="reader-chrome" hidden>
      <button id="chrome-dismiss" class="chrome-backdrop" aria-label="收起阅读工具"></button>
      <header class="reading-banner"><a href="${e(returnHref)}" aria-label="返回书架">←</a><span class="banner-title">${d.pdf ? "阅读版 · " : ""}${e(d.title)}</span><span id="reader-save" role="status">${progressEnabled ? "阅读位置会自动保存" : "续读已关闭"}</span><button id="reader-fullscreen" class="reader-icon" aria-label="进入全屏" title="进入全屏">${readerIcon("fullscreen")}</button></header>
      <div id="reader-mode-fabs" class="reader-mode-fabs" aria-label="阅读模式" hidden></div>
      <nav id="reader-actions" class="reader-icon-strip" aria-label="阅读工具"></nav>
    </div>
    <section class="reading-viewport" id="reading-stage">
      <header class="reading-heading" hidden><h1>${e(d.title)}</h1><span id="annotation-meta"></span></header>
      <div class="reading-columns"><article id="article" class="reading-spread" lang="en" aria-label="英文正文"></article><aside id="translation-pane" aria-label="所选文字的对照译文" hidden></aside></div>
      <button id="reading-edge-prev" class="reading-edge-grip" aria-label="抓住左侧纸页" title="按住向右拖动 · 上一页"></button><button id="reading-edge-next" class="reading-edge-grip" aria-label="抓住右侧纸页" title="按住向左拖动 · 下一页"></button>
      <div id="page-curl-layer" aria-hidden="true" hidden></div>
      <div id="reading-selection" class="reading-selection" hidden></div>
      <div class="reader-page-caption" aria-live="off">${d.pdf
        ? `<button type="button" class="caption-title caption-pdf-source" data-pdf-reading-edition title="点击核对 PDF 原版页面">${e(caption)}</button>`
        : `<span class="caption-title">${e(caption)}${source}</span>`
      }<div class="caption-end"><span id="reader-active-modes" class="reader-active-modes" aria-live="off"></span><button id="reading-return" type="button" class="reading-return-pill" hidden>↩ 回到刚才</button><span id="reading-page-total"></span><button id="reading-end" type="button" hidden>结束阅读 →</button></div></div>
    </section>
    <button id="panel-dismiss" class="panel-backdrop" aria-label="关闭阅读面板" hidden></button>
    <aside class="tool-panel" id="tool-panel" hidden></aside>
    <div id="reader-extra-tools" hidden></div>
    <div id="reader-book-actions" hidden><div id="reader-density-actions"><div class="density-control" role="group" aria-label="辅助密度"><span>辅助密度</span>${[
      [0, "原文"],
      [2, "轻 · 2 处"],
      [4, "适中 · 4 处"],
      [8, "多 · 8 处"],
    ]
      .map(
        ([v, label]) =>
          `<button data-density="${v}" aria-label="辅助密度：${label}" class="${d.density === v ? "active" : ""}">${label}</button>`,
      )
      .join(
        "",
      )}</div><p id="density-hint" class="muted"></p></div><div id="reader-book-buttons"><button id="archive-reading" class="reader-secondary-tool">${d.archived ? "移回书架" : "归档"}</button><button id="finish-reading" class="reader-secondary-tool">结束阅读</button></div><div id="chapter-nav"></div></div>
    <dialog class="reader-ending" aria-labelledby="reader-ending-title">
      <div class="reader-ending-page">
        <div class="reader-ending-emblem">${readerIcon("finish")}</div>
        <p class="reader-ending-kicker" id="reader-ending-kicker"></p>
        <h2 id="reader-ending-title" tabindex="-1" autofocus>结束这次阅读</h2>
        <p class="reader-ending-document">${e(d.title)}</p>
        <p id="reader-ending-detail" class="muted">标记读完，把这次阅读保存到阅读记录。</p>
        <p id="reader-ending-error" role="alert" hidden></p>
        <div class="reader-ending-actions">
          <button id="reader-ending-back" type="button">回到正文</button>
          <button id="reader-ending-save" class="primary" type="button">标记读完</button>
          <a id="reader-ending-home" class="button primary" href="#/" hidden>返回书架 →</a>
        </div>
      </div>
    </dialog>
    <div class="read-progress" hidden><div></div></div>
  </div>`;
}

// All listeners belong to the reader scope; no global handler survives a route.
export function installReaderChrome(r) {
  const chrome = $("#reader-chrome"),
    trigger = $("#show-tools"),
    stage = $("#reading-stage"),
    modeFabs = $("#reader-mode-fabs"),
    activeModesEl = $("#reader-active-modes");
  const modeControls = [];
  const compactModeSlot = () =>
    Boolean(
      window.matchMedia?.("(max-width: 959px)")?.matches ||
        window.matchMedia?.("(pointer: coarse)")?.matches,
    );
  r.compactReading = compactModeSlot;
  const syncModeSlots = () => {
    const captionEnd = $(".reader-page-caption .caption-end");
    const compact = compactModeSlot();
    const host = compact ? modeFabs : captionEnd;
    const ordered = [...modeControls].sort((a, b) => (a.id === "page-translation" ? 0 : 1) - (b.id === "page-translation" ? 0 : 1));
    for (const entry of ordered) {
      if (host && entry.el.parentElement !== host) {
        if (compact) host.append(entry.el);
        else host.prepend(entry.el);
      }
      const label = entry.el.matches("button")
        ? entry.el.querySelector("span:last-of-type")
        : entry.el.querySelector("[data-grammar-mode-toggle] span:last-of-type");
      if (label) label.textContent = compact ? entry.label : entry.fullLabel || label.textContent;
    }
    if (modeFabs) {
      modeFabs.hidden = !compact || chrome.hidden || modeFabs.children.length === 0;
      modeFabs.toggleAttribute("data-ai-locked", r.ctx.profile?.l1_available === false);
    }
    if (activeModesEl) activeModesEl.innerHTML = "";
  };
  r.mountModeControl = (el, { id = "", label = "", fullLabel = "", isActive = null } = {}) => {
    if (!el) return;
    modeControls.push({ id, label, fullLabel: fullLabel || label, el, isActive });
    syncModeSlots();
    return { sync: syncModeSlots };
  };
  r.syncModeControls = syncModeSlots;
  for (const query of ["(max-width: 959px)", "(pointer: coarse)"]) {
    const mq = window.matchMedia?.(query);
    if (mq?.addEventListener) {
      mq.addEventListener("change", syncModeSlots, { signal: r.scope.signal });
    }
  }
  let pointer = null,
    released = null,
    heldKey = null,
    heldDirection = 0,
    heldContinuous = false,
    heldTimer = 0,
    heldFrame = 0,
    keyboardTapQueue = [],
    keyboardTapFrame = 0;
  const consume = (ev) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };
  const modal = () => Boolean(document.querySelector("dialog[open]"));
  const stopHeldPaging = () => {
    clearTimeout(heldTimer);
    cancelAnimationFrame(heldFrame);
    heldKey = null;
    heldDirection = 0;
    heldContinuous = false;
    heldTimer = heldFrame = 0;
    delete $(".reader")?.dataset.keyboardPaging;
  };
  const stopKeyboardPaging = () => {
    stopHeldPaging();
    cancelAnimationFrame(keyboardTapFrame);
    keyboardTapFrame = 0;
    keyboardTapQueue = [];
  };
  const continueKeyboardTaps = () => {
    keyboardTapFrame = 0;
    if (r.scope.signal.aborted) {
      keyboardTapQueue = [];
      return;
    }
    if (!r.pages.animating && keyboardTapQueue.length)
      r.pages.adjacent(keyboardTapQueue.shift(), "keyboard-tap-queued", {
        allowOpenCard: true,
      });
    if (keyboardTapQueue.length)
      keyboardTapFrame = requestAnimationFrame(continueKeyboardTaps);
  };
  const queueKeyboardTap = (direction) => {
    if (r.pages.animating) {
      r.pages.accelerateTurn(direction, "keyboard-tap-queued");
      // Keep a small, ordered buffer so deliberate rapid taps are not lost,
      // while an accidental key storm cannot keep turning after input stops.
      if (keyboardTapQueue.length < 8) keyboardTapQueue.push(direction);
    } else r.pages.adjacent(direction, "tap", { allowOpenCard: true });
    if (keyboardTapQueue.length && !keyboardTapFrame)
      keyboardTapFrame = requestAnimationFrame(continueKeyboardTaps);
  };
  const continueHeldPaging = () => {
    heldFrame = 0;
    if (!heldContinuous || !heldKey || !heldDirection || r.scope.signal.aborted)
      return;
    if (r.pages.animating) r.pages.accelerateTurn(heldDirection);
    else if (r.pages.canGrab(false, { allowOpenCard: true }))
      r.pages.adjacent(heldDirection, "keyboard-held", {
        allowOpenCard: true,
      });
    heldFrame = requestAnimationFrame(continueHeldPaging);
  };
  const startHeldPaging = (key, direction) => {
    stopHeldPaging();
    heldKey = key;
    heldDirection = direction;
    $(".reader").dataset.keyboardPaging = "pressed";
    queueKeyboardTap(direction);
    heldTimer = setTimeout(() => {
      heldTimer = 0;
      if (!heldKey || !heldDirection || r.scope.signal.aborted) return;
      heldContinuous = true;
      keyboardTapQueue = [];
      $(".reader").dataset.keyboardPaging = "continuous";
      r.pages.accelerateTurn(heldDirection);
      continueHeldPaging();
    }, 220);
  };
  const close = (focus = false) => {
    if (r.panelId) r.closePanel();
    chrome.hidden = true;
    trigger.hidden = false;
    stage.inert = false;
    trigger.setAttribute("aria-expanded", "false");
    $(".reader").dataset.chrome = "closed";
    syncModeSlots();
    r.positionSelection?.();
    if (focus) trigger.focus({ preventScroll: true });
  };
  const open = () => {
    if (modal()) return;
    stopKeyboardPaging();
    r.pages?.finishAnimation();
    r.closePop();
    r.closePanel();
    chrome.hidden = false;
    trigger.hidden = true;
    stage.inert = true;
    trigger.setAttribute("aria-expanded", "true");
    $(".reader").dataset.chrome = "open";
    syncModeSlots();
    r.positionSelection?.();
    $("#reader-fullscreen").focus({ preventScroll: true });
  };
  const onInk = (target, x, y) => {
    if (
      target.closest(
        ".source-unit,.annotation,.gloss,.inline-grammar,#translation-pane,.reader-page-caption,.pdf-object",
      )
    )
      return true;
    const text = target.closest("[data-block],.leaf-heading");
    if (!text) return false;
    const range = document.createRange();
    range.selectNodeContents(text);
    return [...range.getClientRects()].some(
      (box) =>
        box.width &&
        box.height &&
        x >= box.left &&
        x <= box.right &&
        y >= box.top &&
        y <= box.bottom,
    );
  };
  r.scope.on(
    document,
    "pointerdown",
    (ev) => {
      r.suppressNextSyntheticClickAt = 0;
      released = null;
      pointer = {
        id: ev.pointerId,
        touch: ev.pointerType === "touch",
        x: ev.clientX,
        y: ev.clientY,
        moved: false,
        dismissedPop: Boolean(
          r.popElement &&
          !r.popElement.contains(ev.target) &&
          !ev.target.closest(".source-unit,.annotation"),
        ),
      };
    },
    { capture: true },
  );
  r.scope.on(
    document,
    "pointermove",
    (ev) => {
      if (
        pointer?.id === ev.pointerId &&
        Math.hypot(ev.clientX - pointer.x, ev.clientY - pointer.y) > (pointer.touch ? 10 : 6)
      )
        pointer.moved = true;
    },
    { capture: true },
  );
  r.scope.on(
    document,
    "pointerup",
    (ev) => {
      if (pointer?.id === ev.pointerId) released = pointer;
      pointer = null;
    },
    { capture: true },
  );
  r.scope.on(
    document,
    "pointercancel",
    () => {
      released = null;
      pointer = null;
    },
    { capture: true },
  );
  r.scope.on(
    document,
    "click",
    (ev) => {
      if (
        ev.isTrusted &&
        r.suppressNextSyntheticClickAt &&
        performance.now() - r.suppressNextSyntheticClickAt < 450
      ) {
        r.suppressNextSyntheticClickAt = 0;
        consume(ev);
        return;
      }
      const target =
        ev.target instanceof Element ? ev.target : ev.target.parentElement;
      const gesture = released;
      released = null;
      if (r.aiSetupOpen || modal() || target.closest("dialog")) return;
      const dismissedSelection = r.selectionDismissedByPointer;
      r.selectionDismissedByPointer = false;
      // Undo belongs above the reader's dismiss surface and toolbar.
      if (target.closest("#toast")) return;
      if (dismissedSelection && gesture?.touch) {
        consume(ev);
        return;
      }
      if (location.search.includes("acceptance"))
        $(".reader").dataset.lastTap = JSON.stringify({
          x: ev.clientX,
          y: ev.clientY,
          detail: ev.detail,
          moved: gesture?.moved,
          tag: target.tagName,
          chrome: !chrome.hidden,
          panel: r.panelId,
        });
      if (gesture?.moved && !target.closest("input,textarea,select")) {
        consume(ev);
        return;
      }
      if (dismissedSelection && !target.closest("button,a,input,textarea,select") &&
          !onInk(target, ev.clientX, ev.clientY)) {
        consume(ev);
        return;
      }
      if (!chrome.hidden) {
        // The entire strip is an interaction surface, including its borders.
        // Primary controls keep chrome visible while their panel is toggled.
        if (target.closest("#reader-actions")) {
          if (!target.closest("button[data-tool]")) consume(ev);
          return;
        }
        if (target.closest("#reader-mode-fabs")) return;
        // Panels sit above the transparent dismiss layer and remain editable.
        if (target.closest("#tool-panel")) return;
        if (
          target.closest(
            "#reader-chrome button:not(#chrome-dismiss),#reader-chrome a",
          )
        )
          queueMicrotask(() => close());
        else {
          if (r.panelId) r.dismissPanel();
          else close(true);
          consume(ev);
        }
        return;
      }
      if (target.closest("#show-tools")) {
        open();
        consume(ev);
        return;
      }
      if (
        modal() ||
        r.panelId ||
        target.closest(
          ".annotation-pop,#reading-selection,#translation-pane,.inline-grammar,button,a,input,textarea,select",
        )
      )
        return;
      if (gesture?.dismissedPop || r.popElement) {
        if (r.popElement && r.activateCardTarget(ev.target, ev.clientX, ev.clientY)) {
          consume(ev);
          return;
        }
        if (r.popElement && r.handleOutsidePopClick?.(ev)) return;
        r.closePop();
        consume(ev);
        return;
      }
    },
    { capture: true },
  );
  r.scope.on(
    document,
    "keydown",
    (ev) => {
      if (r.aiSetupOpen || modal()) return;
      if (ev.key === "Escape") {
        stopKeyboardPaging();
        if (r.panelId) {
          r.dismissPanel();
          consume(ev);
        } else if (!chrome.hidden) {
          close(true);
          consume(ev);
        }
        return;
      }
      const direction = ["ArrowRight", "PageDown", " "].includes(ev.key)
        ? 1
        : ["ArrowLeft", "PageUp"].includes(ev.key)
          ? -1
          : 0;
      if (!direction) return;
      if (
        !chrome.hidden ||
        modal() ||
        r.panelId ||
        ev.ctrlKey ||
        ev.metaKey ||
        ev.altKey ||
        getSelection()?.toString()
      )
        return;
      const inPop = Boolean(r.popElement?.contains(ev.target));
      if (
        ev.target.closest('input,textarea,select,[contenteditable="true"]') ||
        (inPop
          ? ev.key === " " && ev.target.closest('button,a,[role="button"]')
          : ev.target.closest(
              'button:not(#show-tools):not(.reading-edge-grip),a,[role="button"],[data-annotation],[data-word],[data-pdf-note-link],[data-pdf-inline]',
            ))
      )
        return;
      consume(ev);
      if (["ArrowLeft", "ArrowRight"].includes(ev.key)) {
        if (!ev.repeat || heldKey !== ev.key)
          startHeldPaging(ev.key, direction);
      } else r.pages.adjacent(direction, "tap", { allowOpenCard: true });
    },
    { capture: true },
  );
  r.scope.on(document, "keyup", (ev) => {
    if (ev.key === heldKey) stopHeldPaging();
  }, { capture: true });
  r.scope.on(window, "blur", stopKeyboardPaging);
  r.scope.on(document, "visibilitychange", () => {
    if (document.hidden) stopKeyboardPaging();
  });
  r.scope.on($("#panel-dismiss"), "click", () => r.dismissPanel());
  r.scope.on($("#reader-fullscreen"), "click", async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      toast(
        window.wiseReaderDesktop?.nativeTrackpad
          ? "当前窗口不支持全屏。"
          : "当前窗口不支持全屏，可使用浏览器全屏。",
        { error: true },
      );
    }
  });
  r.scope.on(document, "fullscreenchange", () => {
    const label = document.fullscreenElement ? "退出全屏" : "进入全屏";
    $("#reader-fullscreen").setAttribute("aria-label", label);
    $("#reader-fullscreen").title = label;
  });
  r.focus = { open, close, isOpen: () => !chrome.hidden };
  const returnKey = r.doc.pdf?.book_id
    ? `jump-return:pdf:${r.doc.pdf.book_id}`
    : r.doc.chapter?.book_id
      ? `jump-return:book:${r.doc.chapter.book_id}`
      : `jump-return:doc:${r.doc.id}`;
  const returnBtn = $("#reading-return");
  let returnExpiryTimer = 0, returnArmTimer = 0;
  const clearReturnTimers = () => {
    clearTimeout(returnExpiryTimer);
    clearTimeout(returnArmTimer);
    returnExpiryTimer = 0;
    returnArmTimer = 0;
  };
  const readJumpReturn = () => {
    const saved = local.get(returnKey);
    if (
      !saved?.doc_id ||
      !saved?.anchor ||
      !Number.isFinite(saved.expiresAt) ||
      Date.now() >= saved.expiresAt
    ) {
      if (saved) local.remove(returnKey);
      return null;
    }
    return saved;
  };
  const syncReturnPill = () => {
    clearReturnTimers();
    const saved = readJumpReturn();
    if (saved) {
      r.returnAnchor = saved.doc_id === r.doc.id ? { ...saved.anchor } : null;
      if (returnBtn) {
        returnBtn.textContent = `↩ ${saved.label || "回到刚才"}`;
        returnBtn.hidden = false;
      }
      returnExpiryTimer = setTimeout(
        () => r.clearJumpReturn(),
        Math.max(0, saved.expiresAt - Date.now()),
      );
      if (!saved.armed) {
        returnArmTimer = setTimeout(() => {
          returnArmTimer = 0;
          const current = readJumpReturn();
          if (current && !current.armed) {
            current.armed = true;
            local.set(returnKey, current);
          }
        }, 500);
      }
    } else {
      r.returnAnchor = null;
      if (returnBtn) returnBtn.hidden = true;
    }
  };
  r.recordJumpReturn = (label = "回到刚才", { preserveExisting = false } = {}) => {
    const existing = preserveExisting ? readJumpReturn() : null;
    const pos = existing ? null : r.position();
    if (!existing && !pos) return;
    const originDocId = existing ? existing.doc_id : r.doc.id;
    const originAnchor = existing ? existing.anchor : pos;
    const now = Date.now();
    local.set(returnKey, {
      doc_id: originDocId,
      anchor: originAnchor,
      label,
      recordedAt: now,
      expiresAt: now + JUMP_RETURN_TTL_MS,
      turns: 0,
      armed: false,
    });
    syncReturnPill();
  };
  r.clearJumpReturn = () => {
    clearReturnTimers();
    r.returnAnchor = null;
    local.remove(returnKey);
    if (returnBtn) returnBtn.hidden = true;
  };
  if (returnBtn) {
    r.scope.on(returnBtn, "click", async () => {
      const saved = readJumpReturn();
      r.clearJumpReturn();
      if (!saved?.doc_id || !saved?.anchor) return;
      if (saved.doc_id === r.doc.id) {
        await r.restore(saved.anchor, { mark: false });
      } else if (local.set(`jump:${saved.doc_id}`, { ...saved.anchor, resume_position: true })) {
        r.ctx.navigate(`#/read/${saved.doc_id}`);
      }
    });
    r.on("before-page", (ev) => {
      if (ev?.detail?.reflow) return;
      const saved = readJumpReturn();
      if (!saved) {
        if (!returnBtn.hidden) r.clearJumpReturn();
        return;
      }
      if (!saved.armed) return;
      saved.turns = (saved.turns || 0) + 1;
      if (saved.turns >= JUMP_RETURN_MAX_TURNS) r.clearJumpReturn();
      else local.set(returnKey, saved);
    });
    r.on("position", () => {
      const saved = readJumpReturn();
      if (!saved) {
        if (!returnBtn.hidden) r.clearJumpReturn();
        return;
      }
      if (!saved.armed) {
        clearTimeout(returnArmTimer);
        returnArmTimer = 0;
        saved.armed = true;
        local.set(returnKey, saved);
        return;
      }
      if (saved.doc_id === r.doc.id && r.isAnchorVisible(saved.anchor)) {
        r.clearJumpReturn();
      }
    });
    r.scope.on(document, "visibilitychange", () => {
      if (!document.hidden) syncReturnPill();
    });
    syncReturnPill();
  }
  close();
  r.scope.cleanup(() => {
    clearReturnTimers();
    stopKeyboardPaging();
    stage.inert = false;
    document.body.classList.remove("paged-reading");
  });
}

export function installReaderEnding(r) {
  const { scope, doc } = r;
  const dialog = $(".reader-ending");
  const kicker = $("#reader-ending-kicker");
  const title = $("#reader-ending-title");
  const detail = $("#reader-ending-detail");
  const error = $("#reader-ending-error");
  const save = $("#reader-ending-save");
  const home = $("#reader-ending-home");
  const end = $("#reading-end");
  const atEnd = doc.pdf
    ? "读到全书末尾了"
    : doc.chapter
      ? "读到本章末尾了"
      : "读到文末了";
  const open = (ev) => {
    const footer = ev.currentTarget === end;
    const atReadingEnd =
      r.pages.atDocumentEnd() &&
      (!doc.pdf || doc.pdf.end_page >= doc.pdf.page_count);
    r.closePop();
    r.focus.close();
    kicker.textContent = atReadingEnd ? "正文结束" : "阅读小结";
    if (!save.hidden) title.textContent = atReadingEnd ? atEnd : "结束这次阅读";
    const opener = footer ? end : $("#show-tools");
    opener.focus({ preventScroll: true });
    dialog.showModal();
  };
  scope.on(end, "click", open);
  scope.on($("#finish-reading"), "click", open);
  scope.on($("#reader-ending-back"), "click", () => dialog.close());
  scope.on(save, "click", async () => {
    save.disabled = true;
    save.setAttribute("aria-busy", "true");
    error.hidden = true;
    try {
      await api(`/documents/${doc.id}/finish`, {
        method: "POST",
        signal: scope.signal,
        body: {
          annotation_count: doc.annotation_count,
          manual_lookups: r.lookups,
          felt_density: "读完",
        },
      });
      if (scope.signal.aborted) return;
      title.textContent = "阅读已记录";
      detail.textContent = "这次阅读已保存，笔记和收藏仍在原处。";
      save.hidden = true;
      home.hidden = false;
      if (dialog.open) title.focus();
    } catch (err) {
      if (scope.signal.aborted) return;
      error.textContent = err.message;
      error.hidden = false;
      save.disabled = false;
      if (dialog.open) save.focus();
    } finally {
      save.removeAttribute("aria-busy");
    }
  });
}

export function installCoreReaderTools(r) {
  r.tool("progress", "阅读进度", () =>
    r.panel(
      "progress",
      "阅读进度",
      `<div class="row between"><span id="seek-preview"></span><button id="seek-return" ${r.returnAnchor ? "" : "hidden"}>回到刚才</button></div><label for="reading-seek">拖动后松开，回到原文位置</label><input id="reading-seek" type="range" min="0" max="1000" step="1" value="${Math.round(r.position().ratio * 1000)}"><p class="muted">${e(r.doc.title)}</p>`,
      (el, scope) => {
        const input = $("#reading-seek", el),
          preview = $("#seek-preview", el),
          back = $("#seek-return", el);
        const update = () =>
          (preview.textContent = `${(+input.value / 10).toFixed(1)}%`);
        update();
        scope.on(input, "input", update);
        scope.on(input, "change", async () => {
          r.recordJumpReturn?.();
          back.hidden = false;
          await r.pages.seek(+input.value / 1000);
          if (!scope.signal.aborted) update();
        });
        scope.on(back, "click", async () => {
          const a = r.returnAnchor;
          if (!a) return;
          r.clearJumpReturn?.();
          await r.restore(a);
          if (scope.signal.aborted) return;
          input.value = Math.round(r.position().ratio * 1000);
          update();
        });
      },
    ),
  );
  r.tool("appearance", "阅读样式与字体", () =>
    r.panel(
      "appearance",
      "样式与字体",
      `<div class="appearance-group"><div id="appearance-assistance"></div><div class="chips">${[
        ["paper", "自然纸色"],
        ["sepia", "暖色书页"],
        ["night", "夜间阅读"],
      ]
        .map(
          ([id, label]) =>
            `<button data-reader-theme="${id}" aria-pressed="${document.documentElement.dataset.theme === id}">${label}</button>`,
        )
        .join(
          "",
        )}</div></div><div class="appearance-group" id="appearance-typography" hidden></div><div class="appearance-group"><label for="reader-layout">分页方式</label><select id="reader-layout">${[
        ["auto", "自动 · 宽屏双页"],
        ["single", "始终单页"],
        ["double", "宽屏双页"],
      ]
        .map(
          ([id, label]) =>
            `<option value="${id}" ${local.get("page-layout", "auto") === id ? "selected" : ""}>${label}</option>`,
        )
        .join(
          "",
        )}</select><label for="reader-motion" class="appearance-sub-label">翻页效果</label><select id="reader-motion"><option value="curl">仿真卷页</option><option value="off">无动画</option></select><label class="row"><input id="reader-light" type="checkbox">纸页光影</label><p class="save-state">调整后自动保存</p></div>`,
      (el, scope) => {
        const assistance = $("#reader-density-actions");
        $("#appearance-assistance", el).append(assistance);
        scope.cleanup(() => $("#reader-book-actions").prepend(assistance));
        const typoHost = $("#appearance-typography", el);
        if (typeof r.mountTypographySection === "function") {
          typoHost.hidden = false;
          r.mountTypographySection(typoHost, scope);
        }
        $("#reader-motion", el).value = local.get("page-motion", "curl");
        $("#reader-light", el).checked = local.get("page-light", true);
        scope.on($("#reader-light", el), "change", (ev) => {
          local.set("page-light", ev.target.checked);
          r.pages.invalidatePaint();
        });
        scope.on(el, "click", (ev) => {
          const b = ev.target.closest("[data-reader-theme]");
          if (!b) return;
          document.documentElement.dataset.theme = b.dataset.readerTheme;
          local.set("theme", b.dataset.readerTheme);
          el.querySelectorAll("[data-reader-theme]").forEach((x) =>
            x.setAttribute("aria-pressed", String(x === b)),
          );
          r.pages.invalidatePaint();
        });
        scope.on($("#reader-layout", el), "change", (ev) => {
          const anchor = r.captureView().visibleAnchor || r.position();
          local.set("page-layout", ev.target.value);
          r.pages.reflow(anchor, {reason: "columns"});
        });
        scope.on($("#reader-motion", el), "change", (ev) => {
          local.set("page-motion", ev.target.value);
          r.pages.finishAnimation();
        });
      },
    ),
  );
  r.tool("more", "更多阅读功能", () =>
    r.panel(
      "more",
      "更多",
      `<div class="more-groups">
        <section aria-labelledby="more-reading-title"><h3 id="more-reading-title">阅读操作</h3><div id="more-reading" class="more-reading-tools"></div><div id="more-chapters"></div></section>
        <section aria-labelledby="more-view-title"><h3 id="more-view-title">阅读视图</h3><div id="more-view"></div></section>
        <section aria-labelledby="more-settings-title"><h3 id="more-settings-title">设置</h3><label class="more-toggle" for="more-toast-enabled"><span>显示底部操作提示</span><input class="switch" type="checkbox" id="more-toast-enabled" data-toast-toggle aria-label="显示底部操作提示" ${toastEnabled() ? "checked" : ""}></label><nav class="more-links" aria-label="设置"><button type="button" class="reader-secondary-tool" data-reading-ai>文本 AI 设置</button><a class="button reader-secondary-tool" href="#/ai">语音设置 ↗</a><a class="button reader-secondary-tool" href="#/profile">阅读偏好 ↗</a><a class="button reader-secondary-tool" href="#/labs" data-dev-only ${devToolsEnabled() ? "" : "hidden"}>功能管理 ↗</a></nav></section>
      </div>`,
      (el, scope) => {
        scope.on($("[data-reading-ai]", el), "click", () => openReadingAI(r));
        const toastToggle = $("#more-toast-enabled", el);
        scope.on(toastToggle, "change", (ev) => setToastEnabled(ev.target.checked));
        scope.on(window, "wr:toast-pref-change", () => {
          toastToggle.checked = toastEnabled();
        });
        const extra = $("#reader-extra-tools"),
          book = $("#reader-book-actions"),
          tools = [...extra.children],
          reading = $("#more-reading", el),
          view = $("#more-view", el),
          buttons = $("#reader-book-buttons"),
          chapters = $("#chapter-nav");
        const devToolIds = new Set(["pdf", "annotation-learning"]);
        const showDev = devToolsEnabled();
        for (const tool of tools) {
          if (devToolIds.has(tool.dataset.tool)) {
            tool.dataset.devOnly = "";
            tool.hidden = !showDev;
          } else if (tool.dataset.tool === "collections") {
            // Collections live inside the unified "笔记 / 收藏" panel when notes is enabled.
            tool.hidden = Boolean(r.notesController);
          }
          (tool.dataset.tool === "immersive" ? view : reading).append(tool);
        }
        reading.prepend(
          ...["search", "collections", "bookmarks", "tts", "translate", "pdf", "traces", "annotation-learning"]
            .map((id) => $("#tool-" + id, reading))
            .filter(Boolean),
        );
        reading.append(buttons);
        $("#more-chapters", el).append(chapters);
        scope.cleanup(() => {
          extra.append(...tools);
          book.append(buttons, chapters);
        });
      },
    ),
  );
  // Stable semantic order, independent of asynchronous plugin installation.
  for (const id of Object.keys(readerToolLabels)) {
    const button = $("#tool-" + id);
    if (button) $("#reader-actions").append(button);
  }
}
