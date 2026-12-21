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

// ---- CineClock: a cine that isn't a video never skips a frame --------------------------------------------------------

// Plays `ms` of a 30 fps cine in ticks of `tick` ms; ready(frame, now) says what is decoded. Returns the frames drawn.
function play(clock, ms, ready, tick = 5, from = 0) {
  const drawn = [];
  for (let now = from; now <= from + ms; now += tick) {
    const frame = clock.due(now, clock.frame, (f) => ready(f, now));
    if (frame !== null) drawn.push(frame);
  }
  return drawn;
}

test("CineClock: it waits until about a second ahead is decoded, then moves at its rate", () => {
  const clock = new V.CineClock(0, 90, 30, 0);
  // Frames come in one per 20 ms from 0 (decoding 50 fps): 30 ahead are there at 600 ms.
  const drawn = play(clock, 2000, (f, now) => f <= now / 20);
  assert.equal(clock.firstMoveAt, 600);
  assert.equal(drawn[0], 1);
  assert.equal(clock.skipped, 0);
  assert.equal(clock.stalls, 0);
  // From 600 ms on, one frame each 33.3 ms: 1400 ms of 30 fps.
  assert.ok(Math.abs(drawn.length - 1400 / (1000 / 30)) <= 1, `${drawn.length}`);
  assert.deepEqual(drawn, drawn.map((_, i) => i + 1), "each frame in turn");
});

test("CineClock: a loop shorter than a second waits for all of it", () => {
  const clock = new V.CineClock(0, 10, 30, 0);
  assert.equal(clock.due(0, 0, (f) => f < 9), null);
  assert.equal(clock.waitingFor, 9);
  assert.equal(clock.buffering, true);
  assert.equal(clock.due(5, 0, () => true), 1);
  assert.equal(clock.buffering, false);
});

test("CineClock: when decoding falls behind it stalls, buffers a little and goes on; nothing is dropped", () => {
  const clock = new V.CineClock(0, 300, 30, 0);
  // Decoding runs at 20 fps once the first second is there: playing at 30 catches up with it again and again.
  const decoded = (now) => 30 + Math.max(0, now - 1000) / 50;
  const drawn = play(clock, 8000, (f, now) => f <= decoded(now), 5, 1000);
  assert.equal(clock.skipped, 0);
  assert.ok(clock.stalls > 0);
  assert.ok(clock.stalledMs > 0);
  assert.deepEqual(drawn, drawn.map((_, i) => i + 1), "each frame in turn, none left out");
  // The rate it keeps is decoding's: 20 fps for the 8 s, never past the last decoded frame (190).
  assert.ok(drawn.length > 190 - 15 && drawn.length <= 190, `${drawn.length}`);
});

test("CineClock: the reader moving the frame buffers from there", () => {
  const clock = new V.CineClock(0, 100, 30, 0);
  play(clock, 500, () => true);
  assert.equal(clock.due(600, 50, (f) => f !== 52), null);
  assert.equal(clock.frame, 50);
  assert.equal(clock.waitingFor, 52);
  assert.equal(clock.due(610, 50, () => true), 51);
});

test("CineClock: maxLead caps how far ahead it waits for (a slab window holds only so many)", () => {
  const clock = new V.CineClock(0, 300, 30, 0);
  assert.equal(clock.due(0, 0, (f) => f <= 8, 8), 1);
});
