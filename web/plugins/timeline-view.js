import { e } from "../core.js";

const colors = [
  "#986c4b",
  "#557d71",
  "#6c78a2",
  "#a45f56",
  "#88739d",
  "#527e87",
  "#957932",
];
const tone = (id) => colors[parseInt(id.slice(0, 6), 16) % colors.length];
const safe = (item) => e(item.id);
const button = (key, text, selected = false) =>
  `<button type="button" data-item="${safe(key)}" aria-pressed="${selected}">${text}</button>`;
export const reference = (anchor) =>
  anchor.verse
    ? `${anchor.verse.label} ${anchor.verse.chapter}:${anchor.verse.start}${anchor.verse.end === anchor.verse.start ? "" : "–" + anchor.verse.end}`
    : anchor.chapter_title;

export function project(data, book, focus, family) {
  const parents = new Map(data.people.map((p) => [p.id, p.id]));
  const root = (id) => {
    while (parents.get(id) !== id) id = parents.get(id);
    return id;
  };
  for (const alias of data.aliases) {
    if (!alias.separated)
      parents.set(root(alias.people[0]), root(alias.people[1]));
  }
  const inBook = (item) =>
    !book || item.evidence.some((a) => a.verse?.book === book);
  const encountered = new Set();
  const people = new Map();
  for (const p of data.people) {
    const id = root(p.id);
    const target = data.people.find((person) => person.id === id);
    const current = people.get(id);
    people.set(id, {
      ...target,
      evidence: [...(current?.evidence || []), ...p.evidence],
      aliases: data.aliases.filter((a) =>
        a.people.some((id_) => root(id_) === id),
      ),
    });
    if (inBook(p)) encountered.add(id);
  }
  const events = data.events.filter(inBook).map((item) => ({
    ...item,
    people: [...new Set(item.people.map(root))],
  }));
  const relationships = data.relationships
    .filter(inBook)
    .map((item) => ({
      ...item,
      people: item.people.map(root),
    }))
    .filter(({ people: [a, b] }) => a !== b);
  for (const item of [...events, ...relationships])
    for (const id of item.people) encountered.add(id);
  const options = [...people.values()].filter((p) => encountered.has(p.id));
  const links = family
    ? relationships.filter((r) => r.kind !== "other")
    : relationships;
  const near = new Set([focus]);
  const eligible = options.some((p) => p.id === focus);
  if (eligible) {
    for (const link of links)
      if (link.people.includes(focus))
        for (const id of link.people) near.add(id);
    if (family) {
      for (const id of near)
        for (const link of links)
          if (link.people.includes(id))
            for (const member of link.people) near.add(member);
    }
  }
  return {
    options,
    people: options.filter((p) => !eligible || near.has(p.id)),
    events: events.filter(
      (item) => !eligible || item.people.some((id) => near.has(id)),
    ),
    links: links.filter(
      (item) => !eligible || item.people.every((id) => near.has(id)),
    ),
  };
}

export function timeline(model, selected, height) {
  const { events, people } = model;
  if (!events.length)
    return '<p class="tl-empty">这个范围还没有已验证的年表事件。</p>';
  const hits = new Map(people.map(({ id }) => [id, []]));
  events.forEach((item, index) =>
    item.people.forEach((id) => hits.get(id)?.push(index)),
  );
  return `<div class="tl-index"><b>时间索引</b>${events
    .map(
      (item) =>
        `<button type="button" data-index="${safe(item)}" title="${e(item.title)}"><strong>${e(reference(item.evidence[0]))}</strong><small>${e(item.time || "原文顺序")}</small></button>`,
    )
    .join("")}</div>
    <div class="tl-scroll"><div class="tl-grid${people.length ? "" : " tl-no-lanes"}" style="--lanes:${people.length};--row:${height}px">
      <div class="tl-row tl-lanes"><b>原文位置</b>${people
        .map(
          (p) =>
            `<button type="button" data-focus="${safe(p)}" style="--tone:${tone(p.id)}"><i></i><span>${e(p.name)}</span></button>`,
        )
        .join("")}<b>情节年表 · ${events.length} 个事件</b></div>
      ${events
        .map(
          (
            item,
            index,
          ) => `<div class="tl-row ${selected === item.id ? "tl-selected" : ""}" data-row="${safe(item)}"><div><strong>${e(reference(item.evidence[0]))}</strong><small>${e(item.time || "时间未说明")}</small></div>
        ${people
          .map((p) => {
            const matches = hits.get(p.id);
            const first = matches[0],
              last = matches.at(-1);
            const span = first < last && first <= index && index <= last;
            return `<div class="tl-lane" style="--tone:${tone(p.id)}">${span ? `<em class="${index === first ? "tl-first" : index === last ? "tl-last" : ""}"></em>` : ""}${matches.includes(index) ? "<i></i>" : ""}</div>`;
          })
          .join(
            "",
          )}<div class="tl-event">${button(item, e(item.title), selected === item.id)}${item.evidence.length > 1 ? `<small>${item.evidence.length} 处出处</small>` : ""}</div></div>`,
        )
        .join("")}
    </div></div>`;
}

function graphLayout(model, family) {
  const { people, links } = model;
  const levels = new Map(people.map((p) => [p.id, 0]));
  if (!family) {
    const ring = Math.max(120, 26 * people.length);
    return new Map(
      people.map((p, i) => {
        const angle = (2 * Math.PI * i) / people.length;
        return [
          p.id,
          [
            520 + Math.cos(angle) * Math.min(405, ring),
            300 + Math.sin(angle) * Math.min(230, ring * 0.6),
          ],
        ];
      }),
    );
  }
  const pending = new Set(levels.keys());
  for (let depth = 0; pending.size; depth++) {
    const layer = [...pending].filter(
      (id) =>
        !links.some(
          (r) =>
            r.kind === "parent" &&
            r.people[1] === id &&
            pending.has(r.people[0]),
        ),
    );
    if (!layer.length) break;
    for (const id of layer) {
      pending.delete(id);
      levels.set(id, depth);
    }
  }
  const max = Math.max(1, ...levels.values());
  return new Map(
    people.map(({ id }) => {
      const level = levels.get(id);
      const layer = [...levels.keys()].filter(
        (key) => levels.get(key) === level,
      );
      return [
        id,
        [
          110 + ((layer.indexOf(id) + 1) * 810) / (layer.length + 1),
          105 + (level * 375) / max,
        ],
      ];
    }),
  );
}

export function graph(model, family) {
  const { people, links } = model;
  if (!people.length) return null;
  const positions = graphLayout(model, family);
  const html = `<p class="tl-graph-caption">${people.length} 名人物 · ${links.length} 条关系<br>悬停聚焦 · 拖动画布或节点 · 滚轮缩放</p>
    <svg class="tl-canvas" viewBox="0 0 1050 600" role="group" aria-label="可拖动的人物图"><g class="tl-camera">
    ${links.map((link) => `<g class="tl-link ${link.kind === "other" ? "tl-social" : ""}" role="button" tabindex="0" data-item="${safe(link)}" aria-label="${e(link.label + " · " + link.people.map((id) => people.find((p) => p.id === id).name).join(" — "))}"><path class="tl-hit"/><path class="tl-wire"/><text>${e(link.label)}</text></g>`).join("")}
    ${people.map((p) => `<g class="tl-node" data-item="${safe(p)}" role="button" tabindex="0" aria-label="${e(p.name + (p.qualifier ? " · " + p.qualifier : ""))}" style="--tone:${tone(p.id)}"><circle r="21" class="tl-ring"/><circle r="15"/><text y="37">${e(p.name)}</text><text y="51" class="tl-qualifier">${e(p.qualifier)}</text></g>`).join("")}
    </g></svg>`;
  const camera = { x: 0, y: 0, scale: 1 };
  function draw(board) {
    board
      .querySelector(".tl-camera")
      .setAttribute(
        "transform",
        `translate(${camera.x},${camera.y}) scale(${camera.scale})`,
      );
    for (const node of board.querySelectorAll(".tl-node"))
      node.setAttribute(
        "transform",
        `translate(${positions.get(node.dataset.item)})`,
      );
    for (const [i, node] of [...board.querySelectorAll(".tl-link")].entries()) {
      const [[x, y], [u, v]] = links[i].people.map((id) => positions.get(id));
      const middle = (x + u) / 2;
      const offset = (i % 5) * 7 - 14;
      const d = `M${x},${y} C${middle},${y + offset} ${middle},${v + offset} ${u},${v}`;
      for (const path of node.querySelectorAll("path"))
        path.setAttribute("d", d);
      node.querySelector("text").setAttribute("x", middle + (x === u ? 30 : 0));
      node.querySelector("text").setAttribute("y", (y + v) / 2 - 9 + offset);
    }
  }
  function highlight(board, id) {
    const near = new Set([id]);
    for (const link of links)
      if (link.people.includes(id))
        for (const person of link.people) near.add(person);
    for (const node of board.querySelectorAll(".tl-node"))
      node.classList.toggle("tl-dim", !!id && !near.has(node.dataset.item));
    for (const link of board.querySelectorAll(".tl-link"))
      link.classList.toggle(
        "tl-dim",
        !!id &&
          !links.find((r) => r.id === link.dataset.item).people.includes(id),
      );
  }
  return { html, positions, camera, draw, highlight };
}
