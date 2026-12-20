// The diagnostics panel's numbers (src/viewer/diagnostics.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { timingsOf, readyOf, aboutHtml } = require("../src/viewer/diagnostics.js");

const named = (entry) => timingsOf(entry).map(({ label, ms }) => [label, ms]);

test("the parts of an opening that were measured, and no others", () => {
  assert.deepEqual(named({}), []);
  assert.deepEqual(named({ initMs: 0, metadataMs: 40 }), [["Headers", 40]]);
  assert.deepEqual(named({ initMs: 120, metadataMs: 40, lastImageMs: 9 }), [["Start", 120], ["Headers", 40], ["Last image", 9]]);
  // A source that fetches and unpacks the study itself says how long that took of it.
  assert.deepEqual(named({ metadataMs: 100, retrieveMs: 60, decompressMs: 15 }), [["Retrieval", 60], ["Unpacking", 15], ["Headers", 25]]);
  assert.deepEqual(named({ metadataMs: 50, retrieveMs: 60, decompressMs: 15 })[2], ["Headers", 0]);
});

const image = (totalFrames, cached = 0, more = {}) => ({ totalFrames, cachedFrames: new Set(Array.from({ length: cached }, (_, i) => i)), ...more });

test("how many frames of a series are ready to show, however they are", () => {
  assert.deepEqual(readyOf({ instances: [image(1, 1), image(8, 3)] }), { ready: 4, total: 9 });
  assert.deepEqual(readyOf({ instances: [image(1, 0, { losslessCached: true }), image(1)] }), { ready: 1, total: 2 });
  assert.deepEqual(readyOf({ instances: [image(1), image(1)], mprVolumeState: { built: true } }), { ready: 2, total: 2 });
  assert.deepEqual(readyOf({ instances: [image(1), image(1)], stackState: { built: true } }), { ready: 2, total: 2 });
  assert.deepEqual(readyOf({ instances: [image(0), image(1, 0, { notRead: true })] }), { ready: 0, total: 0 });
});

test("which version of the viewer it is, and where its licences are", () => {
  const html = aboutHtml("v1.2.3");
  assert.match(html, /dcmnorm Viewer v1\.2\.3, Apache-2\.0/);
  assert.match(html, /href='https:\/\/github\.com\/pohcee\/dcmnorm\/blob\/v1\.2\.3\/viewer\/NOTICE'/);
});
