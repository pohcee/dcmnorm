"use strict";
// startDicomServer's onFindPage: a study search is answered a page at a time, each page sent as soon as it is there.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dcmnorm = require("../dcmnorm.js");

async function search(onFindPage, run) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-node-find-pages-"));
  const log = [];
  const unused = async () => {
    throw new Error("onFind must not be called when there is an onFindPage");
  };
  const server = dcmnorm.startDicomServer(0, cache, "PAGE-SCP", null, 3000, unused, async () => "false", async () => "",
    (err, line) => log.push(line), null, null, null, null, onFindPage);
  try {
    await run(`127.0.0.1:${server.localPort}`, log);
  } finally {
    server.close();
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

// The log comes on a queue of its own, so its last lines may arrive after the search has resolved.
async function waitForLine(log, matches) {
  for (const end = Date.now() + 5000; !log.some(matches) && Date.now() < end; ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(log.some(matches), log.join("\n"));
}

const options = { callingAeTitle: "PAGE-SCU", calledAeTitle: "PAGE-SCP" };

async function main() {
  assert.equal(dcmnorm.supportsFindPages(), true);

  const calls = [];
  await search(
    async (err, pageJson, associationJson) => {
      const { filter, level, cursor } = JSON.parse(pageJson);
      assert.equal(level, "STUDY");
      assert.equal(filter.PatientID, "A*");
      assert.match(filter.AffectedSOPClassUID, /^1\.2\.840\.10008\.5\.1\.4\.1\.2\./);
      assert.equal(JSON.parse(associationJson).callingAeTitle, "PAGE-SCU");
      calls.push(cursor);
      const page = Number(cursor || 0);
      const matches = Array.from({ length: 500 }, (_, i) => ({ StudyInstanceUID: `1.2.${page * 500 + i + 1}` }));
      return JSON.stringify(page < 2 ? { matches, next: String(page + 1) } : { matches });
    },
    async (destination, log) => {
      const matches = await dcmnorm.findScu(destination, { PatientID: "A*" }, options);
      assert.equal(matches.length, 1500);
      assert.equal(JSON.parse(matches[1499])["0020000D"], "1.2.1500");
      assert.deepEqual(calls, [null, "1", "2"]);
      await waitForLine(log, (line) => line === "sending C-FIND-RSP: 1500 match(es), final status=0x0000");
    },
  );

  // An answer of another shape, a cursor that repeats itself and a rejection each end the search with a failure.
  for (const answer of [
    async () => JSON.stringify([{ StudyInstanceUID: "1.2.3" }]),
    async () => JSON.stringify({ matches: [], next: 7 }),
    async () => JSON.stringify({ matches: [], asGiven: 7 }),
    async () => JSON.stringify({ matches: [], next: "same" }),
    async () => {
      throw new Error("index unavailable");
    },
  ]) {
    await search(answer, async (destination, log) => {
      await dcmnorm.findScu(destination, { PatientID: "A*" }, options).catch(() => {});
      await waitForLine(log, (line) => line.endsWith("final status=0xC000"));
    });
  }

  console.log("find pages test passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
