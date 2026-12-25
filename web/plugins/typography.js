import { $, local, storagePlace } from "../core.js";
export function install(ctx) {
  let prefs = local.get("typography", {
    size: 22,
    line: 1.95,
    width: 760,
    font: "serif",
  });
  const apply = () => {
    document.documentElement.style.setProperty(
      "--reading-size",
      prefs.size + "px",
    );
    document.documentElement.style.setProperty("--reading-line", prefs.line);
    document.documentElement.style.setProperty(
      "--reading-width",
      prefs.width + "px",
    );
    document.documentElement.style.setProperty(
      "--reading-font",
      prefs.font === "sans"
        ? 'Inter, -apple-system, "PingFang SC", sans-serif'
        : 'Georgia, "Times New Roman", serif',
    );
  };
  apply();
  const read = ctx.hook("read", (r) => {
    const mountTypographySection = (el, scope) => {
      el.innerHTML = `<div class="typo-row"><label for="type-font">正文字体</label><select id="type-font"><option value="serif">衬线 · 书籍</option><option value="sans">无衬线 · 清晰</option></select></div><div class="typo-sliders">${[
        ["size", "正文字号", 18, 30, 1, "px"],
        ["line", "行间距", 1.5, 2.6, 0.05, ""],
        ["width", "阅读栏宽", 560, 960, 20, "px"],
      ]
        .map(
          ([id, label, min, max, step, unit]) =>
            `<div class="typo-slider"><label for="type-${id}">${label} <span id="type-value-${id}" class="meta">${prefs[id]}${unit}</span></label><input type="range" id="type-${id}" data-type="${id}" min="${min}" max="${max}" step="${step}" value="${prefs[id]}"></div>`,
        )
        .join(
          "",
        )}</div><div class="typo-footer"><p class="save-state" id="type-state">调整后自动保存到${storagePlace()}</p><button type="button" id="reset-type">恢复默认排版</button></div>`;
      $("#type-font", el).value = prefs.font || "serif";
      scope.on($("#type-font", el), "change", (ev) => {
        const anchor = r.captureView().visibleAnchor || r.position();
        prefs.font = ev.target.value;
        apply();
        local.set("typography", prefs);
        r.pages.reflow(anchor, { reason: "font" });
        $("#type-state", el).textContent = "已自动保存 ✓";
      });
      scope.on(el, "input", (ev) => {
        const input = ev.target.closest("[data-type]");
        if (!input) return;
        const anchor = r.captureView().visibleAnchor || r.position();
        prefs[input.dataset.type] = +input.value;
        apply();
        local.set("typography", prefs);
        const unit = input.dataset.type === "line" ? "" : "px";
        $("#type-value-" + input.dataset.type, el).textContent =
          `${input.value}${unit}`;
        r.pages.reflow(anchor, { reason: input.dataset.type });
        $("#type-state", el).textContent = "已自动保存 ✓";
      });
      scope.on($("#reset-type", el), "click", () => {
        const anchor = r.captureView().visibleAnchor || r.position();
        prefs = { size: 22, line: 1.95, width: 760, font: "serif" };
        apply();
        local.set("typography", prefs);
        r.closePanel();
        r.pages.reflow(anchor, { reason: "typography-reset" });
      });
    };
    r.mountTypographySection = mountTypographySection;
    r.scope.cleanup(() => {
      if (r.mountTypographySection === mountTypographySection) {
        delete r.mountTypographySection;
      }
    });
  });
  return () => {
    read();
    [
      "--reading-size",
      "--reading-line",
      "--reading-width",
      "--reading-font",
    ].forEach((name) => document.documentElement.style.removeProperty(name));
  };
}
