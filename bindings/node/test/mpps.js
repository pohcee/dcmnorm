"use strict";
// Modality Performed Procedure Step (DIMSE-N N-CREATE / N-SET) end to end through the addon: startDicomServer's
// onNormalizedRequest keeps the steps it is told about, normalizedScu creates one IN PROGRESS and completes it on
// another association.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dcmnorm = require("../dcmnorm.js");

const MPPS = "1.2.840.10008.3.1.2.3.3";
const pn = (name) => ({ vr: "PN", Value: [{ Alphabetic: name }] });
const str = (vr, value) => ({ vr, Value: [value] });

const inProgress = {
  "00080005": str("CS", "ISO_IR 192"),
  "00080060": str("CS", "CT"),
  "00100010": pn("POE^ÉMILE"),
  "00100020": str("LO", "P1"),
  "00400241": str("AE", "CT1"),
  "00400244": str("DA", "20261114"),
  "00400245": str("TM", "093000"),
  "00400252": str("CS", "IN PROGRESS"),
  "00400253": str("SH", "PPS-1"),
  "00400270": {
    vr: "SQ",
    Value: [{ "00080050": str("SH", "ACC-1"), "0020000D": str("UI", "1.2.826.0.1.3680043.10.3.1"), "00400009": str("SH", "SPS-1") }],
  },
};
const completed = {
  "00400250": str("DA", "20261114"),
  "00400251": str("TM", "094500"),
  "00400252": str("CS", "COMPLETED"),
  "00400340": { vr: "SQ", Value: [{ "0020000E": str("UI", "1.2.826.0.1.3680043.10.3.2") }] },
};

function startServer(onNormalizedRequest, normalizedSopClasses) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-node-mpps-"));
  const server = dcmnorm.startDicomServer(
    0,
    cache,
    "MPPS-SCP",
    null,
    3000,
    async () => "[]",
    async () => "false",
    async () => "",
    null,
    null,
    null,
    onNormalizedRequest,
    normalizedSopClasses,
  );
  return {
    destination: `127.0.0.1:${server.localPort}`,
    close() {
      server.close();
      fs.rmSync(cache, { recursive: true, force: true });
    },
  };
}

async function main() {
  assert.equal(dcmnorm.supportsNormalizedServices(), true);
  assert.equal(require("../index.js").supportsNormalizedServices(), true);
  assert.equal(typeof dcmnorm.normalizedScu, "function");

  // A stateless SCP: the callback owns the steps.
  const steps = new Map();
  const requests = [];
  const server = startServer(async (err, requestJson) => {
    if (err) throw err;
    const request = JSON.parse(requestJson);
    requests.push(request);
    if (request.callingAeTitle === "THROWS") throw new Error("database unavailable");
    if (request.callingAeTitle === "REJECTS") return Promise.reject(new Error("no"));
    if (request.callingAeTitle === "GARBAGE") return "not json";
    if (request.callingAeTitle === "OBJECT") return { status: 0 };
    if (request.callingAeTitle === "NO-STATUS") return "{}";
    if (request.command === "N-CREATE") {
      if (steps.has(request.sopInstanceUid)) return JSON.stringify({ status: 0x0111, errorComment: "duplicate" });
      steps.set(request.sopInstanceUid, request.dataset);
      return JSON.stringify({ status: 0, dataset: { "00400252": request.dataset["00400252"] } });
    }
    const step = steps.get(request.sopInstanceUid);
    if (!step) return JSON.stringify({ status: 0x0112, errorComment: "no such step" });
    if (step["00400252"].Value[0] !== "IN PROGRESS") {
      return JSON.stringify({ status: 0xc310, errorComment: "step is no longer in progress" });
    }
    Object.assign(step, request.dataset);
    return JSON.stringify({ status: 0 });
  });
  try {
    const options = { callingAeTitle: "CT1", calledAeTitle: "MPPS-SCP", timeoutMs: 10000 };
    const created = await dcmnorm.normalizedScu(
      server.destination,
      JSON.stringify({ command: "N-CREATE", sopClassUid: MPPS, dataset: inProgress }),
      options,
    );
    assert.equal(created.status, 0);
    assert.match(created.sopInstanceUid, /^2\.25\.\d+$/);
    assert.equal(created.errorComment, null);
    assert.equal(created.dataset["00400252"].Value[0], "IN PROGRESS");

    const request = requests[0];
    assert.equal(request.command, "N-CREATE");
    assert.equal(request.sopClassUid, MPPS);
    assert.equal(request.sopInstanceUid, created.sopInstanceUid, "the callback saw the UID the response names");
    assert.equal(request.callingAeTitle, "CT1");
    assert.equal(request.calledAeTitle, "MPPS-SCP");
    assert.match(request.peer, /^127\.0\.0\.1:\d+$/);
    assert.equal(request.dataset["00100010"].Value[0].Alphabetic, "POE^ÉMILE");
    assert.equal(request.dataset["00400270"].Value[0]["00080050"].Value[0], "ACC-1");

    // N-SET on a new association (every normalizedScu call is one), Implicit VR Little Endian this time.
    const set = await dcmnorm.normalizedScu(
      server.destination,
      JSON.stringify({ command: "N-SET", sopClassUid: MPPS, sopInstanceUid: created.sopInstanceUid, dataset: completed }),
      { ...options, transferSyntaxes: ["1.2.840.10008.1.2"] },
    );
    assert.deepEqual(set, { status: 0, sopInstanceUid: created.sopInstanceUid, dataset: {}, errorComment: null });
    assert.equal(requests[1].command, "N-SET");
    assert.equal(requests[1].dataset["00400340"].Value[0]["0020000E"].Value[0], "1.2.826.0.1.3680043.10.3.2");
    assert.equal(steps.get(created.sopInstanceUid)["00400252"].Value[0], "COMPLETED");

    // The callback's own failure statuses reach the requestor.
    const again = await dcmnorm.normalizedScu(
      server.destination,
      JSON.stringify({ command: "N-SET", sopClassUid: MPPS, sopInstanceUid: created.sopInstanceUid, dataset: completed }),
      options,
    );
    assert.equal(again.status, 0xc310);
    assert.equal(again.errorComment, "step is no longer in progress");
    const own = await dcmnorm.normalizedScu(
      server.destination,
      JSON.stringify({ command: "N-CREATE", sopClassUid: MPPS, sopInstanceUid: "1.2.826.0.1.3680043.10.3.9", dataset: inProgress }),
      options,
    );
    assert.equal(own.status, 0);
    assert.equal(own.sopInstanceUid, "1.2.826.0.1.3680043.10.3.9");

    // A throw, a rejection, or an answer that isn't a JSON string with a status: 0x0110, promptly.
    for (const callingAeTitle of ["THROWS", "REJECTS", "GARBAGE", "OBJECT", "NO-STATUS"]) {
      const started = Date.now();
      const failed = await dcmnorm.normalizedScu(
        server.destination,
        JSON.stringify({ command: "N-CREATE", sopClassUid: MPPS, dataset: inProgress }),
        { ...options, callingAeTitle },
      );
      assert.equal(failed.status, 0x0110, callingAeTitle);
      assert.ok(Date.now() - started < 2500, `${callingAeTitle} answered promptly`);
    }

    // A SOP class not listed: 0x0122 without calling back.
    const before = requests.length;
    const unlisted = await dcmnorm.normalizedScu(
      server.destination,
      JSON.stringify({ command: "N-CREATE", sopClassUid: "1.2.840.10008.5.1.4.34.6.1", dataset: {} }),
      options,
    );
    assert.equal(unlisted.status, 0x0122);
    assert.equal(requests.length, before);

    // Bad requests reject before anything is sent.
    await assert.rejects(dcmnorm.normalizedScu(server.destination, "{}", options), /command/);
    await assert.rejects(
      dcmnorm.normalizedScu(server.destination, JSON.stringify({ command: "N-SET", sopClassUid: MPPS }), options),
      /Requested SOP Instance UID/,
    );
  } finally {
    server.close();
  }

  // A callback that never settles: answered 0x0110 after the idle timeout.
  const hanging = startServer(() => new Promise(() => {}));
  try {
    const started = Date.now();
    const late = await dcmnorm.normalizedScu(
      hanging.destination,
      JSON.stringify({ command: "N-CREATE", sopClassUid: MPPS, dataset: inProgress }),
      { timeoutMs: 15000 },
    );
    assert.equal(late.status, 0x0110);
    assert.ok(Date.now() - started >= 2500, "after the idle timeout");
  } finally {
    hanging.close();
  }

  // Without onNormalizedRequest, MPPS is not negotiated (exactly as before; the list alone does nothing).
  const plain = startServer(null, [MPPS]);
  try {
    await assert.rejects(
      dcmnorm.normalizedScu(plain.destination, JSON.stringify({ command: "N-CREATE", sopClassUid: MPPS, dataset: inProgress }), {
        timeoutMs: 10000,
      }),
      /presentation context/i,
    );
    // The rest of the SCP is unchanged.
    assert.equal(await dcmnorm.echoScu(plain.destination), 0);
  } finally {
    plain.close();
  }
  console.log("mpps: ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
