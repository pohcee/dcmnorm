// Release load check for a freshly built addon (build-in-docker.sh, and the macOS and Windows builds in .github/workflows/release.yml).
const assert = require("assert");
const os = require("os");
const path = require("path");
const b = require("./index.js");

const fixture = path.join(__dirname, "..", "..", "test", "files", "us.dcm");
// Each video codec is a feature, and an addon built without one would load all the same.
const videos = ["h264", "hevc"].map((codec) =>
  path.join(__dirname, "..", "..", "test", "files", "video", codec, `${codec}_small.dcm`));
const MPEG2_MP_ML = "1.2.840.10008.1.2.4.100";
const EXPLICIT_VR_LE = "1.2.840.10008.1.2.1";

(async () => {
  assert.ok(JSON.parse(await b.readJson(fixture)), "readJson returned nothing");
  const mpeg = path.join(os.tmpdir(), "load-check-mpeg2.dcm");
  const back = path.join(os.tmpdir(), "load-check-mpeg2-back.dcm");
  await b.transcode(fixture, mpeg, MPEG2_MP_ML);
  await b.transcode(mpeg, back, EXPLICIT_VR_LE);
  const j = JSON.parse(await b.readJson(back));
  assert.strictEqual(j.TransferSyntaxUID, EXPLICIT_VR_LE);
  for (const video of videos) {
    await b.transcode(video, back, EXPLICIT_VR_LE);
    const k = JSON.parse(await b.readJson(back));
    assert.strictEqual(k.TransferSyntaxUID, EXPLICIT_VR_LE, video);
    assert.strictEqual(String(k.NumberOfFrames), "5", `${video} should decode to its 5 frames`);
  }
  console.log("ok: parse + MPEG-2 round trip + H.264 and HEVC decode");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
