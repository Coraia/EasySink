import { actionIcon, setReadingAction } from "./reading-action-icons.js";
import { installSelectionHandles } from "./selection-handles.js";
import { paragraphAnchor } from "./pdf-paragraph-groups.js";
import { installSelectionDragRecovery } from "./selection-drag.js";
import {
  edgeDirectionAt,
  hasSelectableTextAfter,
  isNonBodyBlock,
  liveSelectionRanges,
  nextSelectableFragmentAfter,
  rangeAnchorFromPoints,
  sourcePointAt,
  spreadBoundaryPoint,
} from "./selection-range.js";
import { anchorSegments, linkedRanges } from "./source-selection.js";
import { $, $$, e, api, toast, sourceTextNodes } from "./core.js";
import {
  blocksFromRanges,
  flushHighlightRepaint,
  invalidateHighlightBlocks,
} from "./highlight-repaint.js";
import {
  clearSelectionOverlay,
  paintSelectionOverlay,
} from "./selection-overlay.js";
import { offerAISetup } from "./ai-setup-guard.js";
import { installContextPopup } from "./assist-popup.js";

// Operating these keeps the current selection.
export const SELECTION_UI = ".selection-handles,#reading-selection,#tool-panel,#reader-chrome,.annotation-pop,#translation-pane,.inline-grammar,#toast,#reading-speech-stop";

// On a phone the eight actions keep their cells; a word swaps only the first and last.
const PHONE_CELLS = ["collections-highlight", "notes", "translation", "grammar", "speech", "copy", "bookmarks", "extend-next"];
const PHONE_WORD_CELLS = ["lookup", ...PHONE_CELLS.slice(1, -1), "collections-highlight"];
const usesPhoneMenu = () =>
  matchMedia("(max-width: 600px)").matches || $(".reader").dataset.pointer === "touch";

export function setupReadingInteractions(r) {
  r.events ||= new EventTarget();
  r.selectionActions = new Map();
  r.assists = [];
  r.pending = new Map();
  const regenerateActions = new Set();
  r.emit ||= (name, detail) => r.events.dispatchEvent(new CustomEvent(name, {detail}));
  r.on ||= (name, fn) => r.scope.on(r.events, name, fn);
  r.status = (text, { notice = false, error = false } = {}) => {
    if (r.scope.signal.aborted) return;
    $("#reader-save").textContent = text;
    // Guidance/errors must remain visible after consolidating the old footer
    // into a normally hidden banner. Successful background saves stay quiet.
    if (
      !r.focus.isOpen() &&
      (notice || error)
    )
      toast(text, { error });
  };
  r.anchorFor = (id, start, end) => {
    const b = r.doc.blocks.find((b) => b.id === id);
    if (!b) return null;
    const image = Boolean(b.asset_url && ["image", "image_fallback", "formula", "table"].includes(b.type));
    return {
      version: r.doc.version,
      block_id: id,
      start,
      end,
      quote: image && end > start ? (b.caption || `原图 · 原页 ${b.source?.page_number || ""}`) : b.text.slice(start, end),
      prefix: b.text.slice(Math.max(0, start - 40), start),
      suffix: b.text.slice(end, end + 40),
      ratio: r.pages?.anchor?.ratio || 0,
      ...(b.source && r.doc.pdf ? {
        kind: image ? "image" : "text",
        pdf_source: { ...b.source, book_id: r.doc.pdf.book_id, source_sha256: r.doc.pdf.source_sha256, ...(image ? {asset_url: b.asset_url} : {}) },
      } : {}),
    };
  };
  r.selectionAction = (id, label, fn) => {
    r.selectionActions.set(id, { label, fn });
    r.renderSelection();
  };
  r.paragraphAnchor = (id) => paragraphAnchor(r, id);
  let translationHighlightBlocks = new Set();
  r.scope.cleanup(() => {
    translationHighlightBlocks = new Set();
    flushHighlightRepaint();
  });
  r.paintSelection = () => {
    const anchor = r.selection;
    const article = $("#article");
    $(".reader").classList.add("precise-selection");
    article.classList.toggle("has-reader-selection", Boolean(anchor && anchor.kind !== "image"));
    if (r.selecting && !r.wordGesture?.crossSpread) {
      let live = [];
      const selection = getSelection();
      if (selection.rangeCount && !selection.isCollapsed) {
        const range = selection.getRangeAt(0);
        if (range.intersectsNode(article)) {
          live = liveSelectionRanges(r, range);
        }
      }
      paintSelectionOverlay(article, live);
      return;
    }
    const parts = anchorSegments(anchor);
    r.selectedTextRanges = [];
    $$("#article .source-unit").forEach((el) =>
      el.classList.toggle(
        "is-selected",
        Boolean(
          parts.some(part => el.dataset.sourceBlock === part.block_id &&
          +el.dataset.sourceStart < part.end && +el.dataset.sourceEnd > part.start),
        ),
      ),
    );
    $$("#article [data-pdf-object]").forEach((el) =>
      el.classList.toggle("is-selected", Boolean(anchor?.kind === "image" && el.dataset.pdfObject === anchor.block_id)),
    );
    if (!anchor || anchor.kind === "image") {
      clearSelectionOverlay(article);
      return;
    }
    const ranges = [];
    $$("#article [data-block]").forEach((block) => {
      const part = parts.find(p => p.block_id === block.dataset.block);
      if (!part) return;
      for (const { node, start: offset, end } of sourceTextNodes(block)) {
        if (offset < part.end && end > part.start) {
          const range = document.createRange();
          range.setStart(node, Math.max(0, part.start - offset));
          range.setEnd(
            node,
            Math.min(node.textContent.length, part.end - offset),
          );
          ranges.push(range);
          r.selectedTextRanges.push({ range, start: offset, end, block });
        }
      }
    });
    paintSelectionOverlay(article, ranges);
  };
  r.positionSelection = () => {
    const menu = $("#reading-selection");
    if (!r.selecting) {
      if (r.selection && r.selection.kind !== "image" && r.selectedTextRanges?.length) {
        paintSelectionOverlay(
          $("#article"),
          r.selectedTextRanges.map((entry) => entry.range),
        );
      } else {
        clearSelectionOverlay($("#article"));
      }
    }
    r.positionSelectionHandles?.();
    if (!menu) return;
    if (!r.selection || r.popElement || r.selecting || r.adjustingSelection || r.aiSetupOpen || r.grammarInspecting || r.focus.isOpen() || r.panelId) {
      menu.hidden = true;
      return;
    }
    const last = anchorSegments(r.selection).at(-1);
    const point = r.selectionPlacement || { block_id: last.block_id, offset: last.end, trigger: "range" };
    let target;
    const visible = (rect, leaf) =>
      rect.width &&
      rect.height &&
      rect.bottom > Math.max(leaf.top, 0) &&
      rect.top < Math.min(leaf.bottom, innerHeight);
    if (r.selection.kind === "image") {
      const object = $$("#article [data-pdf-object]").find(el => el.dataset.pdfObject === r.selection.block_id);
      const leaf = object?.closest(".page-leaf");
      if (object && leaf && visible(object.getBoundingClientRect(), leaf.getBoundingClientRect()))
        target = {rect: object.getBoundingClientRect(), leaf: leaf.getBoundingClientRect()};
    }
    if (point.trigger === "paragraph") {
      const fragment = $$("#article .source-fragment").find(
        (el) =>
          el.dataset.fragment === point.block_id &&
          +el.dataset.fragmentStart < point.offset &&
          +el.dataset.fragmentEnd >= point.offset,
      );
      const button = fragment?.querySelector("[data-select-block]");
      const leaf = fragment?.closest(".page-leaf");
      if (
        button &&
        // Expanded inline grammar can move the action row far below the prose.
        // In that case anchor to the selected source, rather than the analysis.
        Math.abs(
          button.getBoundingClientRect().top -
            fragment.querySelector(".source-row").getBoundingClientRect()
              .bottom,
        ) < 48 &&
        visible(button.getBoundingClientRect(), leaf.getBoundingClientRect())
      )
        target = {
          rect: button.getBoundingClientRect(),
          leaf: leaf.getBoundingClientRect(),
        };
    }
    if (!target && point.trigger === "range") {
      const first = anchorSegments(r.selection)[0];
      const atStart = point.block_id === first.block_id && point.offset === first.start;
      const runs = (r.selectedTextRanges || []).filter(v =>
        v.block.dataset.block === point.block_id && v.start <= point.offset && v.end >= point.offset);
      for (const run of atStart ? runs : runs.toReversed()) {
        const leaf = run.block.closest(".page-leaf").getBoundingClientRect();
        const rects = [...run.range.getClientRects()].filter(rect => visible(rect, leaf));
        if (rects.length) { target = { rect: atStart ? rects[0] : rects.at(-1), leaf }; break; }
      }
    }
    if (!target) {
      const candidates = (r.selectedTextRanges || []).filter(
        (v) => v.block.dataset.block !== point.block_id || v.start < point.offset,
      );
      for (const v of candidates.reverse()) {
        const leaf = v.block.closest(".page-leaf").getBoundingClientRect();
        const rects = [...v.range.getClientRects()].filter((rect) =>
          visible(rect, leaf),
        );
        if (rects.length) {
          target = { rect: rects.at(-1), leaf };
          break;
        }
      }
    }
    const phone = menu.classList.contains("is-phone");
    let top = target?.rect.top, bottom = target?.rect.bottom;
    if (phone && r.selection.kind !== "image") {
      const lines = (r.selectedTextRanges || []).flatMap(({ range, block }) => {
        const page = block.closest(".page-leaf"), leaf = page.getBoundingClientRect();
        return [...range.getClientRects()]
          .filter(rect => visible(rect, leaf) && rect.right > 0 && rect.left < innerWidth)
          .map(rect => ({ rect, leaf, page }));
      });
      target = lines.at(-1);
      const beside = lines.filter(line => line.page === target.page).map(line => line.rect);
      top = Math.min(...beside.map(rect => rect.top));
      bottom = Math.max(...beside.map(rect => rect.bottom));
    }
    if (!target) {
      menu.hidden = true;
      return;
    }
    const { rect, leaf } = target;
    menu.hidden = false;
    const box = menu.getBoundingClientRect();
    const lower = Math.min(innerHeight - 12, leaf.bottom - 8);
    const gap = 20; // Leave the endpoint knob accessible beside the menu.
    const margin = phone ? 14 : 12;
    const above = bottom + gap + box.height > lower;
    // A selection filling the page leaves no free side: cover its last lines,
    // never the endpoint being held.
    const upper = phone && top - gap - box.height < margin ? rect.top : top;
    const left = Math.max(margin, leaf.left + margin);
    const right = Math.min(innerWidth - margin, leaf.right - margin);
    const fitsLeaf = box.width <= right - left;
    menu.style.left =
      Math.max(
        fitsLeaf ? left : margin,
        Math.min(
          rect.left + rect.width / 2 - box.width / 2,
          (fitsLeaf ? right : innerWidth - margin) - box.width,
        ),
      ) + "px";
    menu.style.top =
      Math.max(
        12,
        Math.min(
          lower - box.height,
          above ? upper - box.height - gap : bottom + gap,
        ),
      ) + "px";
    menu.dataset.placement = above ? "above" : "below";
    menu.toggleAttribute("data-near-bottom", phone && menu.getBoundingClientRect().bottom > innerHeight - 140);
  };
  r.renderSelection = ({ resetScroll = false } = {}) => {
    r.paintSelection();
    const el = $("#reading-selection");
    if (!el) return;
    el.hidden = !r.selection;
    if (r.selection) {
      const scroll = resetScroll ? 0 : ($(".selection-actions", el)?.scrollLeft ?? 0);
      const image = r.selection.kind === "image";
      const quoteText = (r.selection.quote || "").trim();
      const longSelection =
        quoteText.length > 90 ||
        quoteText.split(/\s+/).filter(Boolean).length > 12 ||
        /[.!?]\s+\S/.test(quoteText);
      const phone = usesPhoneMenu();
      const aiOff = r.ctx.profile?.l1_available === false;
      const canExtend = !image && Boolean(r.pages && r.pages.nextSpreadIndex(1) !== null && hasSelectableTextAfter(r, r.selection));
      const actions = [...r.selectionActions].filter(([id]) => {
        if (image) return ["notes", "bookmarks", "pdf-source"].includes(id);
        if (id === "lookup" && longSelection) return false;
        if (id === "extend-next" && !canExtend && !phone) return false;
        return true;
      });
      const primaryIds = ["lookup", "copy", "collections-highlight", "notes", "translation", "speech", "grammar", "extend-next"];
      const ordered = [
        ...primaryIds.flatMap(id => actions.filter(([key]) => key === id)),
        ...actions.filter(([id]) => !primaryIds.includes(id)),
      ];
      const cells = longSelection ? PHONE_CELLS : PHONE_WORD_CELLS;
      const regenerate = id => `<button type="button" data-selection-regenerate="${e(id)}" title="将再次请求文本 AI，可能再次计费">重新生成${id === "translation" ? "译文" : "语法分析"}</button>`;
      const button = ([id, { label }]) => {
        const name = { lookup: "查词", notes: "笔记", translation: "翻译", speech: "朗读", grammar: "语法", "collections-highlight": "划线", bookmarks: "书签", "pdf-source": "原版", "extend-next": "延展" }[id] || label;
        const glyph = { lookup: "lookup", "collections-highlight": "highlight", speech: "sound", bookmarks: "bookmark", "pdf-source": "source", "extend-next": "extend" }[id] || id;
        const pending = r.pending.has(id);
        // Still pressable without a provider: saved results open, and only the
        // server's refusal leads to the setup guide.
        const needsAI = aiOff && !pending && (id === "translation" || id === "grammar");
        return `<button type="button" data-selection-action="${e(id)}" aria-label="${e(pending ? "取消" + label : label)}" title="${e(needsAI ? label + "（需要先配置文本 AI）" : label)}"${needsAI ? " data-needs-ai" : ""}${id === "extend-next" && !canExtend ? " disabled" : ""}>${actionIcon(pending ? "stop" : glyph)}<span class="reading-action-label">${e(pending ? "取消" : name)}</span></button>` +
          (!phone && !pending && regenerateActions.has(id) ? regenerate(id) : "");
      };
      const phoneActions = () => {
        const extra = [
          ...[...regenerateActions].filter(id => !r.pending.has(id)).map(regenerate),
          ...actions.filter(([id]) => !PHONE_CELLS.includes(id) && id !== "lookup").map(button),
        ];
        return cells.flatMap(id => actions.filter(([key]) => key === id)).map(button).join("") +
          (extra.length ? `<div class="selection-extra">${extra.join("")}</div>` : "");
      };
      el.classList.toggle("is-phone", phone);
      el.innerHTML = `<div class="selection-quote">${image ? "已选原图" : "已选原文"} · ${e(r.selection.quote.length > 110 ? r.selection.quote.slice(0, 110) + "…" : r.selection.quote)}</div>
        <div class="selection-actions" role="toolbar" aria-label="所选原文操作">${phone ? phoneActions() : `${ordered.map(button).join("")}
          <button type="button" data-selection-clear aria-label="取消选择" title="取消选择">${actionIcon("close")}<span class="reading-action-label">收起</span></button>`}</div>
        ${!image && r.ctx.enabled("grammar") ? '<div class="selection-scope">语法分析按完整句子处理；翻译、朗读和笔记仍按当前选区。</div>' : ""}`;
      $(".selection-actions", el).scrollLeft = scroll;
    }
    r.emit("selection-render");
    r.positionSelection();
  };
  const syncNativeSelection = () => {
    if (!r.selection || r.selection.kind === "image") return false;
    // A native selection would bring the phone's own toolbar over this one.
    if ($(".reader").dataset.pointer === "touch") return false;
    const parts = anchorSegments(r.selection);
    const firstPart = parts[0], lastPart = parts.at(-1);
    const firstIdx = r.doc.blocks.findIndex(b => b.id === firstPart.block_id);
    const lastIdx = r.doc.blocks.findIndex(b => b.id === lastPart.block_id);
    const selected = r.selectedTextRanges || [];
    const covers = (blockId, offset) =>
      selected.some(run => run.block.dataset.block === blockId && run.start <= offset && run.end >= offset);
    const contiguous = firstIdx >= 0 && lastIdx >= firstIdx &&
      lastIdx - firstIdx + 1 === parts.length &&
      covers(firstPart.block_id, firstPart.start) && covers(lastPart.block_id, lastPart.end);
    if (!contiguous) {
      getSelection()?.removeAllRanges();
      return false;
    }
    const ranges = selected.map(run => run.range).filter(range =>
      getComputedStyle(range.startContainer.parentElement).visibility !== "hidden");
    if (!ranges.length) return false;
    const first = ranges[0], last = ranges.at(-1);
    getSelection().setBaseAndExtent(first.startContainer, first.startOffset, last.endContainer, last.endOffset);
    return true;
  };
  r.syncNativeSelection = syncNativeSelection;
  r.choose = (anchor, origin) => {
    r.emit("before-selection");
    for (const controller of r.pending.values()) controller.cancel();
    r.pending.clear();
    regenerateActions.clear();
    r.selection = { ...anchor };
    const last = anchorSegments(anchor).at(-1);
    r.selectionPlacement = {
      block_id: last.block_id,
      offset: origin
        ? +origin.closest(".source-fragment").dataset.fragmentEnd
        : last.end,
      trigger: origin ? "paragraph" : "range",
    };
    r.closePop();
    r.renderSelection({ resetScroll: true });
    if (!r.adjustingSelection) syncNativeSelection();
    r.ctx.run("selection", r).catch(console.error);
  };
  r.clearSelection = ({ native = true } = {}) => {
    r.emit("before-selection", { clearing: true });
    for (const controller of r.pending.values()) controller.cancel();
    r.pending.clear();
    regenerateActions.clear();
    r.selection = null;
    r.selectionPlacement = null;
    if (native) getSelection()?.removeAllRanges();
    r.renderSelection();
    r.emit("assist-change");
  };
  r.assistController = (docId = r.doc.id) => {
    const controller = new AbortController();
    controller.requestId = crypto.randomUUID();
    controller.cancel = () => {
      controller.abort();
      api(`/documents/${docId}/assist-requests/${controller.requestId}`, {
        method: "DELETE",
        keepalive: true,
      }).catch(() => r.status("取消记录未能送达，请检查连接后刷新阅读痕迹。", { error: true }));
    };
    return controller;
  };
  r.requestAssist = async (kind, anchor, { regenerate = false } = {}) => {
    const old = r.pending.get(kind);
    if (old) {
      old.cancel();
      r.pending.delete(kind);
      r.renderSelection();
      r.emit("assist-change");
      return null;
    }
    const selection = r.selection;
    const controller = r.assistController();
    r.pending.set(kind, controller);
    r.renderSelection();
    r.emit("assist-change");
    try {
      const result = await api(
        `/documents/${r.doc.id}/${{ translation: "translate-selection", grammar: "grammar" }[kind]}`,
        {
          method: "POST",
          body: { anchor, request_id: controller.requestId, regenerate },
          signal: controller.signal,
        },
      );
      if (controller.signal.aborted || r.scope.signal.aborted) return null;
      if (r.selection === selection) regenerateActions.delete(kind);
      const index = r.assists.findIndex((a) => a.id === result.id);
      if (index < 0) r.assists.push(result);
      else r.assists[index] = result;
      return result;
    } catch (err) {
      if (controller.signal.aborted || r.scope.signal.aborted) return null;
      if (r.selection === selection &&
          (err.code === "assist_regenerate_required" || err.status === 502))
        regenerateActions.add(kind);
      if (err.name !== "AbortError" && !offerAISetup(r, anchor, err, kind))
        r.status(err.message, { error: true });
      return null;
    } finally {
      if (r.pending.get(kind) === controller) r.pending.delete(kind);
      if (!r.scope.signal.aborted) {
        r.renderSelection();
        r.emit("assist-change");
      }
    }
  };
  r.paintRanges = (anchor, ranges, kind = "translation") => {
    ranges = linkedRanges(anchor, ranges).filter(v =>
      !v.doc_id || v.doc_id === r.doc.id && v.revision === r.doc.version);
    $$("#article .source-unit").forEach((el) =>
      el.classList.toggle(
        "linked-" + kind,
        ranges.some(
            (v) =>
              el.dataset.sourceBlock === v.block_id &&
              +el.dataset.sourceStart < v.end &&
              +el.dataset.sourceEnd > v.start,
          ),
      ),
    );
    // A text selection paints above element backgrounds. Give the linked
    // sentence its own higher-priority range, including spaces/punctuation.
    if (kind === "translation" && globalThis.CSS?.highlights && globalThis.Highlight) {
      const linked = [];
      $$("#article [data-block]").forEach((block) => {
        const parts = ranges.filter(v => v.block_id === block.dataset.block);
        if (!parts.length) return;
        for (const { node, start: offset, end } of sourceTextNodes(block)) {
          for (const part of parts) {
            if (offset >= part.end || end <= part.start) continue;
            const range = document.createRange();
            range.setStart(node, Math.max(0, part.start - offset));
            range.setEnd(node, Math.min(node.textContent.length, part.end - offset));
            linked.push(range);
          }
        }
      });
      const previousTranslationBlocks = translationHighlightBlocks;
      const nextTranslationBlocks = blocksFromRanges(linked);
      translationHighlightBlocks = nextTranslationBlocks;
      CSS.highlights.delete("reader-translation");
      if (linked.length) {
        const highlight = new Highlight(...linked);
        highlight.priority = 2;
        CSS.highlights.set("reader-translation", highlight);
      }
      if (previousTranslationBlocks.size || nextTranslationBlocks.size) {
        invalidateHighlightBlocks(
          new Set([...previousTranslationBlocks, ...nextTranslationBlocks]),
        );
      }
    }
  };
  r.cancelHighlight = () => {
    globalThis.CSS?.highlights?.delete("reader-translation");
    if (translationHighlightBlocks.size) {
      invalidateHighlightBlocks(translationHighlightBlocks);
      translationHighlightBlocks = new Set();
    }
    $$("#article .source-unit").forEach((el) =>
      el.classList.remove(
        "linked-translation",
        "linked-grammar",
        "linked-reference",
      ),
    );
  };
  r.scope.cleanup(() => {
    clearSelectionOverlay($("#article"));
    globalThis.CSS?.highlights?.delete("reader-translation");
  });
  r.on("before-navigation", () => {
    for (const controller of r.pending.values()) controller.cancel();
    r.pending.clear();
    r.renderSelection();
    r.emit("assist-change");
  });
  r.scope.on($("#reading-selection"), "click", (ev) => {
    const action = ev.target.closest("[data-selection-action], [data-selection-regenerate]");
    if (action && r.selection)
      Promise.resolve(
        r.selectionActions
          .get(action.dataset.selectionAction || action.dataset.selectionRegenerate)
          ?.fn({ ...r.selection }, { regenerate: Boolean(action.dataset.selectionRegenerate) }),
      ).catch((err) => r.status(err.message, { error: true }));
    if (ev.target.closest("[data-selection-clear]")) {
      r.clearSelection();
    }
  });
  r.scope.on($("#article"), "click", (ev) => {
    const select = ev.target.closest("[data-select-block]");
    if (select) {
      const block = r.doc.blocks.find(
        (b) => b.id === select.dataset.selectBlock,
      );
      getSelection()?.removeAllRanges();
      r.choose(r.paragraphAnchor(block.id), select);
    }
  });
  r.scope.on($("#article"), "pointermove", (ev) => {
    if (r.pages?.animating || ev.pointerType === "touch") return;
    const fragment = ev.target.closest(".source-unit,.paragraph-actions")?.closest(".source-fragment") ||
      $$("#article .actions-visible").find((el) => {
        const source = (el.querySelector(".reflow-source-block") || el).getBoundingClientRect();
        const actions = el.querySelector(".paragraph-actions")?.getBoundingClientRect();
        if (!actions) return false;
        return ev.clientX >= Math.min(source.left, actions.left) &&
          ev.clientX <= Math.max(source.right, actions.right) &&
          ev.clientY >= Math.min(source.top, actions.top) &&
          ev.clientY <= Math.max(source.bottom, actions.bottom);
      }) || ev.target.closest(".source-fragment");
    $$("#article .actions-visible").forEach((el) => {
      if (el !== fragment) el.classList.remove("actions-visible");
    });
    fragment?.classList.add("actions-visible");
  });
  r.scope.on($("#article"), "pointerleave", () => {
    $$("#article .actions-visible").forEach((el) =>
      el.classList.remove("actions-visible"),
    );
  });
  let positionFrame;
  const schedulePosition = () => {
    cancelAnimationFrame(positionFrame);
    positionFrame = requestAnimationFrame(() => r.positionSelection());
  };
  r.scope.on(document, "pointerdown", (ev) => {
    r.selectionDismissedByPointer = false;
    const touch = ev.pointerType === "touch" || ev.pointerType === "pen";
    $(".reader").dataset.pointer = touch ? "touch" : "mouse";
    if (r.aiSetupOpen) return;
    if (ev.button !== 0 || !r.selection) return;
    // Keep the anchor while operating its menu/panels. A new source gesture or
    // an outside click owns a fresh selection, including after native collapse.
    if (ev.target.closest(SELECTION_UI) || (!touch && ev.target.closest(".reading-edge-grip,#show-tools"))) return;
    // On the page the touch gesture cancels, so the same touch cannot also turn.
    if (touch && ev.target.closest("#reading-stage") && !r.focus.isOpen()) return;
    r.selectionDismissedByPointer = true;
    r.clearSelection();
  }, { capture: true });
  const liveAutoTurn = async (gesture, dir) => {
    if (r.wordGesture !== gesture || gesture.controller.signal.aborted || gesture.turning) return;
    const target = r.pages?.nextSpreadIndex(dir);
    if (target === null || target === undefined) return;
    if (!gesture.crossSpread) {
      const fixed = gesture.originPoint;
      if (!fixed) return;
      const fixedBlock = r.doc.blocks.find((b) => b.id === fixed.block_id);
      gesture.crossSpread = { fixed, skipNonBody: !isNonBodyBlock(fixedBlock), landedInEdge: false };
    }
    gesture.turning = true;
    gesture.turnTimer = 0;
    const turned = await r.pages.turn(target, false, "selection-extend", { keepSelection: true });
    if (r.wordGesture !== gesture || gesture.controller.signal.aborted) return;
    gesture.turning = false;
    if (!turned) return;
    const lp = gesture.lastPoint;
    const cs = gesture.crossSpread;
    let point = null;
    if (lp && edgeDirectionAt(lp.x, lp.y) === dir) {
      cs.landedInEdge = true;
      point = spreadBoundaryPoint(r, dir, { skipNonBody: cs.skipNonBody });
      // Stay on this page until the pointer leaves the edge and comes back.
    } else if (lp) {
      cs.landedInEdge = false;
      gesture.edgeDirection = 0;
      point = sourcePointAt(lp.x, lp.y, { skipNonBody: cs.skipNonBody, reader: r });
    }
    if (point) {
      try {
        const anchor = rangeAnchorFromPoints(r, cs.fixed, point);
        if (anchor?.quote.trim()) {
          r.selection = anchor;
          r.selectionPlacement = { block_id: point.block_id, offset: point.offset, trigger: "range" };
          r.paintSelection();
        }
      } catch (error) {
        r.status(error.message, { error: true });
      }
    }
  };
  r.scope.on($("#article"), "pointerdown", (ev) => {
    if (ev.pointerType === "touch") {
      r.suppressWordClick = false;
      return;
    }
    if (ev.button !== 0 || (ev.target.closest("button,a,input,textarea,select") && !ev.target.closest(".source-unit"))) return;
    r.suppressWordClick = false;
    r.interaction.cancelLookup();
    r.wordGesture = {
      x: ev.clientX,
      y: ev.clientY,
      moved: false,
      originPoint: sourcePointAt(ev.clientX, ev.clientY),
      controller: new AbortController(),
      turnTimer: 0,
      turning: false,
      edgeDirection: 0,
      crossSpread: null,
      lastPoint: { x: ev.clientX, y: ev.clientY },
    };
    r.selecting = true;
    r.positionSelection();
  });
  r.scope.on(document, "pointermove", ev => {
    const g = r.wordGesture;
    if (!g) return;
    g.lastPoint = { x: ev.clientX, y: ev.clientY };
    if (Math.hypot(ev.clientX - g.x, ev.clientY - g.y) > 4) {
      g.moved = true;
      r.suppressWordClick = true;
      r.closePop();
    }
    if (!r.selecting || !g.moved || !g.originPoint) return;
    const dir = edgeDirectionAt(ev.clientX, ev.clientY);
    if (dir !== 0 && r.pages?.nextSpreadIndex(dir) !== null) {
      if (g.edgeDirection !== dir && !g.turning && !g.controller.signal.aborted) {
        clearTimeout(g.turnTimer);
        g.edgeDirection = dir;
        g.turnTimer = setTimeout(() => liveAutoTurn(g, dir), 220);
      }
    } else {
      clearTimeout(g.turnTimer);
      g.turnTimer = 0;
      g.edgeDirection = 0;
      if (g.crossSpread) g.crossSpread.landedInEdge = false;
    }
    if (g.crossSpread && !g.turning && !g.crossSpread.landedInEdge) {
      const point = sourcePointAt(ev.clientX, ev.clientY, { skipNonBody: g.crossSpread.skipNonBody, reader: r });
      if (point) {
        try {
          const anchor = rangeAnchorFromPoints(r, g.crossSpread.fixed, point);
          if (anchor?.quote.trim()) {
            r.selection = anchor;
            r.selectionPlacement = { block_id: point.block_id, offset: point.offset, trigger: "range" };
            r.paintSelection();
          }
        } catch (error) {
          r.status(error.message, { error: true });
        }
      }
    }
  });
  let selectionFrame;
  installSelectionDragRecovery(r);
  const endSelectionGesture = (ev) => {
    if (!r.selecting) return;
    const gesture = r.wordGesture;
    clearTimeout(gesture?.turnTimer);
    gesture?.controller.abort();
    const crossAnchor = gesture?.crossSpread && r.selection?.quote?.trim() ? r.selection : null;
    const crossPlacement = crossAnchor ? r.selectionPlacement : null;
    r.suppressWordClick = Boolean(gesture?.moved || ev.type === "pointercancel" || getSelection()?.toString() || crossAnchor);
    r.wordGesture = null;
    r.selecting = false;
    cancelAnimationFrame(selectionFrame);
    selectionFrame = requestAnimationFrame(() => {
      if (crossAnchor) {
        r.choose(crossAnchor);
        if (crossPlacement) r.selectionPlacement = crossPlacement;
      } else {
        r.captureSelection();
      }
      r.positionSelection();
    });
  };
  r.scope.on(document, "pointerup", endSelectionGesture);
  r.scope.on(document, "pointercancel", endSelectionGesture);
  r.scope.on(document, "scroll", schedulePosition, {
    capture: true,
    passive: true,
  });
  r.scope.on(window, "resize", schedulePosition, { passive: true });
  r.scope.on(window.visualViewport, "resize", schedulePosition, {
    passive: true,
  });
  const menuResize = new ResizeObserver(schedulePosition);
  menuResize.observe($("#reading-selection"));
  r.scope.cleanup(() => {
    clearTimeout(r.wordGesture?.turnTimer);
    r.wordGesture?.controller.abort();
    r.wordGesture = null;
    cancelAnimationFrame(positionFrame);
    cancelAnimationFrame(selectionFrame);
    menuResize.disconnect();
    r.selectedTextRanges = [];
  });
  r.scope.on(document, "copy", (ev) => {
    if (!r.selection || r.selection.kind === "image" ||
        document.activeElement?.closest('input,textarea,select,[contenteditable="true"]')) return;
    if (!ev.clipboardData) return;
    ev.clipboardData.setData("text/plain", r.selection.quote);
    ev.preventDefault();
  });
  r.scope.on(document, "keydown", (ev) => {
    if (
      ev.target.closest('input,textarea,select,[contenteditable="true"]') ||
      ev.altKey ||
      ev.ctrlKey ||
      ev.metaKey ||
      getSelection()?.toString()
    )
      return;
    if (ev.key === "Escape") r.cancelHighlight();
  });
  r.scope.cleanup(() => {
    clearSelectionOverlay($("#article"));
    for (const controller of r.pending.values()) controller.cancel();
    r.pending.clear();
  });
  r.selectionAction("lookup", "查词", anchor => {
    const part = anchorSegments(anchor)[0];
    const trigger = $$("#article .source-unit").find(el => el.dataset.sourceBlock === part.block_id && +el.dataset.sourceStart <= part.start && +el.dataset.sourceEnd > part.start);
    if (!trigger) return;
    if (anchor.quote.length > 96 || anchorSegments(anchor).length !== 1) {
      toast("查词请选择同一段中的词或短语；长选区可使用翻译与语法分析。");
      return;
    }
    const targetAnchor = { ...anchor };
    r.clearSelection();
    r.suppressWordClick = false;
    r.lookup(targetAnchor.quote, trigger, targetAnchor);
  });
  r.selectionAction("copy", "复制", async () => {
    if (syncNativeSelection() && document.execCommand("copy")) {
      toast("已复制");
      return;
    }
    if (!r.selection || r.selection.kind === "image") {
      r.status("未能复制选区，请使用系统复制快捷键。", { error: true });
      return;
    }
    const prevFocus = document.activeElement;
    const area = document.createElement("textarea");
    area.readOnly = true;
    area.value = r.selection.quote;
    area.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none";
    document.body.append(area);
    let copied = false;
    try {
      area.focus({ preventScroll: true });
      area.select();
      copied = document.execCommand("copy");
    } finally {
      area.remove();
      if (prevFocus instanceof HTMLElement && prevFocus !== document.body && prevFocus.isConnected)
        prevFocus.focus({ preventScroll: true });
    }
    if (!copied && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(r.selection.quote);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (copied) toast("已复制");
    else r.status("未能复制选区，请使用系统复制快捷键。", { error: true });
  });
  r.selectionAction("extend-next", "延展到下一页", async (anchor) => {
    const target = r.pages?.nextSpreadIndex(1);
    if (target === null || target === undefined) {
      r.status("已到本篇末尾，无法继续向后延展。", { notice: true });
      return;
    }
    const turned = await r.pages.turn(target, false, "selection-extend", { keepSelection: true });
    if (!turned || r.scope.signal.aborted) return;
    const nextEnd = nextSelectableFragmentAfter(r, anchor);
    if (!nextEnd) {
      r.status("下一页没有可延展的正文文字。", { notice: true });
      r.renderSelection();
      return;
    }
    const first = anchorSegments(anchor)[0];
    const extended = rangeAnchorFromPoints(r, { block_id: first.block_id, offset: first.start }, nextEnd);
    if (extended?.quote.trim()) {
      r.choose(extended);
      r.selectionPlacement = { block_id: nextEnd.block_id, offset: nextEnd.offset, trigger: "range" };
      r.positionSelection();
    }
  });
  installSelectionHandles(r);
  r.enhancePop = async (pop, item, anchor, scope) => {
    if (!anchor) return;
    installContextPopup(r, pop, anchor, scope);
    const word = anchor.quote.normalize("NFKC");
    const singleWord = /^[A-Za-z]+(?:['’-][A-Za-z]+)*$/.test(word);
    let result = item;
    if (item.source !== "curated-term" && (!item.dictionary || (singleWord && !item.phonetic)) && word.trim() && word.length <= 96 && word.trim().split(/\s+/).length <= 6) {
      try {
        result = await api("/lookup", {
          method: "POST",
          body: { word, mark_unknown: false },
          signal: scope.signal,
        });
      } catch (err) {
        if (err.name === "AbortError") return;
      }
      if (scope.signal.aborted) return;
    }
    if (result?.dictionary) {
      item.dictionary = result.dictionary;
      pop.dictionaryRecord = result.dictionary;
      if (result !== item) r.renderDictionary?.(pop, item);
      r.emit("dictionary-record", { pop, item, anchor, dictionary: result.dictionary, record: result.dictionary, scope });
    }
    const pronunciation = document.createElement("div");
    pronunciation.className = "word-pronunciation";
    pronunciation.innerHTML = `${singleWord && result?.phonetic ? `<span data-word-ipa>/${e(result.phonetic.replace(/^\[|\]$|^\/|\/$/g, ""))}/</span>` : ""}${r.ctx.enabled("tts") ? '<button type="button" data-word-speak>听发音</button>' : ""}`;
    ($(".word-card-title", pop) || $("h3", pop)).after(pronunciation);
    scope.on(pronunciation, "click", (ev) => {
      if (ev.target.closest("[data-word-speak]")) r.speech?.toggleWord(anchor);
    });
    setReadingAction($("[data-word-speak]", pronunciation), "sound", "发音", "听发音");
    r.emit("speech-controls");
  };
}
