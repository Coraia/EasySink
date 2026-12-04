import { api, e, local, Scope, toast } from "../core.js";
import { graph, project, reference, timeline } from "./timeline-view.js";

export function install(ctx) {
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = new URL("./timeline.css", import.meta.url);
  document.head.append(css);
  let closeWorkspace;
  let jump;
  let removeReturn;

  function offerReturn(reader) {
    removeReturn?.();
    const back = document.createElement("button");
    back.type = "button";
    back.className = "tl-return";
    back.textContent = "← 回到刚才";
    document.body.append(back);
    const remove = () => {
      back.remove();
      if (removeReturn === remove) removeReturn = null;
    };
    removeReturn = remove;
    reader.scope.cleanup(remove);
    reader.scope.on(back, "click", async () => {
      remove();
      const { origin } = jump;
      jump = null;
      if (reader.doc.id === origin.doc_id)
        await reader
          .restore(origin, { mark: false })
          .catch((error) => toast(error.message, { error: true }));
      else ctx.jump(origin.doc_id, origin);
    });
    reader.scope.on(back, "keydown", (event) => {
      if (event.key === "Escape") {
        remove();
        jump = null;
      }
    });
  }

  const hook = ctx.hook("read", (reader) => {
    if (jump?.target.doc_id === reader.doc.id) {
      if (reader.sourceParts(jump.target)) offerReturn(reader);
      else {
        local.remove(`jump:${reader.doc.id}`);
        jump = null;
        toast("原文已变化，请重新整理。");
      }
    } else jump = null;
    if (reader.doc.chapter?.source !== "epub") return;
    const tool = reader.tool("timeline", "年表与人物关系", () =>
      open(reader, tool),
    );
  });

  function open(reader, tool) {
    if (closeWorkspace) return;
    const position = reader.captureView().visibleAnchor;
    if (!position?.block_id) {
      toast("当前没有可定位的文字，翻到正文后再试。");
      return;
    }
    reader.closePanel();
    reader.closePop();
    const scope = new Scope();
    const doc = reader.doc.id;
    const path = `/documents/${doc}/timeline`;
    const dialog = document.createElement("dialog");
    dialog.className = "tl-workspace";
    dialog.setAttribute("aria-labelledby", "tl-title");
    dialog.innerHTML = `<header class="tl-head"><div><span>EasySink</span><h2 id="tl-title">${e(reader.doc.title)}</h2></div><button type="button" data-action="close" autofocus aria-label="返回阅读">×</button></header>
      <div class="tl-toolbar">
        <label data-bible hidden>书卷 <select data-field="book"></select></label>
        <label>焦点人物 <select data-field="person"></select></label>
        <label data-bible hidden><input type="checkbox" data-field="spoiler"> 防剧透（只限当前卷）</label>
        <span class="tl-scope"></span>
        <div class="tl-actions"><button type="button" data-action="fit">适应画面</button><button type="button" data-action="clear">清除此书结果</button><button type="button" class="tl-primary" data-action="prepare">整理到当前位置</button></div>
      </div>
      <main class="tl-stage"><div class="tl-board"></div><aside class="tl-detail" hidden></aside>
        <div class="tl-zoom"><button type="button" data-action="zoom-in" aria-label="放大">＋</button><output>100%</output><button type="button" data-action="zoom-out" aria-label="缩小">−</button></div></main>
      <section class="tl-notice" aria-live="polite" hidden></section>
      <footer class="tl-footer"><span>阅读工具 / 年表与人物关系</span><nav aria-label="插件视图"><button type="button" data-action="timeline" aria-pressed="true">年表</button><button type="button" data-action="graph" aria-pressed="false">人物关系</button><button type="button" data-action="family" aria-pressed="false">家谱</button></nav><span>依据原文 · 本机整理缓存</span></footer>`;
    document.body.append(dialog);
    dialog.showModal();
    const $ = (selector) => dialog.querySelector(selector);
    const $$ = (selector) => [...dialog.querySelectorAll(selector)];
    const board = $(".tl-board");
    const card = $(".tl-detail");
    const notice = $(".tl-notice");
    const zoomReadout = $(".tl-zoom output");
    const at = { ...position, version: reader.doc.version, doc_id: doc };
    let operation, data, model, graphView, gesture, authorization;
    let mode = "timeline",
      focus = "",
      book = "",
      selected = "",
      evidence = 0,
      rowHeight = 55;
    let spoiler = false;

    function cancel() {
      const current = operation;
      if (!current) return;
      current.controller.abort();
      operation = null;
      if (current.requestId) {
        const url = `/documents/${doc}/assist-requests/${current.requestId}`;
        api(url, { method: "DELETE", keepalive: true }).catch((err) =>
          toast(err.message, { error: true }),
        );
      }
    }
    function close() {
      if (closeWorkspace !== close) return;
      closeWorkspace = null;
      cancel();
      scope.dispose();
      dialog.close();
      dialog.remove();
      if (tool.isConnected) document.getElementById("tool-more")?.focus();
    }
    closeWorkspace = close;
    const signal = reader.scope.signal;
    signal.addEventListener("abort", close, { once: true });
    scope.cleanup(() => signal.removeEventListener("abort", close));
    scope.on(dialog, "cancel", (event) => {
      event.preventDefault();
      close();
    });

    function showNotice(content, busy = false) {
      notice.hidden = !content;
      notice.innerHTML = content;
      board.setAttribute("aria-busy", busy);
      $("[data-action=prepare]").disabled = busy || !data?.ai;
      $("[data-action=clear]").disabled = busy || !data;
    }

    async function run(task, requestId = null) {
      cancel();
      const state = { controller: new AbortController(), requestId };
      operation = state;
      const request = (url, body, method = "POST") =>
        api(url, { body, method, signal: state.controller.signal });
      try {
        const update = await task(request, state.controller.signal);
        if (operation === state && update) update();
      } catch (error) {
        if (operation === state)
          showNotice(
            `<p>${e(error.message)}</p><button type="button" data-action="refresh">重新加载缓存</button>${data?.ai ? '<button type="button" data-action="prepare">重新确认整理范围</button>' : ""}`,
          );
      } finally {
        if (operation === state) operation = null;
      }
    }

    const viewPath = () => `${path}/view?spoiler=${spoiler}`;
    function updated(next) {
      const first = !data;
      data = next;
      if (first && data.current_verse) book = data.current_verse.book;
      $("#tl-title").textContent = data.title;
      $$("[data-bible]").forEach((el) => {
        el.hidden = !data.bible;
      });
      const books = new Map(
        data.current_verse
          ? [[data.current_verse.book, data.current_verse.label]]
          : [],
      );
      for (const item of [
        ...data.events,
        ...data.people,
        ...data.relationships,
      ])
        for (const { verse } of item.evidence)
          if (verse) books.set(verse.book, verse.label);
      $("[data-field=book]").innerHTML =
        '<option value="">全部书卷</option>' +
        [...books]
          .map(([id, name]) => `<option value="${e(id)}">${e(name)}</option>`)
          .join("");
      $("[data-field=book]").value = book;
      $(".tl-scope").textContent = data.bible
        ? spoiler
          ? "当前卷仅显示读到的位置"
          : "防剧透关闭 · 仅显示已整理资料"
        : "仅显示已读范围";
      render();
      showNotice(
        !data.ai
          ? "<p>尚未配置或启用文本 AI；已整理的本机结果仍可查看。</p>"
          : "",
      );
    }

    function load() {
      showNotice("<p>正在读取本机结果…</p>", true);
      void run(async (request) => {
        const next = await request(viewPath(), at);
        return () => updated(next);
      });
    }

    function prepare() {
      showNotice("<p>正在查找未整理的范围…</p>", true);
      void run(async (request) => {
        const preview = await request(path + "/preview", at);
        return () => {
          authorization = preview.authorization;
          showNotice(
            preview.chapters.length
              ? `<div><strong>将发送以下章节在当前位置之前的未整理原文</strong><p>${preview.chapters.map(e).join("、")}</p><p>发送至已配置的文本 AI（${e(preview.model)}），可能计费；跳转只使用经核对的出处。</p></div><button type="button" data-action="generate" class="tl-primary">确认发送</button><button type="button" data-action="dismiss">取消</button>`
              : "<p>当前位置之前的原文已整理，无需再次发送。</p><button type='button' data-action='dismiss'>知道了</button>",
          );
        };
      });
    }

    function generate() {
      const requestId = crypto.randomUUID();
      showNotice(
        '<p>正在整理；完成的段落会保存在本机。已发送的请求即使取消也可能计费。</p><button type="button" data-action="stop">取消整理</button>',
        true,
      );
      void run(async (request) => {
        await request(path + "/generate", {
          position: at,
          request_id: requestId,
          authorization,
        });
        const next = await request(viewPath(), at);
        return () => updated(next);
      }, requestId);
    }

    function render() {
      model = project(data, book, focus, mode === "family");
      $("[data-field=person]").innerHTML =
        '<option value="">全部人物</option>' +
        model.options
          .map(
            (p) =>
              `<option value="${e(p.id)}">${e(p.name + (p.qualifier ? " · " + p.qualifier : ""))}</option>`,
          )
          .join("");
      if (!model.options.some((p) => p.id === focus)) focus = "";
      $("[data-field=person]").value = focus;
      for (const view of ["timeline", "graph", "family"])
        $(`[data-action=${view}]`).setAttribute("aria-pressed", view === mode);
      const items =
        mode === "timeline" ? model.events : [...model.people, ...model.links];
      if (!items.some((item) => item.id === selected)) {
        selected = items[0]?.id;
        evidence = 0;
      }
      const scroll = board.querySelector(".tl-scroll")?.scrollTop || 0;
      graphView = mode === "timeline" ? null : graph(model, mode === "family");
      board.innerHTML =
        mode === "timeline"
          ? timeline(model, selected, rowHeight)
          : graphView?.html ||
            '<p class="tl-empty">这个范围还没有已验证的人物关系。</p>';
      board.querySelector(".tl-scroll")?.scrollTo(0, scroll);
      $(".tl-zoom").hidden = !graphView && !model.events.length;
      zoomReadout.value = graphView
        ? "100%"
        : `${Math.round((rowHeight / 55) * 100)}%`;
      graphView?.draw(board);
      detail();
    }

    function detail() {
      const item = [...model.events, ...model.people, ...model.links].find(
        (i) => i.id === selected,
      );
      for (const node of board.querySelectorAll("[data-item]")) {
        node.classList.toggle("tl-active", node.dataset.item === selected);
        node.setAttribute("aria-pressed", node.dataset.item === selected);
      }
      for (const row of board.querySelectorAll("[data-row]"))
        row.classList.toggle("tl-selected", row.dataset.row === selected);
      card.hidden = !item;
      if (!item) return;
      const anchor = item.evidence[evidence] || item.evidence[0];
      const title =
        item.title ||
        item.name ||
        item.people
          .map((id) => model.options.find((p) => p.id === id).name)
          .join(" × ");
      card.innerHTML = `<header><b>${item.title ? "事件详情" : item.name ? "人物身份" : "关系详情"}</b><button type="button" data-action="hide-detail" aria-label="收起详情">×</button></header>
        <h3>${e(title)}</h3><p>${e(item.summary || item.qualifier || item.label)}</p>
        <div class="tl-pills" aria-label="原文依据">${item.evidence
          .map(
            (a, i) =>
              `<button type="button" data-evidence="${i}" aria-pressed="${a === anchor}">${e(reference(a))}</button>`,
          )
          .join("")}</div>
        <blockquote>${e(anchor.quote)}</blockquote><div class="tl-card-footer"><span>${e(reference(anchor))}</span><button class="tl-primary" data-action="jump">跳到原文 ↗</button></div>
        ${(item.aliases || [])
          .map((alias) => {
            const names = alias.people.map(
              (id) => data.people.find((p) => p.id === id).name,
            );
            return `<div class="tl-alias"><b>${e(names.join(alias.separated ? " · " : " → "))}</b><blockquote>${e(alias.evidence[0].quote)}</blockquote><button type="button" data-alias="${e(alias.id)}">${alias.separated ? "恢复经文匹配" : "手动纠正：解除合并"}</button></div>`;
          })
          .join("")}`;
    }

    function pick(id) {
      selected = id;
      evidence = 0;
      detail();
    }
    function zoom(factor, at = { x: 525, y: 300 }) {
      if (!graphView) {
        if (!board.querySelector(".tl-grid")) return;
        rowHeight = Math.min(
          110,
          Math.max(32, rowHeight + Math.sign(factor - 1) * 10),
        );
        board
          .querySelector(".tl-grid")
          .style.setProperty("--row", rowHeight + "px");
        zoomReadout.value = `${Math.round((rowHeight / 55) * 100)}%`;
        return;
      }
      const c = graphView.camera;
      const next = Math.min(4, Math.max(0.35, c.scale * factor));
      const ratio = next / c.scale;
      c.x = at.x - (at.x - c.x) * ratio;
      c.y = at.y - (at.y - c.y) * ratio;
      c.scale = next;
      zoomReadout.value = `${Math.round(next * 100)}%`;
      graphView.draw(board);
    }
    const point = (event) =>
      new DOMPoint(event.clientX, event.clientY).matrixTransform(
        board.querySelector("svg").getScreenCTM().inverse(),
      );

    scope.on(board, "pointerdown", (event) => {
      if (!graphView || !event.target.closest("svg") || event.button !== 0)
        return;
      const item = event.target.closest("[data-item]");
      const node = event.target.closest(".tl-node");
      const { x, y } = graphView.camera;
      gesture = {
        item,
        node,
        point: point(event),
        origin: node ? graphView.positions.get(node.dataset.item) : [x, y],
      };
      board.querySelector("svg").setPointerCapture(event.pointerId);
    });
    scope.on(board, "pointermove", (event) => {
      if (!graphView) return;
      if (!gesture) {
        graphView.highlight(
          board,
          event.target.closest(".tl-node")?.dataset.item,
        );
        return;
      }
      const { node, origin } = gesture,
        at = point(event),
        c = graphView.camera;
      const dx = at.x - gesture.point.x,
        dy = at.y - gesture.point.y;
      if (!gesture.moved && Math.hypot(dx, dy) < 4) return;
      gesture.moved = true;
      if (node)
        graphView.positions.set(node.dataset.item, [
          origin[0] + dx / c.scale,
          origin[1] + dy / c.scale,
        ]);
      else {
        c.x = origin[0] + dx;
        c.y = origin[1] + dy;
      }
      graphView.draw(board);
    });
    scope.on(board, "pointerup", () => {
      if (gesture?.item && !gesture.moved) pick(gesture.item.dataset.item);
      gesture = null;
    });
    scope.on(board, "pointercancel", () => {
      gesture = null;
    });
    scope.on(board, "pointerleave", () => graphView?.highlight(board));
    scope.on(
      board,
      "wheel",
      (event) => {
        const { deltaX, deltaY, deltaMode, ctrlKey, shiftKey } = event;
        const factor = deltaY < 0 ? 1.13 : 1 / 1.13;
        if (!graphView) {
          if (!ctrlKey || !deltaY || !board.querySelector(".tl-grid")) return;
          event.preventDefault();
          zoom(factor);
          return;
        }
        if (!deltaX && !deltaY) return;
        event.preventDefault();
        if (!ctrlKey && (shiftKey || Math.abs(deltaX) > Math.abs(deltaY))) {
          const unit =
            deltaMode === 1 ? 16 : deltaMode === 2 ? board.clientWidth : 1;
          const svg = board.querySelector("svg");
          const scale = svg.getScreenCTM().a;
          graphView.camera.x -= ((deltaX || deltaY) * unit) / scale;
          graphView.draw(board);
        } else if (deltaY) {
          zoom(factor, point(event));
        }
      },
      { passive: false },
    );
    scope.on(board, "keydown", (event) => {
      const item = event.target.closest("g[data-item]");
      if (item && ["Enter", " "].includes(event.key)) {
        event.preventDefault();
        pick(item.dataset.item);
      }
    });

    scope.on(dialog, "change", (event) => {
      if (!data) return;
      const { field } = event.target.dataset;
      if (field === "spoiler") {
        spoiler = event.target.checked;
        graphView = null;
        board.replaceChildren();
        card.hidden = true;
        load();
      } else if (field === "book" || field === "person") {
        if (field === "book") {
          book = event.target.value;
          focus = "";
        } else focus = event.target.value;
        render();
      }
    });
    scope.on(dialog, "click", (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      const {
        action,
        item,
        index,
        evidence: chip,
        focus: lane,
        alias,
      } = button.dataset;
      if (action === "close") return close();
      if (action === "refresh") return load();
      if (action === "stop") {
        cancel();
        return load();
      }
      if (!data) return;
      if (item) pick(item);
      if (index) {
        pick(index);
        board
          .querySelector(`[data-row="${index}"]`)
          ?.scrollIntoView({ block: "nearest" });
      }
      if (lane) {
        focus = focus === lane ? "" : lane;
        render();
      }
      if (chip !== undefined) {
        evidence = Number(chip);
        detail();
        card.querySelector(`[data-evidence="${chip}"]`)?.focus();
      }
      if (alias) {
        const separated = !data.aliases.find((entry) => entry.id === alias)
          .separated;
        showNotice("<p>正在保存别名核对…</p>", true);
        void run(async (request) => {
          const next = await request(
            `${path}/aliases/${alias}?spoiler=${spoiler}`,
            {
              position: at,
              correction: { separated },
            },
            "PUT",
          );
          return () => updated(next);
        });
      }
      if (!action) return;
      switch (action) {
        case "timeline":
        case "graph":
        case "family":
          mode = action;
          selected = "";
          render();
          break;
        case "fit":
          rowHeight = 55;
          render();
          break;
        case "zoom-in":
          zoom(1.2);
          break;
        case "zoom-out":
          zoom(1 / 1.2);
          break;
        case "hide-detail":
          selected = "";
          detail();
          break;
        case "prepare":
          prepare();
          break;
        case "generate":
          generate();
          break;
        case "dismiss":
          showNotice("");
          break;
        case "clear":
          showNotice(
            '<p>清除此书已整理的年表、关系和别名纠正？不会删除原文。</p><button type="button" data-action="confirm-clear">确认清除</button><button type="button" data-action="dismiss">取消</button>',
          );
          break;
        case "confirm-clear":
          showNotice("<p>正在清除本机结果…</p>", true);
          void run(async (request) => {
            await request(path, undefined, "DELETE");
            const next = await request(viewPath(), at);
            return () => updated(next);
          });
          break;
        case "jump": {
          const fact = [...model.events, ...model.people, ...model.links].find(
            (entry) => entry.id === selected,
          );
          const target = fact.evidence[evidence] || fact.evidence[0];
          jump = { origin: at, target };
          close();
          if (target.doc_id === doc) {
            if (!reader.sourceParts(target)) {
              jump = null;
              toast("原文已变化，请重新整理。");
              break;
            }
            offerReturn(reader);
            reader.restore(target).catch((error) => toast(error.message, { error: true }));
          } else ctx.jump(target.doc_id, target);
          break;
        }
      }
    });
    load();
  }

  return () => {
    closeWorkspace?.();
    removeReturn?.();
    hook();
    css.remove();
    document.getElementById("tool-timeline")?.remove();
  };
}
