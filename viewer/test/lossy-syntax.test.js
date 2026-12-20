// Which transfer syntaxes say that an image was compressed with loss (PS3.5 Table A-1, PS3.6 Annex A): the "Lossy" word
// (src/viewer/lib/utils.js isLossyImage), the image-quality HUD (lossySourceSyntax) and the import scan and Secondary
// Capture (src/core/import/dicom.js LOSSY_TS). A syntax that is lossy by its process says so by itself; one that may be
// lossless or lossy says so only with Lossy Image Compression (0028,2110) "01"; a lossless one never does by its syntax.
// Run: cd viewer && node --test test/lossy-syntax.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

globalThis.DV = globalThis.DV || {};
const U = require("../src/viewer/lib/utils.js");

const T = "1.2.840.10008.1.2";
const LOSSY = ["4.50", "4.51", "4.52", "4.53", "4.54", "4.55", "4.56", "4.59", "4.60", "4.61", "4.62", "4.63", "4.64", "4.81",
  "4.100", "4.101", "4.102", "4.103", "4.104", "4.105", "4.106", "4.107", "4.108", "4.111",
  "4.100.1", "4.101.1", "4.102.1", "4.103.1", "4.104.1", "4.105.1", "4.106.1"].map((s) => `${T}.${s}`);
const EITHER = ["4.91", "4.93", "4.94", "4.95", "4.112", "4.203", "4.204", "4.205"].map((s) => `${T}.${s}`);
const LOSSLESS = [T, `${T}.1`, `${T}.2`, `${T}.1.99`, `${T}.5`].concat(
  ["4.57", "4.58", "4.65", "4.66", "4.70", "4.80", "4.90", "4.92", "4.110", "4.201", "4.202"].map((s) => `${T}.4.${s.slice(2)}`));

let LOSSY_TS;
test.before(async () => {
  ({ LOSSY_TS } = await import("../src/core/import/dicom.js"));
});

const cases = [...LOSSY.map((ts) => [ts, "lossy"]), ...EITHER.map((ts) => [ts, "either"]), ...LOSSLESS.map((ts) => [ts, "lossless"])];
for (const [ts, kind] of cases) {
  test(`${ts} (${kind})`, () => {
    const plain = { TransferSyntaxUID: ts };
    const said = { TransferSyntaxUID: ts, LossyImageCompression: "01" };
    const denied = { TransferSyntaxUID: ts, LossyImageCompression: "00" };
    assert.equal(U.isLossyTransferSyntax(ts), kind === "lossy", "lossy by its syntax alone");
    assert.equal(U.isLossyImage(plain), kind === "lossy", "the word without (0028,2110)");
    assert.equal(U.isLossyImage(denied), kind === "lossy", "the word with (0028,2110) 00");
    assert.equal(U.isLossyImage(said), true, "the word with (0028,2110) 01, whatever the syntax");
    assert.equal(U.lossySourceSyntax(plain), kind === "lossy" ? ts : null, "the stored file, without (0028,2110)");
    assert.equal(U.lossySourceSyntax(said), kind === "lossless" ? null : ts, "the stored file, with (0028,2110) 01");
    assert.equal(LOSSY_TS.has(ts), kind === "lossy", "the import scan's set");
  });
}

test("no metadata says nothing", () => {
  assert.equal(U.isLossyImage(null), false);
  assert.equal(U.lossySourceSyntax(null), null);
  assert.equal(U.lossySourceSyntax({}), null);
});
