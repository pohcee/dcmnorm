// DICOMDIR: assignFileIds, buildDicomdir and writeDicomdir, and (when Python with pydicom is
// available) an independent check of the result with test/dicomdir/oracle.py: pydicom's
// FileSet, a walk of every record offset over the raw bytes, and dcmtk's dcmdump when on PATH.
// Set DCMNORM_DICOMDIR_ORACLE=1 to fail instead of skipping when pydicom is missing.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const binding = require("../index.js");

const repoRoot = path.join(__dirname, "..", "..", "..");
const fixtures = path.join(repoRoot, "test", "files");
const oracle = path.join(repoRoot, "test", "dicomdir", "oracle.py");
const fixed = { sopInstanceUid: "2.25.4242", creationDate: "20260101" };

async function rejects(promiseOrFn, pattern, what) {
  let error;
  try {
    await (typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn);
  } catch (e) {
    error = e;
  }
  assert.ok(error, `${what}: expected an error`);
  assert.ok(pattern.test(error.message), `${what}: unexpected error ${error.message}`);
}

function walkFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((d) => (d.isDirectory() ? walkFiles(path.join(dir, d.name)) : [path.join(dir, d.name)]))
    .sort();
}

async function fixtureChecks(tmp) {
  const names = ["ct.dcm", "mr.dcm", "pdf.dcm", "dx.dcm", "us.dcm"];
  const paths = names.map((n) => path.join(fixtures, n));
  const jsons = await Promise.all(paths.map((p) => binding.readJson(p)));

  // File IDs from headers, by path or by JSON: the same IDs, valid, distinct
  const byPath = binding.assignFileIds(paths.map((p) => ({ path: p })));
  const byJson = binding.assignFileIds(jsons.map((json) => ({ json })));
  assert.deepStrictEqual(byJson, byPath);
  assert.strictEqual(new Set(byPath.map((id) => id.join("/"))).size, names.length);
  for (const id of byPath) {
    assert.strictEqual(id[0], "DICOM");
    assert.ok(id.length <= 8 && id.every((c) => /^[A-Z0-9_]{1,8}$/.test(c)), id.join("/"));
  }

  // explicit UIDs, layouts
  const uids = [
    { patientKey: "A", studyInstanceUid: "1.1", seriesInstanceUid: "1.1.1", sopInstanceUid: "1.1.1.1" },
    { patientKey: "A", studyInstanceUid: "1.1", seriesInstanceUid: "1.1.1", sopInstanceUid: "1.1.1.2" },
    { patientKey: "B", studyInstanceUid: "2.1", seriesInstanceUid: "2.1.1", sopInstanceUid: "2.1.1.1" },
  ];
  assert.deepStrictEqual(
    binding.assignFileIds(uids).map((id) => id.join("/")),
    [
      "DICOM/PA000001/ST000001/SE000001/IM000001",
      "DICOM/PA000001/ST000001/SE000001/IM000002",
      "DICOM/PA000002/ST000001/SE000001/IM000001",
    ],
  );
  assert.deepStrictEqual(
    binding.assignFileIds(uids, { root: [], patientFolders: "never" }).map((id) => id.join("/")),
    ["ST000001/SE000001/IM000001", "ST000001/SE000001/IM000002", "ST000002/SE000001/IM000001"],
  );
  // explicit fields override the header's
  const overridden = binding.assignFileIds([{ path: paths[0], patientKey: "X" }, { path: paths[1], patientKey: "X" }]);
  assert.strictEqual(overridden[0].length, 4, "one patient: no patient level");

  // collisions and bad input
  await rejects(() => binding.assignFileIds([uids[0], { ...uids[1], sopInstanceUid: "1.1.1.1" }]), /two files/, "duplicate SOP");
  await rejects(() => binding.assignFileIds([uids[0], { ...uids[2], studyInstanceUid: "1.1" }]), /different patients/, "study under two patients");
  await rejects(() => binding.assignFileIds([{ patientKey: "A", studyInstanceUid: "1", seriesInstanceUid: "1.1" }]), /SOP Instance UID/, "no SOP UID");
  await rejects(() => binding.assignFileIds(uids, { patientFolders: "sometimes" }), /patientFolders/, "bad patientFolders");
  await rejects(() => binding.assignFileIds(uids, { root: ["dicom"] }), /File ID/, "lower-case root");

  // buildDicomdir == writeDicomdir, byte for byte
  const entries = jsons.map((json, i) => ({ fileId: byPath[i], json }));
  const built = await binding.buildDicomdir(entries, { fileSetId: "NODE_TEST", ...fixed });
  assert.ok(Buffer.isBuffer(built.data));
  assert.strictEqual(built.data.subarray(128, 132).toString(), "DICM");
  const out = path.join(tmp, "DICOMDIR");
  const written = await binding.writeDicomdir(entries, out, { fileSetId: "NODE_TEST", ...fixed });
  assert.ok(fs.readFileSync(out).equals(built.data), "buildDicomdir and writeDicomdir write the same bytes");
  assert.strictEqual(built.records, written.records);
  assert.deepStrictEqual(built.recordTypes, written.recordTypes);
  const types = Object.fromEntries(built.recordTypes.map((t) => [t.recordType, t.count]));
  assert.strictEqual(types["ENCAP DOC"], 1);
  const again = await binding.buildDicomdir(entries, { fileSetId: "NODE_TEST", ...fixed });
  assert.ok(again.data.equals(built.data), "deterministic with sopInstanceUid and creationDate");
  const meta = JSON.parse(await binding.readTags(out, ["FileSetID"]));
  assert.strictEqual(meta["00020002"], "1.2.840.10008.1.3.10");
  assert.strictEqual(meta["00020003"], fixed.sopInstanceUid);

  await rejects(binding.buildDicomdir([{ fileId: ["dicom", "im1.dcm"], path: paths[0] }]), /File ID/, "bad File ID");
  await rejects(binding.buildDicomdir(entries, { creationDate: "2026-01-01" }), /YYYYMMDD/, "bad creation date");
  await rejects(binding.buildDicomdir([]), /at least one/, "no entries");
}

function havePydicom() {
  const r = spawnSync("python3", ["-c", "import pydicom"], { encoding: "utf8" });
  return r.status === 0;
}

async function oracleChecks(tmp) {
  const src = path.join(tmp, "src");
  const make = spawnSync("python3", [oracle, "make", src], { encoding: "utf8" });
  assert.strictEqual(make.status, 0, make.stderr);
  const sources = walkFiles(src).filter((f) => !f.endsWith(".json"));
  const ids = binding.assignFileIds(sources.map((p) => ({ path: p })));
  const root = path.join(tmp, "root");
  for (const [i, id] of ids.entries()) {
    const dest = path.join(root, ...id);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(sources[i], dest);
  }
  // entries in File ID order, read from the laid-out tree
  const entries = ids
    .map((id) => ({ fileId: id, path: path.join(root, ...id) }))
    .sort((a, b) => a.fileId.join("/").localeCompare(b.fileId.join("/")));
  const built = await binding.buildDicomdir(entries, { fileSetId: "ORACLE", ...fixed });
  fs.writeFileSync(path.join(root, "DICOMDIR"), built.data);
  const check = spawnSync("python3", [oracle, "check", path.join(root, "DICOMDIR"), root, path.join(src, "expected.json")], {
    encoding: "utf8",
  });
  process.stdout.write(check.stdout);
  assert.strictEqual(check.status, 0, check.stdout + check.stderr);
  // the synthesized Type 1 keys of the study that lacks them are reported
  const attributes = built.synthesized.map((s) => `${s.recordType} ${s.attribute}`);
  for (const expected of ["STUDY StudyID", "STUDY StudyTime", "SERIES SeriesNumber"]) {
    assert.ok(attributes.includes(expected), `${expected} not in ${attributes}`);
  }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-dicomdir-"));
  try {
    await fixtureChecks(tmp);
    console.log("ok DICOMDIR: assignFileIds, buildDicomdir, writeDicomdir");
    if (havePydicom()) {
      await oracleChecks(tmp);
    } else if (process.env.DCMNORM_DICOMDIR_ORACLE === "1") {
      throw new Error("DCMNORM_DICOMDIR_ORACLE=1 but python3 has no pydicom (pip install pydicom)");
    } else {
      console.log("skipped the independent DICOMDIR checks: python3 has no pydicom");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
