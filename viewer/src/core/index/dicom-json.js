// A header given as DICOM JSON (PS3.18 F.2, one object per instance, no Pixel Data; docs/viewer-host-contract.md
// 3.3) as the flat metadata readFileHeader gives from a file, and the merge of the two.
//
// The conversion is dcmnorm's own (writeJson then readJson, "standard" format in, flat out), so a value has exactly the
// form the file's header pass gives it. Nothing here reads a file or opens a connection: a BulkDataURI is only noted as
// left out, never followed.

const TAG_KEY = /^[0-9A-Fa-f]{8}$/;
const VRS = new Set(
  "AE AS AT CS DA DS DT FL FD IS LO LT OB OD OF OL OV OW PN SH SL SQ SS ST SV TM UC UI UL UN UR US UT UV".split(" ")
);
// A value of these VRs with no Value and no InlineBinary was left out by the host (binary values over about 1 KB), not
// empty.
const BINARY_VRS = new Set(["OB", "OD", "OF", "OL", "OV", "OW", "UN"]);
// Binary data whatever VR the host gave it (a LUT descriptor's neighbours are US or SS, their data OW): (0028,3006),
// (0028,1201-1204) and (0028,1221-1223) given as {vr} alone were left out.
const LUT_DATA = new Set(
  ["00283006", "00281201", "00281202", "00281203", "00281204", "00281221", "00281222", "00281223"]
);
// What writeJson adds around a dataset: a header carries none of it.
const FILE_META_KEYS = [
  "FileMetaInformationVersion",
  "MediaStorageSOPClassUID",
  "MediaStorageSOPInstanceUID",
  "TransferSyntaxUID",
  "ImplementationClassUID",
  "ImplementationVersionName",
];
// A binary value valid for every VR (8 bytes: OD and OV need a multiple of 8): stands in for an element left out,
// only to learn its key.
const PLACEHOLDER = "AAAAAAAAAAA=";
const SPECIFIC_CHARACTER_SET = "00080005";

const text = (value) => (value === null || value === undefined ? "" : String(value));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function leftOut(tag, attribute, vr) {
  if (attribute.BulkDataURI !== undefined) return true;
  const value = attribute.Value;
  const hasValue = Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
  return attribute.InlineBinary === undefined && !hasValue && (BINARY_VRS.has(vr) || LUT_DATA.has(tag));
}

// An element dcmnorm can't take: an unknown VR, a value that isn't an array, a sequence of anything but datasets.
function malformed(attribute, vr) {
  if (!VRS.has(vr)) return true;
  const value = attribute.Value;
  if (value === undefined || value === null) return false;
  if (!Array.isArray(value)) return true;
  return vr === "SQ" ? !value.every(isObject) : false;
}

// A copy of `dicom` without group 0002, items and delimiters (group FFFE), without any SpecificCharacterSet (the
// copy is UTF-8), without the elements the host left out and the malformed ones (their paths are pushed to
// `omitted`, their top-level tags to `placeholders`) and without elements that have no VR.
function clean(dicom, prefix, omitted, placeholders) {
  const out = {};
  for (const [hex, attribute] of Object.entries(dicom)) {
    if (!TAG_KEY.test(hex) || !isObject(attribute)) continue;
    const tag = hex.toUpperCase();
    if ((!prefix && tag.startsWith("0002")) || tag.startsWith("FFFE") || tag === SPECIFIC_CHARACTER_SET) continue;
    const vr = typeof attribute.vr === "string" ? attribute.vr.toUpperCase() : "";
    if (!vr) continue;
    const path = prefix ? `${prefix}.${tag}` : tag;
    if (leftOut(tag, attribute, vr) || malformed(attribute, vr)) {
      omitted.push(path);
      if (!prefix) placeholders[tag] = { vr: BINARY_VRS.has(vr) ? vr : "OB", InlineBinary: PLACEHOLDER };
      continue;
    }
    const copy = { ...attribute, vr };
    delete copy.Keyword;
    delete copy.VM;
    if (vr === "SQ" && Array.isArray(attribute.Value)) {
      copy.Value = attribute.Value.map((item, i) => clean(item, `${path}[${i}]`, omitted, placeholders));
    }
    out[tag] = copy;
  }
  return out;
}

function flatOf(dcmnorm, dataset) {
  const utf8 = { [SPECIFIC_CHARACTER_SET]: { vr: "CS", Value: ["ISO_IR 192"] }, ...dataset };
  const flat = JSON.parse(dcmnorm.readJson(dcmnorm.writeJson(JSON.stringify(utf8), { format: "standard" })));
  for (const key of FILE_META_KEYS) delete flat[key];
  return flat;
}

// The flat metadata of `dataset`; an element dcmnorm refuses is left out of it (its tag and path are pushed to
// `omitted`), not the whole header.
function flatOrElements(dcmnorm, dataset, omitted, placeholders) {
  const flat = {};
  // Whole, else by halves: a refused element is found in about 2 log2(n) writes, not n.
  const add = (entries) => {
    try {
      Object.assign(flat, flatOf(dcmnorm, Object.fromEntries(entries)));
    } catch {
      if (entries.length > 1) {
        const half = entries.length >> 1;
        add(entries.slice(0, half));
        add(entries.slice(half));
      } else if (entries.length) {
        omitted.push(entries[0][0]);
        placeholders[entries[0][0]] = { vr: "OB", InlineBinary: PLACEHOLDER };
      }
    }
  };
  add(Object.entries(dataset));
  return flat;
}

/**
 * The flat metadata readFileHeader gives (`metadata`) from one instance's DICOM JSON (PS3.18 F.2; hex tag keys):
 * `{flat, omitted, omittedKeys}`. `dcmnorm` is the loaded dcmnorm-wasm module (writeJson, readJson).
 * - Ignored: `Keyword` and `VM` fields, group 0002 and elements without a `vr`. The text is taken as UTF-8, as DICOM
 *   JSON is, whatever SpecificCharacterSet says; `flat.SpecificCharacterSet` is the header's own, or absent.
 * - `omitted`: the tag paths (`7FE00010`, `00400275[0].00420011`: tags and item indexes, never a value) of the
 *   elements the host left out (a BulkDataURI, or `{vr}` alone on a binary VR or on LUT data) and of the malformed
 *   ones (an unknown VR, a Value that isn't an array, ...). None is in `flat`, not as an empty value either: the
 *   viewer reads them from the file when it needs them.
 * - `omittedKeys`: the `flat` keys of the top-level ones (what mergeHeader needs).
 * An element of any other VR without a Value is empty (null; an empty sequence is []).
 */
export function flatFromDicomJson(dcmnorm, dicom) {
  if (!isObject(dicom)) throw new Error("dicom must be an object");
  const omitted = [];
  const placeholders = {};
  const dataset = clean(dicom, "", omitted, placeholders);
  const flat = flatOrElements(dcmnorm, dataset, omitted, placeholders);
  const own = dicom[SPECIFIC_CHARACTER_SET];
  if (!isObject(own)) delete flat.SpecificCharacterSet;
  else if (Array.isArray(own.Value) && own.Value.length) flat.SpecificCharacterSet = own.Value.map(text).join("\\");
  else flat.SpecificCharacterSet = null;
  const omittedKeys = Object.keys(placeholders).length ? Object.keys(flatOf(dcmnorm, placeholders)) : [];
  return { flat, omitted, omittedKeys: omittedKeys.filter((key) => key !== "SpecificCharacterSet") };
}

// ---- merging with the file's -------------------------------------------------------------------------------------

// What the host owns, by tag: the whole groups 0010 (patient), 0012 (clinical trial), 0032 (study and request) and 0038
// (visit), but for what describes the image; and, of groups 0008, 0018, 0020 and 0040, these study, series, equipment,
// request and performed procedure attributes.
const HOST_GROUPS = new Set(["0010", "0012", "0032", "0038"]);
const IMAGE_TAGS = new Set([
  "00100028", // SubjectRelativePositionInImage
  "00102210", // AnatomicalOrientationType
  "00109431", // ExaminedBodyThickness
]);
const HOST_TAGS = new Set([
  "00080020", // StudyDate
  "00080021", // SeriesDate
  "00080030", // StudyTime
  "00080031", // SeriesTime
  "00080050", // AccessionNumber
  "00080051", // IssuerOfAccessionNumberSequence
  "00080060", // Modality
  "00080070", // Manufacturer
  "00080080", // InstitutionName
  "00080081", // InstitutionAddress
  "00080082", // InstitutionCodeSequence
  "00080090", // ReferringPhysicianName
  "00080092", // ReferringPhysicianAddress
  "00080094", // ReferringPhysicianTelephoneNumbers
  "00080096", // ReferringPhysicianIdentificationSequence
  "0008009C", // ConsultingPhysicianName
  "0008009D", // ConsultingPhysicianIdentificationSequence
  "00081010", // StationName
  "00081030", // StudyDescription
  "00081032", // ProcedureCodeSequence
  "0008103E", // SeriesDescription
  "0008103F", // SeriesDescriptionCodeSequence
  "00081040", // InstitutionalDepartmentName
  "00081041", // InstitutionalDepartmentTypeCodeSequence
  "00081048", // PhysiciansOfRecord
  "00081049", // PhysiciansOfRecordIdentificationSequence
  "00081050", // PerformingPhysicianName
  "00081052", // PerformingPhysicianIdentificationSequence
  "00081060", // NameOfPhysiciansReadingStudy
  "00081062", // PhysiciansReadingStudyIdentificationSequence
  "00081070", // OperatorsName
  "00081072", // OperatorIdentificationSequence
  "00081080", // AdmittingDiagnosesDescription
  "00081084", // AdmittingDiagnosesCodeSequence
  "00081090", // ManufacturerModelName
  "00081110", // ReferencedStudySequence
  "00081111", // ReferencedPerformedProcedureStepSequence
  "00081120", // ReferencedPatientSequence
  "00081125", // ReferencedVisitSequence
  "00081250", // RelatedSeriesSequence
  "00180015", // BodyPartExamined
  "00181000", // DeviceSerialNumber
  "00181002", // DeviceUID
  "00181008", // GantryID
  "0018100A", // UDISequence
  "0018100B", // ManufacturerDeviceClassUID
  "00181020", // SoftwareVersions
  "00181030", // ProtocolName
  "00181200", // DateOfLastCalibration
  "00181201", // TimeOfLastCalibration
  "00181204", // DateOfManufacture
  "00181205", // DateOfInstallation
  "0020000D", // StudyInstanceUID
  "0020000E", // SeriesInstanceUID
  "00200010", // StudyID
  "00200011", // SeriesNumber
  "00200060", // Laterality
  "00201070", // OtherStudyNumbers
  "00400026", // OrderPlacerIdentifierSequence
  "00400027", // OrderFillerIdentifierSequence
  "00400241", // PerformedStationAETitle
  "00400242", // PerformedStationName
  "00400243", // PerformedLocation
  "00400244", // PerformedProcedureStepStartDate
  "00400245", // PerformedProcedureStepStartTime
  "00400250", // PerformedProcedureStepEndDate
  "00400251", // PerformedProcedureStepEndTime
  "00400252", // PerformedProcedureStepStatus
  "00400253", // PerformedProcedureStepID
  "00400254", // PerformedProcedureStepDescription
  "00400255", // PerformedProcedureTypeDescription
  "00400260", // PerformedProtocolCodeSequence
  "00400275", // RequestAttributesSequence
  "00400280", // CommentsOnThePerformedProcedureStep
  "00400281", // PerformedProcedureStepDiscontinuationReasonCodeSequence
  "00401001", // RequestedProcedureID
  "00401002", // ReasonForTheRequestedProcedure
  "00401003", // RequestedProcedurePriority
  "00401004", // PatientTransportArrangements
  "00401005", // RequestedProcedureLocation
  "00401006", // PlacerOrderNumberProcedure
  "00401007", // FillerOrderNumberProcedure
  "0040100A", // ReasonForRequestedProcedureCodeSequence
  "00401010", // NamesOfIntendedRecipientsOfResults
  "00401012", // ReasonForPerformedProcedureCodeSequence
  "00401400", // RequestedProcedureComments
  "00402001", // ReasonForTheImagingServiceRequest
  "00402004", // IssueDateOfImagingServiceRequest
  "00402005", // IssueTimeOfImagingServiceRequest
  "00402006", // PlacerOrderNumberImagingServiceRequestRetired
  "00402007", // FillerOrderNumberImagingServiceRequestRetired
  "00402008", // OrderEnteredBy
  "00402009", // OrderEntererLocation
  "00402010", // OrderCallbackPhoneNumber
  "00402011", // OrderCallbackTelecomInformation
  "00402016", // PlacerOrderNumberImagingServiceRequest
  "00402017", // FillerOrderNumberImagingServiceRequest
  "00402400", // ImagingServiceRequestComments
  "00404035", // ActualHumanPerformersSequence
  "00404050", // PerformedProcedureStepStartDateTime
  "00404051", // PerformedProcedureStepEndDateTime
]);

const hostOwnsTag = (tag) => (HOST_GROUPS.has(tag.slice(0, 4)) ? !IMAGE_TAGS.has(tag) : HOST_TAGS.has(tag));

// The tag of each keyword already asked, null for one dcmnorm doesn't know. A keyword is turned into its tag by a
// one-element dataset through writeJson (flat in) and readJson (standard out, which names each element's Keyword):
// the dictionary stays in dcmnorm-wasm.
const tagOfKeyword = new Map();
const PROBES = [null, [], { InlineBinary: PLACEHOLDER }];

function tagOf(dcmnorm, key) {
  if (TAG_KEY.test(key)) return key.toUpperCase();
  if (tagOfKeyword.has(key)) return tagOfKeyword.get(key);
  let tag = null;
  for (const probe of PROBES) {
    try {
      const bytes = dcmnorm.writeJson(JSON.stringify({ [key]: probe }), { format: "flat" });
      const standard = JSON.parse(dcmnorm.readJson(bytes, { format: "standard", keyStyle: "hex" }));
      tag = Object.keys(standard).find((hex) => standard[hex].Keyword === key) || null;
      break;
    } catch {
      // Another value shape may suit its VR.
    }
  }
  tagOfKeyword.set(key, tag);
  return tag;
}

function hostOwns(dcmnorm, key) {
  const tag = tagOf(dcmnorm, key);
  return tag !== null && hostOwnsTag(tag);
}

/**
 * The header the viewer uses, from the host's flat header, the file's flat header and the host's `omittedKeys`
 * (flatFromDicomJson's); `dcmnorm` is the loaded dcmnorm-wasm module, which knows each key's tag.
 * - A host-owned attribute (see above) is the host's. A header is complete but for what it marks as left out, so one
 *   absent from it was removed there and the file's value is dropped; one marked as left out keeps the file's.
 * - A host-owned sequence is taken whole: elements left out inside it are not restored from the file.
 * - Everything else is the file's alone and a host's value for it is never used: group 0028, transfer syntax,
 *   functional groups, geometry, Pixel Data, the other bulk values.
 * - With no file (null) the host's header is all there is and is returned whole.
 * The inputs are not changed.
 */
export function mergeHeader(dcmnorm, flatFromHost, flatFromFile, omittedKeys = []) {
  if (!flatFromFile) return { ...(flatFromHost || {}) };
  const host = flatFromHost || {};
  const left = new Set(omittedKeys);
  const merged = { ...flatFromFile };
  for (const key of Object.keys(flatFromFile)) {
    if (!(key in host) && !left.has(key) && hostOwns(dcmnorm, key)) delete merged[key];
  }
  for (const [key, value] of Object.entries(host)) if (hostOwns(dcmnorm, key)) merged[key] = value;
  return merged;
}
