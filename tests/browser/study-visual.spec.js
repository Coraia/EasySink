import { expect, test } from "@playwright/test";

const SNAPSHOT_OPTS = {
  animations: "disabled",
  threshold: 0.2,
  maxDiffPixelRatio: 0.01,
};

async function waitStudySettled(page) {
  await page.evaluate(() => document.fonts.ready);
  await expect
    .poll(async () =>
      page.evaluate(
        () =>
          document
            .getAnimations()
            .filter((anim) => anim.playState === "running").length,
      ),
    )
    .toBe(0);
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
}

async function mockEmptyLibrary(page) {
  await page.route("**/api/progress/reading-now*", (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route("**/api/collections/resurface", (route) =>
    route.fulfill({ json: { enabled: true, interval_days: 3, item: null } }),
  );
  await page.route("**/api/library/books", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/documents", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/bookmarks", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/notes", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/collections?*", (route) =>
    route.fulfill({ json: { items: [], total: 0 } }),
  );
}

test("Golden 1: empty study title page (A1, 1440x900) (#214)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockEmptyLibrary(page);
  await page.goto("/#/");
  await expect(page.locator("#welcome-import")).toBeVisible();
  await waitStudySettled(page);
  await expect(page).toHaveScreenshot("empty-a1.png", SNAPSHOT_OPTS);
});

test("Golden 2: single reading book state (A1, 1440x900) (#214)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const excerpt =
    "In the quiet library by the sea, lantern light rested on the open page while the tide turned beyond the harbor wall.";
  await page.route("**/api/progress/reading-now*", (route) =>
    route.fulfill({
      json: {
        items: [
          {
            item_type: "book",
            book_id: 1,
            doc_id: 101,
            title: "Dune",
            author: "Frank Herbert",
            chapter_count: 48,
            chapter_index: 11,
            snippet: excerpt,
          },
        ],
      },
    }),
  );
  await page.route("**/api/documents/*/progress/excerpt", (route) =>
    route.fulfill({ json: { blocks: [{ id: "p1", text: excerpt }] } }),
  );
  await page.route("**/api/collections/resurface", (route) =>
    route.fulfill({ json: { enabled: true, interval_days: 3, item: null } }),
  );
  await page.goto("/#/");
  await expect(page.locator(".now-list")).toBeVisible();
  await expect(page.locator(".now-excerpt-surface")).toContainText("lantern light");
  await waitStudySettled(page);
  await expect(page).toHaveScreenshot("single-book-a1.png", SNAPSHOT_OPTS);
});

test("Golden 3: skewed multi-book library across A1–A4 (1440x900) (#214)", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const excerpt =
    "Gentle lantern light drifted across the stone courtyard while quiet voices discussed astronomy, ethics, and maritime history.";
  const readingBooks = [
    {
      id: 1,
      title: "The Principles of Maritime Cartography",
      author: "A. H. Sterling",
      reading_state: "reading",
      progress_percent: 42,
      chapters: [{ doc_id: 101 }],
    },
    {
      id: 2,
      title: "A Short History of Astronomy",
      author: "E. Mercer",
      reading_state: "reading",
      progress_percent: 28,
      chapters: [{ doc_id: 102 }],
    },
    {
      id: 3,
      title: "Letters from a Stoic",
      author: "Seneca",
      reading_state: "reading",
      progress_percent: 64,
      chapters: [{ doc_id: 103 }],
    },
    ...Array.from({ length: 10 }, (_, idx) => ({
      id: 10 + idx,
      title: `${idx % 2 === 0 ? "The " : ""}Chronicle of Study Volume ${idx + 1}`,
      author: `Scholar ${idx + 1}`,
      reading_state: "reading",
      progress_percent: 10 + idx * 7,
      chapters: [{ doc_id: 200 + idx }],
    })),
  ];
  const books = [
    ...readingBooks,
    {
      id: 30,
      title: "An Inquiry into Civic Virtue",
      author: "H. Vance",
      reading_state: "unread",
      chapters: [{ doc_id: 230 }],
    },
  ];

  await page.route("**/api/progress/reading-now*", (route) =>
    route.fulfill({
      json: {
        items: readingBooks.slice(0, 4).map((b, idx) => ({
          item_type: "book",
          book_id: b.id,
          doc_id: b.chapters[0].doc_id,
          title: b.title,
          author: b.author,
          chapter_count: 16,
          chapter_index: idx + 2,
          snippet: excerpt,
        })),
      },
    }),
  );
  await page.route("**/api/documents/*/progress/excerpt", (route) =>
    route.fulfill({ json: { blocks: [{ id: "p1", text: excerpt }] } }),
  );
  await page.route("**/api/collections/resurface", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        interval_days: 3,
        item: {
          id: 77,
          doc_id: 103,
          book_title: "Letters from a Stoic",
          title: "Letter XII",
          quote: "We suffer more often in imagination than in reality.",
        },
      },
    }),
  );
  await page.route("**/api/library/books", (route) => route.fulfill({ json: books }));
  await page.route("**/api/documents", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/bookmarks", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/notes", (route) =>
    route.fulfill({
      json: [
        {
          id: 601,
          doc_id: 101,
          book_id: 1,
          book_title: "The Principles of Maritime Cartography",
          title: "Chapter 3",
          quote: "Gentle lantern light drifted across the stone courtyard.",
          body: "航海图与古典天文观测的对照。",
          created_at: "2026-06-02T00:00:00Z",
        },
        {
          id: 602,
          doc_id: 103,
          book_id: 3,
          book_title: "Letters from a Stoic",
          title: "Letter XII",
          quote: "We suffer more often in imagination than in reality.",
          body: "克制想象带来的焦虑。",
          created_at: "2026-06-03T00:00:00Z",
        },
      ],
    }),
  );
  await page.route("**/api/collections?*", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("kind") === "word") {
      return route.fulfill({
        json: {
          items: [
            {
              id: 801,
              doc_id: 101,
              book_id: 1,
              book_title: "The Principles of Maritime Cartography",
              title: "Chapter 3",
              quote: "astrolabe",
              my_meaning: "星盘，古代航海测星仪",
              understood: true,
              created_at: "2026-06-02T00:00:00Z",
            },
            {
              id: 802,
              doc_id: 102,
              book_id: 2,
              book_title: "A Short History of Astronomy",
              title: "Chapter 1",
              quote: "ephemeris",
              my_meaning: "星历表，记载天体每日位置",
              understood: false,
              created_at: "2026-06-03T00:00:00Z",
            },
            {
              id: 803,
              doc_id: 103,
              book_id: 3,
              book_title: "Letters from a Stoic",
              title: "Letter XII",
              quote: "equanimity",
              my_meaning: "镇静与内心平和",
              understood: null,
              created_at: "2026-06-04T00:00:00Z",
            },
          ],
          total: 3,
        },
      });
    }
    return route.fulfill({
      json: {
        items: [
          {
            id: 501,
            doc_id: 101,
            book_id: 1,
            book_title: "The Principles of Maritime Cartography",
            title: "Chapter 3",
            quote: "Quiet voices discussed astronomy, ethics, and maritime history.",
            my_meaning: "",
            created_at: "2026-06-01T00:00:00Z",
          },
        ],
        total: 1,
      },
    });
  });

  await page.goto("/#/");
  await expect(page.locator(".now-resurface")).toBeVisible();
  await waitStudySettled(page);
  await expect(page).toHaveScreenshot("skewed-a1.png", SNAPSHOT_OPTS);

  await page.goto("/#/library");
  await expect(page.locator(".catalog-az button")).toHaveCount(27);
  await waitStudySettled(page);
  await expect(page).toHaveScreenshot("skewed-a2-catalog.png", SNAPSHOT_OPTS);

  await page.goto("/#/notes");
  await expect(page.locator("#notes-search")).toBeVisible();
  await waitStudySettled(page);
  await expect(page).toHaveScreenshot("skewed-a3-notes.png", SNAPSHOT_OPTS);

  await page.goto("/#/vocabulary");
  await expect(page.locator(".vocab-az button")).toHaveCount(26);
  await waitStudySettled(page);
  await expect(page).toHaveScreenshot("skewed-a4-vocabulary.png", SNAPSHOT_OPTS);
});

test("Golden 4: extreme long CJK/English & filename titles at 1440x900 and 960x720 (#214)", async ({
  page,
}) => {
  const excerpt =
    "Scholastic commentators weighed every distinction carefully across Latin manuscripts and vernacular translations.";
  const extremeItems = [
    {
      item_type: "book",
      book_id: 1,
      doc_id: 301,
      title:
        "A Comprehensive Treatise on Comparative Philology, Classical Rhetoric, and Renaissance Hermeneutics: An Annotated Edition",
      author: "Professor Bartholomew Worthington-Smythe",
      chapter_count: 24,
      chapter_index: 5,
      snippet: excerpt,
    },
    {
      item_type: "book",
      book_id: 2,
      doc_id: 302,
      title: "古代地中海航海术与古典哲学注疏全集（修订增补精装典藏本·上中下三卷合刊）",
      author: "林致远 校注",
      chapter_count: 18,
      chapter_index: 4,
      snippet: "Classical philosophy met maritime craft across the quiet inland sea.",
    },
    {
      item_type: "article",
      book_id: null,
      doc_id: 303,
      title: "arxiv-2409.08765_scholastic_natural_philosophy_and_optics_camera_ready_v2.pdf",
      author: "",
      snippet: "Optics and geometry shaped medieval natural inquiry.",
    },
    {
      item_type: "article",
      book_id: null,
      doc_id: 304,
      title: "2026_Annual_Compendium_of_Epigraphy_and_Manuscript_Studies.epub",
      author: "",
      snippet: "Inscriptions survive where paper perishes.",
    },
  ];

  await page.route("**/api/progress/reading-now*", (route) =>
    route.fulfill({ json: { items: extremeItems } }),
  );
  await page.route("**/api/documents/*/progress/excerpt", (route) =>
    route.fulfill({ json: { blocks: [{ id: "p1", text: excerpt }] } }),
  );
  await page.route("**/api/collections/resurface", (route) =>
    route.fulfill({ json: { enabled: true, interval_days: 3, item: null } }),
  );
  await page.route("**/api/library/books", (route) =>
    route.fulfill({
      json: extremeItems.slice(0, 2).map((item, idx) => ({
        id: item.book_id,
        title: item.title,
        author: item.author,
        reading_state: "reading",
        progress_percent: 25 + idx * 30,
        chapters: [{ doc_id: item.doc_id }],
      })),
    }),
  );
  await page.route("**/api/documents", (route) =>
    route.fulfill({
      json: extremeItems.slice(2).map((item) => ({
        id: item.doc_id,
        title: item.title,
        author: item.author,
        reading_state: "unread",
      })),
    }),
  );

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/#/");
  await expect(page.locator(".now-list .mini-cover")).toHaveCount(4);
  await waitStudySettled(page);
  await expect(page).toHaveScreenshot("extreme-titles-a1.png", SNAPSHOT_OPTS);

  await page.goto("/#/library");
  await expect(page.locator(".catalog-az button")).toHaveCount(27);
  await waitStudySettled(page);
  await expect(page).toHaveScreenshot("extreme-titles-a2-1440.png", SNAPSHOT_OPTS);

  await page.setViewportSize({ width: 960, height: 720 });
  await page.reload();
  await expect(page.locator(".catalog-az button")).toHaveCount(27);
  await waitStudySettled(page);
  await expect(page).toHaveScreenshot("extreme-titles-a2-960.png", SNAPSHOT_OPTS);
});
