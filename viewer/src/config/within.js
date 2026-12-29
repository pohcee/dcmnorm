// How long the viewer waits for a host's store (stores.js, overlay-store.js).
export const DEADLINES = Object.freeze({ open: 2000, answer: 10000 });
export const LATE = Symbol("late");

/** What run() gives, or LATE after `ms`. */
export function within(ms, run) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(LATE), ms);
  });
  const answer = new Promise((resolve) => resolve(run()));
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}
