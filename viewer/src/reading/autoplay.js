// Plays a reading protocol by itself: each step stays as long as its text takes to read, its scan is scrolled through, and the next one
// comes. Whatever the reader does in the viewer stops it, and they go on from there. No DOM.
//
//   createAutoplay({ player, sweep, onChange }) -> { start(), pause(), end(), state() -> "playing" | "paused" | null, changed(state) }
//     sweep(step, ms, isOn) -> Promise     scrolls as the step says, for `ms`, as long as isOn()
//     changed(state)                       the player's, each time it changes
const SECONDS = { least: 7, most: 25, word: 0.35, more: 4 };
const SWEEP_SECONDS = 12;

/** How long a step is shown, in ms. */
export function shownFor({ guide, title = "" }) {
  const words = `${title} ${(guide && guide.say) || ""}`.split(/\s+/).filter(Boolean).length;
  return 1000 * Math.min(SECONDS.most, Math.max(SECONDS.least, SECONDS.more + words * SECONDS.word));
}

export function createAutoplay({ player, sweep, onChange = () => {}, pause: wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  let status = null;
  let turn = 0; // what an earlier step waits for does nothing any more
  let at = null; // the step that is being shown
  let isBack = false; // the reader goes back to the step they left

  const set = (next) => {
    if (status === next) return;
    status = next;
    turn += 1;
    at = null;
    onChange(status);
  };

  async function show(step) {
    const mine = ++turn;
    at = step.id;
    const isOn = () => status === "playing" && turn === mine;
    const ms = shownFor(step);
    await Promise.all([wait(ms), step.scroll ? sweep(step, Math.max(ms, SWEEP_SECONDS * 1000), isOn) : null]);
    if (!isOn()) return;
    if (step.index === step.count - 1) set("paused"); // the last one stays
    else await player.next();
  }

  function changed(state) {
    if (!state) return set(null);
    if (status !== "playing") return;
    if (state.status === "preparing") {
      turn += 1; // what the step before it waited for
      at = null;
      isBack = false;
      return;
    }
    if (isBack) return;
    // The reader is asked for a place, or has gone elsewhere.
    if (state.status === "pointing" || state.status === "paused") return set("paused");
    if (state.status === "reading" && state.step.id !== at) void show(state.step).catch(() => set("paused"));
  }

  return {
    start() {
      const state = player.state();
      isBack = !!state && state.status === "paused";
      set("playing");
      if (isBack) void player.resume();
      else if (state) changed(state);
    },
    pause: () => void (status && set("paused")),
    end: () => set(null),
    state: () => status,
    changed,
  };
}
