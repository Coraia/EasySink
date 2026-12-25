import { test, expect } from "@playwright/test";
import { enableAll, pageIndex } from "./reader-helpers.js";

const TEXT = Array.from(
  { length: 60 },
  (_, i) =>
    `Part ${i + 1}. Serendipity, perspicacity, mellifluous, ebullient, and ubiquitous scholars walked past the quiet archipelago under warm lanterns while the river kept moving.`,
).join("\n\n");

let context, page, cdp, errors, profile;

test.beforeEach(async ({ browser, request }) => {
  await enableAll(request);
  const { repeat, density, guides_v2_completed } = await (await request.get("/api/profile")).json();
  profile = { repeat, density, guides_v2_completed };
  // Every page needs glossed words to start a swipe on, without a guide card covering them.
  await expect(
    await request.patch("/api/profile", { data: { repeat: true, density: 8, guides_v2_completed: true } }),
  ).toBeOK();
  const doc = await (
    await request.post("/api/documents", { data: { title: "Touch page turn", text: TEXT } })
  ).json();
  context = await browser.newContext({
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  page = await context.newPage();
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`/#/read/${doc.id}`);
  await expect(page.locator(".reader")).toHaveAttribute("data-ready", "true");
  await expect(page.locator(".reader")).toHaveAttribute("data-pagination-ready", "true");
  cdp = await context.newCDPSession(page);
  // Leave the first page so that both directions have somewhere to go.
  for (const wanted of [1, 2, 3]) {
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => pageIndex(page)).toBe(wanted);
    await settled();
  }
});

test.afterEach(async ({ request }) => {
  await context.close();
  await expect(await request.patch("/api/profile", { data: profile })).toBeOK();
  expect(errors).toEqual([]);
});

async function settled() {
  await expect(page.locator(".reader")).not.toHaveAttribute("data-page-turning", "true");
}

function startPoint(onGloss) {
  return page.evaluate((onGloss) => {
    const glosses = [...document.querySelectorAll("#article [data-annotation]")].map((node) => ({
      index: node.dataset.annotation,
      box: node.getBoundingClientRect(),
    }));
    if (onGloss) {
      const hit = glosses.find(({ box }) => {
        const middle = box.left + box.width / 2;
        return box.top > 220 && box.bottom < 600 && middle > 90 && middle < 300;
      });
      return hit && { x: hit.box.left + hit.box.width / 2, y: hit.box.top + 8, index: hit.index };
    }
    for (const word of document.querySelectorAll("#article [data-word]")) {
      const box = word.getBoundingClientRect();
      const x = box.left + box.width / 2, y = box.top + box.height / 2;
      if (y < 260 || y > 580 || x < 150 || x > 250) continue;
      if (glosses.some(({ box: g }) => x > g.left - 12 && x < g.right + 12 && y > g.top - 12 && y < g.bottom + 12)) continue;
      return { x, y };
    }
    return null;
  }, onGloss);
}

const touch = (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
const line = (dx, dy = 0, steps = 8) =>
  Array.from({ length: steps }, (_, i) => [(dx * (i + 1)) / steps, (dy * (i + 1)) / steps]);

// Real browser touch input; the lift always happens at the last moved point.
async function swipe(path, { gloss = false, stepMs = 30, end = "touchEnd" } = {}) {
  const point = await startPoint(gloss);
  expect(point, "a suitable starting point is on the page").toBeTruthy();
  await touch("touchStart", [{ x: point.x, y: point.y, id: 1 }]);
  for (const [dx, dy] of path) {
    await touch("touchMove", [{ x: point.x + dx, y: point.y + dy, id: 1 }]);
    await page.waitForTimeout(stepMs);
  }
  await touch(end, []);
  return point;
}

// Only a synthetic event can report travel that first appears on the lift.
async function liftAt(dx, { moves = [] } = {}) {
  const point = await startPoint(false);
  expect(point).toBeTruthy();
  await page.evaluate(({ point, dx, moves }) => {
    const target = document.elementFromPoint(point.x, point.y);
    const send = (type, x) => {
      const contact = new Touch({ identifier: 7, target, clientX: point.x + x, clientY: point.y });
      const active = type === "touchend" ? [] : [contact];
      target.dispatchEvent(new TouchEvent(type, {
        bubbles: true, cancelable: true, touches: active, targetTouches: active, changedTouches: [contact],
      }));
    };
    send("touchstart", 0);
    for (const x of moves) send("touchmove", x);
    send("touchend", dx);
  }, { point, dx, moves });
}

async function expectTurn(name, delta, gesture) {
  await test.step(name, async () => {
    const before = await pageIndex(page);
    const result = await gesture();
    if (delta) await expect.poll(() => pageIndex(page), { message: name }).toBe(before + delta);
    await settled();
    await page.waitForTimeout(60);
    expect(await pageIndex(page), name).toBe(before + delta);
    return result;
  });
}

test("short swipes turn in both directions and survive fingertip roll-off", async () => {
  test.setTimeout(60000);
  for (const px of [35, 40, 45]) {
    await expectTurn(`${px}px forward`, 1, () => swipe(line(-px)));
    await expectTurn(`${px}px backward`, -1, () => swipe(line(px)));
  }
  for (const back of [5, 8]) {
    await expectTurn(`40px, back ${back}px`, 1, () => swipe([...line(-40), [-40 + back, 0]]));
    await expectTurn(`-40px, back ${back}px`, -1, () => swipe([...line(40), [40 - back, 0]]));
  }
  await expectTurn("40px, back 16px", 0, () => swipe([...line(-40), [-24, 0]]));
  await expectTurn("160px, back 5px", 1, () => swipe([...line(-160), [-155, 0]]));
  await expectTurn("160px, back 40px", 0, () => swipe([...line(-160), [-120, 0]]));
});

test("travel that first appears on lift counts, jitter does not", async () => {
  await expectTurn("lift at 32px", 1, () => liftAt(-32));
  await expectTurn("lift at -32px", -1, () => liftAt(32));
  await expectTurn("8px move, lift at 45px", 1, () => liftAt(-45, { moves: [-8] }));
  await expectTurn("lift at 16px", 0, () => liftAt(-16));
  await expectTurn("12px jitter", 0, () => swipe([[-12, 2]]));
  await expectTurn("slow 24px", 0, () => swipe(line(-24)));
  await expect(page.locator(".reader")).toHaveAttribute("data-chrome", "closed");
});

test("thumb arcs turn the page on prose and on glossed words", async () => {
  test.setTimeout(60000);
  let direction = 1;
  for (const degrees of [30, 42, 55]) {
    for (const vertical of [1, -1]) {
      const dy = vertical * 60 * Math.tan((degrees * Math.PI) / 180);
      const label = `${degrees}° ${vertical > 0 ? "down" : "up"}`;
      await expectTurn(`prose ${label}`, direction, () => swipe(line(-60 * direction, dy)));
      direction = -direction;
      if (vertical < 0 && degrees === 55) continue;
      await expectTurn(`gloss ${label}`, direction, () => swipe(line(-60 * direction, dy), { gloss: true }));
      direction = -direction;
    }
  }
});

test("a steep upward swipe still lifts a gloss, and pulling back keeps it", async () => {
  const before = await pageIndex(page);
  const kept = await swipe([...line(0, -44), ...[-34, -24, -14].map((y) => [0, y])], { gloss: true });
  await page.waitForTimeout(400);
  const gloss = page.locator(`#article [data-annotation="${kept.index}"] .gloss`).first();
  await expect(gloss).toBeVisible();
  expect(await pageIndex(page)).toBe(before);

  const response = page.waitForResponse((r) => r.request().method() !== "GET" && r.url().includes("/api/"));
  await swipe(line(-40, -40 * Math.tan((55 * Math.PI) / 180)), { gloss: true });
  expect((await response).ok()).toBe(true);
  await expect(gloss).toBeHidden();
  expect(await pageIndex(page)).toBe(before);
});

test("rapid consecutive swipes each turn one page", async () => {
  await expectTurn("three swipes without waiting", 3, async () => {
    for (let i = 0; i < 3; i++) await swipe(line(-60, 0, 3), { stepMs: 12 });
  });
});

test("a swipe queued behind a busy main thread still turns", async () => {
  await expectTurn("blocked main thread", 1, async () => {
    const { x, y } = await startPoint(false);
    const busy = page.evaluate(() => {
      const until = performance.now() + 300;
      while (performance.now() < until);
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const queued = [touch("touchStart", [{ x, y, id: 1 }])];
    for (const [dx] of line(-40, 0, 4)) {
      await new Promise((resolve) => setTimeout(resolve, 16));
      queued.push(touch("touchMove", [{ x: x + dx, y, id: 1 }]));
    }
    queued.push(touch("touchEnd", []));
    await Promise.all([busy, ...queued]);
  });
});

test("system cancel and a second finger never turn the page", async () => {
  await expectTurn("touchcancel after 120px", 0, () => swipe(line(-120), { end: "touchCancel" }));
  await expectTurn("second finger after 60px", 0, async () => {
    const { x, y } = await startPoint(false);
    await touch("touchStart", [{ x, y, id: 1 }]);
    for (const [dx] of line(-60)) await touch("touchMove", [{ x: x + dx, y, id: 1 }]);
    const both = [{ x: x - 60, y, id: 1 }, { x: x + 40, y: y + 80, id: 2 }];
    await touch("touchStart", both);
    await touch("touchMove", both.map((p) => ({ ...p, x: p.x - 20 })));
    await touch("touchEnd", []);
  });
  await expectTurn("next swipe works again", 1, () => swipe(line(-40)));
});
