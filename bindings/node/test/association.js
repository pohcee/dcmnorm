"use strict";
// startDicomServer tells onFind, onMove and onAssociationComplete which association each request came on (a
// trailing associationJson argument), so an application can log which association a request came from; callbacks
// that don't take it keep working.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dcmnorm = require("../dcmnorm.js");

const FIXTURE = path.join(__dirname, "..", "..", "..", "test", "files", "sr.dcm");

async function waitFor(poll) {
  for (let i = 0; i < 200; i += 1) {
    const value = poll();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

function checkAssociation(associationJson, callingAeTitle) {
  assert.equal(typeof associationJson, "string");
  const association = JSON.parse(associationJson);
  assert.deepEqual(Object.keys(association).sort(), ["calledAeTitle", "callingAeTitle", "peer"]);
  assert.equal(association.callingAeTitle, callingAeTitle);
  assert.equal(association.calledAeTitle, "CTX-SCP");
  assert.match(association.peer, /^127\.0\.0\.1:\d+$/);
}

async function withServer(onFind, onMove, onAssociationComplete, run) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-node-association-"));
  const server = dcmnorm.startDicomServer(0, cache, "CTX-SCP", null, 3000, onFind, onMove, onAssociationComplete);
  try {
    await run(`127.0.0.1:${server.localPort}`);
  } finally {
    server.close();
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

async function main() {
  // Each callback gets the association as its last argument.
  const seen = {};
  await withServer(
    async (err, filterJson, associationJson) => {
      seen.find = { filter: JSON.parse(filterJson), associationJson };
      return JSON.stringify([{ StudyInstanceUID: "1.2.3.4.5", PatientID: "MRN123" }]);
    },
    async (err, [studyInstanceUid, moveDestinationAe], associationJson) => {
      seen.move = { studyInstanceUid, moveDestinationAe, associationJson };
      return "true";
    },
    async (err, storedJson, associationJson) => {
      seen.complete = { stored: JSON.parse(storedJson), associationJson };
      return "";
    },
    async (destination) => {
      const matches = await dcmnorm.findScu(destination, { PatientID: "MRN123" }, {
        callingAeTitle: "FIND-SCU",
        calledAeTitle: "CTX-SCP",
      });
      assert.equal(matches.length, 1);
      assert.equal(seen.find.filter.PatientID, "MRN123");
      // The filter's shape is unchanged: the association is not mixed into it.
      assert.equal(seen.find.filter.callingAeTitle, undefined);
      checkAssociation(seen.find.associationJson, "FIND-SCU");

      const moved = await dcmnorm
        .moveScu(destination, "MOVE-DEST", "1.2.3.4.5", { callingAeTitle: "MOVE-SCU", calledAeTitle: "CTX-SCP" })
        .result();
      assert.equal(moved.status, 0);
      assert.equal(seen.move.studyInstanceUid, "1.2.3.4.5");
      assert.equal(seen.move.moveDestinationAe, "MOVE-DEST");
      checkAssociation(seen.move.associationJson, "MOVE-SCU");

      const stored = await dcmnorm.storeScu(destination, [FIXTURE], {
        callingAeTitle: "STORE-SCU",
        calledAeTitle: "CTX-SCP",
        neverTranscode: true,
      });
      assert.equal(stored[0].status, 0);
      const complete = await waitFor(() => seen.complete);
      assert.equal(Object.values(complete.stored).flat().length, 1);
      checkAssociation(complete.associationJson, "STORE-SCU");
    },
  );

  // Callbacks written for the old signatures (no association argument) work as before.
  let legacyComplete;
  await withServer(
    async (err, filterJson) => {
      assert.equal(JSON.parse(filterJson).PatientID, "OLD");
      return JSON.stringify([{ StudyInstanceUID: "9.9.9" }]);
    },
    // onMove has always been given the study and destination as one array argument.
    async (err, [studyInstanceUid, moveDestinationAe]) => (studyInstanceUid === "9.9.9" && moveDestinationAe === "D" ? "true" : "false"),
    async (err, storedJson) => {
      legacyComplete = JSON.parse(storedJson);
      return "";
    },
    async (destination) => {
      const matches = await dcmnorm.findScu(destination, { PatientID: "OLD" }, { callingAeTitle: "OLD-SCU" });
      assert.equal(matches.length, 1);
      const moved = await dcmnorm.moveScu(destination, "D", "9.9.9", { callingAeTitle: "OLD-SCU" }).result();
      assert.equal(moved.status, 0);
      const stored = await dcmnorm.storeScu(destination, [FIXTURE], { callingAeTitle: "OLD-SCU", neverTranscode: true });
      assert.equal(stored[0].status, 0);
      const complete = await waitFor(() => legacyComplete);
      assert.equal(Object.values(complete).flat().length, 1);
    },
  );

  console.log("association test passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
