import { actionIcon } from "./reading-action-icons.js";
import { sameSelection } from "./source-selection.js";
import { renderDictionaryCard, renderContextSentence } from "./dictionary-card.js";
import { anchorFromDOMRange } from "./selection-range.js";
import { ReaderInteraction } from "./reader-state.js";
import { AnchoredCard } from "./anchored-card.js";
import { $, $$, e, api, Scope, local, toast, errorBox } from "./core.js";
import { ReadingPages } from "./pagination.js";
import { captureAnnotationLayout, updateAnnotationLayout, captureRetainedWordLayout, reconcileRetainedWordLayout } from "./annotation-layout.js";
import { setupReadingInteractions } from "./reading-interactions.js";
import { installReadingTraces } from "./reading-traces.js";
import {
  readerShell,
  installReaderChrome,
  installReaderEnding,
  installCoreReaderTools,
  readerIcon,
  readerToolLabels,
} from "./reader-chrome.js";
import { installReaderGuides } from "./reader-guides.js";
import { installReaderFootnotes } from "./reader-footnotes.js";
import { aiReadingReturn, forgetAIReadingReturn } from "./ai-setup-guard.js";

function bboxOverlapArea(a, b, pad = 2) {
  if (!Array.isArray(a) || a.length !== 4 || !a.every(Number.isFinite) ||
      !Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite))
    return -1;
  if (b[2] < a[0] - pad || b[0] > a[2] + pad || b[3] < a[1] - pad || b[1] > a[3] + pad)
    return -1;
  const dx = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const dy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return dx * dy;
}

function findQuoteRange(text, quote, hintStart = 0) {
  if (typeof text !== "string" || typeof quote !== "string" || !quote.trim()) return null;
  const hint = Number.isFinite(hintStart) ? hintStart : 0;
  let best = null, bestDist = Infinity;
  const consider = (start, end) => {
    const dist = Math.abs(start - hint);
    if (dist < bestDist) {
      bestDist = dist;
      best = { start, end };
    }
  };
  for (const needle of quote === quote.trim() ? [quote] : [quote, quote.trim()]) {
    let from = 0;
    while (true) {
      const idx = text.indexOf(needle, from);
      if (idx < 0) break;
      consider(idx, idx + needle.length);
      from = idx + 1;
    }
    if (best) return best;
  }
  const tokens = quote.trim().split(/\s+/);
  if (!tokens.length) return null;
  const pattern = new RegExp(
    tokens.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"),
    "g",
  );
  let match;
  while ((match = pattern.exec(text)) !== null) {
    consider(match.index, match.index + match[0].length);
    if (match[0].length === 0) pattern.lastIndex++;
  }
  return best;
}

export class Reader {
  constructor(ctx, scope, doc, handoff = null) {
    this.ctx = ctx;
    this.scope = scope;
    this.doc = doc;
    this.sourceBlocks = handoff?.pages.r.sourceBlocks || doc.blocks;
    this.interaction = new ReaderInteraction(this);
    this.anchoredCard = new AnchoredCard(this);
    this.lookups = 0;
    this.panelScope = null;
    this.panelId = null;
    this.search = "";
    this.selection = null;
    this.restoring = true;
    this.handoff = handoff;
    this.collectionsSeed = handoff?.pages.r.collectionsSeed;
  }
  async mount() {
    const d = this.doc;
    document.body.classList.add("reading");
    $("#header-context").textContent = d.title;
    document.body.classList.add("paged-reading");
    this.ctx.root.innerHTML = readerShell(d, this.ctx.enabled("progress"), this.ctx.returnToStudyHash || "#/");
    this.events = new EventTarget();
    this.emit = (name, detail) => this.events.dispatchEvent(new CustomEvent(name, { detail }));
    this.on = (name, fn) => this.scope.on(this.events, name, fn);
    installReaderChrome(this);
    setupReadingInteractions(this);
    await this.ctx.run("prepare-reading", this);
    if (this.scope.signal.aborted) return;
    this.on("annotations-change", () => {
      // Reapply occurrence feedback to the unchanged source. No server request,
      // global mastery change or whole-book reload is needed.
      this.annotationDrawPromise = this.draw({preserveLayout: true});
      this.annotationDrawPromise.catch(error => {
        if (error.name !== "AbortError") this.status(error.message, {error: true});
      });
    });
    this.pages = new ReadingPages(this);
    let initialAnchor = null;
    if (!this.handoff) {
      const searchHighlight = local.get(`search-highlight:${d.id}`);
      if (searchHighlight) {
        local.remove(`search-highlight:${d.id}`);
        this.search = String(searchHighlight).slice(0, 120);
      }
      const queuedJump = local.get(`jump:${d.id}`);
      const pendingPos = local.get(`position-pending:${d.id}`);
      if (queuedJump) {
        initialAnchor = queuedJump;
      } else if (pendingPos) {
        initialAnchor = pendingPos;
        this.initialAnchorApplied = true;
      } else if (this.initialProgress?.anchor) {
        initialAnchor = this.initialProgress.anchor;
        this.initialAnchorApplied = true;
      } else if (typeof this.initialProgress?.scroll_ratio === "number" && this.initialProgress.scroll_ratio > 0) {
        initialAnchor = { ratio: this.initialProgress.scroll_ratio };
        this.initialAnchorApplied = true;
      }
    }
    await this.draw({ initialAnchor });
    const s = this.scope;
    s.on($(".density-control"), "click", (ev) => {
      const b = ev.target.closest("[data-density]");
      if (b) this.density(+b.dataset.density);
    });
    s.on($("#article"), "click", (ev) => {
      if (this.suppressWordClick || this.selecting || ev.detail > 1 || window.getSelection()?.toString()) return;
      const el = ev.target.closest("[data-annotation]");
      if (el && ev.altKey && this.quickDismissAnnotation?.(el, ev)) return;
      this.activateCardTarget(ev.target, ev.clientX, ev.clientY);
    });
    s.on($("#article"), "keydown", (ev) => {
      if (
        (ev.key === "Enter" || ev.key === " ") &&
        ev.target.matches("[data-annotation],[data-word]")
      ) {
        ev.preventDefault();
        this.suppressWordClick = false;
        if (ev.target.matches("[data-annotation]")) this.pop(ev.target);
        else
          this.lookup(
            ev.target.dataset.word,
            ev.target,
            this.anchorFor(
              ev.target.dataset.sourceBlock,
              +ev.target.dataset.sourceStart,
              +ev.target.dataset.sourceEnd,
            ),
          );
      }
    });
    s.on(document, "selectionchange", () => this.captureSelection());
    installReaderEnding(this);
    installReaderGuides(this);
    installReaderFootnotes(this);
    s.on($("#archive-reading"), "click", async (ev) => {
      try {
        await api(
          `/documents/${d.id}/${this.doc.archived ? "restore" : "archive"}`,
          { method: "POST" },
        );
        this.doc.archived = !this.doc.archived;
        ev.target.textContent = this.doc.archived ? "移回书架" : "归档";
        toast(this.doc.archived ? "已归档，笔记和书签仍保留" : "已移回书架");
      } catch (err) {
        toast(err.message, { error: true });
      }
    });
    if (d.chapters.length) {
      const currentChapter = d.chapters.findIndex(ch => ch.doc_id === d.id);
      $("#chapter-nav").innerHTML = d.chapters
        .map((ch, i) =>
          Math.abs(i - currentChapter) === 1
            ? `<a class="button" data-chapter="${ch.doc_id}" href="#/read/${ch.doc_id}">${i < currentChapter ? "← 上一章" : "下一章 →"}</a>`
            : "",
        )
        .join(" ");
      s.on($("#chapter-nav"), "click", (ev) => this.followChapterLink(ev));
    }
    this.tool("outline", "目录", () => this.outline());
    s.cleanup(() => {
      this.panelScope?.dispose();
      this.closePop({ force: true });
      document.body.classList.remove("reading", "immersive", "paged-reading");
    });
    try {
      this.assists = await api(`/documents/${d.id}/assists`, {
        signal: s.signal,
      });
    } catch (err) {
      if (err.name !== "AbortError")
        this.status("阅读痕迹暂时无法加载，正文仍可阅读", {error: true});
    }
    if (s.signal.aborted) return;
    await this.ctx.run("read", this);
    if (s.signal.aborted) return;
    installReadingTraces(this);
    installCoreReaderTools(this);
    // A physical boundary turn has an explicit first/last-spread landing.
    // Old resume state must not replace it while optional tools are mounting.
    const selector = this.handoff ? null : local.get(`jump:${d.id}`);
    if (selector) {
      local.remove(`jump:${d.id}`);
      // The first draw already opened at the start. Going there again would
      // pull back a reader who turned the page while the tools were loading.
      const start = selector.ratio === 0 && !selector.block_id && !selector.quote && !selector.pdf_source;
      if (!start) await this.restore(selector, { automatic: selector.resume_position === true, mark: !selector.resume_position && !selector.footnote, alignStart: selector.resume_position === true });
      if (selector.footnote && selector.block_id) local.set("footnote-flash", { doc_id: d.id, block_id: selector.block_id, start: selector.start || 0, isBack: Boolean(selector.footnote_back) });
    }
    if (s.signal.aborted) return;
    await this.pages.observeViewport();
    if (s.signal.aborted) return;
    const translationJump = this.handoff ? null : local.get(`translation-jump:${d.id}`);
    if (translationJump) {
      local.remove(`translation-jump:${d.id}`);
      const saved = this.assists.find((a) => a.id === translationJump);
      if (saved) this.showTranslation?.(saved);
    }
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (s.signal.aborted) return;
        this.restoring = false;
        this.pages.markStable();
        // Explicit directory/note jumps are a new reading position, not merely
        // resuming the old one. Persist after the initial restore guard lifts.
        if (selector || this.handoff || this.resumePositionMapped) this.emit("position");
        this.resumePositionMapped = false;
        this.handoff = null;
        $(".reader")?.setAttribute("data-ready", "true");
        $(".reader").dataset.readyMs = (
          performance.now() - this.ctx.readStarted
        ).toFixed(1);
        this.emit("reader-ready");
        const returning = aiReadingReturn();
        if (returning?.doc_id === d.id) {
          forgetAIReadingReturn();
          if (this.sourceParts(returning.anchor)) this.choose(returning.anchor);
        }
      }),
    );
    local.set("last-document", d.id);
    if (d.chapter) local.set(`book-chapter:${d.chapter.book_id}`, d.id);
  }
  tool(id, label, fn) {
    const button = document.createElement("button");
    button.id = `tool-${id}`;
    const primary = Object.hasOwn(readerToolLabels, id);
    button.setAttribute("aria-label", label);
    button.title = label;
    button.className = primary ? "reader-icon" : "reader-secondary-tool";
    button.innerHTML = primary
      ? `${readerIcon(id)}<span aria-hidden="true">${readerToolLabels[id]}</span>`
      : e(label);
    button.dataset.tool = id;
    button.setAttribute("aria-pressed", "false");
    if (primary) {
      button.setAttribute("aria-expanded", "false");
      button.setAttribute("aria-haspopup", "dialog");
      button.setAttribute("aria-controls", "tool-panel");
    }
    $(primary ? "#reader-actions" : "#reader-extra-tools").append(button);
    this.scope.on(button, "click", () =>
      Promise.resolve(fn()).catch((err) => toast(err.message, { error: true })),
    );
    return button;
  }
  async panel(id, title, html, mount, options = {}) {
    if (this.panelId === id) {
      this.closePanel();
      return null;
    }
    this.closePop();
    this.panelScope?.dispose();
    this.panelScope = new Scope();
    const scope = this.panelScope;
    this.panelId = id;
    this.panelClose = options.onClose;
    this.positionSelection?.();
    const el = $("#tool-panel");
    el.classList.toggle("reading-drawer", ["appearance", "typography", "more"].includes(id));
    el.dataset.panel = id;
    el.innerHTML = `<div class="panel-header"><h2>${e(title)}</h2><button class="icon-button" aria-label="关闭侧栏">×</button></div><div class="panel-content">${html}</div>`;
    el.hidden = false;
    $("#panel-dismiss").hidden = false;
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", title);
    $$("#reader-actions [data-tool]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.tool === id));
      b.setAttribute("aria-expanded", String(b.dataset.tool === id));
    });
    scope.on($(".panel-header button", el), "click", () => this.dismissPanel());
    if (id === "outline")
      this.mountBookmarkList?.($(".panel-content", el), scope);
    try {
      await mount?.($(".panel-content", el), scope);
    } catch (err) {
      if (!scope.signal.aborted) {
        $(".panel-content", el).insertAdjacentHTML("afterbegin", errorBox(err));
      }
    }
    return scope;
  }
  dismissPanel() {
    const onClose = this.panelClose;
    this.closePanel();
    onClose?.();
  }
  closePanel() {
    this.panelScope?.dispose();
    this.panelScope = null;
    this.panelId = null;
    this.panelClose = null;
    this.emit?.("reading-uncovered");
    this.positionSelection?.();
    $("#tool-panel").hidden = true;
    $("#panel-dismiss").hidden = true;

    $$("#reader-actions [data-tool]").forEach((b) => {
      b.setAttribute("aria-pressed", "false");
      b.setAttribute("aria-expanded", "false");
    });
  }
  outline() {
    if (this.pdfTools) return this.pdfTools.outline();
    const bookHeader = this.book
      ? `<p class="muted"><a href="#/book/${this.book.id}">${e(this.book.title)}</a> · ${this.doc.chapters.length} 章</p>`
      : "";
    const chapters = this.doc.chapters.length > 1 ? this.doc.chapters : null;
    const headings = chapters ? [] : this.doc.blocks.filter((b) => b.type === "heading");
    const section = chapters ? null : this.currentHeading(headings);
    const mark = (current) => (current ? 'class="toc-link active" aria-current="true"' : 'class="toc-link"');
    const entries = chapters
      ? chapters.map(
          (ch) =>
            `<a ${mark(ch.doc_id === this.doc.id)} data-chapter="${ch.doc_id}" href="#/read/${ch.doc_id}">${ch.idx + 1}. ${e(ch.title)}</a>`,
        )
      : headings.map((b) => `<button ${mark(b === section)} data-jump="${b.id}">${e(b.text)}</button>`);
    this.panel(
      "outline",
      "阅读目录",
      bookHeader + (entries.join("") || '<p class="muted">这是一篇短文，可以直接从头阅读。</p>'),
      (el, s) => {
        const current = $("[aria-current]", el);
        if (current) {
          const panel = $("#tool-panel"), view = panel.getBoundingClientRect(), row = current.getBoundingClientRect();
          panel.scrollTop += row.top + row.height / 2 - (view.top + view.height / 2);
        }
        s.on(el, "click", (ev) => {
          this.followChapterLink(ev);
          const heading = ev.target.closest("[data-jump]");
          if (!heading) return;
          this.recordJumpReturn();
          this.focus.close();
          this.restore({ block_id: heading.dataset.jump, start: 0 }, { alignStart: true });
        });
      },
    );
  }
  currentHeading(headings) {
    const visible = (this.visibleSource() || this.position()).block_id;
    const read = new Set(this.doc.blocks.slice(0, this.doc.blocks.findIndex((b) => b.id === visible) + 1));
    return headings.filter((b) => read.has(b)).at(-1);
  }
  // Chapter links stay real links, so a modified click can still open a window.
  followChapterLink(ev) {
    const link = ev.target.closest("[data-chapter]");
    if (!link || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    ev.preventDefault();
    const id = +link.dataset.chapter;
    this.recordJumpReturn();
    if (id === this.doc.id) {
      this.focus.close();
      this.restore({ ratio: 0 }, { mark: false });
      return;
    }
    if (local.set(`jump:${id}`, { ratio: 0 })) this.ctx.navigate(`#/read/${id}`);
  }
  highlight(text) {
    if (!this.search) return e(text);
    const safe = this.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return text
      .split(new RegExp(`(${safe})`, "ig"))
      .map((s, i) => (i % 2 ? `<mark class="search-hit">${e(s)}</mark>` : e(s)))
      .join("");
  }
  draw({preserveLayout = false, signal = null, refreshAnchor = null, initialAnchor = null, alignStart = false} = {}) {
    const position = initialAnchor || this.pages.position();
    const cardAnchor = this.popElement && this.isAnchorVisible(this.popAnchor) ? this.popAnchor : null;
    const displaced = preserveLayout && cardAnchor && !this.pages.displayPending &&
      this.pages.validAnchor(position) && this.pages.spreadFor(position) !== this.pages.index &&
      !this.isAnchorVisible(position);
    const retainedAnchor = this.pages.pendingRetainedAnchor || null;
    this.pages.pendingRetainedAnchor = null;
    const liveReflow = preserveLayout && !displaced && this.pages.wordReflow.eligible();
    const retained = preserveLayout && !displaced && !liveReflow ? captureRetainedWordLayout(this.pages, retainedAnchor) : null;
    const layout = preserveLayout && !displaced && !liveReflow && !retained
      ? captureAnnotationLayout(this.pages) || this.pages.annotationLayout
      : null;
    this.doc.blocks = this.collectionsController?.applyAnnotations(this.sourceBlocks) || this.sourceBlocks;
    this.pages.indexSource({preserveAnnotations: liveReflow || Boolean(retained)});
    if (!liveReflow && !retained) this.pages.annotationLayout = layout
      ? updateAnnotationLayout(layout, this.annotations)
      : null;
    const repack = displaced || (layout && !this.pages.annotationLayout);
    const anchor = (!displaced && repack && (refreshAnchor || this.captureView().visibleAnchor)) || position;
    const prepared = this.handoff?.pages;
    const fallbackReflow = () => {
      if (signal?.aborted || this.scope.signal.aborted) return false;
      this.pages.annotationLayout = null;
      return this.pages.reflow(this.pages.position(), { reason: "annotation" });
    };
    const directRefreshAlign = Boolean(
      refreshAnchor && !liveReflow && !repack && alignStart && !this.doc.pdf,
    );
    const ready = retained
      ? reconcileRetainedWordLayout(this.pages, retained).then(
          (updated) => (updated ? true : fallbackReflow()),
          () => fallbackReflow(),
        )
      : liveReflow
        ? this.pages.wordReflow.update().then((updated) =>
            updated ? true : fallbackReflow(),
          )
        : prepared && !this.handoff.adopted
      ? (this.handoff.adopted = true, this.pages.adopt(prepared))
      : this.pages.reflow(directRefreshAlign ? refreshAnchor : anchor, {
        reason: preserveLayout ? "annotation" : "source",
        alignment: repack || directRefreshAlign ? "source" : null,
        keepVisible: repack ? cardAnchor : null,
        signal: repack || directRefreshAlign ? signal : null,
      });
    $("#annotation-meta").textContent =
      `${this.doc.annotation_count} 处辅助理解`;
    $("#density-hint").textContent = this.doc.forced_count
      ? `${this.doc.automatic_count} 处自动辅助 + ${this.doc.forced_count} 处你保留的注释；保留词不会占用自动辅助名额。`
      : this.doc.automatic_count < this.doc.automatic_budget
        ? "当前档位的可用注释已全部显示；‘多’会扩大词汇解释范围。"
        : window.matchMedia?.("(max-width: 959px), (pointer: coarse)")?.matches
          ? "轻点词注查看释义，长按文字可选取、查词。"
          : "单击单词查阅或反馈；拖选文字使用浮动工具条。";

    $$("[data-density]").forEach((b) => {
      const active = +b.dataset.density === this.doc.density;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", String(active));
    });
    return refreshAnchor && !liveReflow && !repack && !directRefreshAlign
      ? ready.then(() => this.restore(refreshAnchor, {automatic: true, mark: false, signal, alignStart}))
      : ready;
  }
  async refresh(density, {pdfBackground = false, nextDocument = null, preserveLayout = false, alignStart = false} = {}) {
    if (this.scope.signal.aborted) return;
    if (pdfBackground && (this.restoring || !this.pdfCanRefresh?.())) return false;
    const refresh = this.interaction.beginRefresh();
    let restoredPosition = false;
    try {
      const doc = nextDocument || await api(
        `/documents/${this.doc.id}?compact=true${density !== undefined ? "&density=" + density : ""}`,
        { signal: refresh.signal },
      );
      if (refresh.signal.aborted) return false;
      if (doc.id !== this.doc.id || (pdfBackground && !this.pdfCanRefresh?.())) return false;
      if (pdfBackground && doc.density !== this.doc.density) return false;
      let anchor = this.captureView().visibleAnchor || this.position();
      if (pdfBackground && doc.pdf && anchor.pdf_source && doc.version !== this.doc.version) {
        // A live position is not a stored quotation. Stamp only a proven mapping
        // so leaving immediately after refresh cannot persist the old revision.
        anchor = this.pdfTools?.normalizedPosition(anchor, doc) || anchor;
      }
      if (doc.pdf && anchor.pdf_source && !this.pdfAnchorBlock(anchor, doc)) {
        const position = pdfBackground && this.pdfTools?.normalizedPosition(anchor, doc);
        if (!position) return false;
        anchor = position;
      }
      if (pdfBackground && doc.version === this.doc.version && doc.density === this.doc.density) {
        this.doc.pdf = doc.pdf;
        this.doc.chapters = doc.chapters;
        this.emit("pdf-prose");
        return true;
      }
      preserveLayout &&= doc.version === this.doc.version;
      this.doc = doc;
      this.sourceBlocks = doc.blocks;
      if (doc.pdf) this.emit("pdf-prose");
      const anchored = preserveLayout && this.pages.wordReflow.eligible();
      await this.draw({preserveLayout, signal: refresh.signal, refreshAnchor: anchor, alignStart});
      if (anchored && !this.popElement) await this.pages.wordReflow.flush({reconcile:true});
      if (refresh.signal.aborted) return false;
      restoredPosition = pdfBackground;
      return true;
    } catch (err) {
      if (err.name === "AbortError" && refresh.signal.aborted) return false;
      throw err;
    } finally {
      if (refresh.signal.aborted) {
        refresh.detach();
      } else {
        requestAnimationFrame(() => {
          refresh.detach();
          if (!this.scope.signal.aborted && !refresh.signal.aborted) {
            refresh.complete();
            this.pages.markStable();
            if (restoredPosition) this.emit("position");
          }
        });
      }
    }
  }
  async density(value) {
    const buttons = $$("[data-density]");
    buttons.forEach((b) => (b.disabled = true));
    $("#reader-save").textContent = "正在调整辅助…";
    try {
      await api("/profile", { method: "PATCH", body: { density: value } });
      if (this.scope.signal.aborted) return;
      this.ctx.profile.density = value;
      this.ctx.invalidateReadingPrefetch?.();
      await this.refresh(value);
      if (!this.scope.signal.aborted)
        $("#reader-save").textContent = "辅助偏好已自动保存";
    } catch (err) {
      if (err.name !== "AbortError") toast(err.message, { error: true });
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  }
  position() {
    return this.pages?.position() || { ratio: 0 };
  }
  sourceParts(anchor) {
    if (!anchor || (anchor.version !== undefined && anchor.version !== this.doc.version)) return null;
    const parts = anchor.segments?.length ? anchor.segments : [anchor];
    const valid = parts.every(part => {
      const block = this.doc.blocks.find(b => b.id === part.block_id);
      const pdf = part.pdf_source || anchor.pdf_source;
      if (pdf && (!this.doc.pdf ||
          (pdf.source_sha256 && pdf.source_sha256 !== this.doc.pdf.source_sha256) ||
          (pdf.book_id != null && String(pdf.book_id) !== String(this.doc.pdf.book_id)))) return false;
      return block && Number.isInteger(part.start) && Number.isInteger(part.end) &&
        part.start >= 0 && part.end >= part.start && part.end <= block.text.length &&
        (part.version === undefined || part.version === this.doc.version) &&
        (!part.quote || part.quote === block.text.slice(part.start, part.end));
    });
    return valid ? parts : null;
  }
  visibleSource(within = null) {
    const article = $("#article"), parts = within ? this.sourceParts(within) : null;
    if (!article || (within && !parts)) return null;
    let fallback = null;
    for (const node of article.querySelectorAll(".page-leaf [data-block]")) {
      if (node.closest(".reflow-moving,[aria-hidden='true']")) continue;
      const id = node.dataset.block, start = +node.dataset.start, end = +node.dataset.end;
      if (!id || !Number.isInteger(start) || !Number.isInteger(end) || !this.pages?.blocks?.get(id)) continue;
      if (parts) {
        const match = parts.find(p => p.block_id === id && (start === end
          ? p.start === start && p.end === end
          : p.start === p.end ? p.start >= start && p.start < end : p.start < end && p.end > start));
        if (!match) continue;
        return this.anchorFor(id, Math.max(start, match.start), Math.max(start, match.start));
      }
      if (start < end) return this.anchorFor(id, start, start);
      fallback ??= this.anchorFor(id, start, start);
    }
    return fallback;
  }
  captureView({within} = {}) {
    const copy = value => value ? structuredClone(value) : null;
    return {
      documentId: this.doc.id, sourceVersion: this.doc.version,
      layoutEpoch: this.pages?.layoutEpoch,
      visibleAnchor: this.visibleSource(within),
      readingAnchor: copy(this.position()), selectionAnchor: copy(this.selection),
      // Mounted source ranges can extend beyond the clipped paper. Callers
      // must use visibleAnchor/isAnchorVisible for physical visibility.
      fragments: [...($("#article")?.querySelectorAll("[data-block]") || [])].map(node =>
        ({block_id: node.dataset.block, start: +node.dataset.start, end: +node.dataset.end})),
    };
  }
  isAnchorVisible(anchor) {
    return Boolean(anchor && this.visibleSource(anchor));
  }
  pdfAnchorRange(block, anchor) {
    return findQuoteRange(block?.text, anchor?.quote, anchor?.start);
  }
  pdfAnchorBlock(anchor, doc = this.doc) {
    if (!doc.pdf || !anchor?.pdf_source) return doc.blocks.find(b => b.id === anchor?.block_id);
    if (anchor.segments?.length) anchor = { ...anchor, ...anchor.segments[0], segments: [] };
    const source = anchor.pdf_source;
    if (source.source_sha256 && source.source_sha256 !== doc.pdf.source_sha256) return null;
    const samePage = doc.blocks.filter(b => b.source?.page_number === source.page_number);
    const exactBbox = samePage.filter(b =>
      Array.isArray(source.bbox) && Array.isArray(b.source?.bbox) &&
      source.bbox.length === 4 && b.source.bbox.length === 4 &&
      source.bbox.every((n, i) => Number.isFinite(n) && Math.abs(n - b.source.bbox[i]) <= .1));
    if (anchor.kind === "image") {
      return exactBbox.find(b => b.id === anchor.block_id) || (exactBbox.length === 1 ? exactBbox[0] : null);
    }
    const quote = anchor.quote;
    const exactMatches = exactBbox.filter(b =>
      anchor.version === doc.version || !quote || findQuoteRange(b.text, quote, anchor.start));
    if (exactMatches.length) {
      return exactMatches.find(b => b.id === anchor.block_id) ||
        (exactMatches.length === 1 ? exactMatches[0] : null);
    }
    const overlaps = samePage
      .map(b => ({ b, area: bboxOverlapArea(source.bbox, b.source?.bbox, 2) }))
      .filter(({ b, area }) => area >= 0 && (!quote || findQuoteRange(b.text, quote, anchor.start)));
    if (overlaps.length) {
      const byId = overlaps.find(({ b }) => b.id === anchor.block_id);
      if (byId) return byId.b;
      if (overlaps.length === 1) return overlaps[0].b;
      overlaps.sort((x, y) => y.area - x.area);
      return overlaps[0].b;
    }
    if (quote?.trim()) {
      const pageMatches = samePage.filter(b => findQuoteRange(b.text, quote, anchor.start));
      if (pageMatches.length) {
        return pageMatches.find(b => b.id === anchor.block_id) ||
          (pageMatches.length === 1 ? pageMatches[0] : null);
      }
    }
    return null;
  }
  async restore(anchor, {automatic = false, mark = !automatic, signal, alignStart = false} = {}) {
    if (signal?.aborted || this.scope.signal.aborted) return false;
    if (automatic && this.handoff) return false;
    let unprovenPosition = false;
    if (automatic && this.doc.pdf && anchor?.pdf_source &&
        anchor.version !== this.doc.version && anchor.kind !== "image") {
      const position = await this.pdfTools?.retainedPosition(anchor);
      if (position === false || signal?.aborted || this.scope.signal.aborted) return false;
      if (position) {
        anchor = position;
        this.resumePositionMapped = true;
      } else unprovenPosition = true;
    }
    if (anchor?.segments?.length) anchor = { ...anchor, ...anchor.segments[0], segments: [] };
    if (this.doc.pdf && anchor?.pdf_source && (unprovenPosition || anchor.pdf_historical || !this.pdfAnchorBlock(anchor))) {
      if (automatic) {
        // OCR may replace regions while keeping the source page. Resume there
        // without treating an approximate position as a relocated quotation.
        const source = anchor.pdf_source;
        const sameSource = (!source.source_sha256 || source.source_sha256 === this.doc.pdf.source_sha256) &&
          (source.book_id == null || String(source.book_id) === String(this.doc.pdf.book_id));
        const block = sameSource && this.doc.blocks.find(b => b.source?.page_number === source.page_number);
        return this.pages.restore(block ? { block_id: block.id, start: 0 } : { ratio: anchor.ratio || 0 }, false, {signal});
      }
      if (!automatic && this.pdfTools) {
        this.pdfTools.openOriginal(anchor.pdf_source);
        this.status("旧引用已保留，已打开对应原页区域。");
      }
      return Promise.resolve(false);
    }
    if (this.doc.pdf && anchor?.pdf_source) {
      const block = this.pdfAnchorBlock(anchor);
      if (anchor.kind !== "image" && anchor.quote) {
        const exactSame =
          anchor.version === this.doc.version &&
          block.id === anchor.block_id &&
          typeof anchor.start === "number" &&
          typeof anchor.end === "number" &&
          block.text.slice(anchor.start, anchor.end) === anchor.quote;
        const range = exactSame
          ? { start: anchor.start, end: anchor.end }
          : this.pdfAnchorRange(block, anchor);
        anchor = {
          ...anchor,
          block_id: block.id,
          start: range ? range.start : 0,
          end: range ? range.end : 0,
        };
      } else {
        anchor = { ...anchor, block_id: block.id };
      }
    }
    return this.pages.restore(anchor || { ratio: 0 }, mark, {signal,
      alignment: alignStart && this.pages.validAnchor(anchor) ? automatic && this.pages.count > 1 ? 'spread' : 'source' : null});
  }
  captureSelection() {
    if (this.selecting) { this.paintSelection(); return; }
    if (this.adjustingSelection || this.aiSetupOpen) return;
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const element = node => node.nodeType === 1 ? node : node.parentElement;
    const image = element(range.startContainer)?.closest("#article [data-pdf-object]");
    if (image && image === element(range.endContainer)?.closest("[data-pdf-object]")) {
      const block = this.doc.blocks.find(b => b.id === image.dataset.block);
      if (block) this.choose(this.anchorFor(block.id, 0, block.text.length), image);
      return;
    }
    let anchor;
    try { anchor = anchorFromDOMRange(this, range); }
    catch (error) { this.clearSelection({native: false}); this.status(error.message, {error: true}); return; }
    if (!anchor?.quote.trim()) return;
    if (sameSelection(this.selection, anchor)) { this.positionSelection(); return; }
    this.choose(anchor);
  }
  isCardTargetAt(target, clientX, clientY) {
    const element = target instanceof Element ? target : target?.parentElement;
    if (!element) return false;
    const button = element.closest(".bible-reference-button");
    if (button) {
      const rect = button.getBoundingClientRect();
      return clientX >= rect.left && clientX <= rect.right &&
        clientY >= rect.top && clientY <= rect.bottom;
    }
    if (!$("#article")?.contains(element)) return false;
    const unit = element.closest("[data-annotation]");
    if (unit) {
      return [...unit.getClientRects()].some(rect =>
        clientX >= rect.left && clientX <= rect.right &&
        clientY >= rect.top && clientY <= rect.bottom);
    }
    return Boolean(this.hasBibleCitationAt?.(element, clientX, clientY));
  }

  activateCardTarget(target, clientX, clientY) {
    const element = target instanceof Element ? target : target?.parentElement;
    if (!element) return false;
    if (element.closest(".bible-reference-button")) {
      return Boolean(this.openBibleCitationTarget?.(element));
    }
    if (!$("#article")?.contains(element)) return false;
    const annotation = element.closest("[data-annotation]");
    if (annotation) {
      this.suppressWordClick = false;
      this.selecting = false;
      if (!this.selection) window.getSelection?.()?.removeAllRanges?.();
      this.pop(annotation);
      return true;
    }
    if (this.openBibleCitationAt?.(element, clientX, clientY)) return true;
    // An open card treats a plain word like blank paper: close, do not look it up.
    if (this.popElement) {
      this.closePop();
      return true;
    }
    const unit = element.closest("[data-word]");
    if (!unit) return false;
    const anchor = this.anchorFor(
      unit.dataset.sourceBlock,
      +unit.dataset.sourceStart,
      +unit.dataset.sourceEnd,
    );
    if (!unit.dataset.word || !anchor) return false;
    void this.lookup(unit.dataset.word, unit, anchor);
    return true;
  }

  closePop(options) {
    return this.anchoredCard.close(options);
  }

  wordCardKey(anchor) {
    return anchor
      ? `word:${anchor.block_id}:${anchor.start}:${anchor.end}`
      : "word:selection";
  }

  renderWordPop(pop, scope, el, item, anchor) {
    pop.className = "annotation-pop";
    pop.dataset.annotationSource = item.source || "dictionary";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "注释详情");
    const labels = {
      dictionary: "词典释义 · 请结合上下文",
      model: "AI 注释 · 可核对",
      "context-rule": "本句语境规则",
      "phrase-rule": "常用表达",
      "dictionary-phrase": "表达释义 · 请结合上下文",
      "context-retained": "在这里保留的注释",
      "curated-term": "术语释义",
    };
    pop.innerHTML = `<header class="word-card-title"><h3>${e(item.text)}</h3><button class="close" aria-label="关闭注释">${actionIcon("close")}</button></header><div class="meta">${e(labels[item.source] || "词典释义")}</div><div class="meaning">${e(item.note || "词典中暂无释义")}</div><details class="word-gloss-detail"><summary>注释补充</summary><p class="muted">${e(item.detail || "通用释义仅供参考，可主动解释此处用法。")}</p></details>${item.target && item.source !== "curated-term" && !this.ctx.enabled("collections") ? '<footer><button data-verdict="known">已掌握 ✓</button><button data-verdict="unknown">保留注释</button></footer>' : ""}`;
    this.renderDictionary(pop, item);
    this.bindDictionaryPop(el, pop, item, anchor, scope);
  }

  pop(el, custom) {
    const item = custom || this.annotations[+el.dataset.annotation];
    if (!item) return this.closePop();
    const anchor = item.anchor ||
      (item.block ? this.anchorFor(item.block.id, item.start, item.end) : this.selection);
    return this.anchoredCard.open({
      key: this.wordCardKey(anchor),
      el,
      anchor,
      render: (pop, scope) => this.renderWordPop(pop, scope, el, item, anchor),
    });
  }

  renderDictionary(pop, item) {
    const anchor = item.anchor || this.popAnchor;
    renderDictionaryCard(pop, {...item, anchor});
    if (pop.dataset.annotationSource !== "bible") {
      renderContextSentence(pop, this.doc?.blocks, anchor);
    }
  }
  bindDictionaryPop(el, pop, item, anchor, scope) {
    scope.on(pop, "click", async (ev) => {
      const member = ev.target.closest("[data-dictionary-member]");
      if (member && anchor) {
        const start = anchor.start + Number(member.dataset.dictionaryMember);
        const end = start + Number(member.dataset.memberLength);
        const part = this.anchorFor(anchor.block_id, start, end);
        if (part?.quote) await this.lookup(part.quote, el, part);
        return;
      }
      const btn = ev.target.closest("[data-verdict]");
      if (!btn) return;
      $$("footer button", pop).forEach((b) => (b.disabled = true));
      try {
        const feedback = await api("/feedback", {
          method: "POST",
          body: { target: item.target, verdict: btn.dataset.verdict },
        });
        this.closePop();
        await this.refresh(undefined, {preserveLayout: true});
        toast(
          btn.dataset.verdict === "known"
            ? "已记住：减少这项注释"
            : "已记住：保留这项注释",
          {
            label: "撤销",
            run: async () => {
              await api("/feedback", {
                method: "POST",
                body: {
                  target: item.target,
                  verdict: feedback.previous || "reset",
                },
              });
              if (!this.scope.signal.aborted) await this.refresh(undefined, {preserveLayout: true});
            },
          },
        );
      } catch (err) {
        toast(err.message, { error: true });
        $$("footer button", pop).forEach((b) => (b.disabled = false));
      }
    });
    this.ctx.run("word", { reader: this, pop, item, anchor, scope });
    this.enhancePop(pop, item, anchor, scope).catch((err) => {
      if (err.name !== "AbortError") this.status(err.message, {error: true});
    });
    pop.focus({ preventScroll: true });
  }
  async lookup(word, el, anchor, { retry = false } = {}) {
    const key = this.wordCardKey(anchor);
    const opened = this.anchoredCard.open({
      key,
      el,
      anchor,
      state: "pending",
      toggle: !retry,
      render: pop => {
        pop.className = "annotation-pop";
        pop.dataset.annotationSource = "dictionary";
        pop.setAttribute("role", "dialog");
        pop.setAttribute("aria-label", "注释详情");
        pop.innerHTML = `<header class="word-card-title"><h3>${e(word)}</h3><button class="close" aria-label="关闭注释">${actionIcon("close")}</button></header><div class="meta">词典释义</div><p class="card-pending" role="status">正在查词…</p>`;
      },
    });
    if (!opened) return;
    const lookup = this.interaction.beginLookup(opened.scope.signal);
    try {
      const result = await api("/lookup", {
        method: "POST",
        body: { word, mark_unknown: false },
        signal: lookup.signal,
      });
      if (lookup.signal.aborted || this.selecting || this.suppressWordClick) return;
      this.lookups++;
      const item = {
        text: word,
        note: result.note,
        detail: result.detail,
        dictionary: result.dictionary,
        phonetic: result.phonetic,
        target: result.found ? result.lemma : "",
        source: "dictionary",
        anchor,
      };
      this.anchoredCard.update(key, {
        render: (pop, scope) => this.renderWordPop(pop, scope, el, item, anchor),
      });
    } catch (err) {
      if (err.name === "AbortError") return;
      this.anchoredCard.update(key, {
        render: (pop, scope) => {
          pop.className = "annotation-pop has-card-error";
          pop.dataset.annotationSource = "dictionary";
          pop.setAttribute("role", "dialog");
          pop.setAttribute("aria-label", "注释详情");
          pop.innerHTML = `<header class="word-card-title"><h3>${e(word)}</h3><button class="close" aria-label="关闭注释">${actionIcon("close")}</button></header><div class="meta">词典释义</div><p class="card-error" role="alert">查词失败：${e(err.message)}</p><button type="button" class="card-retry" data-lookup-retry>重试</button>`;
          scope.on($("[data-lookup-retry]", pop), "click", () =>
            this.lookup(word, el, anchor, { retry: true }));
        },
      });
    } finally {
      lookup.finish();
    }
  }
}
