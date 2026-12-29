"use strict";
// The keys of a study search: each one reaches the handler, taken apart by type of matching, and one the handler
// does not match on is reported to the requestor.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dcmnorm = require("../dcmnorm.js");

async function serve(onFind, onFindPage, findNegotiation, run) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-node-find-keys-"));
  const server = dcmnorm.startDicomServer(0, cache, "KEY-SCP", null, 3000, onFind, async () => "false",
    async () => "", null, null, null, null, null, onFindPage, findNegotiation);
  try {
    await run(`127.0.0.1:${server.localPort}`);
  } finally {
    server.close();
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

async function waitForLine(log, matches) {
  for (const end = Date.now() + 5000; !log.some(matches) && Date.now() < end; ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(log.some(matches), log.join("\n"));
}

const query = {
  PatientName: "SMI*",
  PatientBirthDate: "19700101",
  AccessionNumber: "A1",
  StudyDate: "20261201-",
  StudyTime: "-1200",
  ModalitiesInStudy: "CT\\PT",
  StudyID: "7",
  PatientSex: "",
};
const unused = async () => {
  throw new Error("onFind must not be called when there is an onFindPage");
};

async function main() {
  assert.equal(dcmnorm.supportsFindKeys(), true);

  // onFind: each key that has a value, as it was sent.
  let filter;
  await serve(
    async (err, filterJson) => {
      filter = JSON.parse(filterJson);
      return JSON.stringify([{ StudyInstanceUID: "1.2.3" }]);
    },
    null,
    null,
    async (destination) => {
      assert.equal((await dcmnorm.findScu(destination, query, {})).length, 1);
    },
  );
  const { AffectedSOPClassUID, ...keys } = filter;
  const { PatientSex, ...withValue } = query;
  assert.deepEqual(keys, withValue);

  // onFindPage: taken apart, and what was not matched on is reported.
  let page;
  const log = [];
  const onFindPage = async (err, pageJson) => {
    page = JSON.parse(pageJson);
    return JSON.stringify({ matches: [{ StudyInstanceUID: "1.2.3", StudyID: "9" }], unsupportedKeys: ["StudyID"] });
  };
  await serve(unused, onFindPage, ["combinedDateTime"], async (destination) => {
    const matches = await dcmnorm.findScu(
      destination, query, { negotiation: ["combinedDateTime", "fuzzyNames"] }, (err, line) => log.push(line));
    assert.equal(matches.length, 1);
    await waitForLine(log, (line) => /fuzzyNames/.test(line));
    await waitForLine(log, (line) => /0xFF01|not support/i.test(line));
  });
  const key = Object.fromEntries(page.keys.map((k) => [k.keyword, k]));
  assert.equal(key.PatientName.match, "wildcard");
  assert.equal(key.AccessionNumber.match, "single");
  assert.equal(key.PatientSex.match, "universal");
  assert.deepEqual([key.StudyDate.match, key.StudyDate.from, key.StudyDate.to], ["range", "20261201", undefined]);
  assert.deepEqual([key.StudyTime.match, key.StudyTime.from], ["range", undefined]);
  assert.match(key.StudyTime.to, /^1200/);
  assert.deepEqual([key.ModalitiesInStudy.match, key.ModalitiesInStudy.values], ["list", ["CT", "PT"]]);
  assert.equal(page.negotiated.combinedDateTime, true);
  assert.equal(page.negotiated.fuzzyNames, false);

  // A handler can refuse a search, with a reason.
  await serve(unused, async () => JSON.stringify({ status: 0xa900, errorComment: "no such key" }), null,
    async (destination) => {
      await assert.rejects(dcmnorm.findScu(destination, query, {}), /A900/i);
    });

  await assert.rejects(async () => dcmnorm.findScu("127.0.0.1:1", query, { negotiation: ["nonsense"] }), /nonsense/);
  const [own] = JSON.parse(dcmnorm.findKeys(JSON.stringify({ "00080020": { vr: "DA", Value: ["-20261203"] } })));
  assert.deepEqual([own.keyword, own.match, own.to], ["StudyDate", "range", "20261203"]);

  // Date and time ranges: separately, or as one if asked for.
  const da = (value) => ({ vr: "DA", Value: [value] });
  const tm = (value) => ({ vr: "TM", Value: [value] });
  const identifier = JSON.stringify({ "00080020": da("20261201-20261203"), "00080030": tm("1000-1800") });
  const candidate = [JSON.stringify({ "00080020": da("20261202"), "00080030": tm("0900") })];
  assert.equal(dcmnorm.findMatches(identifier, candidate).length, 0);
  assert.equal(dcmnorm.findMatches(identifier, candidate, { combinedDateTime: true }).length, 1);

  console.log("find keys test passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
