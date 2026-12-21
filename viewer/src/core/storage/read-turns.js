// The order in which prepared assets are read from the host's store: the single image that a pane asks for at once, and the
// hundreds of reads that a stack or a volume takes a few at a time, none of them begun while such an image is on its way. Of
// those the next one is of the most urgent request, the oldest first within one priority; now and then it is the oldest of
// all, so that a request in the background is slowed down and not held for ever.

import { PRIORITY_RANK } from "../decode/decode-pool.js";

const AT_ONCE = 6;
const LOOK_MS = 4;
// Images that follow on each other without a gap (several panes that play) hold the rest up no longer than this for a read.
const MOST_HELD_MS = 250;
const OLDEST_EVERY = 10;

const rankOf = ({ priority }) => PRIORITY_RANK[priority] ?? PRIORITY_RANK.texture;

export class ReadTurns {
  /** isAhead() -> whether an image is being read that goes first. */
  constructor(isAhead) {
    this.isAhead = isAhead;
    this._queue = []; // {request, read, resolve, reject, ahead}, the oldest first
    this._running = 0;
    this._begun = 0;
    this._timer = null;
    this._begunAt = 0; // when the last read was begun, or waited for first
  }

  /**
   * read() -> Promise, run when the turn of `request` ({priority, cancelled}, as they are by then) comes: what it gives.
   * undefined for one that was cancelled first: it takes no turn. `ahead`: before the reads of its priority already waiting.
   */
  take(request, read, { ahead = false } = {}) {
    return new Promise((resolve, reject) => {
      if (!this._queue.length && !this._running) this._begunAt = performance.now();
      // Queued by age whatever `ahead` says, so that the turn of the oldest read is never taken by one asked for ahead.
      this._queue.push({ request, read, resolve, reject, ahead });
      // Not at once: the image of the pane that asks for its series is asked for right after it.
      this._look(0);
    });
  }

  _look(ms) {
    if (this._timer !== null) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._pump();
    }, ms);
  }

  _dropCancelled() {
    if (!this._queue.some(({ request }) => request.cancelled)) return;
    for (const { request, resolve } of this._queue) if (request.cancelled) resolve(undefined);
    this._queue = this._queue.filter(({ request }) => !request.cancelled);
  }

  _next() {
    this._begun += 1;
    let at = 0;
    // The most urgent, of those the first asked for ahead, else the oldest; every OLDEST_EVERY-th turn the oldest of all.
    const before = (a, b) => rankOf(a.request) < rankOf(b.request) || (rankOf(a.request) === rankOf(b.request) && a.ahead && !b.ahead);
    if (this._begun % OLDEST_EVERY) this._queue.forEach((item, i) => { if (before(item, this._queue[at])) at = i; });
    return this._queue.splice(at, 1)[0];
  }

  _pump() {
    this._dropCancelled();
    while (this._queue.length && this._running < AT_ONCE) {
      const now = performance.now();
      if (this.isAhead() && now - this._begunAt < MOST_HELD_MS) {
        this._look(LOOK_MS);
        return;
      }
      this._begunAt = now;
      this._running += 1;
      const { read, resolve, reject } = this._next();
      Promise.resolve().then(read).then(resolve, reject).finally(() => {
        this._running -= 1;
        this._pump();
      });
    }
  }
}
