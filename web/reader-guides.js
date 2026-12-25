import { $, $$, e, api, local, toast } from "./core.js";
import { canLiftGloss } from "./gloss-dust.js";

const LEGACY_LOCAL_KEY = "onboarding-done-v1";

/**
 * 4 independent, zero-scrim, state-triggered in-reader contextual hints (#1..#4).
 * Visible UI is self-explanatory and never taught; only invisible touch gestures are surfaced.
 */
export const READER_GUIDES = [
  {
    id: 1,
    key: "reader.turn",
    title: "翻页",
    body: "轻点右侧，或向左滑动翻到下一页",
    demo: "turn",
  },
  {
    id: 2,
    key: "reader.menu",
    title: "菜单与字号",
    body: "轻点页面中间，调整目录、字号和纸色",
    demo: "menu",
  },
  {
    id: 3,
    key: "reader.gloss_lift",
    title: "推掉认识的注释",
    body: "认识这个词？向上轻推，之后遇到它就不再自动注释",
    demo: "gloss",
  },
  {
    id: 4,
    key: "reader.long_press",
    title: "长按选字",
    body: "长按一个词就能选中，拖动可多选；点「查词」看释义",
    demo: "long-press",
  },
];

let legacyMigrated = false;
const sessionSeen = new Set();

function seenSetFromProfile(profile) {
  const s = new Set(sessionSeen);
  if (Array.isArray(profile?.guides_seen)) {
    for (const key of profile.guides_seen) {
      if (key) s.add(String(key));
    }
  }
  return s;
}

export function resetSessionGuidesSeen() {
  sessionSeen.clear();
}

export function isAllGuidesSkipped(profile) {
  return Boolean(profile?.guides_v2_completed);
}

/**
 * Legacy v1 modal onboarding used `onboarding-done-v1` / `onboarding_completed`.
 * Version 2 contextual touch guides (`#1..#4`) track completion independently via
 * `guides_v2_completed` in SQLite so users upgrading from v1 still get to experience
 * the new in-reader gesture guides once (and skipping/finishing or toggling OFF in
 * Settings persists permanently across all future upgrades).
 */
export async function migrateLegacyOnboarding(_ctx) {
  // Intentionally a no-op: do not let legacy v1 modal completion silence v2 touch guides.
}

async function markGuideSeen(ctx, key) {
  if (!key) return;
  sessionSeen.add(key);
  let allSeenNow = false;
  if (ctx?.profile) {
    const set = new Set(ctx.profile.guides_seen || []);
    if (!set.has(key)) {
      set.add(key);
      ctx.profile.guides_seen = [...set];
    }
    allSeenNow = READER_GUIDES.every((g) => set.has(g.key));
    if (allSeenNow) ctx.profile.guides_v2_completed = true;
  }
  try {
    const body = allSeenNow
      ? { guide_seen: key, guides_v2_completed: true, onboarding_completed: true }
      : { guide_seen: key };
    const saved = await api("/profile", {
      method: "PATCH",
      body,
    });
    if (ctx && saved) ctx.profile = saved;
  } catch (err) {
    console.warn("Failed to persist guide_seen", key, err);
  }
}

async function skipAllGuides(ctx) {
  if (ctx?.profile) {
    ctx.profile.guides_v2_completed = true;
    ctx.profile.onboarding_completed = true;
  }
  if (typeof window.easySinkHost?.setOnboardingDone === "function") {
    window.easySinkHost.setOnboardingDone(true);
  }
  try {
    const saved = await api("/profile", {
      method: "PATCH",
      body: { guides_v2_completed: true, onboarding_completed: true },
    });
    if (ctx && saved) ctx.profile = saved;
  } catch (err) {
    console.warn("Failed to persist skipAllGuides", err);
    toast("跳过状态暂未写入本地库，稍后将重试", { error: true });
  }
}

function isTouchPhoneEnvironment() {
  const narrow = window.matchMedia?.("(max-width: 959px)")?.matches ?? false;
  const coarse = Boolean(window.easySinkHost) || Boolean(window.matchMedia?.("(pointer: coarse)")?.matches);
  return narrow && coarse;
}

function findLiftableGlossElement(article, reader) {
  if (!article || !reader?.annotations?.length) return null;
  const vh = window.innerHeight || 852;
  for (const el of $$(".page-leaf [data-annotation]", article)) {
    const idx = Number(el.dataset.annotation);
    if (!canLiftGloss(article, reader, idx)) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 4 && r.height > 4 && r.top > 72 && r.bottom < vh - 96) {
      return { el, idx, rect: r };
    }
  }
  return null;
}

function hasPlainWordOnPage(article) {
  if (!article) return false;
  for (const el of $$(".page-leaf [data-word]:not([data-annotation])", article)) {
    const r = el.getBoundingClientRect();
    if (r.width > 6 && r.height > 6) return true;
  }
  return false;
}

/**
 * Install non-blocking, zero-scrim contextual touch gesture hints inside an active Reader.
 * Independent triggers ensure #4 never deadlocks on #3; #1 uses a pure CSS corner hint
 * (never calling beginTurn()).
 */
export function installReaderGuides(reader) {
  const ctx = reader?.ctx;
  const scope = reader?.scope;
  if (!reader || !ctx || !scope || scope.signal.aborted) return null;
  if (window.__wrDisableAutoOnboarding) return null;
  const replayKey = window.__wrReplayGuideKey || "";
  if (replayKey) delete window.__wrReplayGuideKey;
  if (!replayKey && !isTouchPhoneEnvironment()) return null;

  void migrateLegacyOnboarding(ctx);

  let activeKey = "";
  let coachEl = null;
  let turnCount = 0;
  let lastPageIndex = reader.pages?.index ?? 0;
  let initialTimer = 0;
  const shownPagesByKey = new Map();
  let replayActive = replayKey;

  const isSeen = (key) => {
    if (replayActive === key) return false;
    if (isAllGuidesSkipped(ctx.profile)) return true;
    return seenSetFromProfile(ctx.profile).has(key);
  };

  let toastRetryTimer = 0;
  const clearCoach = () => {
    clearTimeout(initialTimer);
    initialTimer = 0;
    clearTimeout(toastRetryTimer);
    toastRetryTimer = 0;
    activeKey = "";
    if (coachEl) {
      coachEl.remove();
      coachEl = null;
    }
    $$("#article .gloss-guide-pulse").forEach((el) => el.classList.remove("gloss-guide-pulse"));
  };

  const completeGuide = (key, { persist = true } = {}) => {
    if (replayActive === key) replayActive = "";
    if (activeKey === key) clearCoach();
    if (persist) void markGuideSeen(ctx, key);
  };

  const canShowNow = () => {
    if (scope.signal.aborted) return false;
    if (reader.popElement || reader.selection || reader.focus?.isOpen?.()) return false;
    if (reader.pages?.animating || reader.pages?.displayPending) return false;
    if (document.querySelector("dialog[open], #toast:not([hidden])")) return false;
    const root = $(".reader");
    if (root?.dataset.chrome === "open") return false;
    return true;
  };

  const showCoach = (guide, { anchorRect = null, cornerPeel = false } = {}) => {
    clearCoach();
    activeKey = guide.key;
    const isReplay = replayActive === guide.key;

    const host = document.createElement("div");
    host.id = "easysink-coach";
    host.className = "rc-layer";
    host.dataset.guideKey = guide.key;
    host.dataset.guideId = String(guide.id);
    host.setAttribute("role", "status");
    host.setAttribute("aria-live", "polite");

    const peelHtml =
      cornerPeel && !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
        ? '<div class="rc-corner-peel" aria-hidden="true"></div>'
        : "";
    const arrowHtml =
      guide.key === "reader.gloss_lift"
        ? '<span class="rc-lift-cue" aria-hidden="true">↑</span>'
        : "";

    host.innerHTML = `
      ${peelHtml}
      <div class="rc-bubble${anchorRect ? " is-anchored" : ""}">
        <div class="rc-head">
          <span class="rc-badge">#${guide.id} ${e(guide.title)}</span>
          ${arrowHtml}
        </div>
        <p class="rc-body">${e(guide.body)}</p>
        <div class="rc-actions">
          <button type="button" class="rc-btn-ok" data-coach-dismiss>知道了</button>
          ${!isReplay ? '<button type="button" class="rc-btn-skip" data-coach-skip-all>跳过全部</button>' : ""}
        </div>
      </div>`;

    const bubble = $(".rc-bubble", host);
    if (anchorRect && bubble) {
      const vh = window.innerHeight || 852;
      const placeAbove = anchorRect.top > vh * 0.42;
      if (placeAbove) {
        bubble.style.bottom = `${Math.max(84, Math.round(vh - anchorRect.top + 14))}px`;
        bubble.style.top = "auto";
      } else {
        bubble.style.top = `${Math.min(vh - 180, Math.round(anchorRect.bottom + 14))}px`;
        bubble.style.bottom = "auto";
      }
    }

    $("[data-coach-dismiss]", host)?.addEventListener("click", () => {
      completeGuide(guide.key, { persist: !isReplay });
    });
    $("[data-coach-skip-all]", host)?.addEventListener("click", () => {
      clearCoach();
      void skipAllGuides(ctx);
    });

    document.body.append(host);
    coachEl = host;
  };

  const bumpPageCap = (key) => {
    const pageIdx = reader.pages?.index ?? 0;
    const pagesSeen = shownPagesByKey.get(key) || new Set();
    if (!pagesSeen.has(pageIdx) && pagesSeen.size >= 3) {
      completeGuide(key, { persist: replayActive !== key });
      return false;
    }
    pagesSeen.add(pageIdx);
    shownPagesByKey.set(key, pagesSeen);
    return true;
  };

  const evaluate = () => {
    if (!canShowNow()) {
      if (!scope.signal.aborted && document.querySelector("#toast:not([hidden])")) {
        clearTimeout(toastRetryTimer);
        toastRetryTimer = setTimeout(() => {
          toastRetryTimer = 0;
          if (!scope.signal.aborted) evaluate();
        }, 700);
      }
      return;
    }
    if (!replayActive && isAllGuidesSkipped(ctx.profile)) return;
    const article = $("#article");
    const pageCount = reader.pages?.pages?.length || 1;
    const pageIndex = reader.pages?.index ?? 0;

    // Explicit single-item replay from 我的 -> 操作手势
    if (replayActive) {
      const g = READER_GUIDES.find((x) => x.key === replayActive);
      if (!g) {
        replayActive = "";
        return;
      }
      if (g.key === "reader.gloss_lift") {
        const hit = findLiftableGlossElement(article, reader);
        if (hit) {
          hit.el.classList.add("gloss-guide-pulse");
          showCoach(g, { anchorRect: hit.rect });
        } else {
          showCoach(g);
        }
      } else if (g.key === "reader.turn") {
        showCoach(g, { cornerPeel: pageIndex + 1 < pageCount });
      } else {
        showCoach(g);
      }
      return;
    }

    // #1: First stable reading page (800ms idle, 0 turns yet)
    if (!isSeen("reader.turn") && turnCount === 0) {
      if (activeKey === "reader.turn") return;
      clearTimeout(initialTimer);
      initialTimer = setTimeout(() => {
        if (!canShowNow() || isSeen("reader.turn") || turnCount > 0) return;
        if (!bumpPageCap("reader.turn")) return;
        showCoach(READER_GUIDES[0], { cornerPeel: (reader.pages?.index ?? 0) + 1 < (reader.pages?.pages?.length || 1) });
      }, 800);
      return;
    }

    // #3: Gloss lift (independent: >= 1 turn AND a real liftable gloss on this page — skips title pages automatically)
    if (!isSeen("reader.gloss_lift") && turnCount >= 1) {
      const hit = findLiftableGlossElement(article, reader);
      if (hit) {
        if (!bumpPageCap("reader.gloss_lift")) return;
        hit.el.classList.add("gloss-guide-pulse");
        showCoach(READER_GUIDES[2], { anchorRect: hit.rect });
        return;
      }
    }

    // #2: Menu (independent: >= 2 turns and user has never opened toolbar)
    if (!isSeen("reader.menu") && turnCount >= 2) {
      if (!bumpPageCap("reader.menu")) return;
      showCoach(READER_GUIDES[1]);
      return;
    }

    // #4: Long-press word lookup (independent of #3 — never deadlocks on unannotated books!)
    if (!isSeen("reader.long_press") && turnCount >= 2 && hasPlainWordOnPage(article)) {
      if (!bumpPageCap("reader.long_press")) return;
      showCoach(READER_GUIDES[3]);
    }
  };

  // Real page turn detection (only counts actual page index change, not spring-back or restore)
  reader.on("position", () => {
    const nextIdx = reader.pages?.index ?? 0;
    if (nextIdx !== lastPageIndex) {
      lastPageIndex = nextIdx;
      turnCount += 1;
      if (!isSeen("reader.turn")) completeGuide("reader.turn", { persist: true });
      else if (activeKey) clearCoach();
      setTimeout(() => {
        if (!scope.signal.aborted) evaluate();
      }, 180);
    }
  });

  reader.on("before-page", () => {
    if (activeKey) clearCoach();
  });

  reader.on("annotation-dismissed", () => {
    if (!isSeen("reader.gloss_lift")) {
      completeGuide("reader.gloss_lift", { persist: true });
    }
  });

  reader.on("word-long-press", () => {
    if (!isSeen("reader.long_press")) {
      completeGuide("reader.long_press", { persist: true });
    }
  });

  // Detect HUD toolbar opening via #show-tools click or attribute change
  const root = $(".reader");
  if (root) {
    const chromeObs = new MutationObserver(() => {
      if (root.dataset.chrome === "open") {
        if (!isSeen("reader.menu")) completeGuide("reader.menu", { persist: true });
        else if (activeKey) clearCoach();
      }
    });
    chromeObs.observe(root, { attributes: true, attributeFilter: ["data-chrome"] });
    scope.cleanup(() => chromeObs.disconnect());
  }

  // Trigger initial evaluation once reader has painted
  const bootTimer = setTimeout(() => {
    if (!scope.signal.aborted) evaluate();
  }, 150);
  scope.cleanup(() => {
    clearTimeout(bootTimer);
    clearCoach();
  });

  return { clear: clearCoach };
}

function renderGestureGlyph(demo) {
  switch (demo) {
    case "turn":
      return '<span class="rg-glyph" aria-hidden="true">⇄</span>';
    case "menu":
      return '<span class="rg-glyph" aria-hidden="true">◎</span>';
    case "gloss":
      return '<span class="rg-glyph is-accent" aria-hidden="true">↑</span>';
    default:
      return '<span class="rg-glyph" aria-hidden="true">◉</span>';
  }
}

/**
 * Static, clean 4-row Gesture Overview dialog summoned from 「我的 → 操作手势」.
 * Each row carries its explicit number (#1..#4) and a 「去试试」 button that opens
 * the most recent book with ONLY that single hint active (without resetting guides_seen).
 */
export function openGesturesOverview(ctx) {
  const existing = document.getElementById("easysink-gestures-sheet");
  if (existing) existing.remove();

  const overlay = document.createElement("div");
  overlay.className = "rg-backdrop";
  overlay.id = "easysink-gestures-sheet";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "阅读操作手势");

  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (ev) => {
    if (ev.key === "Escape") close();
  };
  document.addEventListener("keydown", onKey);

  overlay.innerHTML = `
    <div class="rg-sheet">
      <div class="rg-sheet-head">
        <h2>阅读操作手势</h2>
        <button type="button" class="rg-close-btn" data-rg-close aria-label="关闭">关闭</button>
      </div>
      <div class="rg-list">
        ${READER_GUIDES.map(
          (g) => `
          <div class="rg-row" data-guide-row="${g.key}">
            ${renderGestureGlyph(g.demo)}
            <div class="rg-row-text">
              <strong><span class="rg-num">#${g.id}</span> ${e(g.title)}</strong>
              <p>${e(g.body)}</p>
            </div>
            <button type="button" class="rg-try-btn" data-rg-try="${e(g.key)}">去试试</button>
          </div>`,
        ).join("")}
      </div>
    </div>`;

  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) close();
  });
  $("[data-rg-close]", overlay)?.addEventListener("click", close);

  $$("[data-rg-try]", overlay).forEach((btn) => {
    btn.addEventListener("click", async () => {
      const key = btn.dataset.rgTry;
      btn.disabled = true;
      try {
        const res = await api("/documents");
        const docs = (res || []).filter((d) => d.reading_space !== "children" && !d.archived);
        if (!docs.length) {
          toast("书架还没有书，先放进一本书再来体验吧");
          btn.disabled = false;
          return;
        }
        window.__wrReplayGuideKey = key;
        close();
        ctx.navigate(`#/read/${docs[0].id}`);
      } catch (err) {
        toast(err.message, { error: true });
        btn.disabled = false;
      }
    });
  });

  document.body.append(overlay);
  return { close };
}
