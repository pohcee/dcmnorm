"use strict";
// startDicomServer refuses a C-STORE without a Study, Series or SOP Instance UID, and tells onStoreRefused, before the
// end of the association. requiredStoreAttributes says what is asked for.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dcmnorm = require("../dcmnorm.js");

const FIXTURE = path.join(__dirname, "..", "..", "..", "test", "files", "sr.dcm");

/** The Implicit VR Little Endian file without its Study Instance UID. */
function withoutStudyUid(bytes) {
  const start = bytes.indexOf(Buffer.from([0x20, 0x00, 0x0d, 0x00]));
  assert.ok(start > 0);
  return Buffer.concat([bytes.subarray(0, start), bytes.subarray(start + 8 + bytes.readUInt32LE(start + 4))]);
}

/** Sends the file twice on one association and gives the statuses and all that the server reported, in order. */
async function send(folder, file, onStoreRefused, required) {
  const events = [];
  let ended;
  const end = new Promise((resolve) => { ended = resolve; });
  const server = dcmnorm.startDicomServer(0, path.join(folder, "cache"), "REF-SCP", null, 3000,
    async () => "[]", async () => "false",
    async (err, storedJson) => {
      events.push({ complete: JSON.parse(storedJson) });
      return "";
    },
    (err, line) => {
      events.push({ log: line });
      if (/ended with no C-STORE|before ending/.test(line)) ended();
    },
    null, null, null, null, null, null,
    onStoreRefused && ((err, refusalJson) => {
      assert.equal(err, null);
      events.push({ refusal: JSON.parse(refusalJson) });
      return onStoreRefused();
    }),
    required);
  try {
    const results = await dcmnorm.storeScu(`127.0.0.1:${server.localPort}`, [file, file],
      { callingAeTitle: "REF-SCU", calledAeTitle: "REF-SCP", neverTranscode: true });
    await end;
    return { statuses: results.map((result) => result.status), events };
  } finally {
    server.close();
  }
}

async function main() {
  assert.equal(dcmnorm.supportsStoreRefusals(), true);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-node-refused-"));
  const unhandled = [];
  process.on("unhandledRejection", (error) => unhandled.push(error));
  try {
    const file = path.join(folder, "no-study.dcm");
    fs.writeFileSync(file, withoutStudyUid(fs.readFileSync(FIXTURE)));

    // Whatever the callback does, the answer is the same and every refusal comes before the association's end.
    for (const callback of [
      async () => "",
      () => undefined,
      () => { throw new Error("thrown"); },
      async () => { throw new Error("rejected"); },
      () => new Promise(() => {}),
    ]) {
      const { statuses, events } = await send(folder, file, callback);
      assert.deepEqual(statuses, [0xc000, 0xc000]);
      const refusals = events.filter((event) => event.refusal).map((event) => event.refusal);
      assert.equal(refusals.length, 2);
      const { peer, sopClassUid, sopInstanceUid, seriesInstanceUid, ...rest } = refusals[0];
      assert.deepEqual(rest, {
        status: 0xc000,
        error: "missing attribute: StudyInstanceUID",
        missingAttributes: ["StudyInstanceUID"],
        studyInstanceUid: null,
        callingAeTitle: "REF-SCU",
        calledAeTitle: "REF-SCP",
      });
      for (const uid of [sopClassUid, sopInstanceUid, seriesInstanceUid]) assert.match(uid, /^[\d.]+$/);
      const released = events.findIndex((event) => event.log === `association with ${peer} released`);
      assert.ok(released > events.findLastIndex((event) => event.refusal), "refusals come first");
      assert.ok(!events.some((event) => event.complete));
    }

    // Kept on request, and refused without a callback.
    const kept = await send(folder, file, async () => "", []);
    assert.deepEqual(kept.statuses, [0, 0]);
    assert.ok(!kept.events.some((event) => event.refusal));
    assert.deepEqual((await send(folder, file, null)).statuses, [0xc000, 0xc000]);
    assert.deepEqual((await send(folder, FIXTURE, null)).statuses, [0, 0]);
    await assert.rejects(send(folder, file, null, ["NoSuchAttribute"]), /NoSuchAttribute/);

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
  console.log("store refused test passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
