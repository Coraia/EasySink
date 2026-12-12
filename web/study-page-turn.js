// Paper page turns for the study spread. A turn runs as two compositor
// animations (old leaf lifts to the spine, new leaf lands from it) and leaves
// nothing behind once finished, so a resting spread has no running animations.

const VIEW_ORDER = ["now", "catalog", "notes", "vocabulary", "records"];
const HALF_MS = 260;
const PERSPECTIVE = "perspective(2400px)";

// Below the study-book.css 960px breakpoint the pages stack in one column,
// so there is no spine to turn over.
const turnsDisabled = () =>
  window.matchMedia?.("(prefers-reduced-motion: reduce), (max-width: 959px)").matches ?? false;

export function turnDirection(fromView, toView) {
  const from = VIEW_ORDER.indexOf(fromView);
  const to = VIEW_ORDER.indexOf(toView);
  if (from < 0 || to < 0 || from === to) return 0;
  return to > from ? 1 : -1;
}

// Moves the content of a live page into a detached stand-in, so the old page
// can keep showing while the live page is redrawn underneath it.
function liftPage(page, side) {
  const leaf = document.createElement("div");
  leaf.className = "study-page study-turn-page";
  leaf.dataset.side = side;
  leaf.append(...page.childNodes);
  for (const el of leaf.querySelectorAll("[id]")) el.removeAttribute("id");
  return leaf;
}

export function liftSpread(book) {
  if (!book || turnsDisabled()) return null;
  const left = book.querySelector(".study-page-left");
  const right = book.querySelector(".study-page-right");
  if (!left || !right) return null;
  return { left: liftPage(left, "left"), right: liftPage(right, "right") };
}

function place(el, live) {
  Object.assign(el.style, {
    position: "absolute",
    left: `${live.offsetLeft}px`,
    top: `${live.offsetTop}px`,
    width: `${live.offsetWidth}px`,
    height: `${live.offsetHeight}px`,
  });
}

function startTurn(shell, lifted, direction) {
  const forward = direction > 0;
  const stay = forward ? lifted.left : lifted.right;
  const turning = forward ? lifted.right : lifted.left;
  const landing = forward ? shell.left : shell.right;
  place(stay, forward ? shell.left : shell.right);
  place(turning, forward ? shell.right : shell.left);
  turning.style.transformOrigin = forward ? "left center" : "right center";

  const layer = document.createElement("div");
  layer.className = "study-turn-layer";
  layer.inert = true;
  layer.setAttribute("aria-hidden", "true");
  layer.append(stay, turning);
  shell.book.append(layer);

  landing.classList.add("is-landing");
  landing.style.transformOrigin = forward ? "right center" : "left center";
  const edge = forward ? 90 : -90;
  const lift = turning.animate(
    [
      { transform: `${PERSPECTIVE} rotateY(0deg)`, filter: "brightness(1)" },
      { transform: `${PERSPECTIVE} rotateY(${-edge}deg)`, filter: "brightness(0.82)" },
    ],
    { duration: HALF_MS, easing: "cubic-bezier(0.45, 0, 0.85, 0.55)", fill: "forwards" },
  );
  const land = landing.animate(
    [
      { transform: `${PERSPECTIVE} rotateY(${edge}deg)`, filter: "brightness(0.82)" },
      { transform: `${PERSPECTIVE} rotateY(0deg)`, filter: "brightness(1)" },
    ],
    { duration: HALF_MS, delay: HALF_MS, easing: "cubic-bezier(0.15, 0.45, 0.55, 1)", fill: "backwards" },
  );

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    lift.cancel();
    land.cancel();
    layer.remove();
    landing.classList.remove("is-landing");
    landing.style.removeProperty("transform-origin");
  };
  Promise.all([lift.finished, land.finished]).then(finish, (err) => {
    if (err?.name !== "AbortError") throw err;
  });
  return { finish };
}

/**
 * One turn at a time per spread: a new turn (or leaving the route) settles the
 * previous one immediately instead of stacking layers.
 */
export function createPageTurner(shell, scope, initial = null) {
  let current = null;
  const play = (lifted, direction) => {
    current?.finish();
    current = lifted && direction ? startTurn(shell, lifted, direction) : null;
  };
  scope?.cleanup(() => current?.finish());
  if (initial) play(initial.lifted, initial.direction);
  return {
    turn(direction, redraw) {
      current?.finish();
      const lifted = direction ? liftSpread(shell.book) : null;
      redraw();
      play(lifted, direction);
    },
  };
}
