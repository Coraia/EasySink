import assert from "node:assert/strict";
import test from "node:test";

import { touchTurnCommits, trackTouchTurn } from "../web/reading-gesture-policy.js";

// points: [forwardPx, at]
function commits(points, releasedAt = points.at(-1)[1]) {
  const turn = points.reduce((state, [px, at]) => trackTouchTurn(state, px, at), null);
  return touchTurnCommits(turn, releasedAt);
}

const slow = (px) => Array.from({ length: 11 }, (_, i) => [(px * i) / 10, i * 100]);

test("a slow swipe commits at 32px of finger travel, not at 31px", () => {
  assert.equal(commits(slow(31)), false);
  assert.equal(commits(slow(32)), true);
});

test("pull-back cancels beyond 14px, so fingertip roll-off does not", () => {
  assert.equal(commits([...slow(60), [46, 1016]]), true);
  assert.equal(commits([...slow(60), [45, 1016]]), false);
  assert.equal(commits([...slow(60), [52, 1016], [46, 1032]]), true);
  assert.equal(commits([...slow(60), [52, 1016], [45, 1032]]), false);
});

test("a flick commits from 22px and needs speed at release", () => {
  assert.equal(commits([[0, 0], [12, 16], [22, 32]]), true);
  assert.equal(commits([[0, 0], [12, 16], [21, 32]]), false);
  assert.equal(commits(slow(24)), false);
});

test("holding still before a flick does not dilute its speed", () => {
  assert.equal(commits([[0, 0], [1, 600], [24, 640]]), true);
});

test("stopping after a fast move is not a flick", () => {
  assert.equal(commits([[0, 0], [24, 30]], 240), false);
});

test("2px of jitter in the same millisecond as release is not a flick", () => {
  assert.equal(commits([...slow(24), [26, 1000]]), false);
});

test("moving forward again after a pull-back restores the turn from there", () => {
  const pulledBack = [...slow(80), [50, 1100]];
  assert.equal(commits([...pulledBack, [64, 1300]]), false);
  assert.equal(commits([...pulledBack, [65, 1300]]), true);
  assert.equal(commits([...pulledBack, [65, 1300], [50, 1400]]), false);
  assert.equal(commits([...pulledBack, [5, 1200], [20, 1500]]), false);
});

test("travel in the opposite direction never commits", () => {
  assert.equal(commits([[0, 0], [-40, 40]]), false);
  assert.equal(commits([[0, 0], [-40, 40], [-10, 60]]), false);
});
