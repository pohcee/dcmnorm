/**
 * Touch on a pane's image area: what a finger does, in terms of what the mouse already does.
 *
 *   one finger      the active tool, as a drag with the left button: mousedown, mousemove (buttons 1), mouseup, made by
 *                   this file at the finger. It starts once the finger has moved TOUCH_SLOP_PX (from where it was put
 *                   down), so that a second finger that comes a moment later starts a pinch and not the tool. Two
 *                   things are a finger's own: in an MPR plane with Rotate the drag scrolls through the planes, as
 *                   the wheel does there (the orientation cube still rotates), and on a slide a tool that does nothing
 *                   there (Scroll) pans.
 *   tap             mousedown, mouseup and click there: it picks the pane, places a point of a measurement, ...
 *   double tap      the same twice, then dblclick: what a double click does.
 *   long press      TOUCH_LONG_PRESS_MS without moving TOUCH_SLOP_PX: contextmenu there, the pane's menu.
 *   two fingers     zoom about the fingers' middle and pan with it, whatever the tool (ViewportController.touchPinch).
 *                   A drag the first finger had begun ends; a measurement it had begun is dropped. Until every finger
 *                   is up again the rest are a pinch's, not a tool's.
 *
 * The browser's own handling of these touches (scrolling, page zoom, text selection, the callout, the mouse events
 * it makes of a tap) is prevented: touchstart and touchmove are listened to with passive: false and preventDefault()ed,
 * and Safari's gesture events too. A touch that starts on a control in the pane (a HUD value, a button, a field, a
 * PDF's pages, an SR's text) is left to the browser: a tap there is an ordinary click. Only a double tap on a PDF or an SR
 * is a dblclick of this file's, as everywhere in the pane (_followDocument). A pen that the browser gives as
 * a mouse (pointer events) is a mouse, as before; the mouse is never listened to here.
 *
 * TouchGesture is the recogniser, without a DOM (module.exports under node for tests); TouchInput wires one to a pane
 * (ViewportController makes one per pane in its own window, and destroys it with the pane).
 */
(function (DV) {
const TOUCH_SLOP_PX = 10; // px of the window: a finger that moved less is still where it was put down
const TOUCH_LONG_PRESS_MS = 500;
const TOUCH_DOUBLE_TAP_MS = 350; // between the two taps' ends
const TOUCH_DOUBLE_TAP_PX = 30; // between the two taps' places

// What a touch put down on the pane leaves to the browser.
const TOUCH_PASS_THROUGH = "button, a[href], input, select, textarea, label, [contenteditable], [role=button], [data-hud-menu], .hud-registration, .viewer-pdf, .viewer-sr, video";
// Of these, the ones that are no control: the browser scrolls them and selects their text, and a double tap is the pane's.
const TOUCH_DOCUMENT = ".viewer-pdf, .viewer-sr";
const TOUCH_CONTROL = "button, a[href], input, select, textarea, label, [contenteditable], [role=button]";

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const middleOf = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

// The recogniser. Each call gives what happened, a list of {type, ...}:
//   {type: "press", at}           a one-finger drag starts where the finger was put down
//   {type: "drag", at}            it moved
//   {type: "release", at}         it ended
//   {type: "abort", at}           it ended without being finished: a second finger, a cancel
//   {type: "tap", at, count}      count 2: the second tap of a double tap
//   {type: "longPress", at}
//   {type: "pinchStart", from}    from: {mid, dist} of the first two fingers
//   {type: "pinch", from, to}     since the last pinch: {mid, dist} each
//   {type: "pinchEnd"}
// Points are {x, y} of the window (clientX, clientY); times in ms.
class TouchGesture {
  constructor({ slop = TOUCH_SLOP_PX, doubleTapMs = TOUCH_DOUBLE_TAP_MS, doubleTapPx = TOUCH_DOUBLE_TAP_PX } = {}) {
    this.slop = slop;
    this.doubleTapMs = doubleTapMs;
    this.doubleTapPx = doubleTapPx;
    this.touches = new Map(); // id -> {x, y}, in the order they came
    this.state = "idle"; // idle | pending | drag | pinch | done (a long press or a pinch: waits for every finger to be up)
    this.start = null; // where the one finger was put down {x, y, t}
    this.pinchAt = null; // the last {mid, dist}
    this.lastTap = null; // {x, y, t}
    this.seq = 0; // the press a long press timer is for
  }

  get busy() {
    return this.state !== "idle";
  }

  _pair() {
    const [a, b] = [...this.touches.values()];
    return { mid: middleOf(a, b), dist: Math.max(1, distance(a, b)) };
  }

  down(id, x, y, t) {
    if (this.touches.has(id)) return [];
    this.touches.set(id, { x, y });
    if (this.touches.size === 1) {
      if (this.state !== "idle") return []; // a finger left of a pinch or a long press
      this.state = "pending";
      this.start = { x, y, t };
      this.seq += 1;
      return [];
    }
    if (this.touches.size !== 2 || (this.state !== "pending" && this.state !== "drag")) return [];
    const out = [];
    if (this.state === "drag") {
      const [first] = this.touches.values();
      out.push({ type: "abort", at: { x: first.x, y: first.y } });
    }
    this.state = "pinch";
    this.lastTap = null;
    this.pinchAt = this._pair();
    out.push({ type: "pinchStart", from: this.pinchAt });
    return out;
  }

  move(id, x, y) {
    const touch = this.touches.get(id);
    if (!touch || (touch.x === x && touch.y === y)) return [];
    if (this.state === "pinch") return this.moveAll([{ id, x, y }]);
    touch.x = x;
    touch.y = y;
    if (this.state === "pending") {
      if (distance(touch, this.start) < this.slop) return [];
      this.state = "drag";
      this.lastTap = null;
      return [{ type: "press", at: { x: this.start.x, y: this.start.y } }, { type: "drag", at: { x, y } }];
    }
    if (this.state === "drag") return [{ type: "drag", at: { x, y } }];
    return [];
  }

  // Fingers that moved together, [{id, x, y}]: one pinch from where the two were to where they are. Two pinches, one after the
  // other, would zoom in and out again, and a limit of the zoom would keep one of them.
  moveAll(moves) {
    if (this.state !== "pinch") return moves.flatMap(({ id, x, y }) => this.move(id, x, y));
    const pair = [...this.touches.keys()].slice(0, 2);
    let moved = false;
    for (const { id, x, y } of moves) {
      const touch = this.touches.get(id);
      if (!touch || (touch.x === x && touch.y === y)) continue;
      touch.x = x;
      touch.y = y;
      if (pair.includes(id)) moved = true;
    }
    if (!moved) return [];
    const from = this.pinchAt;
    this.pinchAt = this._pair();
    return [{ type: "pinch", from, to: this.pinchAt }];
  }

  up(id, x, y, t) {
    const touch = this.touches.get(id);
    if (!touch) return [];
    if (x != null) touch.x = x;
    if (y != null) touch.y = y;
    const isOfPair = [...this.touches.keys()].indexOf(id) < 2;
    this.touches.delete(id);
    const state = this.state;
    if (state === "pending") {
      this.state = "idle";
      const at = { x: this.start.x, y: this.start.y };
      const last = this.lastTap;
      const isDouble = !!last && t - last.t <= this.doubleTapMs && distance(last, at) <= this.doubleTapPx;
      this.lastTap = isDouble ? null : { ...at, t };
      return [{ type: "tap", at, count: isDouble ? 2 : 1 }];
    }
    if (state === "drag") {
      this.state = "idle";
      return [{ type: "release", at: { x: touch.x, y: touch.y } }];
    }
    if (state === "pinch") {
      if (!isOfPair) return []; // a third finger, which the pinch never followed
      this.state = this.touches.size ? "done" : "idle";
      return [{ type: "pinchEnd" }];
    }
    if (!this.touches.size) this.state = "idle";
    return [];
  }

  // The long press timer of press `seq` is due.
  longPressDue(seq) {
    if (this.state !== "pending" || seq !== this.seq) return [];
    this.state = "done";
    this.lastTap = null;
    return [{ type: "longPress", at: { x: this.start.x, y: this.start.y } }];
  }

  // touchcancel, or the fingers are gone some other way: what was going on ends.
  cancel() {
    const state = this.state;
    const [first] = this.touches.values();
    this.touches.clear();
    this.state = "idle";
    this.lastTap = null;
    if (state === "drag") return [{ type: "abort", at: first ? { x: first.x, y: first.y } : null }];
    if (state === "pinch") return [{ type: "pinchEnd" }];
    return [];
  }
}

// One pane's touch input: listens on its .viewport-area, in the pane's own window.
class TouchInput {
  constructor(controller) {
    this.c = controller;
    this.win = controller.win;
    this.doc = controller.doc;
    this.area = controller.$root.find(".viewport-area")[0];
    this.gesture = new TouchGesture();
    this.ids = new Set(); // the touches this pane follows
    this.documentTaps = new TouchGesture(); // the browser's touches on a document, only to know a double tap
    this.target = null; // what the one finger was put down on
    this.own = null; // a one-finger drag of this file's own: {kind: "mpr-depth" | "slide-pan", last, rest}
    this.timer = null;
    this._onStart = (event) => this._start(event);
    this._onMove = (event) => this._move(event);
    this._onEnd = (event) => this._end(event);
    this._onCancel = (event) => this._cancel(event);
    this._onGesture = (event) => event.preventDefault();
    const opts = { passive: false };
    this.area.addEventListener("touchstart", this._onStart, opts);
    this.area.addEventListener("touchmove", this._onMove, opts);
    this.area.addEventListener("touchend", this._onEnd, opts);
    this.area.addEventListener("touchcancel", this._onCancel, opts);
    // Safari's pinch zoom of the page.
    for (const type of ["gesturestart", "gesturechange", "gestureend"]) this.area.addEventListener(type, this._onGesture, opts);
  }

  destroy() {
    const opts = { passive: false };
    this.area.removeEventListener("touchstart", this._onStart, opts);
    this.area.removeEventListener("touchmove", this._onMove, opts);
    this.area.removeEventListener("touchend", this._onEnd, opts);
    this.area.removeEventListener("touchcancel", this._onCancel, opts);
    for (const type of ["gesturestart", "gesturechange", "gestureend"]) this.area.removeEventListener(type, this._onGesture, opts);
    this._clearTimer();
    this.gesture = new TouchGesture();
    this.documentTaps = new TouchGesture();
    this.ids.clear();
    this.own = null;
  }

  _clearTimer() {
    if (this.timer) this.win.clearTimeout(this.timer);
    this.timer = null;
  }

  // A touch on a document stays the browser's, but for the second tap of a double tap: it is a double click there too (not
  // every browser makes one of it), and the browser doesn't select a word or make its own.
  _followDocument(event) {
    const taps = this.documentTaps;
    // A touch that ended without an end (its element left the page).
    const now = new Set(Array.from(event.touches, (t) => t.identifier));
    if (event.type === "touchstart" && [...taps.touches.keys()].some((id) => !now.has(id))) taps.cancel();
    for (const touch of Array.from(event.changedTouches)) {
      const { identifier: id, clientX: x, clientY: y, target } = touch;
      if (event.type === "touchstart") {
        if (target && target.closest && target.closest(TOUCH_DOCUMENT) && !target.closest(TOUCH_CONTROL)) taps.down(id, x, y, event.timeStamp);
      } else if (event.type === "touchmove") {
        taps.move(id, x, y);
      } else if (event.type === "touchend") {
        // Held longer, it selects text.
        if (taps.start && event.timeStamp - taps.start.t >= TOUCH_LONG_PRESS_MS) taps.longPressDue(taps.seq);
        const tap = taps.up(id, x, y, event.timeStamp).find((one) => one.type === "tap" && one.count === 2);
        if (!tap || !event.cancelable) continue;
        event.preventDefault();
        this._mouse("dblclick", target, tap.at, { detail: 2 });
      } else {
        taps.cancel();
      }
    }
  }

  _start(event) {
    this._followDocument(event);
    // A touch this pane followed that is gone without an end (its element left the page): what it did ends.
    const now = new Set(Array.from(event.touches, (t) => t.identifier));
    if ([...this.ids].some((id) => !now.has(id))) {
      this.ids.clear();
      this._run(this.gesture.cancel());
    }
    for (const touch of Array.from(event.changedTouches)) {
      if (!this.gesture.busy) {
        const target = touch.target && touch.target.closest ? touch.target : event.target;
        if (target && target.closest && target.closest(TOUCH_PASS_THROUGH)) continue;
        this.target = target;
      }
      this.ids.add(touch.identifier);
      this._run(this.gesture.down(touch.identifier, touch.clientX, touch.clientY, event.timeStamp));
    }
    if (!this.ids.size) return;
    event.preventDefault();
    if (this.gesture.state === "pending") {
      this._clearTimer();
      const seq = this.gesture.seq;
      this.timer = this.win.setTimeout(() => {
        this.timer = null;
        this._run(this.gesture.longPressDue(seq));
      }, TOUCH_LONG_PRESS_MS);
    }
  }

  _move(event) {
    this._followDocument(event);
    const moved = Array.from(event.changedTouches).filter((touch) => this.ids.has(touch.identifier));
    this._run(this.gesture.moveAll(moved.map((touch) => ({ id: touch.identifier, x: touch.clientX, y: touch.clientY }))));
    if (moved.length) event.preventDefault();
    if (this.gesture.state !== "pending") this._clearTimer();
  }

  _end(event) {
    this._followDocument(event);
    let mine = false;
    for (const touch of Array.from(event.changedTouches)) {
      if (!this.ids.delete(touch.identifier)) continue;
      mine = true;
      this._run(this.gesture.up(touch.identifier, touch.clientX, touch.clientY, event.timeStamp));
    }
    // No mouse events of the browser's, and no click, for a touch this pane took.
    if (mine && event.cancelable) event.preventDefault();
    if (this.gesture.state !== "pending") this._clearTimer();
  }

  _cancel(event) {
    this._followDocument(event);
    if (!Array.from(event.changedTouches).some((touch) => this.ids.has(touch.identifier))) return;
    this.ids.clear();
    this._clearTimer();
    this._run(this.gesture.cancel());
  }

  // ---- what happened, as the pane's mouse events and calls ----

  _run(actions) {
    for (const action of actions) {
      if (this.c.destroyed) return;
      this[`_${action.type}`](action);
    }
  }

  // The element at a point of the window: what a mouse there would have its events on.
  _at(at) {
    const el = at && this.doc.elementFromPoint(at.x, at.y);
    return el || this.doc.documentElement;
  }

  // A mouse event of the left button, made as the browser would make it of a mouse.
  _mouse(type, target, at, { buttons = 0, detail = 0, button = 0, relatedTarget = null } = {}) {
    const MouseEventOf = this.win.MouseEvent;
    const event = new MouseEventOf(type, {
      bubbles: type !== "mouseenter" && type !== "mouseleave",
      cancelable: true,
      composed: true,
      view: this.win,
      clientX: at.x,
      clientY: at.y,
      screenX: at.x,
      screenY: at.y,
      button,
      buttons,
      detail,
      relatedTarget,
    });
    (target && target.isConnected ? target : this._at(at)).dispatchEvent(event);
    return event;
  }

  // A mouse is over a point before it presses there: what follows the pointer (the next point of a measurement being
  // drawn) is there too.
  _over(target, at) {
    this._mouse("mousemove", target, at);
  }

  // A press (or a double click), with a measurement's handles larger targets for a finger.
  _down(target, at, detail, type = "mousedown") {
    const overlay = this.c.measureOverlay;
    if (overlay) overlay.byFinger = true;
    try {
      this._mouse(type, target, at, { buttons: type === "mousedown" ? 1 : 0, detail });
    } finally {
      if (overlay) overlay.byFinger = false;
    }
  }

  _tap({ at, count }) {
    const target = this.target;
    this._over(target, at);
    this._down(target, at, count);
    this._mouse("mouseup", target, at, { detail: count });
    this._mouse("click", target, at, { detail: count });
    if (count === 2) this._down(target, at, 2, "dblclick");
    this._leave(at);
  }

  _press({ at }) {
    const target = this.target;
    this._over(target, at);
    this._down(target, at, 1);
    const kind = this.c.touchDragKind ? this.c.touchDragKind(target) : null;
    if (kind) {
      // The pane is picked as by any press; the drag is this file's own.
      this.c.dragState = null;
      this.own = { kind, last: at, rest: 0 };
    }
  }

  _drag({ at }) {
    const own = this.own;
    if (!own) {
      this._mouse("mousemove", this._at(at), at, { buttons: 1 });
      return;
    }
    if (own.kind === "mpr-depth") {
      own.rest += at.y - own.last.y;
      own.last = at;
      const step = this.c.touchScrollStepPx || TOUCH_SLOP_PX;
      while (Math.abs(own.rest) >= step) {
        const direction = own.rest > 0 ? 1 : -1;
        own.rest -= direction * step;
        this.c.touchDepthStep(direction);
      }
      return;
    }
    // slide-pan: a pinch of one finger.
    const from = { mid: own.last, dist: 1 };
    own.last = at;
    this.c.touchPinch(from, { mid: at, dist: 1 });
  }

  _release({ at }) {
    this.own = null;
    this._mouse("mouseup", this._at(at), at);
    this._leave(at);
  }

  // A drag that a second finger or a cancel ends: a shape it had begun is dropped, then it is released.
  _abort({ at }) {
    this.own = null;
    const overlay = this.c.measureOverlay;
    if (overlay && overlay.dropUnfinished) overlay.dropUnfinished();
    if (this.c.segmentTool) this.c.segmentTool.dropUnfinished();
    const where = at || { x: 0, y: 0 };
    this._mouse("mouseup", this._at(where), where);
    this._leave(where);
  }

  _longPress({ at }) {
    const target = this.target;
    this._over(target, at);
    this._mouse("contextmenu", target, at, { button: 2 });
  }

  _pinchStart() {
    if (typeof this.c.onActivate === "function") this.c.onActivate(this.c.index);
    // A measurement half made by taps is not left behind.
    const overlay = this.c.measureOverlay;
    if (overlay && overlay.dropUnfinished) overlay.dropUnfinished();
    if (this.c.segmentTool) this.c.segmentTool.dropUnfinished();
  }

  _pinch({ from, to }) {
    this.c.touchPinch(from, to);
  }

  _pinchEnd() {
    if (this.c.touchPinchEnd) this.c.touchPinchEnd();
  }

  // The finger is off the pane: what shows only while a pointer is over it (the value under it) goes.
  _leave(at) {
    this._mouse("mouseout", this.area, at, { relatedTarget: null });
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { TouchGesture, TOUCH_SLOP_PX, TOUCH_LONG_PRESS_MS, TOUCH_DOUBLE_TAP_MS, TOUCH_DOUBLE_TAP_PX, TOUCH_PASS_THROUGH };
}

// What other files use.
Object.assign(DV, { TouchInput, TouchGesture });
})((globalThis.DV = globalThis.DV || {}));
