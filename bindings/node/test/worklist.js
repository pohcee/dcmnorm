"use strict";
// Modality Worklist end to end through the addon: startDicomServer's onFindDataset answers a worklist C-FIND
// with findMatches over its own items, and findScu({informationModel: "worklist"}) reads them back with
// their sequences.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dcmnorm = require("../dcmnorm.js");

const pn = (name) => ({ vr: "PN", Value: [{ Alphabetic: name }] });
const str = (vr, value) => ({ vr, Value: [value] });
const empty = (vr) => ({ vr });

function item(name, patientId, modality, station, date) {
  return {
    "00080005": str("CS", "ISO_IR 192"),
    "00080050": str("SH", `ACC-${patientId}`),
    "00100010": pn(name),
    "00100020": str("LO", patientId),
    "0020000D": str("UI", `1.2.826.0.1.3680043.10.9.${patientId.length}`),
    "00400100": {
      vr: "SQ",
      Value: [
        {
          "00080060": str("CS", modality),
          "00400001": str("AE", station),
          "00400002": str("DA", date),
          "00400003": str("TM", "093000"),
          "00400009": str("SH", "SPS-1"),
        },
      ],
    },
  };
}

function query(modality, date) {
  return {
    "00100010": empty("PN"),
    "00100020": empty("LO"),
    "00400100": {
      vr: "SQ",
      Value: [{ "00080060": str("CS", modality), "00400002": date ? str("DA", date) : empty("DA"), "00400001": empty("AE") }],
    },
  };
}

async function main() {
  const items = [
    item("DOE^JANE", "P1", "CT", "CT1", "20261114"),
    item("ROE^RICHARD", "P22", "MR", "MR1", "20261114"),
    item("POE^ÉMILE", "P333", "CT", "CT2", "20261120"),
  ].map((entry) => JSON.stringify(entry));

  // The package entry point (dcmnorm.js over the committed napi loader) exports it.
  assert.equal(typeof dcmnorm.findMatches, "function");
  assert.equal(typeof require("../index.js").findMatches, "function");

  // findMatches on its own.
  const direct = dcmnorm.findMatches(JSON.stringify(query("CT", "20261114-20261115")), items);
  assert.equal(direct.length, 1);
  const first = JSON.parse(direct[0]);
  assert.equal(first["00100010"].Value[0].Alphabetic, "DOE^JANE");
  assert.equal(first["00080050"], undefined, "keys not asked for are pruned");
  assert.ok(Object.keys(first).every((key) => !key.startsWith("0002")), "no file meta group");
  assert.throws(() => dcmnorm.findMatches(JSON.stringify(query("CT", "2026-11-14")), items), /ScheduledProcedureStepStartDate/);

  const requests = [];
  let studyCalls = 0;
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-node-mwl-"));
  const server = dcmnorm.startDicomServer(
    0,
    cache,
    "WL-SCP",
    null,
    null,
    async () => {
      studyCalls += 1;
      return JSON.stringify([{ StudyInstanceUID: "9.9.9", PatientID: "STUDY-ROOT" }]);
    },
    async () => "false",
    async () => "",
    null,
    async (err, requestJson) => {
      if (err) throw err;
      const request = JSON.parse(requestJson);
      requests.push(request);
      if (request.callingAeTitle === "BLOCKED") {
        return JSON.stringify({ status: 0xc000, errorComment: "worklist is not enabled for this station" });
      }
      // Invalid answers: each must fail the query (0xC000), never pass as success or leave it waiting.
      if (request.callingAeTitle === "EMPTY") return "{}";
      if (request.callingAeTitle === "NO-MATCHES") return JSON.stringify({ status: 0 });
      if (request.callingAeTitle === "OBJECT") return { status: 0, matches: [] };
      if (request.callingAeTitle === "NONE") return JSON.stringify({ status: 0, matches: [] });
      return JSON.stringify({ status: 0, matches: dcmnorm.findMatches(JSON.stringify(request.identifier), items).map((m) => JSON.parse(m)) });
    },
  );
  try {
    const destination = `127.0.0.1:${server.localPort}`;
    const matches = await dcmnorm.findScu(destination, {}, {
      callingAeTitle: "CT-ROOM-1",
      calledAeTitle: "WL-SCP",
      informationModel: "worklist",
      identifierJson: JSON.stringify(query("CT", "")),
    });
    const names = matches.map((m) => JSON.parse(m)["00100010"].Value[0].Alphabetic).sort();
    assert.deepEqual(names, ["DOE^JANE", "POE^ÉMILE"]);
    const step = JSON.parse(matches[0])["00400100"].Value[0];
    assert.equal(step["00080060"].Value[0], "CT");
    assert.ok(step["00400001"].Value[0].startsWith("CT"));

    assert.equal(requests[0].sopClassUid, "1.2.840.10008.5.1.4.31");
    assert.equal(requests[0].callingAeTitle, "CT-ROOM-1");
    assert.equal(requests[0].calledAeTitle, "WL-SCP");
    assert.equal(requests[0].identifier["00400100"].Value[0]["00080060"].Value[0], "CT");

    await assert.rejects(
      dcmnorm.findScu(destination, {}, {
        callingAeTitle: "BLOCKED",
        informationModel: "worklist",
        identifierJson: JSON.stringify(query("CT", "")),
      }),
      /0xC000/,
    );

    for (const callingAeTitle of ["EMPTY", "NO-MATCHES", "OBJECT"]) {
      const started = Date.now();
      await assert.rejects(
        dcmnorm.findScu(destination, {}, {
          callingAeTitle,
          informationModel: "worklist",
          identifierJson: JSON.stringify(query("CT", "")),
          timeoutMs: 10000,
        }),
        /0xC000/,
        callingAeTitle,
      );
      assert.ok(Date.now() - started < 5000, `${callingAeTitle} answered promptly`);
    }
    // An explicit zero-match success is still a success.
    assert.deepEqual(
      await dcmnorm.findScu(destination, {}, {
        callingAeTitle: "NONE",
        informationModel: "worklist",
        identifierJson: JSON.stringify(query("CT", "")),
      }),
      [],
    );

    // Cancellable form takes the same options.
    const handle = dcmnorm.startFindScu(destination, {}, {
      callingAeTitle: "MR-ROOM",
      informationModel: "worklist",
      identifierJson: JSON.stringify(query("MR", "20261114")),
    });
    const mr = await handle.result();
    assert.equal(mr.length, 1);

    // Study Root still goes to onFind (and not to onFindDataset).
    const datasetCalls = requests.length;
    const studies = await dcmnorm.findScu(destination, { PatientID: "X" }, { callingAeTitle: "T" });
    assert.equal(studyCalls, 1);
    assert.equal(requests.length, datasetCalls, "onFindDataset was not called");
    assert.equal(studies.length, 1);
    assert.ok(JSON.stringify(studies[0]).includes("9.9.9"), JSON.stringify(studies));
  } finally {
    server.close();
    fs.rmSync(cache, { recursive: true, force: true });
  }
  await hangingCallbacksFreeTheirWorkers();
  console.log("worklist: ok");
}

// An onFindDataset Promise that never settles: the SCP gives up after its idle timeout (0xC000) and the native worker
// stops waiting for the Promise, so it does not keep one of the SCP's limited callback workers (64) busy. With more
// hanging queries than workers at once, the extra ones are refused 0xA700 rather than piling up threads; once those
// time out, a new query gets a worker again.
async function hangingCallbacksFreeTheirWorkers() {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-node-mwl-hang-"));
  let calls = 0;
  const server = dcmnorm.startDicomServer(
    0,
    cache,
    "WL-SCP",
    null,
    1500,
    async () => "[]",
    async () => "false",
    async () => "",
    null,
    async () => {
      calls += 1;
      return new Promise(() => {});
    },
  );
  // startFindScu runs each query on its own thread (findScu shares libuv's small pool), so all 70 are in flight at once.
  const ask = () =>
    dcmnorm
      .startFindScu(`127.0.0.1:${server.localPort}`, {}, {
        callingAeTitle: "HANG",
        informationModel: "worklist",
        identifierJson: JSON.stringify(query("CT", "")),
        timeoutMs: 10000,
      })
      .result()
      .then(
        () => "success",
        (error) => (/0xA700/.test(error.message) ? "A700" : /0xC000/.test(error.message) ? "C000" : error.message),
      );
  try {
    const first = await Promise.all(Array.from({ length: 70 }, ask));
    const timedOut = first.filter((r) => r === "C000").length;
    const refused = first.filter((r) => r === "A700").length;
    assert.equal(timedOut + refused, 70, JSON.stringify(first));
    assert.equal(timedOut, 64, `at most 64 callbacks run at once: ${JSON.stringify(first)}`);
    assert.equal(calls, 64);
    // The 64 Promises are still pending, but their workers have stopped waiting for them.
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await ask(), "C000", "a new query gets a worker once the hanging ones were given up on");
    assert.equal(calls, 65);
  } finally {
    server.close();
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
