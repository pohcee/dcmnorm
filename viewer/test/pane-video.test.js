"use strict";
// Run: cd viewer && node --test test/pane-video.test.js   what a pane takes over from a video's stream, what it says about
// damage, and the clock that playing goes by.
const test = require("node:test");
const assert = require("node:assert/strict");
const V = require("../src/viewer/pane-video.js");

const status = (over = {}) => ({ frames: 30, declaredFrames: 30, frameRate: 30, incomplete: null, damagedFrames: [], ...over });

test("a video is opened once, and only a source that decodes videos is asked", () => {
  assert.equal(V.needsOpen({}, "1", { sopInstanceUID: "2" }), false);
  assert.equal(V.needsOpen({ isVideo: () => false }, "1", { sopInstanceUID: "2" }), false);
  assert.equal(V.needsOpen({ isVideo: () => true, videoStatus: () => null }, "1", { sopInstanceUID: "2" }), true);
  // The source has read the stream (for a thumbnail), this instance's info has not heard of it.
  assert.equal(V.needsOpen({ isVideo: () => true, videoStatus: () => status() }, "1", { sopInstanceUID: "2" }), true);
  const opened = { sopInstanceUID: "2", numberOfFrames: 999 };
  V.applyInfo(opened, null, { frames: 36, frameRate: null });
  assert.equal(V.needsOpen({ isVideo: () => true, videoStatus: () => status() }, "1", opened), false);
});

test("the stream's frame count and rate are taken over", () => {
  const instance = { numberOfFrames: "600" };
  const metadata = { NumberOfFrames: "600" };
  assert.equal(V.applyInfo(instance, metadata, { frames: 598, frameRate: 25 }), true);
  assert.deepEqual(instance, { numberOfFrames: 598, videoFrameRate: 25 });
  assert.equal(metadata.NumberOfFrames, 598);
  assert.equal(V.applyInfo(instance, metadata, { frames: 598, frameRate: null }), false);
});

test("the note names the damaged frame on screen, else lists what is damaged or missing", () => {
  assert.equal(V.note(null, 0), null);
  assert.equal(V.note(status(), 0), null);
  const damaged = [{ frameIndex: 11, reason: "a slice is broken" }];
  assert.equal(V.note(status({ damagedFrames: damaged }), 11), "Frame 12 is damaged and can't be shown: a slice is broken.");
  assert.equal(V.note(status({ damagedFrames: damaged }), 3), "Frame 12 is damaged and can't be shown.");
  // The reason counts frames from 0 and the pane from 1, and both are in one sentence.
  const predicted = [{ frameIndex: 18, reason: "it is predicted from frame 17, which is damaged" }];
  assert.equal(V.note(status({ damagedFrames: predicted }), 18), "Frame 19 is damaged and can't be shown: it is predicted from frame 18, which is damaged.");
  assert.equal(V.damageOf(status({ damagedFrames: predicted }), 17), null);
  const many = [1, 2, 3, 4, 5, 6, 7].map((frameIndex) => ({ frameIndex, reason: "x" }));
  assert.equal(V.note(status({ damagedFrames: many }), 20), "7 frames are damaged and can't be shown: 2, 3, 4, 5, 6 and 2 more.");
  assert.equal(V.note(status({ incomplete: "its end is missing", declaredFrames: 40 }), 0), "This video is incomplete: its end is missing. The file says 40 frames, the video has 30.");
});

test("the clock gives each frame at its time, skips the ones it is late for, and loops", () => {
  const clock = new V.PlaybackClock(8, 10, 25, 1000);
  assert.equal(clock.due(1039, 8), null);
  assert.equal(clock.due(1040, 8), 9);
  assert.equal(clock.due(1060, 9), null);
  assert.equal(clock.due(1080, 9), 0); // around the end
  assert.equal(clock.due(1240, 0), 4); // 160 ms late: frames 1, 2 and 3 are dropped
  assert.equal(clock.skipped, 3);
  assert.equal(clock.shown, 3);
  // The reader scrolled to frame 7: playing goes on from there.
  assert.equal(clock.due(1250, 7), null);
  assert.equal(clock.due(1290, 7), 8);
});

test("a frame that is not ready: the newest ready one before it, if it was not shown", () => {
  const clock = new V.PlaybackClock(0, 10, 10, 0);
  const ready = new Set([1, 2, 5]);
  const due = (now, current) => clock.due(now, current, (k) => ready.has(k));
  assert.equal(due(400, 0), 2); // 4 is due
  assert.deepEqual([clock.shown, clock.skipped, clock.waitingFor], [1, 1, null]);
  assert.equal(due(450, 2), null); // 4 again: 2 was shown
  assert.equal(clock.waitingFor, 6); // 150 ms on
  assert.equal(due(500, 2), 5); // in time after all
  assert.equal(clock.waitingFor, null);
});

test("however slow decoding is, playing goes on from the frame that it waits for", () => {
  // Ten frames decoded in a second, 100 wanted: each wait's frame is ready 400 ms later, with the next three.
  const clock = new V.PlaybackClock(0, 1000, 100, 0);
  const readyAt = new Map();
  let current = 0;
  for (let now = 10; now <= 10000; now += 10) {
    const next = clock.due(now, current, (k) => readyAt.has(k) && readyAt.get(k) <= now, 60);
    if (next !== null) current = next;
    else if (clock.waitingFor !== null && !readyAt.has(clock.waitingFor)) for (let k = 0; k < 4; k++) readyAt.set(clock.waitingFor + k, now + 400);
  }
  assert.ok(clock.shown >= 80, `${clock.shown} shown`); // 4 each 400 ms and a little
  assert.ok(clock.skipped > 400, `${clock.skipped} dropped`);
});
