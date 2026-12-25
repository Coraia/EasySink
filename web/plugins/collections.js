import { installReadingLearning } from "../reading-learning.js";
import { $, api, toast } from "../core.js";
import {
  applyMobileInPlaceGlossUpdate,
  isCompactSinglePage,
} from "../mobile-gloss-reflow.js";
import { sameSelection, containsSelection } from "../source-selection.js";
import { childScope, createCollectionsStore } from "../collections-store.js";
import {
  createMarkPainter,
  createAnnotationOverlay,
} from "../collections-marks.js";
import { mountCollectionsList, mountResurface } from "../collections-list.js";
import { mountCollectionWord } from "../collections-word.js";
import { adoptedExplanations } from "../collections-context.js";
import { installGlossQuickDismiss } from "../gloss-quick-dismiss.js";

const STATE_READINESS_MS = 1500;
const STATE_CATCH_UP_MS = 15000;
let unavailableNoticeShown = false;

// These writes change the glosses the server puts into the article itself.
const rewritesText = (path) =>
  ["/usage-feedback", "/undo", "/import", "/cleanup"].includes(path);

// The preparation owns a handled result, never a publishing continuation.
// It can start before the document exists and be consumed once by its reader.
function startStateRead(store, docId, owner, limit = STATE_READINESS_MS) {
  const scope = childScope(store.scope, owner),
    ownerSignal = owner?.signal || owner;
  let timer;
  const interrupted = new Promise((resolve, reject) => {
    const aborted = () =>
      reject(new DOMException("Collection read cancelled", "AbortError"));
    scope.signal.addEventListener("abort", aborted, { once: true });
    scope.cleanup(() => scope.signal.removeEventListener("abort", aborted));
    if (scope.signal.aborted) aborted();
    else
      timer = setTimeout(() => {
        // Settle first: fetch/body parsing may swallow cancellation.
        resolve({ late: true });
        scope.dispose();
      }, limit);
  });
  const result = (async () => {
    try {
      return await Promise.race([
        store.read(`/state/${encodeURIComponent(docId)}`, scope).then((payload) => {
          scope.signal.throwIfAborted();
          return { payload };
        }),
        interrupted,
      ]);
    } catch (error) {
      return { error };
    } finally {
      clearTimeout(timer);
      scope.dispose();
    }
  })();
  return {
    docId,
    scope,
    result,
    isCurrent: () => !ownerSignal?.aborted && !store.scope.signal.aborted,
  };
}

export function install(ctx) {
  let stylesheet = document.querySelector("link[data-collections-style]");
  if (!stylesheet) {
    stylesheet = document.createElement("link");
    stylesheet.rel = "stylesheet";
    stylesheet.href = new URL("../collections.css", import.meta.url).href;
    stylesheet.dataset.collectionsStyle = "";
    document.head.append(stylesheet);
  }
  const store = createCollectionsStore(),
    controllers = new Set();
  // Registered before any reader listens, so a neighbouring chapter prepared
  // again by a reader never starts from text fetched before this change.
  store.scope.on(store.events, "change", (event) => {
    const { path } = event.detail;
    if (["/resurface", "/export"].includes(path)) return;
    ctx.invalidateReadingPrefetch?.(null, { stateOnly: !rewritesText(path) });
  });

  function createController(reader) {
    const scope = childScope(store.scope, reader.scope),
      events = new EventTarget(),
      beforeLayout = !reader.pages;
    let prefetch = reader.preparation?.collectionsPrefetch;
    if (prefetch) {
      delete reader.preparation.collectionsPrefetch;
      if (prefetch.docId !== reader.doc.id || !prefetch.isCurrent()) {
        prefetch.scope.dispose();
        prefetch = null;
      }
    }
    const painter = createMarkPainter(reader),
      overlay = createAnnotationOverlay(reader);
    let state = { items: [], feedback: [] },
      generation = 0,
      requestScope,
      mounted = false,
      initial = true;
    let annotationSignature = "[]",
      markSignature = "[]";
    const publish = (payload, error = null, redraw = true, beforeDraw = null) => {
      if (scope.signal.aborted) return Promise.resolve();
      if (!Array.isArray(payload?.items) || !Array.isArray(payload?.feedback))
        throw new Error("收藏记录返回格式不完整，请重试");
      state = { items: payload.items || [], feedback: payload.feedback || [], usage_matches: payload.usage_matches || [] };
      reader.collectionsSeed = payload;
      controller.loaded = !error;
      controller.error = error;
      const adopted = adoptedExplanations(state);
      const nextAnnotations = JSON.stringify([
        adopted.map(value => [value.anchor, value.explanation.payload.meaning, value.explanation.payload.explanation]),
        state.usage_matches,
        state.feedback
          .filter(
            (value) =>
              value.anchor?.version === reader.doc.version &&
              (value.retained || value.understood === true),
          )
          .map((value) => [
            value.anchor,
            value.understood,
            value.retained,
            value.note,
            value.detail,
            value.target,
          ]),
      ]);
      const nextMarks = JSON.stringify(
        state.items.map((item) => [item.id, item.kind, item.display_anchor || item.anchor]),
      );
      overlay.set([...state.usage_matches, ...state.feedback], adopted);
      const annotationsChanged = nextAnnotations !== annotationSignature;
      annotationSignature = nextAnnotations;
      if (nextMarks !== markSignature) {
        markSignature = nextMarks;
        painter.set(state.items);
        if (mounted) {
          painter.paint();
          reader.renderSelection?.();
          // Only textures change. Source pagination/reflow is unchanged.
          reader.pages?.invalidatePaint?.();
        }
      }
      events.dispatchEvent(new Event("state"));
      let drawPromise = Promise.resolve();
      if (mounted) {
        reader.emit("collections-change", {
          state,
          ...(error ? { error } : {}),
        });
        if (annotationsChanged && redraw) {
          beforeDraw?.();
          const previous = reader.annotationDrawPromise;
          reader.emit("annotations-change", {
            initial,
            feedback: state.feedback,
          });
          if (
            reader.annotationDrawPromise &&
            reader.annotationDrawPromise !== previous
          )
            drawPromise = reader.annotationDrawPromise;
        }
      }
      initial = false;
      return drawPromise;
    };
    const unavailable = (error) => {
      if (scope.signal.aborted) return;
      controller.loaded = false;
      controller.error = error;
      // Carry the exact fallback used to measure a neighboring packet through
      // handoff. A fresh prepaint request could disagree with its page index.
      // This is client-only failure metadata; successful seeds stay raw API data.
      reader.collectionsSeed = {
        ...state,
        collectionsUnavailable: {
          doc_id: reader.doc.id,
          version: reader.doc.version,
          message: error.message,
        },
      };
      events.dispatchEvent(new Event("state"));
      if (mounted) reader.emit("collections-change", { state, error });
    };
    // The article is laid out without records that have not arrived. They are
    // not an error: the mounted reader fetches them and fills them in.
    const pending = () => {
      controller.loaded = false;
      controller.error = null;
      reader.collectionsSeed = {
        ...state,
        collectionsPending: { doc_id: reader.doc.id, version: reader.doc.version },
      };
      events.dispatchEvent(new Event("state"));
    };
    const controller = {
      events,
      loaded: false,
      loading: false,
      error: null,
      scope,
      lastSync: Promise.resolve(),
      get state() {
        return state;
      },
      paint(root) {
        if (!scope.signal.aborted) painter.paint(root);
      },
      applyAnnotations(baseblocks = reader.doc.blocks) {
        return overlay.apply(baseblocks);
      },
      async reload({ redraw = true, beforeDraw = null, mayBeLate = false, limit, settled = null } = {}) {
        if (scope.signal.aborted) return false;
        const current = ++generation,
          docId = reader.doc.id,
          version = reader.doc.version;
        requestScope?.dispose();
        const request = (requestScope = childScope(scope));
        const read = prefetch || startStateRead(store, docId, request, limit);
        prefetch = null;
        request.cleanup(() => read.scope.dispose());
        controller.loading = true;
        events.dispatchEvent(new Event("state"));
        let drawPromise = Promise.resolve();
        try {
          const result = await read.result;
          if (settled && !result.error && !result.late) await settled(request.signal);
          if (
            scope.signal.aborted ||
            request.signal.aborted ||
            current !== generation
          )
            return false;
          if (!read.isCurrent())
            throw new DOMException(
              "Collection preparation cancelled",
              "AbortError",
            );
          if (result.error) throw result.error;
          if (result.late) {
            if (!mayBeLate) throw new Error("收藏记录加载超时，请重试");
            pending();
            return false;
          }
          if (reader.doc.id !== docId || reader.doc.version !== version)
            throw new Error("原文版本已变化，请重新加载收藏记录");
          // A word-card retry can finish between first draw and the read hook.
          // No mounted reflow listener contract exists here yet: keep the
          // indexed fallback and let the user retry once UI mounting finishes.
          if (beforeLayout && !mounted && reader.pages)
            throw new Error("阅读准备尚未结束，请稍后重试收藏记录");
          drawPromise = publish(result.payload, null, redraw, beforeDraw);
        } catch (error) {
          if (
            scope.signal.aborted ||
            request.signal.aborted ||
            current !== generation
          )
            return false;
          if (!redraw) overlay.set(state.feedback, adoptedExplanations(state));
          unavailable(
            error.name === "AbortError"
              ? new Error("收藏记录加载已取消，请重试")
              : error,
          );
          // Body reading is never blocked by an optional record failure.
          return false;
        } finally {
          request.dispose();
          if (current === generation) {
            requestScope = null;
            controller.loading = false;
            if (!scope.signal.aborted) events.dispatchEvent(new Event("state"));
          }
        }
        return (await drawPromise) !== false && current === generation && !scope.signal.aborted;
      },
      mount() {
        if (mounted || scope.signal.aborted) return false;
        mounted = true;
        let version = reader.doc.version;
        reader.on("pdf-prose", () => {
          if (reader.doc.version === version) return;
          version = reader.doc.version;
          void controller.reload();
        });
        scope.on(store.events, "change", (event) => {
          const {path, result, meta} = event.detail;
          if (["/resurface", "/export"].includes(path)) return;
          if (meta?.handledBy === controller) return;
          if (path === "" || path === "/adopt" || path === "/feedback" ||
              /^\/\d+/.test(path) || rewritesText(path)) {
            // A book list can remove a record in an already warmed neighbor.
            // Discard only bounded neighboring page packets, so handoff never
            // reuses their old seed. This is not a source redraw/reflow.
            if (path !== '/usage-feedback' || !reader.pages?.wordReflow?.eligible())
              reader.pages?.invalidatePaint?.();
            reader.pages?.clearRanges?.();
            if (!reader.pages?.wordReflow?.eligible()) reader.pages?.warmRanges?.();
          }
          if (rewritesText(path)) {
            const usage = path === "/usage-feedback";
            const needsGloss = usage && result.state.annotation_preference === "need";
            const compactSinglePage = isCompactSinglePage(reader);
            const refresh = (async () => {
              const docPromise = compactSinglePage
                ? api(`/documents/${reader.doc.id}?compact=true`, { signal: reader.scope.signal })
                : Promise.resolve(null);
              const [loaded, nextDoc] = await Promise.all([
                controller.reload({ redraw: !needsGloss && !compactSinglePage }),
                docPromise,
              ]);
              if (!loaded || scope.signal.aborted) return;
              if (compactSinglePage && nextDoc) {
                const inPlace = applyMobileInPlaceGlossUpdate({
                  reader,
                  nextDoc,
                  focusAnchor: null,
                  animateMaterialize: true,
                });
                if (inPlace.applied) return true;
                reader.pages?.wordReflow?.dispose?.();
                if (reader.pages) reader.pages.annotationLayout = null;
                return reader.refresh(undefined, {
                  nextDocument: nextDoc,
                  preserveLayout: false,
                  alignStart: true,
                });
              }
              return reader.refresh(undefined, {
                preserveLayout: !compactSinglePage,
                alignStart: compactSinglePage,
              });
            })().catch(error => {
              if (!scope.signal.aborted) reader.status(`辅助调整暂未更新：${error.message}`, { error: true });
            });
            controller.lastSync = refresh;
            if (needsGloss) reader.annotationDrawPromise = refresh;
          } else {
            controller.lastSync = controller.reload();
          }
        });
        scope.cleanup(() => {
          painter.clear();
          if (reader.collectionsController === controller)
            delete reader.collectionsController;
          if (!reader.scope.signal.aborted) {
            reader.emit("annotations-change", { initial: false, feedback: [] });
            reader.pages?.invalidatePaint?.();
          }
        });
        return true;
      },
    };
    reader.collectionsController = controller;
    controllers.add(controller);
    scope.cleanup(() => {
      controllers.delete(controller);
      requestScope?.dispose();
      prefetch?.scope.dispose();
    });
    const seed = reader.collectionsSeed;
    if (seed) {
      prefetch?.scope.dispose();
      prefetch = null;
      try {
        const failure = seed.collectionsUnavailable,
          late = seed.collectionsPending,
          missing = failure || late;
        if (
          missing &&
          (missing.doc_id !== reader.doc.id ||
            missing.version !== reader.doc.version)
        )
          throw new Error("准备的收藏记录与当前原文不一致，请重新加载");
        publish(seed, failure ? new Error(failure.message) : null);
        if (late) pending();
      } catch (error) {
        unavailable(error);
      }
      controller.ready = Promise.resolve();
    } else controller.ready = controller.reload({ mayBeLate: true });
    return controller;
  }

  const prepareDocument = ctx.hook("prepare-document", (preparation) => {
    const docId = preparation.docId;
    if (
      !Number.isSafeInteger(docId) ||
      docId <= 0 ||
      preparation.scope?.signal?.aborted
    )
      return;
    if (
      preparation.collectionsPrefetch?.docId === docId &&
      preparation.collectionsPrefetch.isCurrent()
    )
      return;
    preparation.collectionsPrefetch?.scope.dispose();
    preparation.collectionsPrefetch = startStateRead(
      store,
      docId,
      preparation.scope,
    );
    // Deliberately return undefined: document/plugins/profile fetch in parallel.
  });

  const prepare = ctx.hook("prepare-reading", async (reader) => {
    const controller = reader.collectionsController || createController(reader);
    await controller.ready;
  });

  const read = ctx.hook("read", async (reader) => {
    const prepared = Boolean(reader.collectionsController),
      controller = reader.collectionsController || createController(reader);
    const scope = childScope(store.scope, reader.scope);
    await controller.ready;
    if (!controller.mount()) {
      scope.dispose();
      return;
    }
    if (scope.signal.aborted) return;
    installReadingLearning(reader, scope);
    installGlossQuickDismiss(reader, store, controller, scope);
    // Records that missed the first layout are filled in behind the reader.
    const catchUp = async () => {
      await controller.reload({ limit: STATE_CATCH_UP_MS, settled: (signal) => reader.pages.whenAtRest(signal) });
      if (scope.signal.aborted || !controller.error || unavailableNoticeShown) return;
      unavailableNoticeShown = true;
      toast(
        `收藏划线与反馈暂不可用：${controller.error.message}。正文可继续阅读。`,
        {
          error: true,
          label: "重试",
          run: async () => {
            await controller.reload();
            if (!scope.signal.aborted)
              toast(
                controller.error
                  ? `${controller.error.message}；可从收藏面板重试`
                  : "正文收藏记录已加载",
                controller.error ? { error: true } : undefined,
              );
          },
        },
      );
    };
    if (!controller.loaded) void catchUp();
    // A legacy host without prepare-reading needs one initial contextual
    // layout. Current hosts already apply the overlay before their first draw.
    if (
      !prepared &&
      controller.state.feedback.some(
        (value) => value.retained || value.understood === true,
      )
    )
      reader.emit("annotations-change", {
        initial: true,
        feedback: controller.state.feedback,
      });
    const id = "collections-highlight";
    let writing = false;
    const matching = (anchor) =>
      controller.state.items.find(
        (item) => item.kind === "excerpt" && containsSelection(item.anchor, anchor),
      );
    const updateAction = () => {
      if (scope.signal.aborted) return;
      const saved = matching(reader.selection);
      const button = document.querySelector(`[data-selection-action="${id}"]`);
      if (button) {
        button.disabled = writing || !controller.loaded;
        button.setAttribute("aria-busy", String(writing));
        button.setAttribute("aria-pressed", String(Boolean(saved)));
        button.title = controller.error
          ? "收藏记录暂未加载，请从收藏面板重试"
          : saved
            ? "删除整条划线；独立词语收藏和笔记保留"
            : "保存选区；与重叠划线合并";
      }
    };
    reader.selectionAction(id, "划线", async (anchor) => {
      if (writing || !controller.loaded || !anchor || anchor.kind === "image")
        return;
      const saved = matching(anchor);
      writing = true;
      updateAction();
      try {
        const result = saved
          ? await store.remove(saved)
          : await store.write("", {
              doc_id: reader.doc.id,
              kind: "excerpt",
              anchor,
            });
        await controller.reload();
        if (
          !scope.signal.aborted &&
          !saved &&
          sameSelection(reader.selection, anchor) &&
          result.item?.anchor
        ) {
          // Adopt the server union verbatim. Never infer it from DOM text or
          // erase a subrange when the user selects only part of a saved quote.
          getSelection()?.removeAllRanges();
          reader.choose(result.item.anchor);
        }
        store.undo(
          result,
          saved
            ? "已删除整条划线；独立词语收藏和笔记仍保留"
            : result.merged_ids?.length
              ? "已合并重叠划线"
              : "已保存划线",
        );
      } catch (error) {
        if (!scope.signal.aborted) toast(error.message, { error: true });
      } finally {
        writing = false;
        updateAction();
      }
    });
    const bookId = reader.doc.chapter?.book_id ?? reader.doc.pdf?.book_id;
    const collectionsTitle = bookId ? "本书收藏" : "本篇收藏";
    const mountCollectionsContent = (el, panelScope) => {
      el.innerHTML = "<div data-collections-panel></div>";
      const root = $("[data-collections-panel]", el);
      const notice = document.createElement("div"),
        status = document.createElement("p"),
        button = document.createElement("button");
      status.className = "collections-status";
      status.setAttribute("role", "status");
      button.type = "button";
      button.textContent = "重新加载正文划线与反馈";
      notice.append(status, button);
      el.prepend(notice);
      const renderAvailability = () => {
        if (panelScope.signal.aborted) return;
        notice.hidden = !controller.error && !controller.loading;
        status.textContent = controller.loading
          ? "正在加载正文划线与反馈…"
          : controller.error
            ? `正文收藏记录暂不可用：${controller.error.message}。正文可继续阅读。`
            : "";
        button.hidden = !controller.error;
        button.disabled = controller.loading;
      };
      panelScope.on(controller.events, "state", renderAvailability);
      panelScope.on(button, "click", () => void controller.reload());
      renderAvailability();
      mountCollectionsList(ctx, store, root, panelScope, {
        bookId,
        docId: bookId ? null : reader.doc.id,
        title: collectionsTitle,
      });
    };
    const mountCollectionsTab = {
      title: collectionsTitle,
      mount: mountCollectionsContent,
    };
    reader.mountCollectionsTab = mountCollectionsTab;
    const tool = reader.tool(
      "collections",
      collectionsTitle,
      () => {
        if (reader.notesController) {
          return reader.notesController.list("collections");
        }
        return reader.panel(
          "collections",
          collectionsTitle,
          "<div data-collections-panel></div>",
          (el, panelScope) => mountCollectionsContent(el, panelScope),
        );
      },
    );
    reader.on("selection-render", updateAction);
    reader.on("draw", () => {
      if (!scope.signal.aborted) {
        controller.paint();
        updateAction();
      }
    });
    scope.on(controller.events, "state", updateAction);
    scope.cleanup(() => {
      tool.remove();
      if (reader.mountCollectionsTab === mountCollectionsTab) {
        delete reader.mountCollectionsTab;
      }
      reader.selectionActions.delete(id);
      if (!reader.scope.signal.aborted) {
        if (reader.panelId === "collections") reader.closePanel();
        reader.renderSelection();
      }
    });
    controller.paint();
    reader.renderSelection();
    updateAction();
  });
  const word = ctx.hook("word", (payload) =>
    mountCollectionWord(ctx, store, payload),
  );
  const route = ctx.route("collections", (owner) => {
    const scope = childScope(store.scope, owner);
    ctx.root.innerHTML =
      '<div class="page collections-page"><div data-global-resurface></div><section data-global-collections></section></div>';
    mountResurface(ctx, store, $("[data-global-resurface]", ctx.root), scope);
    mountCollectionsList(
      ctx,
      store,
      $("[data-global-collections]", ctx.root),
      scope,
    );
  });
  const home = ctx.hook("home", (view) => {
    const scope = childScope(store.scope, view.scope);
    let root;
    const mount = () => {
      if (scope.signal.aborted || root?.isConnected) return;
      const shelf = $("#article-grid", ctx.root);
      if (!shelf) return;
      root = document.createElement("section");
      root.dataset.collectionsResurface = "";
      shelf.after(root);
      mountResurface(ctx, store, root, scope);
    };
    view.mountCollectionsResurface = mount;
    // The host calls this after rendering its existing shelf. No observer,
    // timeout, replacement cards or early recommendation request is needed.
    const unregister =
      typeof view.afterRender === "function" ? view.afterRender(mount) : null;
    scope.cleanup(() => {
      if (typeof unregister === "function") unregister();
      if (view.mountCollectionsResurface === mount)
        delete view.mountCollectionsResurface;
      root?.remove();
    });
  });
  return () => {
    prepareDocument();
    prepare();
    read();
    word();
    route();
    home();
    for (const controller of [...controllers]) controller.scope.dispose();
    store.dispose();
  };
}
