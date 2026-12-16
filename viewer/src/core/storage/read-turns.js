// The order in which prepared assets are read from the host's store: the single image that a pane asks for at once, and the
// hundreds of reads that a stack or a volume takes a few at a time, none of them begun while such an image is on its way.

const AT_ONCE = 6;
const LOOK_MS = 4;
// Images that follow on each other without a gap (several panes that play) hold the rest up no longer than this for a read.
const MOST_HELD_MS = 250;

export class ReadTurns {
  /** isAhead() -> whether an image is being read that goes first. */
  constructor(isAhead) {
    this.isAhead = isAhead;
    this._queue = [];
    this._running = 0;
    this._timer = null;
    this._begunAt = 0; // when the last read was begun, or waited for first
  }

  /** read() -> Promise, run when its turn comes: what it gives. */
  take(read) {
    return new Promise((resolve, reject) => {
      if (!this._queue.length && !this._running) this._begunAt = performance.now();
      this._queue.push({ read, resolve, reject });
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

  _pump() {
    while (this._queue.length && this._running < AT_ONCE) {
      const now = performance.now();
      if (this.isAhead() && now - this._begunAt < MOST_HELD_MS) {
        this._look(LOOK_MS);
        return;
      }
      this._begunAt = now;
      this._running += 1;
      const { read, resolve, reject } = this._queue.shift();
      Promise.resolve().then(read).then(resolve, reject).finally(() => {
        this._running -= 1;
        this._pump();
      });
    }
  }
}
