// Release load check for a freshly built addon (build-in-docker.sh, and the macOS and Windows builds in .github/workflows/release.yml).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const b = require("./index.js");

const fixture = path.join(__dirname, "..", "..", "test", "files", "us.dcm");
// H.264 is decoded by the FFmpeg linked into the addon, so decoding it proves FFmpeg is linked in,
// once the `ffmpeg` command is out of reach (below): the library falls back to that command when
// FFmpeg is not linked. MPEG-2 is built in and proves nothing about FFmpeg.
const h264 = path.join(__dirname, "..", "..", "test", "files", "video", "h264", "h264_small.dcm");
const MPEG2_MP_ML = "1.2.840.10008.1.2.4.100";
const EXPLICIT_VR_LE = "1.2.840.10008.1.2.1";

// Remove the directories that hold an `ffmpeg` command from PATH, so that only the linked FFmpeg
// can decode. Only those directories: on Windows an empty PATH can also hide DLLs a process needs
// (the addon is already loaded here, so this is only about the commands it starts).
const withoutFfmpeg = (process.env.PATH || "")
  .split(path.delimiter)
  .filter((dir) => !dir || !["ffmpeg", "ffmpeg.exe"].some((name) => fs.existsSync(path.join(dir, name))));
process.env.PATH = withoutFfmpeg.join(path.delimiter);

(async () => {
  assert.ok(JSON.parse(await b.readJson(fixture)), "readJson returned nothing");
  const mpeg = path.join(os.tmpdir(), "load-check-mpeg2.dcm");
  const back = path.join(os.tmpdir(), "load-check-mpeg2-back.dcm");
  await b.transcode(fixture, mpeg, MPEG2_MP_ML);
  await b.transcode(mpeg, back, EXPLICIT_VR_LE);
  const j = JSON.parse(await b.readJson(back));
  assert.strictEqual(j.TransferSyntaxUID, EXPLICIT_VR_LE);
  const h264Back = path.join(os.tmpdir(), "load-check-h264-back.dcm");
  await b.transcode(h264, h264Back, EXPLICIT_VR_LE);
  const k = JSON.parse(await b.readJson(h264Back));
  assert.strictEqual(k.TransferSyntaxUID, EXPLICIT_VR_LE);
  assert.strictEqual(String(k.NumberOfFrames), "5", "h264_small should decode to its 5 frames");
  console.log("ok: parse + MPEG-2 round trip (built in) + H.264 decode (linked FFmpeg)");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
