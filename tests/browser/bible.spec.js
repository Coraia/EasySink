import { expect, test } from "@playwright/test";
import { pageCount, pageIndex, readerDefaults } from "./reader-helpers.js";

const references = (page) =>
  page.evaluate(() => CSS.highlights.get("bible-reference")?.size || 0);

async function clickCitation(page, prefix) {
  await expect.poll(() => references(page)).toBeGreaterThan(0);
  const point = await page.evaluate((text) => {
    const range = [...CSS.highlights.get("bible-reference")].find((r) =>
      r.toString().startsWith(text),
    );
    const box = range.getClientRects()[0];
    return { x: box.x + Math.min(4, box.width / 2), y: box.y + box.height / 2 };
  }, prefix);
  await page.mouse.click(point.x, point.y);
}

test("Bible references show all verses without paging; version and opt-in behavior persist", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  const post = await request.post("/api/documents", {
    data: {
      title: "Reading Scripture references",
      text:
        "Original sin (Rom. 5:12–21). 见约翰福音 3:16。 Paul writes again (Rom. v. 18, 19).\n\n" +
        "A paragraph of ordinary text contains no scripture citation. ".repeat(
          170,
        ),
    },
  });
  await expect(post).toBeOK();
  const { id } = await post.json();
  await request.patch("/api/profile", { data: { density: 0 } });
  const read = async () => {
    await page.goto("/#/read/" + id);
    await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  };
  const toggle = async (enabled) => {
    await page.goto("/#/labs");
    await page.locator("[data-plugin=bible]").setChecked(enabled);
    await expect(page.locator("#plugin-save")).toContainText("已保存并生效");
  };

  await read();
  expect(await references(page)).toBe(0);
  await toggle(true);
  try {
    await read();
    expect(await pageCount(page)).toBeGreaterThan(1);
    const index = await pageIndex(page);
    const card = page.getByRole("dialog", { name: "圣经经文" });
    const heading = card.getByRole("heading");
    const select = card.getByLabel("译本");
    const body = card.getByRole("region", { name: "经文正文" });
    const notice = card.locator(".bible-notice");
    const scrollTop = () => body.evaluate((el) => el.scrollTop);
    await clickCitation(page, "Rom");
    await expect(heading).toHaveText("罗马书 5:12–21");
    await expect(body.locator("strong")).toHaveText(
      Array.from({ length: 10 }, (_, i) => String(i + 12)),
    );
    const pinned = [heading, select, notice];
    const before = await Promise.all(pinned.map((el) => el.boundingBox()));
    await body.hover();
    await page.mouse.wheel(1, 1000);
    await expect.poll(scrollTop).toBeGreaterThan(0);
    await expect
      .poll(() =>
        body.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
      )
      .toBeLessThanOrEqual(1);
    expect(await Promise.all(pinned.map((el) => el.boundingBox()))).toEqual(
      before,
    );
    await page.mouse.wheel(0, 1000);
    await page.mouse.wheel(1200, 0);
    await page.waitForTimeout(320);
    expect(await pageIndex(page)).toBe(index);
    await expect(card).toBeVisible();

    await select.selectOption("cnv");
    await expect(body).toHaveText("新译本正文需授权后提供。");
    await expect(notice).toContainText("环球圣经公会");
    await page.reload();
    await clickCitation(page, "Rom");
    await expect(select).toHaveValue("cnv");
    await expect(body).toHaveText("新译本正文需授权后提供。");
    await select.selectOption("cuvs");
    await expect(body.locator("strong")).toHaveCount(10);
    expect(await scrollTop()).toBe(0);
    await page.keyboard.press("Escape");
    const chinese = page.getByRole("button", {
      name: "查看经文 约翰福音 3:16",
    });
    await chinese.focus();
    await page.keyboard.press("Enter");
    await expect(heading).toHaveText("约翰福音 3:16");
    await expect(body).toContainText("神爱世人");
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await expect(chinese).toBeFocused();
    await page.locator("#show-tools").click();
    await page.locator("#tool-more").click();
    await expect(page.locator("#tool-bible")).toHaveCount(0);
  } finally {
    await toggle(false);
  }
  await read();
  expect(await references(page)).toBe(0);
  await expect(page.getByRole("button", { name: /^查看经文/ })).toHaveCount(0);
});

test("an inherited Bible citation replaces the xi vocabulary gloss with one scripture marker", async ({
  page,
  request,
}) => {
  await readerDefaults(page);
  const citation = "Matt. x. 15; xi. 20-24";
  await expect(
    await request.patch("/api/profile", {
      data: { density: 15, vocab_size: 500 },
    }),
  ).toBeOK();
  const post = await request.post("/api/documents", {
    data: {
      title: "Hodge citation with a gloss",
      text: "The words are there for all to see. " + citation + ".",
    },
  });
  await expect(post).toBeOK();
  const { id } = await post.json();
  const read = async (enabled) => {
    await page.goto("/#/labs");
    await expect(
      await request.patch("/api/plugins/bible", { data: { enabled } }),
    ).toBeOK();
    await page.goto("/#/read/" + id);
    await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  };
  const xiGloss = page.locator("#article [data-annotation]").filter({
    has: page.locator(".source-text").getByText("xi", { exact: true }),
  });
  const wordCard = page.getByRole("dialog", { name: "注释详情" });

  await read(false);
  await expect(xiGloss.locator(".gloss")).toBeVisible();
  await xiGloss.click();
  await expect(wordCard).toBeVisible();
  try {
    await read(true);
    await expect(xiGloss).toHaveCount(0);
    await expect(page.locator('#article [data-word="xi"]')).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^查看经文/ })).toHaveCount(
      1,
    );
    await expect(
      page.getByRole("button", { name: "查看经文 " + citation, exact: true }),
    ).toHaveCount(1);
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...(CSS.highlights.get("bible-reference") || [])].map((range) =>
            range.toString(),
          ),
        ),
      )
      .toEqual([citation]);
    const xi = await page.evaluate(() => {
      // The citation text may be fragmented across several text nodes
      // (whitespace lives in its own inline .source-fill spans since #182),
      // but letter runs stay contiguous inside one node, so the node whose
      // text contains "xi" is the one to measure.
      const walker = document.createTreeWalker(
        document.querySelector("#article"),
        NodeFilter.SHOW_TEXT,
      );
      let node;
      while ((node = walker.nextNode())) {
        const idx = node.textContent.indexOf("xi");
        if (idx < 0) continue;
        const token = document.createRange();
        token.setStart(node, idx);
        token.setEnd(node, idx + 2);
        const box = token.getBoundingClientRect();
        if (box.width) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }
      return null;
    });
    await page.mouse.click(xi.x, xi.y);
    const scripture = page.getByRole("dialog", { name: "圣经经文" });
    await expect(scripture.getByRole("heading")).toHaveText(
      "马太福音 10:15；11:20–24",
    );
    await expect(scripture.locator(".bible-verses strong")).toHaveText([
      "10:15",
      "11:20",
      "11:21",
      "11:22",
      "11:23",
      "11:24",
    ]);
    await expect(wordCard).toHaveCount(0);
  } finally {
    await read(false);
  }
  await expect(xiGloss.locator(".gloss")).toBeVisible();
  expect(await references(page)).toBe(0);
});

async function withBibleDocument(page, request, text, check) {
  await readerDefaults(page);
  await expect(
    await request.patch("/api/profile", { data: { density: 0 } }),
  ).toBeOK();
  const post = await request.post("/api/documents", {
    data: { title: "Bible citation follow-ups", text },
  });
  await expect(post).toBeOK();
  const { id } = await post.json();
  const enable = (enabled) =>
    request.patch("/api/plugins/bible", { data: { enabled } });
  await expect(await enable(true)).toBeOK();
  try {
    await page.goto("/#/read/" + id);
    await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
    await check();
  } finally {
    await expect(await enable(false)).toBeOK();
  }
}

test("one click switches Bible cards; the same citation and blank space dismiss without paging", async ({
  page,
  request,
}) => {
  await withBibleDocument(
    page,
    request,
    "Paul writes (Rom. v. 12). John records (John 3:16).\n\n" +
      "Ordinary text fills the pages for reading. ".repeat(350),
    async () => {
      expect(await pageCount(page)).toBeGreaterThan(1);
      const index = await pageIndex(page);
      const card = page.getByRole("dialog", { name: "圣经经文" });
      const heading = card.getByRole("heading");
      await clickCitation(page, "John 3:16");
      await expect(heading).toHaveText("约翰福音 3:16");
      await clickCitation(page, "Rom. v. 12");
      await expect(heading).toHaveText("罗马书 5:12");
      await clickCitation(page, "Rom. v. 12");
      await expect(card).toHaveCount(0);

      await clickCitation(page, "John 3:16");
      await expect(heading).toHaveText("约翰福音 3:16");
      const leaf = await page.locator("#article .page-leaf").boundingBox();
      await page.mouse.click(
        leaf.x + leaf.width * 0.75,
        leaf.y + leaf.height * 0.8,
      );
      await expect(card).toHaveCount(0);
      expect(await pageIndex(page)).toBe(index);
    },
  );
});

test("scripture cards group split verse ranges within each chapter", async ({
  page,
  request,
}) => {
  await withBibleDocument(
    page,
    request,
    "Eph. 1:10,20-23; Col. 1:14-20. Rom. 5:12,18-19; 6:4.",
    async () => {
      const card = page.getByRole("dialog", { name: "圣经经文" });
      const heading = card.getByRole("heading");
      const numbers = card.locator(".bible-verses strong");
      await clickCitation(page, "Eph. 1:10,20-23");
      await expect(heading).toHaveText("以弗所书 1:10, 20–23");
      await expect(numbers).toHaveText(["10", "20", "21", "22", "23"]);
      await card.getByRole("button", { name: "关闭经文" }).click();
      await clickCitation(page, "Rom. 5:12,18-19; 6:4");
      await expect(heading).toHaveText("罗马书 5:12, 18–19；6:4");
      await expect(numbers).toHaveText(["5:12", "5:18", "5:19", "6:4"]);
    },
  );
});

test("scripture cards label cross-chapter verses and keep successful segments", async ({
  page,
  request,
}) => {
  await withBibleDocument(
    page,
    request,
    "John 3:13; 6:62. John 3:16-18. Gal. 4:4; 9:5. Gal. 9:5; 10:1.",
    async () => {
      const card = page.getByRole("dialog", { name: "圣经经文" });
      const heading = card.getByRole("heading");
      const body = card.getByRole("region", { name: "经文正文" });
      const numbers = body.locator("strong");
      const close = card.getByRole("button", { name: "关闭经文" });
      await clickCitation(page, "John 3:13");
      await expect(heading).toHaveText("约翰福音 3:13；6:62");
      await expect(numbers).toHaveText(["3:13", "6:62"]);
      await close.click();
      await clickCitation(page, "John 3:16-18");
      await expect(numbers).toHaveText(["16", "17", "18"]);
      await close.click();
      await clickCitation(page, "Gal. 4:4");
      await expect(heading).toHaveText("加拉太书 4:4");
      await expect(numbers).toHaveText(["4"]);
      await expect(body).toContainText("及至时候满足");
      await expect(body).not.toContainText("未找到");
      await close.click();
      await clickCitation(page, "Gal. 9:5");
      await expect(body).toHaveText("该译本未找到所引经文。");
      await card.getByLabel("译本").selectOption("cnv");
      await expect(body).toHaveText("新译本正文需授权后提供。");
    },
  );
});

test("Bible citations use a thin solid underline without selection fill", async ({
  page,
  request,
}) => {
  await withBibleDocument(
    page,
    request,
    "For example, John 3:16.",
    async () => {
      await expect.poll(() => references(page)).toBe(1);
      const styles = await page.evaluate(() => {
        const rules = Array.from(document.styleSheets).flatMap((sheet) =>
          Array.from(sheet.cssRules),
        );
        const style = (selector) =>
          rules.find((rule) => rule.selectorText === selector).style;
        const citation = style("::highlight(bible-reference)");
        return {
          color: citation.color,
          line: citation.textDecorationLine,
          type: citation.textDecorationStyle,
          thickness: citation.textDecorationThickness,
          offset: citation.textUnderlineOffset,
          fill: citation.backgroundColor,
          selectionFill: style(".selection-rect").backgroundColor,
        };
      });
      expect(styles).toEqual({
        color: "var(--scripture)",
        line: "underline",
        type: "solid",
        thickness: "1px",
        offset: "3px",
        fill: "",
        selectionFill: "var(--accent-soft)",
      });

      await page.addInitScript(() => {
        Object.defineProperty(CSS, "highlights", { value: undefined });
      });
      await page.reload();
      const fallback = page.locator(".bible-reference-fallback");
      await expect(fallback).toHaveText("John 3:16");
      const scripture = await page.evaluate(() => {
        const probe = document.createElement("span");
        probe.style.color = "var(--scripture)";
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(fallback).toHaveCSS("color", scripture);
      await expect(fallback).toHaveCSS("text-decoration-line", "underline");
      await expect(fallback).toHaveCSS("text-decoration-style", "solid");
      await expect(fallback).toHaveCSS("text-decoration-thickness", "1px");
      await expect(fallback).toHaveCSS("text-underline-offset", "3px");
      await expect(fallback).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await fallback.click();
      await expect(
        page.getByRole("dialog", { name: "圣经经文" }).getByRole("heading"),
      ).toHaveText("约翰福音 3:16");
    },
  );
});

test("citation hover differs from text selection in every theme and clears on leave", async ({
  page,
  request,
}) => {
  const citation = "John 3:16";
  await withBibleDocument(
    page,
    request,
    "For example, " + citation + " is often cited.",
    async () => {
      await expect.poll(() => references(page)).toBe(1);
      const { x, y, box } = await page.evaluate(() => {
        const [range] = CSS.highlights.get("bible-reference");
        const rect = range.getBoundingClientRect();
        return {
          x: rect.x + rect.width / 2,
          y: rect.y + rect.height / 2,
          box: {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          },
        };
      });
      const hoverBoxes = () =>
        page.evaluate(() =>
          [...document.querySelectorAll("#article .bible-hover-rect")].map(
            (node) => {
              const rect = node.getBoundingClientRect();
              return {
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
              };
            },
          ),
        );
      await expect
        .poll(() => page.evaluate(() => CSS.highlights.has("bible-reference-hover")))
        .toBe(false);
      for (const theme of ["paper", "night", "sepia"]) {
        const styles = await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
          const article = document.querySelector("#article");
          const { color, backgroundColor } = getComputedStyle(
            article,
            "::highlight(bible-reference)",
          );
          const probeStyle = (className) => {
            const probe = document.createElement("i");
            probe.className = className;
            document.body.append(probe);
            const computed = getComputedStyle(probe);
            const pair = {
              color: computed.color,
              backgroundColor: computed.backgroundColor,
            };
            probe.remove();
            return pair;
          };
          return {
            rest: { color, backgroundColor },
            hover: probeStyle("bible-hover-rect"),
            selection: probeStyle("selection-rect"),
          };
        }, theme);
        expect(styles.rest.backgroundColor).toBe("rgba(0, 0, 0, 0)");
        expect(styles.hover.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
        expect(styles.hover.backgroundColor).not.toBe(
          styles.selection.backgroundColor,
        );
        expect(styles.hover.color).toBe(styles.rest.color);
        expect(styles.rest.color).not.toBe(styles.selection.color);
        await page.mouse.move(x, y);
        await expect.poll(() => hoverBoxes().then((b) => b.length)).toBe(1);
        const [painted] = await hoverBoxes();
        expect(Math.abs(painted.top - box.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(painted.height - box.height)).toBeLessThanOrEqual(1);
        await page.mouse.move(x, y + 40);
        await expect.poll(() => hoverBoxes().then((b) => b.length)).toBe(0);
      }
      await page.mouse.move(x, y);
      await expect.poll(() => hoverBoxes().then((b) => b.length)).toBe(1);
      await page.mouse.click(x, y);
      const card = page.getByRole("dialog", { name: "圣经经文" });
      await expect(card.getByRole("heading")).toHaveText("约翰福音 3:16");
      await expect.poll(() => hoverBoxes().then((b) => b.length)).toBe(0);
      await page.mouse.move(x, y + 40);
      await page.mouse.move(x, y);
      await expect.poll(() => hoverBoxes().then((b) => b.length)).toBe(1);
      await page.mouse.move(x, y + 40);
      await page.keyboard.press("Escape");
      await expect(card).toHaveCount(0);
      await expect.poll(() => hoverBoxes().then((b) => b.length)).toBe(0);
    },
  );
});

test("clicking one citation and hovering the next leaves no residual hover rect (#175)", async ({
  page,
  request,
}) => {
  await withBibleDocument(
    page,
    request,
    "In Christological hymns we repeatedly encounter cosmic language that links creation and redemption " +
      "(see Rom. 8:22-23; Col. 1:15-20; Phil. 2:5-11).",
    async () => {
      await expect.poll(() => references(page)).toBe(3);
      const targets = await page.evaluate(() => {
        const ranges = [...CSS.highlights.get("bible-reference")];
        const rectFor = (label) => {
          const range = ranges.find((r) => r.toString() === label);
          const rect = range.getBoundingClientRect();
          return {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          };
        };
        return {
          col: rectFor("Col. 1:15-20"),
          phil: rectFor("Phil. 2:5-11"),
        };
      });
      await page.mouse.move(targets.col.x, targets.col.y);
      await expect(page.locator("#article .bible-hover-rect")).toHaveCount(1);
      await page.mouse.click(targets.col.x, targets.col.y);
      const card = page.getByRole("dialog", { name: "圣经经文" });
      await expect(card.getByRole("heading")).toHaveText("歌罗西书 1:15–20");
      await expect(page.locator("#article .bible-hover-rects")).toHaveCount(0);
      await page.mouse.move(targets.col.x + 2, targets.col.y);
      await page.mouse.move(targets.phil.x, targets.phil.y);
      await expect(page.locator("#article .bible-hover-rect")).toHaveCount(1);
      const hoverRect = await page.evaluate(() => {
        const rect = document
          .querySelector("#article .bible-hover-rect")
          .getBoundingClientRect();
        return {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        };
      });
      expect(Math.abs(hoverRect.left - targets.phil.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(hoverRect.top - targets.phil.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(hoverRect.width - targets.phil.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(hoverRect.height - targets.phil.height)).toBeLessThanOrEqual(1);
      await page.mouse.move(targets.phil.x, targets.phil.y - 40);
      await expect(page.locator("#article .bible-hover-rects")).toHaveCount(0);
    },
  );
});

test("colon-terminated and cross-block Bible citations highlight both halves and open the full passage (#160)", async ({
  page,
  request,
}) => {
  await withBibleDocument(
    page,
    request,
    'The classical passage is found in Phil. 2:9-11: “Wherefore also God highly exalted Him.” Also see I Cor.\n\n' +
      "6:14; 15:20-22; II Cor. 4:10.",
    async () => {
      await expect
        .poll(() =>
          page.evaluate(() =>
            [...(CSS.highlights.get("bible-reference") || [])].map((r) =>
              r.toString(),
            ),
          ),
        )
        .toEqual(["Phil. 2:9-11", "I Cor.", "6:14; 15:20-22", "II Cor. 4:10"]);
      // #175: highlight ranges must stay connected and repaint nudges must clear.
      await expect
        .poll(() =>
          page.evaluate(() => ({
            connected: [...(CSS.highlights.get("bible-reference") || [])].every(
              (r) => r.startContainer.isConnected && r.endContainer.isConnected,
            ),
            hasHoverHighlight: CSS.highlights.has("bible-reference-hover"),
            cleanOpacity: [...document.querySelectorAll("#article [data-block]")].every(
              (el) => el.style.opacity === "",
            ),
          })),
        )
        .toEqual({ connected: true, hasHoverHighlight: false, cleanOpacity: true });

      const card = page.getByRole("dialog", { name: "圣经经文" });
      const heading = card.getByRole("heading");
      await clickCitation(page, "Phil. 2:9-11");
      await expect(heading).toHaveText("腓立比书 2:9–11");
      const secondHalf = await page.evaluate(() => {
        const range = [...CSS.highlights.get("bible-reference")].find(
          (r) => r.toString() === "6:14; 15:20-22",
        );
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await page.mouse.move(secondHalf.x, secondHalf.y);
      await expect(page.locator("#article .bible-hover-rect")).toHaveCount(2);
      await clickCitation(page, "6:14; 15:20-22");
      await expect(heading).toHaveText("哥林多前书 6:14；15:20–22");
      await expect(page.locator("#article .bible-hover-rects")).toHaveCount(0);
      // Clicking the paired half on the previous block toggles the same card closed.
      await clickCitation(page, "I Cor.");
      await expect(card).toHaveCount(0);
    },
  );
});

test("opening a Bible card focuses the card container rather than close and allows keyboard paging (#161)", async ({
  page,
  request,
}) => {
  await withBibleDocument(
    page,
    request,
    "Paul writes (Rom. 6:4,5,9; 8:11).\n\n" +
      "Ordinary text fills multiple pages for keyboard paging verification. ".repeat(
        260,
      ),
    async () => {
      expect(await pageCount(page)).toBeGreaterThan(2);
      const start = await pageIndex(page);
      const card = page.getByRole("dialog", { name: "圣经经文" });
      const closeBtn = card.locator(".close");
      const versionSelect = card.getByLabel("译本");

      await clickCitation(page, "Rom. 6:4");
      await expect(card).toBeVisible();
      await expect(card).toBeFocused();
      await expect(closeBtn).not.toBeFocused();

      // Focusing the version <select> keeps arrow keys inside the dropdown.
      await versionSelect.focus();
      await page.keyboard.press("ArrowRight");
      expect(await pageIndex(page)).toBe(start);
      await expect(card).toBeVisible();

      // Focusing the card (default state) lets ArrowRight dismiss the card and turn the page.
      await card.focus();
      await page.keyboard.press("ArrowRight");
      await expect(card).toHaveCount(0);
      await expect.poll(() => pageIndex(page)).toBeGreaterThan(start);

      await page.keyboard.press("ArrowLeft");
      await expect.poll(() => pageIndex(page)).toBe(start);

      // PageDown and Space also dismiss the card and advance the page.
      for (const key of ["PageDown", "Space"]) {
        await clickCitation(page, "Rom. 6:4");
        await expect(card).toBeFocused();
        await page.keyboard.press(key);
        await expect(card).toHaveCount(0);
        await expect.poll(() => pageIndex(page)).toBeGreaterThan(start);
        await page.keyboard.press("ArrowLeft");
        await expect.poll(() => pageIndex(page)).toBe(start);
      }
    },
  );
});
