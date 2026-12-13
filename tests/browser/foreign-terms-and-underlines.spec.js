import { test, expect } from "@playwright/test";
import { enableAll, read, readerDefaults } from "./reader-helpers.js";

test.describe("Foreign-term distinction (#194) and unified annotation underlines (#171)", () => {
  test("curated foreign terms render with distinct dashed styling and unified underline baseline alongside English glosses", async ({
    page,
    request,
  }) => {
    await readerDefaults(page);
    await enableAll(request);

    const text =
      "In the ecclesiology of the early church, episkopoi and hoi neoteroi served the coetus fidelium " +
      "with jus divinum, exercising authority actu primo and actu secundo, while ephemeral and ubiquitous " +
      "customs shifted across generations.";

    const created = await request.post("/api/documents", {
      data: { title: "Foreign Terms Visual Check", text },
    });
    expect(created.ok()).toBe(true);
    const doc = await created.json();

    const resetWords = async () => {
      const block = doc.blocks[0];
      for (const word of ["ephemeral", "ubiquitous"]) {
        const start = block.text.indexOf(word);
        await request.post("/api/collections/usage-feedback", {
          data: {
            doc_id: doc.id,
            anchor: {
              version: doc.version,
              block_id: block.id,
              start,
              end: start + word.length,
              quote: word,
            },
            action: "auto",
            scope_id: "default",
          },
        });
      }
    };

    try {
      // Ensure "ephemeral" and "ubiquitous" are annotated as ordinary English words.
      for (const word of ["ephemeral", "ubiquitous"]) {
        const block = doc.blocks[0];
        const start = block.text.indexOf(word);
        const res = await request.post("/api/collections/usage-feedback", {
          data: {
            doc_id: doc.id,
            anchor: {
              version: doc.version,
              block_id: block.id,
              start,
              end: start + word.length,
              quote: word,
            },
            action: "need",
            scope_id: "default",
            note: word === "ephemeral" ? "短暂的" : "无处不在的",
          },
        });
        expect(res.ok()).toBe(true);
      }

      await read(page, doc.id, { width: 1280, height: 820 });

      const termSingle = page.locator(
        '#article .annotation[data-annotation-source="curated-term"][data-target="episkopoi"]',
      );
      const termPhrase = page.locator(
        '#article .annotation[data-annotation-source="curated-term"][data-target="phrase:hoi neoteroi"]',
      );
      const englishWord = page
        .locator('#article .annotation[data-target="ephemeral"]')
        .first();

      await expect(termSingle).toBeVisible();
      await expect(termPhrase).toBeVisible();
      await expect(englishWord).toBeVisible();

      const styles = await page.evaluate(() => {
        const inspect = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const css = getComputedStyle(el);
          const gloss = el.querySelector(".gloss");
          const glossCss = gloss ? getComputedStyle(gloss) : null;
          return {
            source: el.dataset.annotationSource || "",
            kind: el.dataset.kind || "",
            borderBottomStyle: css.borderBottomStyle,
            borderBottomWidth: css.borderBottomWidth,
            decoLine: css.textDecorationLine,
            decoStyle: css.textDecorationStyle,
            decoColor: css.textDecorationColor,
            decoThickness: css.textDecorationThickness,
            underlineOffset: css.textUnderlineOffset,
            skipInk: css.textDecorationSkipInk,
            glossColor: glossCss?.color || "",
          };
        };
        return {
          termSingle: inspect(
            '#article .annotation[data-annotation-source="curated-term"][data-target="episkopoi"]',
          ),
          termPhrase: inspect(
            '#article .annotation[data-annotation-source="curated-term"][data-target="phrase:hoi neoteroi"]',
          ),
          english: inspect('#article .annotation[data-target="ephemeral"]'),
        };
      });

      // #194: Foreign-term annotations are visually distinct from ordinary English annotations.
      expect(styles.termSingle.source).toBe("curated-term");
      expect(styles.termPhrase.source).toBe("curated-term");
      expect(styles.english.source).not.toBe("curated-term");
      expect(styles.termSingle.decoStyle).toBe("dashed");
      expect(styles.termPhrase.decoStyle).toBe("dashed");
      expect(styles.english.decoStyle).toBe("dotted");
      expect(styles.termSingle.decoColor).not.toBe(styles.english.decoColor);
      expect(styles.termSingle.glossColor).not.toBe(styles.english.glossColor);
      expect(styles.termSingle.decoColor).toBe(styles.termPhrase.decoColor);

      // #171: Single-word and multi-word annotations share unified text-decoration underline (no border-bottom).
      for (const sample of [styles.termSingle, styles.termPhrase, styles.english]) {
        expect(sample.borderBottomStyle).toBe("none");
        expect(sample.borderBottomWidth).toBe("0px");
        expect(sample.decoLine).toContain("underline");
        expect(sample.decoThickness).toBe("1px");
        expect(sample.skipInk).toBe("none");
      }
      expect(styles.termSingle.underlineOffset).toBe(styles.english.underlineOffset);
      expect(styles.termPhrase.underlineOffset).toBe(styles.english.underlineOffset);

      // Opening a curated-term card shows curated-term source metadata.
      await termSingle.click();
      const card = page.locator('.annotation-pop[data-annotation-source="curated-term"]');
      await expect(card).toBeVisible();
      const cardMetaColor = await card.locator("> .meta").evaluate((el) => getComputedStyle(el).color);
      expect(cardMetaColor).toBe(styles.termSingle.glossColor);
      await page.getByRole("button", { name: "关闭注释", exact: true }).click();

      // Trigger reflow by dismissing "ubiquitous", then verify curated term distinction and
      // unified underline offset hold in reflowed DOM as well.
      await page.locator('#article [data-word="ubiquitous"]').first().click();
      const known = page.getByRole("button", {
        name: "认识：后续该词或短语不再自动标注",
        exact: true,
      });
      await expect(known).toBeEnabled();
      await known.click();
      await expect(page.locator("[data-usage-status]")).toHaveText("已认识 · 全书生效");
      await page.getByRole("button", { name: "关闭注释", exact: true }).click();
      await expect(page.locator("#article")).not.toHaveAttribute("data-reflow-phase", /preparing|playing/);

      const reflowCheck = await page.evaluate(() => {
        const term = document.querySelector('#article [data-word="episkopoi"]');
        const eng = document.querySelector('#article [data-word="ephemeral"]');
        const getNode = (el) => el?.closest(".annotation") || el;
        const tCss = term ? getComputedStyle(getNode(term)) : null;
        const eCss = eng ? getComputedStyle(getNode(eng)) : null;
        return {
          termSource: getNode(term)?.dataset?.annotationSource || "",
          termStyle: tCss?.textDecorationStyle || "",
          termOffset: tCss?.textUnderlineOffset || "",
          engStyle: eCss?.textDecorationStyle || "",
          engOffset: eCss?.textUnderlineOffset || "",
        };
      });
      expect(reflowCheck.termSource).toBe("curated-term");
      expect(reflowCheck.termStyle).toBe("dashed");
      expect(reflowCheck.engStyle).toBe("dotted");
      expect(reflowCheck.termOffset).toBe(reflowCheck.engOffset);
    } finally {
      await resetWords();
    }
  });
});
