// The attributes that the editor offers, by what they are about, each with its tag. A rule may name any other standard one by its keyword; of these
// also by the tag.
const GROUPS = {
  Patient: {
    PatientName: "00100010",
    PatientID: "00100020",
    IssuerOfPatientID: "00100021",
    PatientBirthDate: "00100030",
    PatientSex: "00100040",
    PatientAge: "00101010",
    PatientSize: "00101020",
    PatientWeight: "00101030",
  },
  Study: {
    StudyDate: "00080020",
    StudyTime: "00080030",
    StudyID: "00200010",
    StudyDescription: "00081030",
    AccessionNumber: "00080050",
    ReferringPhysicianName: "00080090",
    InstitutionName: "00080080",
    StationName: "00081010",
  },
  Series: {
    Modality: "00080060",
    SeriesNumber: "00200011",
    SeriesDescription: "0008103E",
    SeriesDate: "00080021",
    SeriesTime: "00080031",
    ProtocolName: "00181030",
    BodyPartExamined: "00180015",
    Laterality: "00200060",
    PatientPosition: "00185100",
    OperatorsName: "00081070",
    PerformingPhysicianName: "00081050",
    SequenceName: "00180024",
  },
  Image: {
    InstanceNumber: "00200013",
    ImageType: "00080008",
    AcquisitionNumber: "00200012",
    AcquisitionDate: "00080022",
    AcquisitionTime: "00080032",
    AcquisitionDateTime: "0008002A",
    ContentDate: "00080023",
    ContentTime: "00080033",
    SliceThickness: "00180050",
    SpacingBetweenSlices: "00180088",
    SliceLocation: "00201041",
    PixelSpacing: "00280030",
    ImagerPixelSpacing: "00181164",
    Rows: "00280010",
    Columns: "00280011",
    NumberOfFrames: "00280008",
    ImageComments: "00204000",
    BurnedInAnnotation: "00280301",
    LossyImageCompression: "00282110",
    LossyImageCompressionRatio: "00282112",
    LossyImageCompressionMethod: "00282114",
    SOPClassUID: "00080016",
  },
  Contrast: {
    ContrastBolusAgent: "00180010",
    ContrastBolusRoute: "00181040",
    ContrastBolusVolume: "00181041",
    ContrastBolusStartTime: "00181042",
    ContrastBolusTotalDose: "00181044",
    ContrastFlowRate: "00181046",
  },
  "CT and X-ray": {
    KVP: "00180060",
    XRayTubeCurrent: "00181151",
    ExposureTime: "00181150",
    Exposure: "00181152",
    CTDIvol: "00189345",
    ConvolutionKernel: "00181210",
    ReconstructionDiameter: "00181100",
    DataCollectionDiameter: "00180090",
    GantryDetectorTilt: "00181120",
    TableHeight: "00181130",
    SpiralPitchFactor: "00189311",
    FilterType: "00181160",
    FocalSpots: "00181190",
    DistanceSourceToDetector: "00181110",
    DistanceSourceToPatient: "00181111",
    Grid: "00181166",
    ExposureIndex: "00181411",
    TargetExposureIndex: "00181412",
    DeviationIndex: "00181413",
    EntranceDoseInmGy: "00408302",
    OrganDose: "00400316",
    ImageLaterality: "00200062",
    ViewPosition: "00185101",
    PositionerPrimaryAngle: "00181510",
    PositionerSecondaryAngle: "00181511",
    CompressionForce: "001811A2",
    BodyPartThickness: "001811A0",
    AnodeTargetMaterial: "00181191",
    FilterMaterial: "00187050",
    FrameTime: "00181063",
    CineRate: "00180040",
  },
  MR: {
    MagneticFieldStrength: "00180087",
    RepetitionTime: "00180080",
    EchoTime: "00180081",
    InversionTime: "00180082",
    FlipAngle: "00181314",
    EchoTrainLength: "00180091",
    EchoNumbers: "00180086",
    NumberOfAverages: "00180083",
    PixelBandwidth: "00180095",
    ScanningSequence: "00180020",
    SequenceVariant: "00180021",
    ScanOptions: "00180022",
    MRAcquisitionType: "00180023",
    ReceiveCoilName: "00181250",
    DiffusionBValue: "00189087",
    TriggerTime: "00181060",
    SAR: "00181316",
  },
  "Nuclear medicine": {
    Units: "00541001",
    DecayCorrection: "00541102",
    ActualFrameDuration: "00181242",
    CorrectedImage: "00280051",
    CountsAccumulated: "00180070",
    SeriesType: "00541000",
    ReconstructionMethod: "00541103",
    AttenuationCorrectionMethod: "00541101",
    "RadiopharmaceuticalInformationSequence.Radiopharmaceutical": "00540016.00180031",
    "RadiopharmaceuticalInformationSequence.RadionuclideTotalDose": "00540016.00181074",
    "RadiopharmaceuticalInformationSequence.RadiopharmaceuticalStartTime": "00540016.00181072",
  },
  Ultrasound: {
    TransducerType: "00186031",
    TransducerData: "00185010",
    TransducerFrequency: "00186030",
    MechanicalIndex: "00185022",
    BoneThermalIndex: "00185024",
    SoftTissueThermalIndex: "00185027",
    DepthOfScanField: "00185050",
    HeartRate: "00181088",
  },
  Device: {
    Manufacturer: "00080070",
    ManufacturerModelName: "00081090",
    DeviceSerialNumber: "00181000",
    SoftwareVersions: "00181020",
    DetectorID: "0018700A",
  },
};

/** [{ group, tag: keyword or path of keywords, hex }] */
export const ATTRIBUTES = Object.freeze(
  Object.entries(GROUPS).flatMap(([group, tags]) => Object.entries(tags).map(([tag, hex]) => Object.freeze({ group, tag, hex }))),
);
const byHex = new Map(ATTRIBUTES.flatMap(({ tag, hex }) => {
  const keywords = tag.split(".");
  return hex.split(".").map((part, i) => [part, keywords[i]]);
}));

const KEYWORD = /^[A-Z][A-Za-z0-9]*$/;
const TAG = /^\(?([0-9a-f]{4}),?\s?([0-9a-f]{4})\)?$/i;
const isPrivate = (hex) => parseInt(hex.slice(0, 4), 16) % 2 === 1;

/**
 * A path as a rule has it ("SliceThickness", "(0018,0050)", "00540016.00181074") -> its steps, { keyword } or, of a private one,
 * { hex }; or a text: what is wrong with it.
 */
export function stepsOf(path) {
  if (typeof path !== "string" || !path.trim() || path.length > 200) return "must be an attribute's keyword or tag";
  const steps = [];
  for (const part of path.trim().split(".")) {
    const found = TAG.exec(part.trim()); // first: a private tag may look like a word (ABCD1005)
    if (!found && KEYWORD.test(part)) {
      steps.push({ keyword: part });
      continue;
    }
    if (!found) return `${JSON.stringify(part)} is neither a keyword nor a tag`;
    const hex = `${found[1]}${found[2]}`.toUpperCase();
    if (isPrivate(hex)) steps.push({ hex });
    else if (byHex.has(hex)) steps.push({ keyword: byHex.get(hex) });
    else return `the viewer doesn't know the tag ${hex}: give its keyword`;
  }
  if (steps.length > 6) return "goes too deep";
  if (steps.filter((step) => step.hex).length > 1) return "has more than one private tag";
  return steps;
}
