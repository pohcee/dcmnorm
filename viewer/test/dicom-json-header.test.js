// A header given as DICOM JSON (PS3.18 F.2; docs/viewer-host-contract.md 3.3): flatFromDicomJson gives the flat metadata
// readFileHeader gives from the file, mergeHeader decides which of the two a value comes from, and headerResult makes an
// index entry from a header without its file. Synthetic files only (test/fixtures.mjs), the vendored dcmnorm-wasm.
// Run: cd viewer && node --test test/dicom-json-header.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

let wasm, F, J, X;

test.before(async () => {
  F = await import("./fixtures.mjs");
  J = await import(path.join(__dirname, "../src/core/index/dicom-json.js"));
  X = await import(path.join(__dirname, "../src/core/index/file-index.js"));
  wasm = await F.loadWasm();
});

const flatOf = (bytes) => JSON.parse(wasm.readJson(bytes));
const standardOf = (bytes) => JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex" }));
const FILE_META = new Set(["FileMetaInformationVersion", "MediaStorageSOPClassUID", "MediaStorageSOPInstanceUID", "TransferSyntaxUID", "ImplementationClassUID", "ImplementationVersionName"]);
const withoutMeta = (flat) => Object.fromEntries(Object.entries(flat).filter(([key]) => !FILE_META.has(key)));
const BASE = {
  "00080005": { vr: "CS", Value: ["ISO_IR 192"] },
  "00080016": { vr: "UI", Value: ["1.2.840.10008.5.1.4.1.1.2"] },
  "00080018": { vr: "UI", Value: ["1.2.826.0.1.3680043.10.1512.40.1.1"] },
};
// The flat metadata dcmnorm gives for a file made from this DICOM JSON, without the File Meta it adds.
const viaFile = (extra) => withoutMeta(flatOf(wasm.writeJson(JSON.stringify({ ...BASE, ...extra }), { format: "standard" })));
const viaJson = (extra) => withoutMeta(flatJson({ ...BASE, ...extra }).flat);
const flatJson = (dicom) => J.flatFromDicomJson(wasm, dicom);

function fixtureFiles() {
  const list = F.makeViewerFixtures(wasm).filter((f) => f.kind === "dicom");
  list.push(...F.mixedSlopeStack(wasm));
  list.push(F.colourClip(wasm, { frames: 4, rows: 16, cols: 16 }), F.colourClip(wasm, { frames: 3, rows: 16, cols: 16, overlay: true }));
  list.push(F.perFrameWindows(wasm, { frames: 4, rows: 8, cols: 8 }), F.enhancedVolume(wasm, { frames: 3, rows: 8, cols: 8 }));
  return list;
}

test("every synthetic fixture: the JSON dcmnorm makes gives the file's own flat metadata, but for what is omitted", () => {
  const files = fixtureFiles();
  assert.ok(files.length >= 20);
  assert.ok(!("TransferSyntaxUID" in flatJson(standardOf(files[0].bytes)).flat), "no made-up transfer syntax");
  let omittedSeen = 0;
  for (const f of files) {
    const flat = flatOf(f.bytes);
    const { flat: fromJson, omitted, omittedKeys } = flatJson(standardOf(f.bytes));
    omittedSeen += omitted.length;
    // The header has no File Meta of its own, so none of the file's is in it.
    const expected = withoutMeta(flat);
    for (const key of omittedKeys) delete expected[key];
    assert.deepEqual(fromJson, expected, f.path);
    // Bulk data is a reference to the file, never an element of the header.
    assert.ok(!("PixelData" in fromJson) || fromJson.PixelData.InlineBinary !== undefined, f.path);
  }
  assert.ok(omittedSeen >= 10, "Pixel Data or another bulk element was omitted in most fixtures");
});

test("the same JSON cleaned as a host would (no Keyword / VM, bulk over 1 KB left out) gives the same", () => {
  const f = F.makeViewerFixtures(wasm).find((x) => x.path === "DISC/DICOM/A1S1/I1");
  const std = standardOf(f.bytes);
  const plain = flatJson(std);
  const stripped = JSON.parse(JSON.stringify(std, (key, value) => (key === "Keyword" || key === "VM" ? undefined : value)));
  assert.deepEqual(flatJson(stripped), plain);
  assert.deepEqual(plain.omitted, ["7FE00010"]);
  assert.deepEqual(plain.omittedKeys, ["PixelData"]);
});

test("{vr} alone on a binary VR, on LUT data of any VR, and BulkDataURI are omitted; a truly empty element is not", () => {
  const { flat, omitted, omittedKeys } = flatJson({
    ...BASE,
    "00283006": { vr: "US" },
    "00281201": { vr: "OW" },
    "00281222": { vr: "SS" },
    "00282000": { vr: "OB", BulkDataURI: "https://host.invalid/bulk/1" },
    "7FE00010": { vr: "OW", BulkDataURI: "?offset=1&length=2" },
    "00080060": { vr: "CS" },
    "00100020": { vr: "LO" },
    "00200013": { vr: "IS" },
    "00081140": { vr: "SQ" },
    "00282110": { vr: "CS", Value: ["00"] },
    "00540013": { vr: "SQ", Value: [{ "00283006": { vr: "US" }, "00080060": { vr: "CS" }, "00283003": { vr: "LO", Value: ["x"] } }] },
    "00081115": { vr: "SQ", Value: [{ "00282000": { vr: "OB", BulkDataURI: "x" } }, { "00282000": { vr: "OB" } }] },
  });
  assert.deepEqual(
    omitted.sort(),
    ["00081115[0].00282000", "00081115[1].00282000", "00281201", "00281222", "00282000", "00283006", "00540013[0].00283006", "7FE00010"].sort()
  );
  assert.deepEqual(omittedKeys.sort(), ["ICCProfile", "LUTData", "PixelData", "RedPaletteColorLookupTableData", "SegmentedGreenPaletteColorLookupTableData"]);
  for (const key of omittedKeys) assert.ok(!(key in flat), key);
  assert.equal(flat.Modality, null);
  assert.equal(flat.PatientID, null);
  assert.equal(flat.InstanceNumber, null);
  assert.deepEqual(flat.ReferencedImageSequence, []);
  assert.equal(flat.LossyImageCompression, "00");
  assert.equal(flat.SpecificCharacterSet, "ISO_IR 192");
});

test("a host's BulkDataURI is never fetched", () => {
  const realFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (...args) => {
    asked.push(args);
    throw new Error("fetch");
  };
  try {
    flatJson({ ...BASE, "00282000": { vr: "OB", BulkDataURI: "https://host.invalid/x" } });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(asked, []);
});

test("PN with alphabetic, ideographic and phonetic groups, several names, in a sequence", () => {
  const names = {
    "00100010": { vr: "PN", Value: [{ Alphabetic: "Yamada^Tarou", Ideographic: "山田^太郎", Phonetic: "やまだ^たろう" }, { Alphabetic: "Plain^Name" }] },
    "00081050": { vr: "PN", Value: [{ Ideographic: "山田^太郎" }] },
    "00080090": { vr: "PN", Value: [{ Alphabetic: "A", Phonetic: "B" }] },
    "00081048": { vr: "PN" },
    "00081111": { vr: "SQ", Value: [{ "00100010": { vr: "PN", Value: [{ Alphabetic: "In^Item", Ideographic: "項目" }] } }] },
  };
  assert.deepEqual(viaJson(names), viaFile(names));
  assert.equal(viaJson(names).PatientName, "Yamada^Tarou=山田^太郎=やまだ^たろう\\Plain^Name");
});

test("multi-value, IS / DS as numbers and as strings, numeric VRs, AT, empty values", () => {
  const values = {
    "00100020": { vr: "LO", Value: ["A", "B", "C"] },
    "00200013": { vr: "IS", Value: [7] },
    "00200011": { vr: "IS", Value: ["12"] },
    "00200032": { vr: "DS", Value: [-40, "-40.5", 2.5] },
    "00280030": { vr: "DS", Value: ["0.5", "0.25"] },
    "00281050": { vr: "DS", Value: [40] },
    "00280010": { vr: "US", Value: [32] },
    "00280106": { vr: "US", Value: [1, 2, 3] },
    "00280107": { vr: "SS", Value: [-4] },
    "00209165": { vr: "AT", Value: ["00080018", "00100010"] },
    "00080060": { vr: "CS" },
    "00180050": { vr: "DS", Value: [] },
    "00081030": { vr: "LO", Value: [null, "B"] },
  };
  const expected = viaFile(values);
  const actual = viaJson(values);
  // dcmnorm writes an empty Value array as nothing at all, as it does a missing one.
  assert.deepEqual(actual, expected);
  assert.equal(actual.InstanceNumber, "7");
  assert.equal(actual.ImagePositionPatient, "-40\\-40.5\\2.5");
  assert.equal(actual.Rows, 32);
});

test("nested sequences and private elements, keyed as the file's flat metadata keys them", () => {
  const nested = {
    "00081140": {
      vr: "SQ",
      Value: [
        { "00081150": { vr: "UI", Value: ["1.2.3"] }, "00081155": { vr: "UI", Value: ["1.2.4"] }, "00081199": { vr: "SQ", Value: [{ "00200013": { vr: "IS", Value: [3] } }, {}] } },
        { "00100010": { vr: "PN", Value: [{ Alphabetic: "X^Y" }] } },
      ],
    },
    "52009229": { vr: "SQ", Value: [{ "00289110": { vr: "SQ", Value: [{ "00280030": { vr: "DS", Value: ["0.7", "0.7"] } }] } }] },
    "00090010": { vr: "LO", Value: ["A PRIVATE CREATOR"] },
    "00091001": { vr: "LO", Value: ["private text"] },
    "00091002": { vr: "US", Value: [8, 9] },
    "00091003": { vr: "US" },
    "00091004": { vr: "OB", InlineBinary: "AAECAw==" },
    "00091005": { vr: "SQ", Value: [{ "00100010": { vr: "PN", Value: [{ Alphabetic: "P^Q" }] } }] },
    "60000010": { vr: "US", Value: [8] },
    "60020010": { vr: "US", Value: [9] },
    "00282000": { vr: "OB", InlineBinary: "AAECAw==" },
  };
  const expected = viaFile(nested);
  const actual = viaJson(nested);
  assert.deepEqual(actual, expected);
  assert.deepEqual(Object.keys(actual).filter((key) => /^[0-9A-F]{8}$/.test(key)).sort(), ["00090010", "00091001", "00091002", "00091003", "00091004", "00091005", "60020010"]);
  assert.equal(actual.OverlayRows, 8);
  assert.deepEqual(actual["00091002"], { vr: "US", Value: "8\\9" });
});

test("lower case hex keys, Keyword / VM fields, group 0002 and elements without a VR are tolerated", () => {
  const { flat, omitted } = flatJson({
    "00020010": { vr: "UI", Value: ["1.2.840.10008.1.2.4.90"] },
    "00100010": { vr: "PN", Value: [{ Alphabetic: "No^Vr" }], Keyword: "PatientName", VM: 1 },
    "00100020": { Value: ["NO-VR"] },
    "0020000d": { vr: "UI", Value: ["1.2"] },
    Keyword: "x",
  });
  assert.deepEqual(flat, { PatientName: "No^Vr", StudyInstanceUID: "1.2" });
  assert.deepEqual(omitted, []);
  assert.throws(() => flatJson(null), /object/);
});

test("every binary VR left out, at top level and nested, keeps the rest of the header", () => {
  for (const vr of ["OB", "OD", "OF", "OL", "OV", "OW", "UN"]) {
    const { flat, omitted, omittedKeys } = flatJson({
      ...BASE,
      "00100020": { vr: "LO", Value: ["KEPT"] },
      "00091001": { vr, BulkDataURI: "x" },
      "00091002": { vr },
      "00081140": { vr: "SQ", Value: [{ "00091003": { vr } }] },
    });
    assert.deepEqual(omitted.sort(), ["00081140[0].00091003", "00091001", "00091002"], vr);
    assert.equal(flat.PatientID, "KEPT", vr);
    assert.equal(omittedKeys.length, 2, vr);
  }
});

test("text the declared character set can't hold is read as UTF-8; flat gets the header's own SpecificCharacterSet", () => {
  const name = { "00100010": { vr: "PN", Value: [{ Alphabetic: "Yamada^Tarou", Ideographic: "山田^太郎" }] } };
  const none = flatJson({ ...name });
  assert.equal(none.flat.PatientName, "Yamada^Tarou=山田^太郎");
  assert.ok(!("SpecificCharacterSet" in none.flat));
  const latin = flatJson({ ...name, "00080005": { vr: "CS", Value: ["ISO_IR 100"] } });
  assert.equal(latin.flat.PatientName, "Yamada^Tarou=山田^太郎");
  assert.equal(latin.flat.SpecificCharacterSet, "ISO_IR 100");
  const utf8 = flatJson({ ...name, "00080005": { vr: "CS", Value: ["ISO_IR 192"] } });
  assert.equal(utf8.flat.SpecificCharacterSet, "ISO_IR 192");
  const nested = flatJson({ "00081140": { vr: "SQ", Value: [{ "00080005": { vr: "CS", Value: ["ISO_IR 100"] }, ...name }] } });
  assert.equal(nested.flat.ReferencedImageSequence[0].PatientName, "Yamada^Tarou=山田^太郎");
});

test("a malformed element is left out and listed in omitted, the rest of the header stays", () => {
  const { flat, omitted, omittedKeys } = flatJson({
    ...BASE,
    "00100020": { vr: "LO", Value: ["KEPT"] },
    "00100010": { vr: "PN", Value: ["Not^An^Object"] },
    "00081030": { vr: "ZZ", Value: ["unknown vr"] },
    "00081140": { vr: "SQ", Value: "not an array" },
    "00081111": { vr: "SQ", Value: ["not an item"] },
    "00200013": { vr: "IS", Value: "7" },
    "00081115": { vr: "SQ", Value: [{ "00100020": { vr: "LO", Value: ["IN"] }, "00081030": { vr: "ZZ" } }] },
  });
  assert.deepEqual(omitted.sort(), ["00081030", "00081111", "00081115[0].00081030", "00081140", "00100010", "00200013"].sort());
  assert.equal(flat.PatientID, "KEPT");
  assert.deepEqual(flat.ReferencedSeriesSequence, [{ PatientID: "IN" }]);
  for (const key of ["PatientName", "StudyDescription", "InstanceNumber", "ReferencedImageSequence"]) assert.ok(!(key in flat), key);
  assert.ok(omittedKeys.includes("PatientName") && omittedKeys.includes("StudyDescription"));
});

test("SpecificCharacterSet: a null value is an empty one, an empty element is null, as in the file's flat metadata", () => {
  const set = (Value) => flatJson({ ...(Value === undefined ? {} : { "00080005": { vr: "CS", ...(Value ? { Value } : {}) } }), "00100020": { vr: "LO", Value: ["X"] } }).flat.SpecificCharacterSet;
  assert.equal(set([null, "ISO 2022 IR 87"]), "\\ISO 2022 IR 87");
  assert.equal(set([null, "ISO 2022 IR 87"]), viaFile({ "00080005": { vr: "CS", Value: [null, "ISO 2022 IR 87"] } }).SpecificCharacterSet.replace(/^ISO_IR 192$/, ""));
  assert.equal(set(null), null);
  assert.equal(set([]), null);
  assert.equal(set(undefined), undefined);
  assert.equal(set(["ISO 2022 IR 6", "ISO 2022 IR 87"]), "ISO 2022 IR 6\\ISO 2022 IR 87");
});

test("items and delimiters (group FFFE) are dropped, the rest of the header stays", () => {
  const { flat, omitted } = flatJson({
    ...BASE,
    "00100020": { vr: "LO", Value: ["KEPT"] },
    FFFEE000: { vr: "UN", InlineBinary: "AAAAAAAAAAA=" },
    FFFEE0DD: { vr: "UN" },
    "00081140": { vr: "SQ", Value: [{ FFFEE00D: { vr: "UN" }, "00100020": { vr: "LO", Value: ["IN"] } }] },
  });
  assert.equal(flat.PatientID, "KEPT");
  assert.deepEqual(flat.ReferencedImageSequence, [{ PatientID: "IN" }]);
  assert.deepEqual(omitted, []);
});

test("a refused element is found by halves, not one by one, with the same result", () => {
  const many = {};
  for (let i = 0; i < 64; i += 1) many[`0009${(0x1001 + i * 2).toString(16).toUpperCase()}`.replace(/^0009/, "0011")] = { vr: "LO", Value: [`V${i}`] };
  many["00280010"] = { vr: "US", Value: ["abc"] };
  many["00100020"] = { vr: "LO", Value: ["KEPT"] };
  let calls = 0;
  const counting = { writeJson: (...args) => (calls += 1, wasm.writeJson(...args)), readJson: (...args) => wasm.readJson(...args) };
  const result = J.flatFromDicomJson(counting, { ...BASE, ...many });
  assert.deepEqual(result.omitted, ["00280010"]);
  assert.deepEqual(result.omittedKeys, ["Rows"]);
  assert.equal(result.flat.PatientID, "KEPT");
  assert.equal(Object.keys(result.flat).filter((key) => key.startsWith("0011")).length, 64);
  assert.ok(calls < 30, `${calls} writeJson calls`);
  const without = { ...many };
  delete without["00280010"];
  assert.deepEqual(result.flat, J.flatFromDicomJson(wasm, { ...BASE, ...without }).flat);
});

// ---- mergeHeader ---------------------------------------------------------------------------------------------------

const fileFlat = () => flatOf(F.makeViewerFixtures(wasm).find((x) => x.path === "DISC/DICOM/A1S1/I1").bytes);

test("a corrected PatientName (and other patient, study and series attributes) wins over the file's", () => {
  const file = fileFlat();
  const host = {
    PatientName: "CORRECTED^NAME",
    PatientID: "SYN-A2",
    PatientBirthDate: "19800202",
    StudyDescription: "CORRECTED STUDY",
    AccessionNumber: "ACC-NEW",
    SeriesDescription: "Corrected series",
    SeriesNumber: "9",
    Modality: "MR",
  };
  const merged = J.mergeHeader(wasm, host, file);
  for (const [key, value] of Object.entries(host)) assert.equal(merged[key], value, key);
  assert.equal(merged.Rows, file.Rows);
  assert.equal(merged.SOPInstanceUID, file.SOPInstanceUID);
  assert.notEqual(merged, file, "neither input is changed");
  assert.equal(file.PatientName, "SYNTHETIC^ALPHA");
});

test("a changed Rows, WindowCenter, transfer syntax, geometry or functional group in the header doesn't win", () => {
  const file = { ...fileFlat(), PatientPosition: "HFS", FrameOfReferenceUID: "1.2.3", SequenceOfUltrasoundRegions: [{}] };
  const host = {
    ...file,
    Rows: 999,
    Columns: 1,
    BitsStored: 8,
    RescaleSlope: "3",
    WindowCenter: "1",
    WindowWidth: "2",
    PixelSpacing: "9\\9",
    ImagePositionPatient: "1\\1\\1",
    ImageOrientationPatient: "0\\1\\0\\1\\0\\0",
    SliceThickness: "9",
    PatientPosition: "FFS",
    PatientOrientation: "L\\P",
    FrameOfReferenceUID: "9.9",
    SequenceOfUltrasoundRegions: [],
    EstimatedRadiographicMagnificationFactor: "2",
    TransferSyntaxUID: "1.2.840.10008.1.2.4.90",
    PerFrameFunctionalGroupsSequence: [{}],
    SharedFunctionalGroupsSequence: [{}],
    NumberOfFrames: "7",
    PixelData: { BulkDataURI: "?offset=1&length=1" },
    PatientName: "CORRECTED^NAME",
  };
  const merged = J.mergeHeader(wasm, host, file, ["PixelData"]);
  assert.deepEqual(merged, { ...file, PatientName: "CORRECTED^NAME" });
});

// One flat sample per module the host owns (the keywords as dcmnorm gives them).
const MODULES = {
  patient: ["PatientName", "PatientID", "IssuerOfPatientID", "OtherPatientIDsSequence", "PatientBirthDate", "PatientSex", "PatientComments", "PatientSpeciesDescription", "PatientIdentityRemoved"],
  generalStudy: ["StudyInstanceUID", "StudyDate", "StudyTime", "ReferringPhysicianName", "ReferringPhysicianIdentificationSequence", "ConsultingPhysicianName", "AccessionNumber", "IssuerOfAccessionNumberSequence", "StudyDescription", "PhysiciansOfRecordIdentificationSequence", "NameOfPhysiciansReadingStudy", "ProcedureCodeSequence", "StudyID"],
  patientStudy: ["AdmittingDiagnosesDescription", "AdmittingDiagnosesCodeSequence", "PatientAge", "PatientSize", "PatientWeight", "Occupation", "AdditionalPatientHistory"],
  clinicalTrial: ["ClinicalTrialSponsorName", "ClinicalTrialProtocolID", "ClinicalTrialSiteID", "ClinicalTrialSubjectID", "ClinicalTrialTimePointID", "ClinicalTrialSeriesID", "ClinicalTrialSeriesDescription", "00120083"],
  generalSeries: ["Modality", "SeriesInstanceUID", "SeriesNumber", "Laterality", "SeriesDate", "SeriesTime", "PerformingPhysicianName", "ProtocolName", "SeriesDescription", "SeriesDescriptionCodeSequence", "OperatorsName", "BodyPartExamined"],
  generalEquipment: ["Manufacturer", "InstitutionName", "InstitutionAddress", "StationName", "InstitutionalDepartmentName", "ManufacturerModelName", "DeviceSerialNumber", "SoftwareVersions"],
  visit: ["AdmissionID", "IssuerOfAdmissionIDSequence", "ServiceEpisodeID", "ServiceEpisodeDescription", "CurrentPatientLocation"],
  request: ["RequestingPhysician", "RequestingService", "RequestedProcedureDescription", "RequestedProcedureCodeSequence", "RequestAttributesSequence", "RequestedProcedureID"],
  performed: ["PerformedProcedureStepID", "PerformedProcedureStepStartDate", "PerformedProcedureStepStartTime", "PerformedProcedureStepEndDate", "PerformedProcedureStepDescription"],
};

for (const [module, keys] of Object.entries(MODULES)) {
  test(`the host's value wins for the ${module} attributes`, () => {
    const file = Object.fromEntries(keys.map((key) => [key, "FILE"]));
    const host = Object.fromEntries(keys.map((key) => [key, "HOST"]));
    assert.deepEqual(J.mergeHeader(wasm, host, { ...file, Rows: 1 }), { ...host, Rows: 1 });
  });
}

test("a host-owned attribute absent from the header was removed there; emptied is empty; left out keeps the file's", () => {
  const file = { PatientName: "FILE^NAME", PatientBirthDate: "19700101", StudyDescription: "S", AccessionNumber: "A", Manufacturer: "M", Rows: 4 };
  // PatientName removed, PatientBirthDate emptied, StudyDescription left out; Rows is not the host's to remove.
  const host = { PatientBirthDate: null, AccessionNumber: "A2" };
  assert.deepEqual(J.mergeHeader(wasm, host, file, ["StudyDescription"]), { PatientBirthDate: null, StudyDescription: "S", AccessionNumber: "A2", Rows: 4 });
  // End to end: a header that has no PatientName and leaves a LUT out.
  const std = { ...BASE, "00100020": { vr: "LO" }, "00283006": { vr: "US" } };
  const parsed = flatJson(std);
  const merged = J.mergeHeader(wasm, parsed.flat, { PatientName: "FILE^NAME", PatientID: "F", LUTData: { InlineBinary: "AAA=" } }, parsed.omittedKeys);
  assert.deepEqual(merged, { PatientID: null, LUTData: { InlineBinary: "AAA=" } });
});

test("what the host doesn't own is the file's, whatever the header says, and without a file the header is whole", () => {
  assert.deepEqual(J.mergeHeader(wasm, { PatientName: "A^B", ImageComments: "host", Columns: 9, "00091001": { vr: "LO", Value: "p" } }, { Rows: 4 }), { Rows: 4, PatientName: "A^B" });
  assert.deepEqual(J.mergeHeader(wasm, null, { Rows: 4 }), { Rows: 4 });
  assert.deepEqual(J.mergeHeader(wasm, { PatientName: "A^B", Rows: 4 }, null), { PatientName: "A^B", Rows: 4 });
  assert.deepEqual(J.mergeHeader(wasm, undefined, undefined), {});
  const file = { PatientName: "F" };
  J.mergeHeader(wasm, { PatientName: "H" }, file);
  assert.equal(file.PatientName, "F");
});

const TAGS_RS = fs.readFileSync(path.join(__dirname, "../../crates/dcmnorm-dictionary/src/tags.rs"), "utf8");
// What the host does not own in its whole groups: it describes the image.
const IMAGE_ATTRIBUTES = new Set(["00100028", "00102210", "00109431"]);

test("the whole groups 0010, 0012, 0032 and 0038 are the host's, but for what describes the image (every tag of tags.rs)", () => {
  const all = [...TAGS_RS.matchAll(/^\/\/\/ (\w+) \((00(?:10|12|32|38)),([0-9A-F]{4})\)/gm)];
  assert.ok(all.length > 150, `found ${all.length} attributes`);
  for (const [, keyword, group, element] of all) {
    const tag = group + element;
    const merged = J.mergeHeader(wasm, { [keyword]: "HOST" }, { [keyword]: "FILE" });
    assert.equal(merged[keyword], IMAGE_ATTRIBUTES.has(tag) ? "FILE" : "HOST", `${keyword} ${tag}`);
  }
  // The ones that were missing from a keyword list.
  for (const keyword of ["PatientBirthName", "PatientTelecomInformation", "PatientBirthDateInAlternativeCalendar", "IssuerOfAdmissionID", "IssuerOfClinicalTrialSubjectID"]) {
    assert.equal(J.mergeHeader(wasm, { [keyword]: "HOST" }, { [keyword]: "FILE" })[keyword], "HOST", keyword);
  }
});

test("a key only the file has is placed by its tag: removed when host-owned and absent from the header, kept otherwise", () => {
  const file = { PatientBirthName: "FILE", SubjectRelativePositionInImage: 1, "00091001": { vr: "LO", Value: "p" }, "00101234": { vr: "LO", Value: "x" } };
  assert.deepEqual(J.mergeHeader(wasm, {}, file), { SubjectRelativePositionInImage: 1, "00091001": { vr: "LO", Value: "p" } });
});

test("the listed attributes of groups 0008, 0018, 0020 and 0040 are the host's, the rest of them the file's", () => {
  for (const keyword of ["DateOfManufacture", "DateOfInstallation", "OtherStudyNumbers", "ReferencedVisitSequence", "PatientTransportArrangements", "NamesOfIntendedRecipientsOfResults", "PerformedProcedureStepDiscontinuationReasonCodeSequence", "ActualHumanPerformersSequence", "StudyIDIssuer", "PlacerOrderNumberProcedure", "FillerOrderNumberProcedure", "PlacerOrderNumberImagingServiceRequestRetired", "FillerOrderNumberImagingServiceRequestRetired", "PlacerOrderNumberImagingServiceRequest", "ReasonForRequestedProcedureCodeSequence", "RequestedProcedureComments", "RequestedProcedureLocation", "OrderCallbackTelecomInformation", "ReasonForTheImagingServiceRequest", "PerformedProcedureStepStartDateTime", "PerformedProcedureStepEndDateTime", "PerformedProcedureStepStatus", "InstitutionalDepartmentTypeCodeSequence", "DeviceUID", "UDISequence", "ManufacturerDeviceClassUID", "RequestingPhysicianIdentificationSequence"]) {
    assert.equal(J.mergeHeader(wasm, { [keyword]: "HOST" }, { [keyword]: "FILE" })[keyword], "HOST", keyword);
  }
  for (const keyword of ["SliceThickness", "ImagePositionPatient", "FrameOfReferenceUID", "PatientPosition", "InstanceNumber", "SOPInstanceUID", "Rows", "PixelData"]) {
    assert.equal(J.mergeHeader(wasm, { [keyword]: "HOST" }, { [keyword]: "FILE" })[keyword], "FILE", keyword);
  }
});

// ---- an index entry from a header ----------------------------------------------------------------------------------

test("headerResult: an index entry without its file, which indexFiles groups like a file's", async () => {
  const files = F.makeViewerFixtures(wasm).filter((f) => f.kind === "dicom" && f.study === F.STUDY_A1).slice(0, 4);
  const env = F.memEnv(wasm);
  const items = files.map((f, i) => ({ id: String(i), path: f.path, readable: { kind: "file", file: new F.MemFile(f.bytes, f.path) } }));
  const fromFiles = items.map((item) => X.readFileHeader(item, env));
  const results = files.map((f, i) => {
    const { flat } = flatJson(standardOf(f.bytes));
    return X.headerResult({ id: String(i), path: f.path, size: f.bytes.length }, flat, i === 0 ? "1.2.840.10008.1.2.1" : undefined);
  });
  for (const [i, r] of results.entries()) {
    assert.equal(r.kind, "dicom");
    assert.equal(r.frameIndex, null);
    assert.equal(r.frameIndexFrom, null);
    assert.equal(r.size, files[i].bytes.length);
    // The transfer syntax is the caller's: a header has no File Meta of its own to say it, the file says it later.
    assert.equal(r.facts.ts, i === 0 ? "1.2.840.10008.1.2.1" : "");
    assert.deepEqual({ ...r.facts, ts: "" }, { ...fromFiles[i].facts, ts: "" });
  }
  const index = await X.indexFiles(items.map((item) => item.readable.file), { readHeaders: async () => results });
  const study = index.studies.get(F.STUDY_A1);
  assert.equal(study.instances.length, 4);
  assert.deepEqual(study.instances.map((x) => x.sop).sort(), files.map((f) => f.sop).sort());
});

test("headerResult: a header without the UIDs is unreadable, not an entry", () => {
  assert.deepEqual(X.headerResult({ id: "1", path: "p" }, { PatientName: "A" }), { id: "1", path: "p", kind: "unreadable", reason: "missing_uids" });
});

test("the worker's header op takes an item's host header: the entry is the file's merged with it, in the same form", async () => {
  const Worker = await import(path.join(__dirname, "../src/core/decode/decode-worker.js"));
  const ct = F.makeLocalFixtures(wasm).find((f) => f.sop === `${F.STUDY_A1}.1.1`);
  const handler = Worker.createDecodeHandler(F.memEnv(wasm));
  const dicom = standardOf(ct.bytes);
  dicom["00100010"] = { vr: "PN", Value: [{ Alphabetic: "SYNTHETIC^CORRECTED" }] };
  dicom["00280010"] = { vr: "US", Value: [1] };
  delete dicom["00081030"];
  const item = { id: "0", path: "p", readable: { kind: "bytes", bytes: ct.bytes } };
  const { result } = await handler.handle("header", { items: [item, { ...item, id: "1", dicom }, { ...item, id: "2", dicom, readable: { kind: "bytes", bytes: ct.bytes.subarray(0, 600) } }] });
  const [plain, merged, cut] = result;
  assert.equal(merged.metadata.PatientName, "SYNTHETIC^CORRECTED");
  assert.equal(merged.facts.patientName, "SYNTHETIC^CORRECTED");
  assert.ok(!("StudyDescription" in merged.metadata), "an attribute the host's header lacks was removed there");
  assert.equal(merged.facts.studyDescription, "");
  assert.equal(merged.metadata.Rows, plain.metadata.Rows, "what describes pixels is the file's");
  assert.equal(merged.facts.ts, plain.facts.ts);
  assert.deepEqual(merged.frameIndex, plain.frameIndex);
  assert.deepEqual(Object.keys(merged), Object.keys(plain));
  assert.equal(cut.kind, "unreadable");
});
