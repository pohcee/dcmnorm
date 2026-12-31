// The few attributes the hanging rules read, from a DICOM JSON header (PS3.18 F.2), under the keywords the viewer's
// series list takes them by. Not a general reader: everything else in the header is left alone.

const TAGS = [
  ["0020000D", "StudyInstanceUID"],
  ["00080020", "StudyDate"],
  ["00080030", "StudyTime"],
  ["00081030", "StudyDescription"],
  ["00100020", "PatientID"],
  ["00100021", "IssuerOfPatientID"],
  ["00100030", "PatientBirthDate"],
  ["0020000E", "SeriesInstanceUID"],
  ["00200011", "SeriesNumber"],
  ["0008103E", "SeriesDescription"],
  ["00080060", "Modality"],
  ["00180015", "BodyPartExamined"],
  ["00181030", "ProtocolName"],
  ["00200060", "Laterality"],
  ["00080018", "SOPInstanceUID"],
  ["00080016", "SOPClassUID"],
  ["00200013", "InstanceNumber"],
  ["00080008", "ImageType"],
  ["00200062", "ImageLaterality"],
  ["00185101", "ViewPosition"],
  ["00080068", "PresentationIntentType"],
  ["00200032", "ImagePositionPatient"],
  ["00200037", "ImageOrientationPatient"],
  ["00280008", "NumberOfFrames"],
  ["00280010", "Rows"],
  ["00280011", "Columns"],
  ["00480006", "TotalPixelMatrixColumns"],
  ["00480007", "TotalPixelMatrixRows"],
];
const ANATOMIC_REGION = "00082218";
const CODE_MEANING = "00080104";
const SHARED_GROUPS = "52009229";
const PER_FRAME_GROUPS = "52009230";
const PLANE_ORIENTATION = "00209116";
const IMAGE_ORIENTATION = "00200037";
// Number of Series Related Instances: what a query gives with a series, and how one header per series can say how many
// there are.
const SERIES_INSTANCES = "00201209";

const valuesOf = (dicom, tag) => {
  const element = dicom[tag];
  return element && Array.isArray(element.Value) ? element.Value : [];
};

// An Enhanced multi-frame image has its orientation in the functional groups: the shared ones, else the first frame's.
function planeOrientation(dicom, tag) {
  const groups = valuesOf(dicom, tag)[0];
  const plane = groups && valuesOf(groups, PLANE_ORIENTATION)[0];
  const orientation = plane ? valuesOf(plane, IMAGE_ORIENTATION) : [];
  return orientation.length ? [{ PlaneOrientationSequence: [{ ImageOrientationPatient: orientation }] }] : null;
}

/** The viewer's flat metadata of one instance, with only what the hanging rules read. */
export function flatHeader(dicom) {
  const flat = {};
  for (const [tag, keyword] of TAGS) {
    const values = valuesOf(dicom, tag);
    if (values.length) flat[keyword] = values.length === 1 ? values[0] : values;
  }
  const region = valuesOf(dicom, ANATOMIC_REGION)[0];
  const meaning = region && valuesOf(region, CODE_MEANING)[0];
  if (meaning) flat.AnatomicRegionSequence = [{ CodeMeaning: meaning }];
  const shared = planeOrientation(dicom, SHARED_GROUPS);
  const perFrame = shared ? null : planeOrientation(dicom, PER_FRAME_GROUPS);
  if (shared) flat.SharedFunctionalGroupsSequence = shared;
  if (perFrame) flat.PerFrameFunctionalGroupsSequence = perFrame;
  // The viewer's own objects say in a private block what they supersede (study-store.js supersededSopUids).
  if (!flat.Rows) for (const tag of Object.keys(dicom)) if (tag.startsWith("0099")) flat[tag] = dicom[tag];
  return flat;
}

/** How many instances the header says its series has, or null. */
export function seriesInstances(dicom) {
  const count = Number(valuesOf(dicom, SERIES_INSTANCES)[0]);
  return Number.isInteger(count) && count > 0 ? count : null;
}
