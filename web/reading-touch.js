import { $, haptic } from "./core.js";
import { logDiag } from "./diag-log.js";
import {
  movement,
  completes,
  clampCurlDy,
  trackTouchTurn,
  touchTurnCommits,
  touchTurnVelocity,
} from "./reading-gesture-policy.js";
import { canLiftGloss, createGlossLiftSession } from "./gloss-dust.js";
import { SELECTION_UI } from "./reading-interactions.js";
import { pressedWordAt } from "./selection-range.js";

const INTERACTIVE_SELECTOR = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "[data-pdf-note-link]",
  "[data-pdf-inline]",
  ".annotation-pop",
  "#tool-panel",
  "#reader-chrome",
  "#reading-selection",
  ".selection-handles",
  ".selection-handle",
  ".paragraph-actions",
  "#toast",
  ".reading-banner",
].join(",");

const ANNOTATED_SELECTOR = "[data-annotation],[data-stale-dismissed],.gloss,.bible-reference-fallback";
const WORD_SELECTOR = "[data-word],[data-annotation],[data-stale-dismissed],.gloss,.bible-reference-fallback";
const TAP_SLOP_PX = 10;
const TAP_MAX_MS = 280;
const LONG_PRESS_MS = 320;
// A slow start on a gloss may still become a lift, so its long press waits longer.
const LONG_PRESS_GLOSS_MS = 500;
const CURL_LOCK_DIST_PX = 12;
const SPREAD_CURL_LOCK_DIST_PX = 16;
const CURL_LOCK_MIN_DX_PX = 10;
const CURL_MIN_DX_DY_RATIO = 0.45; // Plain prose: allows 0° horizontal through ~65° diagonal curls
// Decoupled gesture cones when touch starts on/near an annotated word:
// upward thumb arcs up to ±41° enter gloss lift cleanly. On a single page everything outside
// that cone may curl; a spread still requires ±40° off horizontal.
const GLOSS_HIT_PAD_PX = 8;
const GLOSS_LIFT_START_PX = 10;
const GLOSS_LIFT_MIN_DY_DX_RATIO = 1.15;
const GLOSS_CURL_LOCK_MIN_DX_PX = 16;
const SPREAD_GLOSS_CURL_MIN_DX_DY_RATIO = 1.2;
const VERTICAL_ABORT_PX = 28;
const VERTICAL_ABORT_RATIO = 2.2;
const GLOSS_LIFT_TRAVEL_PX = 38;
const GLOSS_LIFT_COMMIT_PROGRESS = 0.42;
const GLOSS_COMMIT_MIN_UP_PX = 26;
const GLOSS_FLICK_MIN_UP_PX = 22;
const GLOSS_FLICK_END_VELOCITY = 0.32; // px/ms upward in final burst (supports slow-then-fast flick!)
const GLOSS_FLICK_PEAK_VELOCITY = 0.42; // px/ms peak upward velocity right before liftoff
const GLOSS_PULL_BACK_CANCEL_PX = 14; // filters capacitive liftoff roll-off while keeping pull-down cancel
const FLICK_UP_MAX_MS = 320;
const FLICK_UP_BOTTOM_GUARD_PX = 32;
const TOUCH_DY_DAMPING = 0.65;
// A thumb arc of a few pixels must not lift a page corner, especially while pulling back.
const CURL_DY_DEADZONE_PX = 18;

function findNearbyAnnotationElement(clientX, clientY) {
  const article = $("#article");
  if (!article) return null;
  let best = null;
  let bestDist = Infinity;
  for (const el of article.querySelectorAll("[data-annotation]")) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (
      clientX < r.left - GLOSS_HIT_PAD_PX ||
      clientX > r.right + GLOSS_HIT_PAD_PX ||
      clientY < r.top - GLOSS_HIT_PAD_PX ||
      clientY > r.bottom + GLOSS_HIT_PAD_PX
    ) {
      continue;
    }
    const cx = Math.max(r.left, Math.min(r.right, clientX));
    const cy = Math.max(r.top, Math.min(r.bottom, clientY));
    const dist = Math.hypot(clientX - cx, clientY - cy);
    if (dist < bestDist) {
      bestDist = dist;
      best = el;
    }
  }
  return best;
}

function canScrollHorizontally(target, deltaX) {
  for (let el = target instanceof Element ? target : target?.parentElement; el; el = el.parentElement) {
    if (el === document.body || el === document.documentElement) return false;
    const style = getComputedStyle(el);
    if (!["auto", "scroll", "overlay"].includes(style.overflowX)) continue;
    if (el.scrollWidth <= el.clientWidth + 1) continue;
    if (deltaX < 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
    if (deltaX > 0 && el.scrollLeft > 0) return true;
  }
  return false;
}

function findTouch(touches, id) {
  if (!touches) return null;
  for (let idx = 0; idx < touches.length; idx++) {
    if (touches[idx].identifier === id) return touches[idx];
  }
  return null;
}

function hasSelection(reader) {
  if (reader.selection) return true;
  const sel = window.getSelection?.();
  return Boolean(sel && !sel.isCollapsed && String(sel).trim().length > 0);
}

function edgeDistance(g) {
  return Math.round(Math.min(g.startX, window.innerWidth - g.startX));
}

export function installReadingTouch(pages) {
  const reader = pages?.r;
  const stage = $("#reading-stage");
  if (!reader || !stage || reader.scope?.signal.aborted) return null;
  const signal = reader.scope.signal;
  let gesture = null;

  const clearLongPress = (g) => {
    if (g?.longPressTimer) {
      clearTimeout(g.longPressTimer);
      g.longPressTimer = 0;
    }
  };

  const clearGestureListeners = (g) => {
    if (g?.ctrl) {
      g.ctrl.abort();
      g.ctrl = null;
    }
  };

  const activeReader = () => {
    if (reader.scope?.signal.aborted || !reader.pages) return null;
    if (document.querySelector("dialog[open]")) return null;
    if (reader.focus?.isOpen?.()) return null;
    return reader;
  };

  // Event timestamps keep a flick's true speed when the main thread delivers moves late.
  const trackTurnPoint = (g, clientX, at) => {
    g.turn = trackTouchTurn(g.turn, (g.startX - clientX) * g.direction, at);
  };

  const applyHorizontalPoint = (g, clientX, clientY, now, at) => {
    if (g.singlePageTouch) trackTurnPoint(g, clientX, at);
    else movement(g, g.direction > 0 ? g.lastX - clientX : clientX - g.lastX, now);
    g.prevY = g.lastY;
    g.lastX = clientX;
    g.lastY = clientY;
    const effectiveDx = g.direction > 0 ? g.lockX - clientX : clientX - g.lockX;
    const progress = Math.max(0, Math.min(0.98, effectiveDx / g.travel));
    g.progress = progress;
    const rawDy = clientY - g.lockY;
    const absDy = Math.abs(rawDy);
    const effectiveDy = Boolean(g.turn?.reversing) || absDy <= CURL_DY_DEADZONE_PX
      ? 0
      : Math.sign(rawDy) * (absDy - CURL_DY_DEADZONE_PX);
    const dyNorm = effectiveDy === 0 ? 0 : clampCurlDy(
      effectiveDy * TOUCH_DY_DAMPING,
      g.session.width,
      g.session.height,
    );
    g.session.update(progress, dyNorm, now);
  };

  const applyGlossPoint = (g, clientX, clientY, now) => {
    const dx = clientX - g.startX;
    const dy = clientY - g.startY;
    g.prevY = g.lastY;
    g.lastX = clientX;
    g.lastY = clientY;
    g.lastAt = now;
    if (clientY < g.glossMinY) {
      g.glossMinY = clientY;
      // Only clear a prior pull-back cancel if the finger intentionally climbs past its old peak.
      g.glossCancelledByPullBack = false;
    } else if (clientY - g.glossMinY > GLOSS_PULL_BACK_CANCEL_PX) {
      g.glossCancelledByPullBack = true;
    }
    g.glossSamples.push({ y: clientY, t: now });
    const cutoff = now - 130;
    while (g.glossSamples.length > 2 && g.glossSamples[0].t < cutoff) {
      g.glossSamples.shift();
    }
    // Track instantaneous upward velocity over the trailing short burst (last step
    // and <=55ms window) without diluting across a preceding stationary pause.
    const n = g.glossSamples.length;
    if (n >= 2) {
      const prev = g.glossSamples[n - 2];
      const stepDt = now - prev.t;
      let upVy = stepDt >= 4 && stepDt <= 70 ? (prev.y - clientY) / Math.max(8, stepDt) : 0;
      for (let i = n - 2; i >= 0; i--) {
        const dt = now - g.glossSamples[i].t;
        if (dt > 60) break;
        if (dt >= 14) {
          upVy = Math.max(upVy, (g.glossSamples[i].y - clientY) / dt);
        }
      }
      if (upVy > 0 && (now - g.glossPeakUpAt > 90 || upVy >= g.glossPeakUpVy)) {
        g.glossPeakUpVy = upVy;
        g.glossPeakUpAt = now;
      }
    }
    const p = Math.max(0, Math.min(1, (-dy - GLOSS_LIFT_START_PX) / GLOSS_LIFT_TRAVEL_PX));
    g.glossProgress = p;
    g.glossLift?.update(p, dx);
  };

  const qualifiesForCurl = (g, dx, dy) => {
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    const dist = Math.hypot(dx, dy);
    const onGloss = g.annotationIndex !== null;
    if (!g.singlePageTouch) {
      return (
        dist >= SPREAD_CURL_LOCK_DIST_PX &&
        absDx >= (onGloss ? GLOSS_CURL_LOCK_MIN_DX_PX : CURL_LOCK_MIN_DX_PX) &&
        absDx >= absDy * (onGloss ? SPREAD_GLOSS_CURL_MIN_DX_DY_RATIO : CURL_MIN_DX_DY_RATIO)
      );
    }
    if (onGloss && dy < 0) {
      return absDx >= GLOSS_CURL_LOCK_MIN_DX_PX && absDy <= absDx * GLOSS_LIFT_MIN_DY_DX_RATIO;
    }
    return (
      dist >= CURL_LOCK_DIST_PX &&
      absDx >= CURL_LOCK_MIN_DX_PX &&
      absDx >= absDy * CURL_MIN_DX_DY_RATIO
    );
  };

  // Returns true once the gesture owns a page turn. Otherwise `locked` tells
  // whether the gesture is still undecided or was given up.
  const tryLockTurn = (g, point, now, at, { released = false } = {}) => {
    const dx = point.clientX - g.startX;
    const dy = point.clientY - g.startY;
    if (!qualifiesForCurl(g, dx, dy)) return false;
    g.direction = dx < 0 ? 1 : -1;
    if (g.singlePageTouch) {
      g.turn = null;
      for (const step of g.path) trackTurnPoint(g, step.x, step.at);
      if (released) {
        // Lifting is the last chance to lock: do not start a sheet that would only spring back.
        const lifted = trackTouchTurn(g.turn, Math.abs(dx), at);
        if (!touchTurnCommits(lifted, at)) return false;
      }
    }
    if (hasSelection(g.reader) || canScrollHorizontally(g.target, dx)) {
      g.locked = "vertical";
      g.blocked = "content";
      return false;
    }
    // Fast-commit any settling turn immediately so rapid consecutive swipes never drop pages.
    if (g.pages.animating && !g.pages.preview?.boundary) {
      g.pages.fastCommitActiveTurn?.();
    }
    if (g.pages.animating || g.pages.displayPending) {
      g.locked = "vertical";
      g.blocked = "busy";
      return false;
    }
    g.session = g.pages.beginTurn(g.direction, g.startY, false, { allowOpenCard: true });
    if (!g.session) {
      g.blocked = g.pages.lastBeginTurnReason;
      if (g.blocked === "boundary") {
        void g.pages.adjacent(g.direction, "touch-edge", { allowOpenCard: true });
        g.locked = "boundary";
      } else {
        g.locked = "vertical";
      }
      return false;
    }
    g.locked = "horizontal";
    // Preserve travel beyond the 10px lock deadzone so sparse fast swipes (even a single
    // touchmove spanning 75+ px) keep their true progress and velocity instead of resetting to 0.
    g.lockX = g.startX + Math.sign(dx) * CURL_LOCK_MIN_DX_PX;
    g.lockY = g.startY + Math.sign(dy) * Math.min(Math.abs(dy), CURL_LOCK_MIN_DX_PX);
    g.lastX = g.lockX;
    g.lastY = g.lockY;
    g.prevY = g.lockY;
    g.lastAt = g.startTime;
    // Single-page mobile uses 72% leaf width travel so one-handed left-to-right and
    // right-to-left swipes reach full curl without crossing the entire phone screen.
    g.travel = g.singlePageTouch
      ? Math.max(160, Math.round((g.session.width || window.innerWidth) * 0.72))
      : Math.max(180, (g.session.turnDistance || window.innerWidth * 2) / 2);
    // Compute finger velocity using the pre-beginTurn timestamp, then refresh lastAt after
    // beginTurn() so 3x DPR snapshot rasterization never decays a real flick in completes().
    applyHorizontalPoint(g, point.clientX, point.clientY, now, at);
    g.lastAt = performance.now();
    return true;
  };

  const onTouchMove = (ev) => {
    if (!gesture) return;
    if (ev.touches.length !== 1) {
      finishTouch(true);
      return;
    }
    const touch = findTouch(ev.touches, gesture.id);
    if (!touch) return;
    const dx = touch.clientX - gesture.startX;
    const dy = touch.clientY - gesture.startY;
    const dist = Math.hypot(dx, dy);
    const now = performance.now();
    if (dist > TAP_SLOP_PX) clearLongPress(gesture);

    if (!gesture.locked) {
      // Finger-tracking upward gloss dissipation: starts strictly after TAP_SLOP_PX (12px)
      // with strongly upward direction so sloppy taps and diagonal curls are never hijacked.
      if (
        gesture.annotationIndex !== null &&
        dy <= -GLOSS_LIFT_START_PX &&
        Math.abs(dy) > Math.abs(dx) * GLOSS_LIFT_MIN_DY_DX_RATIO &&
        typeof gesture.reader.dismissAnnotationNow === "function"
      ) {
        const article = $("#article");
        const lift = canLiftGloss(article, gesture.reader, gesture.annotationIndex)
          ? createGlossLiftSession(article, gesture.reader, gesture.annotationIndex, {
              signal: gesture.reader.scope.signal,
            })
          : null;
        if (lift) {
          gesture.locked = "gloss-lift";
          gesture.glossLift = lift;
          gesture.reader.suppressNextSyntheticClickAt = now;
          if (ev.cancelable) ev.preventDefault();
          applyGlossPoint(gesture, touch.clientX, touch.clientY, now);
          return;
        }
      }
      if (Math.abs(dy) >= VERTICAL_ABORT_PX && Math.abs(dy) > Math.abs(dx) * VERTICAL_ABORT_RATIO) {
        if (gesture.annotationIndex !== null && dy < 0 && now - gesture.startTime <= FLICK_UP_MAX_MS) {
          return;
        }
        gesture.locked = "vertical";
        return;
      }
      if (tryLockTurn(gesture, touch, now, ev.timeStamp)) {
        if (ev.cancelable) ev.preventDefault();
      } else if (!gesture.locked) {
        gesture.prevY = gesture.lastY;
        gesture.lastX = touch.clientX;
        gesture.lastY = touch.clientY;
        gesture.path.push({ x: touch.clientX, at: ev.timeStamp });
      }
      return;
    }

    if (gesture.locked === "selecting" || gesture.locked === "dismiss-selection") {
      if (ev.cancelable) ev.preventDefault();
      if (gesture.locked === "selecting") gesture.reader.selectionDrag.move(touch.clientX, touch.clientY);
      return;
    }

    if (gesture.locked === "gloss-lift" && gesture.glossLift) {
      if (ev.cancelable) ev.preventDefault();
      applyGlossPoint(gesture, touch.clientX, touch.clientY, now);
      return;
    }

    if (gesture.locked !== "horizontal" || !gesture.session) return;
    if (ev.cancelable) ev.preventDefault();
    applyHorizontalPoint(gesture, touch.clientX, touch.clientY, now, ev.timeStamp);
  };

  const finishTouch = (cancelled, ev = null) => {
    if (!gesture) return;
    // Validate touch identifier when driven by a DOM touch event so a second finger lifting
    // or a stale event never terminates a different active touch.
    const endedTouch = ev?.changedTouches ? findTouch(ev.changedTouches, gesture.id) : null;
    if (ev?.changedTouches && !endedTouch && !cancelled) return;

    const current = gesture;
    gesture = null;
    clearLongPress(current);
    clearGestureListeners(current);

    const now = performance.now();

    if (current.locked === "selecting" || current.locked === "dismiss-selection") {
      if (ev?.cancelable) ev.preventDefault();
      current.reader.suppressNextSyntheticClickAt = now;
      if (current.locked === "selecting" && !signal.aborted) current.reader.selectionDrag.finish();
      return;
    }

    if (current.locked === "card-switch" || current.locked === "card-dismiss") {
      if (ev?.cancelable) ev.preventDefault();
      current.reader.suppressNextSyntheticClickAt = now;
      if (!cancelled && current.locked === "card-switch") {
        if (endedTouch) {
          current.lastX = endedTouch.clientX;
          current.lastY = endedTouch.clientY;
        }
        const elapsed = now - current.startTime;
        const moved = Math.hypot(current.lastX - current.startX, current.lastY - current.startY);
        if (elapsed <= TAP_MAX_MS && moved <= TAP_SLOP_PX) {
          current.reader.activateCardTarget(current.target, current.startX, current.startY);
        }
      }
      return;
    }

    if (current.locked === "gloss-lift" && current.glossLift) {
      if (ev?.cancelable) ev.preventDefault();
      // Ignore tiny downward centroid jitter emitted in the final 0-6ms of capacitive liftoff.
      if (
        !cancelled &&
        endedTouch &&
        Math.hypot(endedTouch.clientX - current.lastX, endedTouch.clientY - current.lastY) >= 1 &&
        (endedTouch.clientY <= current.lastY || now - current.lastAt > 8)
      ) {
        applyGlossPoint(current, endedTouch.clientX, endedTouch.clientY, now);
      }
      const totalUp = current.startY - current.lastY;
      // Only treat as pull-back-to-cancel if the finger deliberately moved back DOWN >14px
      // from its highest lifted position (filters 4-8px capacitive fingertip roll-off).
      const pulledBackDown =
        Boolean(current.glossCancelledByPullBack) ||
        current.lastY - current.glossMinY > GLOSS_PULL_BACK_CANCEL_PX;
      let endUpVy = 0;
      const samples = current.glossSamples || [];
      if (samples.length >= 2) {
        const lastSample = samples[samples.length - 1];
        const staleMs = Math.max(0, now - lastSample.t);
        if (staleMs <= 75) {
          const prev = samples[samples.length - 2];
          const stepDt = lastSample.t - prev.t;
          if (stepDt >= 4 && stepDt <= 80) {
            endUpVy = Math.max(endUpVy, (prev.y - lastSample.y) / Math.max(8, stepDt));
          }
          for (let i = samples.length - 2; i >= 0; i--) {
            const dtWin = lastSample.t - samples[i].t;
            if (dtWin > 75) break;
            if (dtWin >= 12) {
              endUpVy = Math.max(endUpVy, (samples[i].y - lastSample.y) / dtWin);
            }
          }
        }
      }
      const peakAge = Math.max(0, now - (current.glossPeakUpAt || 0));
      const recentPeakUpVy = peakAge <= 110 ? current.glossPeakUpVy * Math.exp(-peakAge / 140) : 0;
      const fastUpFinish =
        totalUp >= GLOSS_FLICK_MIN_UP_PX &&
        (endUpVy >= GLOSS_FLICK_END_VELOCITY || recentPeakUpVy >= GLOSS_FLICK_PEAK_VELOCITY);
      const shouldCommit =
        !cancelled &&
        !pulledBackDown &&
        (current.glossProgress >= GLOSS_LIFT_COMMIT_PROGRESS ||
          totalUp >= GLOSS_COMMIT_MIN_UP_PX ||
          fastUpFinish);
      logDiag("gesture.gloss", shouldCommit ? "commit" : "cancel", {
        dx: Math.round(current.lastX - current.startX),
        up: Math.round(totalUp),
        minUp: Math.round(current.startY - current.glossMinY),
        prog: current.glossProgress,
        endVy: endUpVy,
        peakVy: recentPeakUpVy,
        pullBack: pulledBackDown,
        cancelled: Boolean(cancelled),
        ms: Math.round(now - current.startTime),
      });
      current.reader.suppressNextSyntheticClickAt = now;
      current.reader.suppressWordClick = false;
      current.reader.selecting = false;
      if (!current.reader.selection) window.getSelection?.()?.removeAllRanges?.();
      if (shouldCommit) {
        const expectedAnchor = current.glossLift.anchor || null;
        current.glossLift.commit();
        haptic("confirm");
        void current.reader.dismissAnnotationNow(current.annotationIndex, {
          skipDust: true,
          expectedAnchor,
          onError: () => current.glossLift?.restoreNodes?.(),
        });
      } else {
        current.glossLift.cancel();
      }
      return;
    }

    const releasedAt = ev?.timeStamp ?? now;
    // A swift swipe can put most of its travel into the lift itself.
    const lockedOnLift =
      !cancelled &&
      !current.locked &&
      current.singlePageTouch &&
      Boolean(endedTouch) &&
      tryLockTurn(current, endedTouch, now, releasedAt, { released: true });

    if (current.locked === "horizontal" && current.session) {
      if (ev?.cancelable) ev.preventDefault();
      if (!cancelled && !lockedOnLift && endedTouch && Math.hypot(endedTouch.clientX - current.lastX, endedTouch.clientY - current.lastY) >= 1) {
        applyHorizontalPoint(current, endedTouch.clientX, endedTouch.clientY, now, releasedAt);
      }
      const commit =
        !cancelled &&
        (current.singlePageTouch ? touchTurnCommits(current.turn, releasedAt) : completes(current));
      logDiag("gesture.turn", commit ? "commit" : "spring_back", {
        dir: current.direction,
        dx: Math.round(current.lastX - current.startX),
        dy: Math.round(current.lastY - current.startY),
        prog: current.progress,
        peak: current.turn?.peak,
        vel: current.turn ? touchTurnVelocity(current.turn, releasedAt) : current.velocity,
        rev: Boolean((current.turn || current).reversing),
        edge: edgeDistance(current),
        cancelled: Boolean(cancelled),
      });
      current.session.release(commit, commit ? "touch-swipe" : "touch-spring-back");
      current.reader.suppressNextSyntheticClickAt = now;
      return;
    }

    const reach = Math.hypot(
      (endedTouch?.clientX ?? current.lastX) - current.startX,
      (endedTouch?.clientY ?? current.lastY) - current.startY,
    );
    if (reach > TAP_SLOP_PX) {
      logDiag("gesture.turn", cancelled ? "system_cancel" : current.blocked || current.locked || "unlocked", {
        dx: Math.round((endedTouch?.clientX ?? current.lastX) - current.startX),
        dy: Math.round((endedTouch?.clientY ?? current.lastY) - current.startY),
        gloss: current.annotationIndex !== null,
        edge: edgeDistance(current),
        ms: Math.round(now - current.startTime),
      });
    }

    if (cancelled || current.locked) return;

    if (endedTouch) {
      current.lastX = endedTouch.clientX;
      current.lastY = endedTouch.clientY;
    }
    const elapsed = now - current.startTime;
    const moved = Math.hypot(current.lastX - current.startX, current.lastY - current.startY);
    if (elapsed > TAP_MAX_MS || moved > TAP_SLOP_PX) return;

    if (current.startY <= 64 || current.target.closest(".reader-page-caption")) {
      if (ev?.cancelable) ev.preventDefault();
      current.reader.suppressNextSyntheticClickAt = now;
      $("#show-tools")?.click();
      return;
    }

    // Glossed/annotated words open their word card directly on clean tap (bypassing
    // fragile Android WebView synthetic clicks that can be swallowed after preventDefault).
    // If a turn is currently settling, commit it first and suppress opening a card on the leaving page (R6).
    const tappedAnn = current.target.closest(ANNOTATED_SELECTOR);
    if (tappedAnn || current.target.closest(".paragraph-actions")) {
      if (current.pages.animating && !current.pages.preview?.boundary) {
        current.pages.fastCommitActiveTurn?.();
        if (ev?.cancelable) ev.preventDefault();
        current.reader.suppressNextSyntheticClickAt = now;
        return;
      }
      if (tappedAnn && tappedAnn.matches("[data-annotation]")) {
        if (ev?.cancelable) ev.preventDefault();
        current.reader.suppressNextSyntheticClickAt = now;
        current.reader.suppressWordClick = false;
        current.reader.selecting = false;
        if (!current.reader.selection) window.getSelection?.()?.removeAllRanges?.();
        current.reader.pop?.(tappedAnn);
      } else if (tappedAnn) {
        const staleHost = tappedAnn.closest("[data-stale-dismissed]");
        const staleWord = staleHost?.querySelector("[data-word]");
        if (staleWord) {
          if (ev?.cancelable) ev.preventDefault();
          current.reader.suppressNextSyntheticClickAt = now;
          const anchor = current.reader.anchorFor?.(
            staleWord.dataset.sourceBlock,
            +staleWord.dataset.sourceStart,
            +staleWord.dataset.sourceEnd,
          );
          if (staleWord.dataset.word && anchor && typeof current.reader.lookup === "function") {
            void current.reader.lookup(staleWord.dataset.word, staleWord, anchor);
          }
          return;
        }
        const hostAnn = tappedAnn.closest("[data-annotation]");
        if (hostAnn) {
          if (ev?.cancelable) ev.preventDefault();
          current.reader.suppressNextSyntheticClickAt = now;
          current.reader.suppressWordClick = false;
          current.reader.selecting = false;
          if (!current.reader.selection) window.getSelection?.()?.removeAllRanges?.();
          current.reader.pop?.(hostAnn);
        }
      }
      return;
    }

    // Allow Bible citations rendered via CSS Custom Highlights (no wrapper DOM element)
    // to open cleanly on touch before falling through to page-turn / HUD zone taps.
    if (current.reader.openBibleCitationAt?.(current.target, current.startX, current.startY)) {
      if (ev?.cancelable) ev.preventDefault();
      current.reader.suppressNextSyntheticClickAt = now;
      return;
    }

    // Suppress native double-tap word selection & synthetic click on rapid edge/center taps.
    if (ev?.cancelable) ev.preventDefault();
    const width = window.innerWidth || 1;
    const ratio = current.startX / width;
    current.reader.suppressNextSyntheticClickAt = now;
    if (ratio < 0.28) {
      void current.pages.adjacent(-1, "touch-tap", { allowOpenCard: true });
    } else if (ratio > 0.72) {
      void current.pages.adjacent(1, "touch-tap", { allowOpenCard: true });
    } else {
      $("#show-tools")?.click();
    }
  };

  // Always attach move/end/cancel directly to the touchstart target with a per-gesture
  // AbortController so DOM rebuilds (commitPage) mid-touch NEVER drop touchend!
  const follow = (ev, fields) => {
    const touch = ev.touches[0];
    const ctrl = new AbortController();
    gesture = {
      id: touch.identifier,
      reader,
      pages: reader.pages,
      ctrl,
      longPressTimer: 0,
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY,
      startTime: performance.now(),
      locked: "",
      ...fields,
    };
    ev.target.addEventListener("touchmove", onTouchMove, { passive: false, signal: ctrl.signal });
    ev.target.addEventListener("touchend", (e) => finishTouch(false, e), { passive: false, signal: ctrl.signal });
    ev.target.addEventListener("touchcancel", (e) => finishTouch(true, e), { passive: true, signal: ctrl.signal });
    return gesture;
  };

  const startSelecting = (g) => {
    if (gesture !== g || g.locked || hasSelection(g.reader)) return;
    const word = pressedWordAt(g.startX, g.startY, g.reader);
    if (!word) return;
    g.locked = "selecting";
    haptic("long-press");
    g.reader.emit?.("word-long-press");
    g.reader.selectionDrag.start(word);
  };

  const onTouchStart = (ev) => {
    // R2: Cleanly release any previous unended gesture before starting a new one.
    if (gesture) finishTouch(true);
    if (ev.touches.length !== 1) return;
    const active = activeReader();
    if (!active) return;
    const target = ev.target instanceof Element ? ev.target : ev.target?.parentElement;
    if (!target) return;
    const touch = ev.touches[0];
    // Topmost overlay wins: a word/Bible card opened from a selection must dismiss or
    // switch before any outside tap clears the underlying selection.
    if (active.popElement) {
      if (!target.closest(".annotation-pop")) {
        const switching = active.isCardTargetAt(target, touch.clientX, touch.clientY);
        if (!switching) active.closePop();
        follow(ev, { target, locked: switching ? "card-switch" : "card-dismiss" });
      }
      return;
    }
    if (active.selection && !target.closest(SELECTION_UI)) {
      active.clearSelection();
      follow(ev, { locked: "dismiss-selection" });
      return;
    }
    const allowProseOrEdge = Boolean(
      target.closest(WORD_SELECTOR) ||
        target.closest(".reading-edge-grip") ||
        target.closest(".paragraph-actions"),
    );
    if (target.closest(INTERACTIVE_SELECTOR) && !allowProseOrEdge) return;
    if (hasSelection(active)) return;
    const now = performance.now();
    const directAnnEl = target.closest("[data-annotation]");
    const annEl =
      directAnnEl ||
      (touch.clientY < window.innerHeight - FLICK_UP_BOTTOM_GUARD_PX
        ? findNearbyAnnotationElement(touch.clientX, touch.clientY)
        : null);
    const parsedAnn = annEl ? Number(annEl.dataset.annotation) : NaN;
    const annotationIndex =
      Number.isInteger(parsedAnn) && touch.clientY < window.innerHeight - FLICK_UP_BOTTOM_GUARD_PX
        ? parsedAnn
        : null;
    const next = follow(ev, {
      target,
      annotationIndex,
      lockX: touch.clientX,
      lockY: touch.clientY,
      prevY: touch.clientY,
      lastAt: now,
      velocity: 0,
      intentDistance: 0,
      intentSign: 0,
      reversing: false,
      direction: 0,
      session: null,
      glossLift: null,
      glossProgress: 0,
      glossMinY: touch.clientY,
      glossCancelledByPullBack: false,
      glossSamples: [{ y: touch.clientY, t: now }],
      glossPeakUpVy: 0,
      glossPeakUpAt: 0,
      singlePageTouch: active.pages.count === 1,
      path: [{ x: touch.clientX, at: ev.timeStamp }],
      turn: null,
      blocked: "",
      travel: Math.max(180, window.innerWidth),
      progress: 0,
    });

    if (target.closest("#article [data-block]:not([data-pdf-object])")) {
      // The browser's own long press would start a native selection or cancel this touch.
      const block = (e) => e.preventDefault();
      document.addEventListener("contextmenu", block, { capture: true, signal: next.ctrl.signal });
      document.addEventListener("selectstart", block, { capture: true, signal: next.ctrl.signal });
      next.longPressTimer = setTimeout(
        () => startSelecting(next),
        directAnnEl ? LONG_PRESS_GLOSS_MS : LONG_PRESS_MS,
      );
    }
  };

  stage.addEventListener("touchstart", onTouchStart, { passive: true, signal });
  // Cancel any in-flight gloss lift if the page changes underneath (prevents stale anchor dismiss).
  const cancelLiftOnPageChange = () => {
    if (gesture?.locked === "gloss-lift") finishTouch(true);
  };
  reader.on("before-page", cancelLiftOnPageChange);
  reader.on("draw", cancelLiftOnPageChange);
  reader.scope.cleanup(() => finishTouch(true));
  return { cancel: () => finishTouch(true) };
}
