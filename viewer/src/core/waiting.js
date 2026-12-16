// How long the viewer waits for what may never come: a file of its own, a worker's answer. Only silence has a limit,
// not what is slow: whoever waits says each time that something was heard, and the count begins again.

export const LIMIT_MS = 60 * 1000;
// What was refused is asked for once more after this long: a change of network breaks whatever is on its way.
export const PAUSE_MS = 500;
export const CLOCK = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};
// The limit is counted in steps: after the computer slept, a timer is overdue at once, and then only a step is lost.
const STEPS = 10;

/**
 * Counts a silence that begins now: after limitMs of it, onSilent() once. -> {heard() (it begins again), pause() (until
 * the next heard()), stop()}. clock: {setTimeout, clearTimeout}.
 */
export function watchSilence({ limitMs = LIMIT_MS, onSilent, clock = CLOCK }) {
  let left = STEPS;
  let timer = null;
  let isOver = false;
  const step = () => {
    timer = clock.setTimeout(() => {
      timer = null;
      left -= 1;
      if (left > 0) return step();
      isOver = true;
      return onSilent();
    }, limitMs / STEPS);
    if (timer && timer.unref) timer.unref(); // waiting alone doesn't keep Node going
  };
  const pause = () => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
  };
  step();
  return {
    heard() {
      left = STEPS;
      if (timer === null && !isOver) step();
    },
    pause,
    stop() {
      isOver = true;
      pause();
    },
  };
}

/** The Error of a silence: `what` did not arrive. It is not asked for again in silence: that has taken long already. */
export const silentError = (what, limitMs = LIMIT_MS) =>
  Object.assign(new Error(`${what} did not arrive in ${Math.round(limitMs / 1000)} s`), { isSilent: true });

/** load(), and once more after a pause when it was refused. */
export async function loadTwice(load) {
  try {
    return await load();
  } catch (error) {
    if (error.isSilent) throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  return load();
}
