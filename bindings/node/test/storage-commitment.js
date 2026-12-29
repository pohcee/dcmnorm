"use strict";
// Storage commitment (PS3.4 J.3) end to end through the addon, both roles: a sender asks with N-ACTION, the archive's
// onNormalizedRequest takes it, and the archive reports with N-EVENT-REPORT to the sender's own server.
const assert = require("node:assert/strict");
const os = require("node:os");
const dcmnorm = require("../dcmnorm.js");

const COMMITMENT = "1.2.840.10008.1.20.1";
const INSTANCE = "1.2.840.10008.1.20.1.1";
const TRANSACTION = "1.2.826.0.1.3680043.10.5.1";
const ui = (value) => ({ vr: "UI", Value: [value] });
const instance = (uid) => ({ "00081150": ui("1.2.840.10008.5.1.4.1.1.2"), "00081155": ui(uid) });

function startServer(aeTitle, onNormalizedRequest, normalizedSopClasses, lines = []) {
  const server = dcmnorm.startDicomServer(
    0, os.tmpdir(), aeTitle, null, 3000,
    async () => "[]", async () => "false", async () => "",
    (err, line) => lines.push(line), null, null, onNormalizedRequest, normalizedSopClasses,
  );
  return { server, destination: `127.0.0.1:${server.localPort}` };
}

async function main() {
  assert.equal(dcmnorm.supportsStorageCommitment(), true);

  let reported;
  const report = new Promise((resolve) => { reported = resolve; });
  const senderLines = [];
  const sender = startServer("SENDER", async (err, json) => {
    reported(JSON.parse(json));
    return JSON.stringify({ status: 0 });
  }, [COMMITMENT], senderLines);

  const archiveLines = [];
  let asked;
  let sent;
  const archive = startServer("ARCHIVE", async (err, json) => {
    asked = JSON.parse(json);
    const [kept, lost] = asked.dataset["00081199"].Value;
    sent = dcmnorm.normalizedScu(sender.destination, JSON.stringify({
      command: "N-EVENT-REPORT", sopClassUid: COMMITMENT, sopInstanceUid: INSTANCE, eventTypeId: 2,
      dataset: {
        "00081195": asked.dataset["00081195"],
        "00081198": { vr: "SQ", Value: [{ ...lost, "00081197": { vr: "US", Value: [0x0112] } }] },
        "00081199": { vr: "SQ", Value: [kept] },
      },
    }), { callingAeTitle: asked.calledAeTitle, calledAeTitle: asked.callingAeTitle, timeoutMs: 10000 });
    return JSON.stringify({ status: 0 });
  }, ["1.2.840.10008.3.1.2.3.3", COMMITMENT], archiveLines);

  const request = {
    command: "N-ACTION", sopClassUid: COMMITMENT, sopInstanceUid: INSTANCE, actionTypeId: 1,
    dataset: { "00081195": ui(TRANSACTION), "00081199": { vr: "SQ", Value: [instance("1.2.3.1"), instance("1.2.3.2")] } },
  };
  const options = { callingAeTitle: "SENDER", calledAeTitle: "ARCHIVE-2", timeoutMs: 10000 }; // not the server's own title: it accepts any
  const ask = (change) => dcmnorm.normalizedScu(archive.destination, JSON.stringify({ ...request, ...change }), options);
  try {
    const ok = { status: 0, sopInstanceUid: INSTANCE, dataset: {}, errorComment: null };
    assert.deepEqual(await ask(), ok);
    const { peer, ...rest } = asked;
    assert.match(peer, /^127\.0\.0\.1:\d+$/);
    assert.deepEqual(rest, { ...request, callingAeTitle: "SENDER", calledAeTitle: "ARCHIVE-2" });

    const event = await report;
    assert.deepEqual(await sent, ok);
    assert.equal(event.command, "N-EVENT-REPORT");
    assert.equal(event.eventTypeId, 2);
    assert.ok(!("actionTypeId" in event));
    assert.equal(event.callingAeTitle, "ARCHIVE-2");
    assert.equal(event.dataset["00081195"].Value[0], TRANSACTION);
    assert.equal(event.dataset["00081199"].Value[0]["00081155"].Value[0], "1.2.3.1");
    assert.equal(event.dataset["00081198"].Value[0]["00081197"].Value[0], 0x0112);

    // What an application's activity list reads: command, SOP class and status.
    const line = (lines, text) => assert.ok(lines.includes(text), `${text}\n${lines.join("\n")}`);
    const subject = `SOP class ${COMMITMENT}, SOP instance ${INSTANCE}`;
    line(archiveLines, `received N-ACTION-RQ (message id 1): ${subject}, Action Type ID 1, with a data set`);
    line(archiveLines, "sending N-ACTION-RSP: status=0x0000");
    line(senderLines, `received N-EVENT-REPORT-RQ (message id 1): ${subject}, Event Type ID 2, with a data set`);
    line(senderLines, "sending N-EVENT-REPORT-RSP: status=0x0000");

    await assert.rejects(ask({ actionTypeId: undefined }), /actionTypeId/);
    await assert.rejects(ask({ sopInstanceUid: undefined }), /Requested SOP Instance UID/);
    // MPPS has no N-ACTION.
    assert.equal((await ask({ sopClassUid: "1.2.840.10008.3.1.2.3.3" })).status, 0x0211);
  } finally {
    sender.server.close();
    archive.server.close();
  }

  // Listed by default is MPPS only: storage commitment is refused at negotiation.
  const plain = startServer("ARCHIVE", async () => JSON.stringify({ status: 0 }), undefined);
  try {
    await assert.rejects(
      dcmnorm.normalizedScu(plain.destination, JSON.stringify(request), options),
      /presentation context/i,
    );
  } finally {
    plain.server.close();
  }
  console.log("storage commitment: ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
