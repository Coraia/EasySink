// The prototype shares intent, curl-skew clamping, and release policy across
// mouse, trackpad, and touch.
const DEFAULT_MAX_CURL_TAN = Math.tan((20 * Math.PI) / 180);

export function clampCurlDy(deltaYPx, width, height, maxTan = DEFAULT_MAX_CURL_TAN) {
  if (!(height > 0) || !(width > 0)) return 0;
  const maxPx = width * maxTan;
  const clamped = Math.max(-maxPx, Math.min(maxPx, deltaYPx));
  return clamped / height;
}

export function movement(g, delta, now) {
  const dt = Math.max(1, now - (g.lastAt || now));
  const v = delta / dt;
  g.velocity = v;
  const sign = Math.sign(delta);
  if (sign) {
    g.intentDistance =
      sign === g.intentSign
        ? (g.intentDistance || 0) + Math.abs(delta)
        : Math.abs(delta);
    g.intentSign = sign;
    if (g.intentDistance >= 3) g.reversing = sign < 0;
  }
  g.lastAt = now;
}
export function completes(g, tap = false) {
  const now = performance.now();
  const age = Math.max(0, now - (g.lastAt || 0));
  const velocity = (g.velocity || 0) * Math.exp(-age / 120);
  return (
    tap ||
    (!g.reversing &&
      (g.progress > 0.28 || (g.progress > 0.05 && velocity > 0.55)))
  );
}

// Single-page touch decides on raw finger travel, independent of how far the
// drawn sheet has moved.
const TOUCH_COMMIT_PX = 32;
const TOUCH_FLICK_PX = 22;
const TOUCH_FLICK_VELOCITY = 0.26;
const TOUCH_WINDOW_MS = 60;
// Lifting a thumb rolls the reported contact point back by several pixels.
const TOUCH_PULL_BACK_PX = 14;

export function trackTouchTurn(turn, forwardPx, at) {
  const { samples = [], peak = 0, low = 0, reversing = false } = turn || {};
  // Keep one sample older than the window: it is the position held at its start.
  const held = samples.filter((sample) => sample.at <= at - TOUCH_WINDOW_MS).length - 1;
  const next = {
    samples: [...samples.slice(Math.max(0, held)), { px: forwardPx, at }],
    peak: Math.max(peak, forwardPx),
    low: reversing ? Math.min(low, forwardPx) : forwardPx,
    reversing,
  };
  if (reversing && forwardPx - next.low > TOUCH_PULL_BACK_PX) {
    next.reversing = false;
    next.peak = forwardPx;
  } else if (!reversing) {
    next.reversing = next.peak - forwardPx > TOUCH_PULL_BACK_PX;
  }
  return next;
}

export function touchTurnVelocity(turn, at) {
  const held = turn.samples.filter((sample) => sample.at <= at - TOUCH_WINDOW_MS);
  const from = held.at(-1) || turn.samples[0];
  return (turn.samples.at(-1).px - from.px) / TOUCH_WINDOW_MS;
}

export function touchTurnCommits(turn, at) {
  return (
    !turn.reversing &&
    (turn.peak >= TOUCH_COMMIT_PX ||
      (turn.peak >= TOUCH_FLICK_PX && touchTurnVelocity(turn, at) >= TOUCH_FLICK_VELOCITY))
  );
}
