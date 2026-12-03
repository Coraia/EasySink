(() => {
  const { bible, people, events, edges, books, sources, verses } = sample;
  const $ = (id) => document.getElementById(id);
  const h = (v) =>
    String(v ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const icon = (path) =>
    '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="' +
    path +
    '"/></svg>';
  const icons = {
    book: "M12 6c-3-2-6-2.5-9-1.5v13c3-1 6-.5 9 1.5 3-2 6-2.5 9-1.5v-13c-3-1-6-.5-9 1.5Zm0 0v13",
    timeline: "m3 16 5-5 4 3 7-8m-3 0h3v3M3 20h18",
    graph:
      "M7 6h10M7 7l5 10m5-10-5 10M7 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm14 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-7 14a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
    fit: "M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5M8 8h8v8H8z",
  };
  const palette = [
    "#986c4b",
    "#557d71",
    "#9b735e",
    "#508082",
    "#6c78a2",
    "#ae8462",
    "#88739d",
    "#577889",
    "#a45f56",
    "#897850",
    "#776b5e",
  ];
  const allPeople = Object.keys(people);
  const tone = (id) =>
    people[id].tone || palette[allPeople.indexOf(id) % palette.length];
  const bookOf = (ref) => (bible ? ref.split(" ")[0] : "");
  const chapter = (ref) =>
    bible ? Number(ref.split(/[ :]/)[1]) : sources[ref][0];
  const bookName = (book) => books[book][0];
  const refsOf = (item) => item.refs || [item.src];
  const quote = (ref) => (bible ? verses[ref] : sources[ref][1]);
  const short = (ref) =>
    bible
      ? books[bookOf(ref)][1] + " " + ref.split(" ")[1]
      : "第 " + chapter(ref) + " 章";
  const anchor = (ref) => (bible ? ref.replace(/[ :]/g, "-") : ref);
  const book = bible ? "创世记 12–25" : "傲慢与偏见";
  const edition = bible ? "1919 和合本 · 简体" : "JANE AUSTEN · 公版原文";
  let currentBook = bible ? "Gen" : "";
  let focus = bible ? "abraham" : "";
  let mode = "timeline";
  let progress = 3;
  let spoiler = false;
  let tree = false;
  let selection = bible ? "visit" : "refusal";
  let ref = null;
  let reading = bible ? "Gen 18:2" : "p3d";
  const reviewed = new Set();
  let correction = false;
  const defaultRow = 63;
  let rowHeight = defaultRow;
  let camera = { x: 0, y: 0, scale: 1 };
  let positions = {};
  let hover = null;
  let gesture = null;

  document.body.innerHTML =
    '<header class="mast"><div class="brand"><span class="logo">' +
    icon(icons.book) +
    '</span><strong class="brand-name">EasySink</strong><strong>' +
    book +
    '</strong><span class="edition">' +
    edition +
    '</span></div><nav class="samples" aria-label="切换样本">' +
    (bible
      ? '<a href="prototype.html">傲慢与偏见</a><span aria-current="page">圣经</span>'
      : '<span aria-current="page">傲慢与偏见</span><a href="prototype-bible.html">切换样本：圣经</a>') +
    '</nav></header><div class="toolbar"><div class="controls">' +
    (bible
      ? '<label>书卷 <select id="book">' +
        Object.entries(books)
          .map(
            ([id, [name]]) =>
              '<option value="' +
              id +
              '">' +
              name +
              (id === "Gen" ? "（当前卷）" : "") +
              "</option>",
          )
          .join("") +
        "</select></label>"
      : "") +
    '<label>焦点人物 <select id="person"></select></label>' +
    (bible
      ? '<label><input id="spoiler" type="checkbox">防剧透（只限当前卷）</label>'
      : '<label>模拟进度 <select id="position">' +
        [1, 2, 3, 4]
          .map(
            (n) =>
              '<option value="' +
              n +
              '"' +
              (n === 3 ? " selected" : "") +
              ">读完第 " +
              n +
              " 章</option>",
          )
          .join("") +
        "</select></label>") +
    '<span class="scope" id="cutoff" role="status"></span></div><div class="controls"><button class="action" id="fit">' +
    icon(icons.fit) +
    '适应画面</button><button class="action" id="source">' +
    icon(icons.book) +
    "阅读原文</button></div></div>" +
    '<main class="stage"><section id="board" class="stage-main" aria-label="当前视图"></section><aside id="details" class="float-detail" aria-label="详情" hidden></aside>' +
    '<div class="zoom"><button id="in" aria-label="放大">＋</button><output id="scale">100%</output><button id="out" aria-label="缩小">−</button></div>' +
    '<aside class="reader" id="reader" aria-label="示例阅读器" hidden><header class="reader-header"><strong>示例原文</strong><button id="return">← 回到刚才</button></header><article id="reading"></article></aside></main>' +
    '<footer class="bottom"><span class="caption">阅读工具 / 年表与人物关系</span><nav class="nav" aria-label="插件视图"><button id="timeline-tab">' +
    icon(icons.timeline) +
    '年表</button><button id="graph-tab">' +
    icon(icons.graph) +
    '人物关系</button></nav><span class="status">交互原型 · 手工标注 · 不调用 AI</span></footer>';

  function visible(ref) {
    return bible
      ? !spoiler || bookOf(ref) !== "Gen" || chapter(ref) <= 18
      : chapter(ref) <= progress;
  }
  function partial(item) {
    return (
      bible &&
      item.id === "visit" &&
      currentBook === "Gen" &&
      !visible("Gen 19:24")
    );
  }
  function refs(item) {
    return refsOf(item).filter(
      (ref) => visible(ref) && (!partial(item) || bookOf(ref) === "Gen"),
    );
  }
  function inBook(ref) {
    return !bible || bookOf(ref) === currentBook;
  }
  function bookEvents() {
    return events.filter((item) => refs(item).some(inBook));
  }
  function peopleInBook() {
    const mentioned = new Set(bookEvents().flatMap((item) => item.cast));
    return allPeople.filter(
      (id) =>
        refs(people[id]).some(inBook) ||
        (bible && currentBook === "Luke" && mentioned.has(id)),
    );
  }
  function bookEdges() {
    const ids = peopleInBook();
    return edges.filter(
      (edge) =>
        ids.includes(edge.from) &&
        ids.includes(edge.to) &&
        refs(edge).some(inBook),
    );
  }
  function neighbors(id, links = bookEdges()) {
    return new Set([
      id,
      ...links.flatMap((edge) =>
        edge.from === id ? [edge.to] : edge.to === id ? [edge.from] : [],
      ),
    ]);
  }
  function shownEvents() {
    const near = neighbors(focus);
    return bookEvents().filter(
      (item) => !focus || item.cast.some((id) => near.has(id)),
    );
  }
  function renderFilters() {
    const ids = peopleInBook();
    if (!ids.includes(focus)) focus = "";
    $("person").innerHTML =
      '<option value="">全部人物</option>' +
      ids
        .map(
          (id) =>
            '<option value="' +
            id +
            '">' +
            people[id].name +
            (people[id].label ? "（" + people[id].label + "）" : "") +
            "</option>",
        )
        .join("");
    $("person").value = focus;
    $("cutoff").textContent = bible
      ? spoiler
        ? "已限至创世记 18 章末 · 其他书卷不受影响"
        : "防剧透默认关闭"
      : "防剧透 · 仅显示读到第 " + progress + " 章末已揭示的信息";
  }

  function eventName(item) {
    return partial(item) ? "幔利的来访" : item.title;
  }
  function time(item) {
    if (item.id === "visit" && bible)
      return partial(item)
        ? "创世记 18 章"
        : currentBook === "Luke"
          ? "路加福音回顾"
          : "创世记 18–19 章";
    return item.time || "日期未说明";
  }
  function anchorInBook(item) {
    return refs(item).find(inBook) || refs(item)[0];
  }

  function timeline() {
    const entries = shownEvents();
    const lanes = peopleInBook();
    $("board").innerHTML =
      '<div class="timeline"><div class="track"><span class="track-label">时间索引<br>按经文／原文顺序</span>' +
      entries
        .map(
          (item) =>
            '<button type="button" data-index="' +
            item.id +
            '" aria-label="定位 ' +
            h(eventName(item)) +
            '" aria-pressed="' +
            (selection === item.id) +
            '"><b>' +
            short(anchorInBook(item)) +
            "</b><small>" +
            h(item.time && item.time.length <= 10 ? item.time : "") +
            "</small></button>",
        )
        .join("") +
      '</div><div class="timeline-scroll"><div class="timeline-grid" style="--n:' +
      lanes.length +
      ";--row:" +
      rowHeight +
      'px">' +
      '<header class="grid-row grid-head"><div class="head-label">原文位置</div>' +
      lanes
        .map(
          (id) =>
            '<button type="button" class="head-lane" data-focus="' +
            id +
            '" aria-pressed="' +
            (focus === id) +
            '" style="--tone:' +
            tone(id) +
            '" title="聚焦 ' +
            h(people[id].name) +
            '" aria-label="' +
            h(people[id].name) +
            '"><i class="dot"></i><span aria-hidden="true">' +
            [...people[id].name]
              .map((char) => "<b>" + h(char) + "</b>")
              .join("") +
            "</span></button>",
        )
        .join("") +
      '<div class="head-label">' +
      (bible
        ? bookName(currentBook) +
          (currentBook === "Luke" ? " · 跨卷回顾" : " · 情节年表")
        : "情节年表") +
      "　·　" +
      entries.length +
      " 个事件</div></header>" +
      entries
        .map((item, i) => {
          const evidence = refs(item);
          const extra =
            evidence.length > 1
              ? '<button type="button" class="event-ref" data-event="' +
                item.id +
                '" data-ref="' +
                h(evidence.at(-1)) +
                '">' +
                (item.id === "visit" && evidence.includes("Luke 17:29")
                  ? "↗ 路 17:29 · 同一事件的回顾"
                  : evidence.length + " 处经文") +
                "</button>"
              : "";
          return (
            '<div class="grid-row ' +
            (selection === item.id ? "emphasis" : "") +
            '" data-row="' +
            item.id +
            '"><div class="row-rail"><b>' +
            short(anchorInBook(item)) +
            "</b><span>" +
            h(time(item)) +
            "</span></div>" +
            lanes
              .map((id) => {
                const hits = entries
                  .map((entry, index) => (entry.cast.includes(id) ? index : -1))
                  .filter((index) => index >= 0);
                const first = hits[0],
                  last = hits.at(-1);
                const segment =
                  first < last && first <= i && i <= last
                    ? '<i class="span ' +
                      (i === first ? "first" : i === last ? "last" : "") +
                      '"></i>'
                    : "";
                return (
                  '<div class="lane" style="--tone:' +
                  tone(id) +
                  '">' +
                  segment +
                  (item.cast.includes(id)
                    ? '<i class="dot" title="' + h(people[id].name) + '"></i>'
                    : "") +
                  "</div>"
                );
              })
              .join("") +
            '<div class="event-space"><button type="button" class="event" data-event="' +
            item.id +
            '" aria-pressed="' +
            (selection === item.id) +
            '">' +
            h(eventName(item)) +
            "<small>" +
            item.cast
              .filter((id) => lanes.includes(id))
              .map((id) => h(people[id].name))
              .join(" · ") +
            "</small></button>" +
            extra +
            "</div></div>"
          );
        })
        .join("") +
      (entries.length ? "" : '<p class="empty">没有符合筛选的示例事件。</p>') +
      (!bible || (spoiler && currentBook === "Gen")
        ? '<p class="cut-line">●　阅读截点 · ' +
          (bible ? "创世记 18" : "第 " + progress) +
          " 章末</p>"
        : "") +
      "</div></div></div>";
    $("scale").value = Math.round((rowHeight / defaultRow) * 100) + "%";
  }

  const layouts = {
    Gen: {
      abraham: [385, 180],
      sarah: [165, 180],
      lot: [615, 124],
      hagar: [125, 352],
      ishmael: [265, 352],
      isaac: [548, 351],
      rebekah: [777, 351],
      esau: [465, 545],
      jacob: [645, 545],
    },
    tree: {
      abraham: [428, 132],
      sarah: [198, 132],
      hagar: [85, 132],
      ishmael: [270, 329],
      isaac: [595, 329],
      rebekah: [825, 329],
      esau: [492, 522],
      jacob: [685, 522],
    },
    Matt: {
      abraham: [157, 169],
      isaac: [392, 270],
      jacob: [595, 441],
      jacobJoseph: [838, 265],
    },
    Luke: { lot: [360, 305], abraham: [626, 235] },
    "2Kgs": { nebuchadnezzar: [468, 311] },
    novel: {
      mr: [160, 174],
      mrs: [160, 437],
      liz: [477, 174],
      jane: [477, 437],
      darcy: [805, 174],
      bing: [805, 437],
    },
  };
  function graphData() {
    const links = bookEdges().filter((edge) => !tree || edge.family);
    let ids = peopleInBook();
    if (focus) {
      const branch = neighbors(focus, links);
      if (bible && currentBook === "Gen") {
        if (tree) {
          const root =
            {
              sarah: "abraham",
              hagar: "ishmael",
              rebekah: "isaac",
              esau: "isaac",
              jacob: "isaac",
            }[focus] || focus;
          branch.clear();
          function include(id) {
            if (branch.has(id)) return;
            branch.add(id);
            for (const edge of links) {
              if (edge.from === id && ["父子", "母子"].includes(edge.label))
                include(edge.to);
              if (edge.label === "夫妻" && edge.to === id)
                branch.add(edge.from);
              if (edge.label === "夫妻" && edge.from === id)
                branch.add(edge.to);
              if (edge.to === id && edge.from === "hagar")
                branch.add(edge.from);
            }
          }
          include(root);
        } else {
          for (const id of [...branch])
            for (const near of neighbors(id, links)) branch.add(near);
        }
      }
      ids = ids.filter((id) => branch.has(id));
    }
    return [
      links.filter((edge) => ids.includes(edge.from) && ids.includes(edge.to)),
      ids,
    ];
  }
  function graph() {
    const [links, ids] = graphData();
    const layout =
      layouts[
        bible ? (tree && currentBook === "Gen" ? "tree" : currentBook) : "novel"
      ];
    positions = Object.fromEntries(
      ids.map((id, i) => [
        id,
        positions[id] || layout[id] || [200 + i * 100, 260],
      ]),
    );
    $("board").innerHTML =
      '<div class="graph-caption"><h2>' +
      (tree ? "家谱 · 亲属分支" : "人物关系图") +
      "</h2><p>" +
      ids.length +
      " 名人物 · " +
      links.length +
      " 条关系　／　悬停聚焦 · 拖动节点或画布 · 滚轮缩放</p></div>" +
      (bible
        ? '<div class="graph-tools"><button type="button" id="tree" aria-pressed="' +
          tree +
          '">家谱模式</button></div>'
        : "") +
      '<svg id="canvas" class="canvas" viewBox="0 0 1300 680" aria-label="可拖动的人物关系图" role="group"><g id="camera">' +
      (tree && currentBook === "Gen"
        ? '<g class="tree-guide" aria-hidden="true">' +
          [132, 329, 522]
            .map(
              (y, i) =>
                '<line x1="32" x2="930" y1="' +
                y +
                '" y2="' +
                y +
                '"/><text x="32" y="' +
                (y - 15) +
                '">第 ' +
                (i + 1) +
                " 代</text>",
            )
            .join("") +
          "</g>"
        : "") +
      '<g id="wires">' +
      links
        .map(
          (edge) =>
            '<g class="graph-edge ' +
            (edge.family ? "" : "social") +
            '" data-edge="' +
            edge.id +
            '" role="button" tabindex="0" aria-label="' +
            h(
              people[edge.from].name +
                "—" +
                people[edge.to].name +
                " · " +
                edge.label,
            ) +
            '"><path class="hit"/><path class="wire"/><text>' +
            h(edge.label) +
            "</text></g>",
        )
        .join("") +
      '</g><g id="nodes">' +
      ids
        .map(
          (id) =>
            '<g class="graph-node" data-person="' +
            id +
            '" style="--tone:' +
            tone(id) +
            '" role="button" tabindex="0" aria-label="' +
            h(
              people[id].name +
                (people[id].label ? "（" + people[id].label + "）" : ""),
            ) +
            '"><circle class="ring" r="22"/><circle r="15"/><text y="39">' +
            h(people[id].name) +
            '</text><text class="sublabel" y="55">' +
            h(people[id].label || people[id].full || "") +
            "</text></g>",
        )
        .join("") +
      "</g></g></svg>" +
      '<div class="legend"><i></i>亲属 / 朋友<i></i>情节互动</div>';
    updateGeometry();
    highlight();
  }
  function updateGeometry() {
    const canvas = $("canvas");
    if (!canvas) return;
    $("camera").setAttribute(
      "transform",
      "translate(" +
        camera.x +
        "," +
        camera.y +
        ") scale(" +
        camera.scale +
        ")",
    );
    canvas
      .querySelectorAll("[data-person]")
      .forEach((node) =>
        node.setAttribute(
          "transform",
          "translate(" + positions[node.dataset.person] + ")",
        ),
      );
    canvas.querySelectorAll("[data-edge]").forEach((el) => {
      const edge = edges.find((item) => item.id === el.dataset.edge);
      const [x, y] = positions[edge.from],
        [u, v] = positions[edge.to];
      const mid = (x + u) / 2,
        k = Math.min(17, Math.abs(v - y) / 2, Math.abs(u - x) / 2);
      const sx = Math.sign(u - x),
        sy = Math.sign(v - y);
      const midY = (y + v) / 2;
      const maternal = edge.id === "isaacMother";
      const parallel = edge.id === "birthright";
      const d = parallel
        ? "M" + x + "," + y + " Q" + mid + "," + (midY + 80) + " " + u + "," + v
        : maternal
          ? "M" +
            x +
            "," +
            y +
            " V" +
            (midY - k) +
            " Q" +
            x +
            "," +
            midY +
            " " +
            (x + k) +
            "," +
            midY +
            " H" +
            (u - k) +
            " Q" +
            u +
            "," +
            midY +
            " " +
            u +
            "," +
            (midY + k) +
            " V" +
            v
          : k
            ? "M" +
              x +
              "," +
              y +
              " H" +
              (mid - sx * k) +
              " Q" +
              mid +
              "," +
              y +
              " " +
              mid +
              "," +
              (y + sy * k) +
              " V" +
              (v - sy * k) +
              " Q" +
              mid +
              "," +
              v +
              " " +
              (mid + sx * k) +
              "," +
              v +
              " H" +
              u
            : "M" + x + "," + y + " L" + u + "," + v;
      el.querySelectorAll("path").forEach((p) => p.setAttribute("d", d));
      const label = el.querySelector("text");
      label.setAttribute("x", mid + (Math.abs(u - x) < 100 ? 32 : 0));
      label.setAttribute("y", midY + (parallel ? 48 : -8));
    });
    $("scale").value = Math.round(camera.scale * 100) + "%";
  }
  function highlight() {
    if (!$("canvas")) return;
    const [links] = graphData();
    const active = hover || (people[selection] ? selection : focus);
    const near = hover ? neighbors(hover, links) : null;
    $("nodes")
      .querySelectorAll("[data-person]")
      .forEach((el) => {
        el.classList.toggle("dim", !!near && !near.has(el.dataset.person));
        el.classList.toggle("active", el.dataset.person === active);
      });
    $("wires")
      .querySelectorAll("[data-edge]")
      .forEach((el) => {
        const edge = links.find((e) => e.id === el.dataset.edge);
        el.classList.toggle(
          "dim",
          !!near && (!near.has(edge.from) || !near.has(edge.to)),
        );
        el.classList.toggle(
          "active",
          edge.id === selection ||
            (!!hover && [edge.from, edge.to].includes(hover)),
        );
      });
  }

  function detail() {
    const person =
      mode === "graph" && graphData()[1].includes(selection)
        ? people[selection]
        : null;
    const edge =
      mode === "graph" && graphData()[0].find((item) => item.id === selection);
    const event =
      mode === "timeline" &&
      shownEvents().find((item) => item.id === selection);
    const item = person || edge || event;
    const evidence = item ? refs(item) : [];
    $("details").hidden = !evidence.length;
    if (!evidence.length) {
      $("details").innerHTML = "";
      return;
    }
    if (!evidence.includes(ref)) ref = anchorInBook(item);
    const title = person
      ? person.name
      : edge
        ? people[edge.from].name + " × " + people[edge.to].name
        : eventName(event);
    const summary = partial(item)
      ? "亚伯拉罕在幔利迎接三位来访者。"
      : item.id === "visit" && bible && !visible("Gen 19:24")
        ? "路加福音回顾所多玛被毁；创世记引文受当前卷进度限制。"
        : person && reviewed.has(selection)
          ? "这一条别名匹配已标记为待核对，原文保持不变。"
          : item.summary;
    $("details").innerHTML =
      '<header class="detail-head"><span>' +
      (person
        ? "人物身份" + (person.label ? " · " + person.label : "")
        : edge
          ? "关系详情 · " + edge.type
          : "事件详情") +
      '</span><button id="dismiss-detail" aria-label="收起详情">×</button></header><h2>' +
      h(title) +
      '</h2><p class="summary">' +
      h(summary) +
      '</p><p class="faint">' +
      (bible ? "经文依据 · 1919 和合本" : "原文依据 · " + short(ref)) +
      '</p><div class="pills">' +
      evidence
        .map(
          (key) =>
            '<button type="button" class="pill" data-ref="' +
            h(key) +
            '" aria-pressed="' +
            (ref === key) +
            '">' +
            short(key) +
            (bible && key === "Luke 17:29" ? " · 回顾" : "") +
            "</button>",
        )
        .join("") +
      '</div><blockquote class="quote">' +
      h(quote(ref)) +
      '</blockquote><footer class="detail-foot"><span class="faint">' +
      (bible
        ? bookName(bookOf(ref)) + " " + ref.split(" ")[1]
        : "公版英文原文") +
      '</span><a href="#' +
      anchor(ref) +
      '" class="jump" id="jump">跳到原文 ↗</a></footer>' +
      (person?.alias
        ? '<div class="alias"><strong>别名</strong><p>' +
          person.alias +
          (reviewed.has(selection)
            ? " · 待核对，未合并"
            : " → " + person.name) +
          '</p><button id="correction" aria-expanded="' +
          correction +
          '">' +
          (reviewed.has(selection) ? "恢复经文匹配" : "手动纠正") +
          "</button>" +
          (correction
            ? '<div class="correction"><p>解除别名匹配，不修改经文。</p><button id="unlink">解除合并</button> <button id="cancel">取消</button></div>'
            : "") +
          "</div>"
        : "");
    positionDetail();
  }
  function positionDetail() {
    if ($("details").hidden) return;
    const stage = $("board").getBoundingClientRect();
    const row =
      mode === "timeline" && $("board").querySelector(".grid-row.emphasis");
    const desired = row
      ? row.getBoundingClientRect().top - stage.top - 10
      : 151;
    $("details").style.top =
      Math.max(
        104,
        Math.min(desired, stage.height - $("details").offsetHeight - 15),
      ) + "px";
  }
  function openReading(key, mark) {
    const source = bible ? verses : sources;
    $("reader").hidden = false;
    $("reading").innerHTML =
      '<p class="faint">' +
      edition +
      " / 精选摘录</p><h2>" +
      (bible
        ? bookName(bookOf(key)) + " " + chapter(key) + " 章"
        : "Chapter " + ["", "I", "II", "III", "IV"][chapter(key)]) +
      "</h2>" +
      Object.keys(source)
        .filter(
          (ref) => bookOf(ref) === bookOf(key) && chapter(ref) === chapter(key),
        )
        .map(
          (ref) =>
            '<p class="passage" tabindex="-1" id="' +
            anchor(ref) +
            '">' +
            (bible ? "<sup>" + ref.split(":")[1] + "</sup>" : "") +
            (mark && ref === key
              ? '<mark class="marked">' + h(quote(ref)) + "</mark>"
              : h(quote(ref))) +
            "</p>",
        )
        .join("");
    (mark ? $(anchor(key)) : $("return")).focus();
  }
  function render() {
    const scroll = $("board").querySelector(".timeline-scroll")?.scrollTop || 0;
    renderFilters();
    $("timeline-tab").setAttribute("aria-pressed", mode === "timeline");
    $("graph-tab").setAttribute("aria-pressed", mode === "graph");
    if (mode === "timeline") {
      timeline();
      $("board").querySelector(".timeline-scroll").scrollTop = scroll;
    } else {
      hover = null;
      graph();
    }
    detail();
  }
  function pick(id, key = null) {
    selection = id;
    ref = key;
    correction = false;
  }
  function selectFirst() {
    pick(
      mode === "timeline"
        ? shownEvents()[0]?.id
        : focus ||
            (!bible && bookEdges().some((edge) => edge.id === "partners")
              ? "partners"
              : graphData()[1][0]),
    );
  }
  function resetGraph() {
    positions = {};
    camera = { x: 0, y: 0, scale: 1 };
    hover = null;
  }
  function changeView(next) {
    if (next === mode) return;
    mode = next;
    selectFirst();
    render();
  }
  function zoom(amount, at = { x: 490, y: 340 }) {
    if (mode === "timeline") {
      rowHeight = Math.max(
        32,
        Math.min(105, rowHeight + Math.sign(amount) * 12),
      );
      $("board")
        .querySelector(".timeline-grid")
        .style.setProperty("--row", rowHeight + "px");
      $("scale").value = Math.round((rowHeight / defaultRow) * 100) + "%";
      positionDetail();
    } else {
      const next = Math.max(0.45, Math.min(3, camera.scale * amount));
      const factor = next / camera.scale;
      camera = {
        x: at.x - (at.x - camera.x) * factor,
        y: at.y - (at.y - camera.y) * factor,
        scale: next,
      };
      updateGeometry();
    }
  }
  function point(event) {
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(
      $("canvas").getScreenCTM().inverse(),
    );
  }
  function selectGraph(target) {
    pick(target.dataset.person || target.dataset.edge);
    highlight();
    detail();
  }
  $("board").addEventListener("click", (event) => {
    const btn = event.target.closest("button");
    if (btn?.id === "tree") {
      tree = !tree;
      resetGraph();
      selectFirst();
      render();
      $("tree").focus();
      return;
    }
    if (btn?.dataset.focus) {
      const id = btn.dataset.focus;
      focus = focus === id ? "" : id;
      selectFirst();
      render();
      $("person").focus();
      return;
    }
    const key = btn?.dataset.index || btn?.dataset.event;
    if (!key) return;
    pick(key, btn.dataset.ref || null);
    render();
    const target = $("board").querySelector('[data-row="' + key + '"] .event');
    if (btn.dataset.index)
      target
        .closest(".grid-row")
        .scrollIntoView({ block: "nearest", behavior: "smooth" });
    target.focus({ preventScroll: true });
  });
  $("board").addEventListener("pointerdown", (event) => {
    if (!event.target.closest("#canvas") || event.button !== 0) return;
    const target = event.target.closest("[data-person],[data-edge]");
    const id = target?.dataset.person;
    gesture = {
      at: point(event),
      id,
      target,
      origin: id ? [...positions[id]] : [camera.x, camera.y],
      moved: false,
    };
    $("canvas").setPointerCapture(event.pointerId);
  });
  $("board").addEventListener("pointermove", (event) => {
    if (!event.target.closest("#canvas")) return;
    if (gesture) {
      const at = point(event),
        dx = at.x - gesture.at.x,
        dy = at.y - gesture.at.y;
      if (Math.hypot(dx, dy) < 3 && !gesture.moved) return;
      gesture.moved = true;
      if (gesture.id)
        positions[gesture.id] = [
          gesture.origin[0] + dx / camera.scale,
          gesture.origin[1] + dy / camera.scale,
        ];
      else {
        camera.x = gesture.origin[0] + dx;
        camera.y = gesture.origin[1] + dy;
      }
      updateGeometry();
      return;
    }
    const next = event.target.closest("[data-person]")?.dataset.person || null;
    if (next !== hover) {
      hover = next;
      highlight();
    }
  });
  $("board").addEventListener("pointerup", () => {
    if (gesture && !gesture.moved && gesture.target)
      selectGraph(gesture.target);
    gesture = null;
  });
  $("board").addEventListener("pointercancel", () => {
    gesture = null;
  });
  $("board").addEventListener("scroll", positionDetail, true);
  window.addEventListener("resize", positionDetail);
  $("board").addEventListener("pointerleave", () => {
    hover = null;
    highlight();
  });
  $("board").addEventListener(
    "wheel",
    (event) => {
      if (!event.target.closest("#canvas")) return;
      event.preventDefault();
      zoom(event.deltaY < 0 ? 1.13 : 1 / 1.13, point(event));
    },
    { passive: false },
  );
  $("board").addEventListener("keydown", (event) => {
    const target = event.target.closest("[data-person],[data-edge]");
    if (target && ["Enter", " "].includes(event.key)) {
      event.preventDefault();
      selectGraph(target);
    }
  });
  $("details").addEventListener("click", (event) => {
    const target = event.target.closest("button,a");
    if (!target) return;
    if (target.dataset.ref) {
      ref = target.dataset.ref;
      detail();
      $("details").querySelector("[data-ref][aria-pressed=true]").focus();
      return;
    }
    if (target.id === "jump") {
      event.preventDefault();
      openReading(ref, true);
    } else if (target.id === "dismiss-detail") {
      pick(null);
      render();
      $(mode === "graph" ? "graph-tab" : "timeline-tab").focus();
    } else if (target.id === "correction") {
      if (reviewed.has(selection)) reviewed.delete(selection);
      else correction = !correction;
      detail();
      $(correction ? "unlink" : "correction").focus();
    } else if (["unlink", "cancel"].includes(target.id)) {
      if (target.id === "unlink") reviewed.add(selection);
      correction = false;
      detail();
      $("correction").focus();
    }
  });
  $("return").addEventListener("click", () => {
    $("reader").hidden = true;
    ($("jump") || $("source")).focus();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("reader").hidden) $("return").click();
  });
  $("source").addEventListener("click", () => openReading(reading, false));
  $("in").addEventListener("click", () => zoom(1.2));
  $("out").addEventListener("click", () => zoom(1 / 1.2));
  $("fit").addEventListener("click", () => {
    if (mode === "graph") {
      resetGraph();
      graph();
    } else {
      rowHeight = defaultRow;
      render();
      $("board").querySelector(".timeline-scroll").scrollTop = 0;
    }
  });
  $("timeline-tab").addEventListener("click", () => changeView("timeline"));
  $("graph-tab").addEventListener("click", () => changeView("graph"));
  $("person").addEventListener("change", (event) => {
    focus = event.target.value;
    selectFirst();
    render();
  });
  $("book")?.addEventListener("change", (event) => {
    currentBook = event.target.value;
    focus = currentBook === "Gen" ? "abraham" : "";
    resetGraph();
    selectFirst();
    render();
  });
  $("position")?.addEventListener("change", (event) => {
    progress = Number(event.target.value);
    reading = Object.keys(sources).find((ref) => chapter(ref) === progress);
    $("reader").hidden = true;
    resetGraph();
    render();
  });
  $("spoiler")?.addEventListener("change", (event) => {
    spoiler = event.target.checked;
    $("reader").hidden = true;
    resetGraph();
    render();
  });
  render();
})();
