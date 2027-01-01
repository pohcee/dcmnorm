const test = require("node:test");
const assert = require("node:assert/strict");
require("../src/viewer/time-volumes.js");
const { limitFor } = globalThis.DV.TimeVolumes;
const GIB = 1024 ** 3;
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

test("a phone or a tablet holds only the volume that is shown and the next, whatever it says of itself", () => {
  const none = { isTouch: false, gpu: "unknown" };
  assert.equal(limitFor({ ...none, navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone", maxTouchPoints: 5 } }), 0);
  assert.equal(limitFor({ ...none, navigator: { userAgent: MAC, platform: "MacIntel", maxTouchPoints: 5 } }), 0, "an iPad that says it is a Mac, with a mouse");
  assert.equal(limitFor({ ...none, navigator: { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)", deviceMemory: 8 } }), 0);
  assert.equal(limitFor({ ...none, isTouch: true, navigator: {} }), 0);
});

test("a computer's limit is by its memory, where the browser says it, and its GPU", () => {
  assert.equal(limitFor({ isTouch: false, gpu: "unknown", navigator: { userAgent: MAC, platform: "MacIntel", maxTouchPoints: 0 } }), 2 * GIB);
  assert.equal(limitFor({ isTouch: false, gpu: "discrete", navigator: { deviceMemory: 8 } }), 4 * GIB);
  assert.equal(limitFor({ isTouch: false, gpu: "discrete", navigator: { deviceMemory: 4 } }), GIB);
  assert.equal(limitFor({ isTouch: false, gpu: "integrated", navigator: { deviceMemory: 8, platform: "Win32", maxTouchPoints: 10 } }), 2 * GIB);
});
