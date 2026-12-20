// The conformance suite's cases that ask a storage alone (src/testing/storage-cases.js), in Node over the fake storage: every
// faulty storage fails the case that is about its fault and no other, and right ones pass. With the viewer: ui/conformance.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const CONTRACT = path.join(__dirname, "../../docs/viewer-host-contract.md");
const load = async () => ({ ...(await import("../src/testing/index.js")), ...(await import("./storage-faults.mjs")) });

async function run(change, options = {}) {
  const { fakeHost, memoryDisk, runConformance } = await load();
  const host = fakeHost({ disk: memoryDisk() });
  if (change) change(host);
  return runConformance({ host, timeout: 1500, ...options });
}

test("every rule is a sentence of the contract, and the section is the one it is in", async () => {
  const { RULES } = await import("../src/testing/rules.js");
  const plain = (text) => text.replace(/^\s*(\/\/|#+|-|\|)\s*/gm, " ").replace(/\s\/\/\s/g, " ").replace(/\s+/g, " ");
  const text = fs.readFileSync(CONTRACT, "utf8");
  const sections = new Map();
  let at = "";
  for (const line of text.split("\n")) {
    const heading = /^#{2,3} ([\d.]*\d)\.? /.exec(line);
    if (heading) at = heading[1];
    sections.set(at, `${sections.get(at) || ""}${line}\n`);
    if (at.includes(".")) continue;
  }
  for (const [name, [section, sentence]] of Object.entries(RULES)) {
    assert.ok(plain(sections.get(section) || "").includes(plain(sentence)), `${name}: section ${section} has no "${sentence}"`);
  }
});

test("every case has an id of its own, a rule, and a faulty storage that fails it alone", async () => {
  const { CASES, FAULTS } = await load();
  assert.equal(new Set(CASES.map((c) => c.id)).size, CASES.length);
  for (const { id, rule, run: go } of CASES) {
    assert.ok(Array.isArray(rule) && typeof go === "function", String(id));
    assert.ok(Object.values(FAULTS).some((f) => !f.only && f.fails.length === 1 && f.fails[0] === id), `no fault is shown to fail case ${id} alone`);
  }
});

test("right storages pass, and what couldn't be tried over one is said", { concurrency: 8 }, async (t) => {
  const { CASES, RIGHT } = await load();
  const all = Object.entries(RIGHT).map(([name, { make, untried = [] }]) =>
    t.test(name, async () => {
      for (const { id, ok, error, skipped } of await run(make, { timeout: 8000 })) {
        const alone = !CASES.find((c) => c.id === id).needs.includes("mount");
        assert.equal(ok, alone && !untried.includes(id) ? true : null, `case ${id}: ${error || skipped}`);
        if (!alone) assert.match(skipped, /no viewer was given.*Not checked: ./);
        else if (ok === null) assert.match(skipped, /.+\. Not checked: ./);
      }
    }));
  await Promise.all(all);
});

test("each faulty storage fails its case, with the sentence it breaks", { concurrency: 8 }, async (t) => {
  const { CASES, FAULTS } = await load();
  const alone = (id) => !CASES.find((c) => c.id === id).needs.includes("mount");
  const tried = Object.entries(FAULTS).filter(([, { only }]) => !only || only.some(alone));
  const all = tried.map(([what, { fails, error, contract, break_, only = null }]) =>
    t.test(what, async () => {
      const results = (await run(break_, { only, timeout: 3000 })).filter((r) => r.ok !== null);
      const failed = results.filter((r) => !r.ok);
      assert.deepEqual(failed.map((r) => r.id), fails.filter(alone), JSON.stringify(failed, null, 1));
      for (const r of failed) {
        if (fails.length === 1) assert.match(r.error, error);
        assert.match(r.contract, /^[\d.]+: ".+"$/);
        if (contract) assert.match(r.contract, contract);
      }
    }));
  await Promise.all(all);
});

test("a host without an ability: its case is skipped by name, not passed", async () => {
  const { CASES, conformanceReport } = await load();
  const optional = CASES.flatMap((c) => c.needs.filter((name) => name !== "mount"));
  assert.deepEqual([...optional].sort(), ["correct", "fail", "prepare", "prepare", "relate", "remove", "replace", "withdraw"]);
  const results = await run((host) => optional.forEach((name) => delete host[name]), { mount: () => assert.fail("not mounted"), element: {}, only: CASES.filter((c) => c.needs.some((n) => optional.includes(n))).map((c) => c.id) });
  assert.equal(results.length, 8);
  for (const { id, ok, skipped } of results) {
    const { needs, unchecked } = CASES.find((c) => c.id === id);
    assert.equal(ok, null);
    assert.equal(skipped, `the host has no ${needs.at(-1)}(). Not checked: ${unchecked}`);
  }
  const report = conformanceReport(results);
  assert.match(report, /NOT CHECKED content: .*\n +the host has no replace\(\)\. Not checked: whether `content` changes/);
  assert.match(report, /\n0 passed, 0 failed, 8 not checked$/);
});

test("a storage that never sends an event isn't said to send them right; one that never answers doesn't hold the suite", async () => {
  const { RIGHT } = await load();
  const [events] = await run(RIGHT["no event comes but that a study is taken back"].make, { only: ["events"] });
  assert.equal(events.ok, null);
  assert.match(events.skipped, /no event came/);
  const [demand] = await run((host) => (host.storage.open = () => new Promise(() => {})), { only: ["demand"], timeout: 100 });
  assert.match(demand.error, /open\("[\d.]+"\) didn't answer within 100 ms/);
});

test("`only` with an id that isn't there is refused, not an empty list of passes", async () => {
  await assert.rejects(run(null, { only: ["7"] }), /no case "7".*7, 8, 9/s);
});

test("what an earlier run left is cleared first, and a clear() that rejects at the end is said", async () => {
  const { syntheticStudy, summaryOf } = await load();
  const n = (await load()).CASES.findIndex((c) => c.id === "summary") + 101;
  const old = syntheticStudy(n, { patient: { name: "SYNTHETIC^OLD", id: "SYN-1", birthDate: "19500101", sex: "O" }, slices: 9 });
  const [left] = await run((host) => host.list(old.studyUid, old.objects, { summary: summaryOf(old.studyUid, old.objects), listing: "partial" }), { only: ["summary"] });
  assert.equal(left.ok, true, left.error);
  const [kept] = await run((host) => (host.clear = async () => Promise.reject(new Error("the disk says no"))), { only: ["summary"] });
  assert.equal(kept.ok, true);
  assert.match(kept.note, /clear\(\) .*the disk says no/);
});

test("a second run over the same storage passes like the first", async () => {
  const { fakeHost, memoryDisk, runConformance } = await load();
  const host = fakeHost({ disk: memoryDisk() });
  for (const round of [1, 2]) {
    const failed = (await runConformance({ host, timeout: 1500 })).filter((r) => r.ok === false);
    assert.deepEqual(failed, [], `run ${round}`);
  }
});

test("a file of a part that nobody could see is said to be not checked by `clear`, and so is a lock that can't be had", async () => {
  const { RIGHT } = await load();
  const [whole] = await run(RIGHT["an object is announced when all of it is there"].make, { only: ["clear"], timeout: 8000 });
  assert.equal(whole.ok, true, whole.error);
  assert.match(whole.note, /not checked: whether clear\(\) deletes the file of a part/);
  const [unlocked] = await run((host) => {
    const { write } = host.storage.disk;
    host.storage.disk.write = async (...args) => Object.assign(await write(...args), { createSyncAccessHandle: async () => Promise.reject(new Error("no")) });
  }, { only: ["clear"] });
  assert.equal(unlocked.ok, true, unlocked.error);
  assert.match(unlocked.note, /not checked: whether clear\(\) rejects while a file is open/);
});

test("a storage that is slow passes, and the result says how long it took", async () => {
  const [late] = await run((host) => {
    const { revoke } = host;
    host.revoke = (uid, reason) => void setTimeout(() => revoke(uid, reason), 1200);
  }, { only: ["revocation"], timeout: 5000 });
  assert.equal(late.ok, true, late.error);
  assert.match(late.note, /took 1\.\d s/);
});

test("clear() of the fake storage deletes one study's files and leaves the others'", async () => {
  const { fakeHost, memoryDisk, summaryOf, syntheticStudy } = await load();
  const host = fakeHost({ disk: memoryDisk() });
  const [one, other] = [syntheticStudy(1), syntheticStudy(2)];
  for (const { studyUid, objects } of [one, other]) {
    host.list(studyUid, objects, { summary: summaryOf(studyUid, objects), listing: "complete" });
    for (const object of objects) await host.arrive(object);
  }
  const fileOf = async ({ studyUid, single }) => (await (await host.storage.open(studyUid)).readable(single.sop)).parts[0].handle;
  const [gone, stays] = [await fileOf(one), await fileOf(other)];
  const access = await gone.createSyncAccessHandle();
  await assert.rejects(host.clear(one.studyUid), /is open/);
  access.close();
  await host.clear(one.studyUid);
  await assert.rejects(gone.getFile(), { name: "NotFoundError" });
  assert.equal((await stays.getFile()).size > 0, true);
  await assert.rejects(host.storage.open(one.studyUid), { code: "DV_STUDY_NOT_FOUND" });
});

test("related() of the fake storage doesn't name a study that was cleared", async () => {
  const { createFakeStorage, summaryOf, syntheticStudy } = await load();
  const storage = createFakeStorage();
  const [one, near, far] = [1, 2, 3].map((n) => syntheticStudy(n));
  const [a, b] = [near, far].map(({ studyUid, objects }) => summaryOf(studyUid, objects));
  storage.study(near.studyUid).list(near.objects);
  for (const named of [[a, b], Promise.resolve([a, b])]) {
    storage.relate(one.studyUid, named);
    assert.deepEqual((await storage.related(one.studyUid)).map((s) => s.studyInstanceUID), [near.studyUid, far.studyUid]);
    await storage.clear(near.studyUid);
    assert.deepEqual((await storage.related(one.studyUid)).map((s) => s.studyInstanceUID), [far.studyUid]);
  }
  await storage.clear(far.studyUid); // nothing of it was stored
  assert.deepEqual(await storage.related(one.studyUid), []);
});
