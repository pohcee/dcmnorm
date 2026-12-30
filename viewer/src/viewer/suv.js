/**
 * PET standardized uptake value, body weight (SUVbw): the factor that turns a PET voxel's activity concentration
 * (Bq/ml, the R16F volume's physical value) into SUVbw = concentration x weight (g) / injected dose decay-corrected to
 * the images' reference time (Bq). Pure, from one PET instance's DICOM JSON (keyword-keyed, as the study metadata
 * carries it: dcmnorm readJson, strings for numbers, "\" for multiple values, sequences as arrays of objects).
 *
 * Follows the QIBA / vendor-neutral recipe for the common case and refuses anything else, with the reason, so the
 * viewer shows Bq/ml instead of a wrong SUV:
 *  - Units (0054,1001) BQML; GML is already SUV (factor 1) if it is one by body weight (SUV Type (0054,1006) BW or
 *    none); anything else (CNTS, ...) has no SUV here.
 *  - DecayCorrection (0054,1102) START: the dose decays from the injection to the series start (SeriesDate/Time, else
 *    AcquisitionDate/Time); ADMIN: the images are already corrected to the injection, no decay; NONE refuses (each
 *    frame would need its own acquisition time).
 *  - PatientWeight (0010,1030) kg, RadiopharmaceuticalInformationSequence (0054,0016) item 1: RadionuclideTotalDose
 *    (0018,1074) Bq, RadionuclideHalfLife (0018,1075) s, RadiopharmaceuticalStartDateTime (0018,1078), else the series
 *    date with RadiopharmaceuticalStartTime (0018,1072) (an injection "after" the scan on that date is the day before).
 * No Philips/GE private scale factors, no SUVlbm/SUVbsa.
 *
 * pixelUnit() is the one place that says which unit an image's values are given in, and what they are multiplied by for
 * it: of the hover readout, of a fused overlay's readout and the colour bar, and of the measurements wherever they are shown,
 * handed out or written.
 */
(function (DV) {
// The viewer's i18n.js; a test that runs this file by itself has none: English.
const { t: tr } = typeof DVI18n !== "undefined" ? DVI18n
  : typeof require === "function" ? require("./i18n.js") : { t: (s, p) => (p ? s.replace(/\{(\w+)\}/g, (a, k) => (k in p ? String(p[k]) : a)) : s) };

function suvFirst(value) {
  if (Array.isArray(value)) return value.length ? suvFirst(value[0]) : null;
  if (value == null) return null;
  if (typeof value === "object" && "Value" in value) return suvFirst(value.Value);
  const text = String(value);
  const first = text.split("\\")[0].trim();
  return first === "" ? null : first;
}

function suvNumber(value) {
  const first = suvFirst(value);
  if (first == null) return null;
  const n = Number(first);
  return Number.isFinite(n) ? n : null;
}

function suvItem(sequence) {
  if (Array.isArray(sequence)) return sequence[0] && typeof sequence[0] === "object" ? sequence[0] : null;
  return sequence && typeof sequence === "object" ? sequence : null;
}

// DICOM DA + TM (or one DT) -> ms on a UTC-based clock (the two times compared share the scanner's time zone, so
// treating both as UTC gives the right difference). null when unparseable.
function suvParseDateTime(da, tm) {
  const date = suvFirst(da);
  const time = suvFirst(tm);
  if (!date || !/^\d{8}/.test(date)) return null;
  const y = Number(date.slice(0, 4));
  const mo = Number(date.slice(4, 6)) - 1;
  const d = Number(date.slice(6, 8));
  let h = 0;
  let mi = 0;
  let s = 0;
  if (time) {
    const t = time.replace(/:/g, "");
    if (!/^\d{2}/.test(t)) return null;
    h = Number(t.slice(0, 2));
    mi = t.length >= 4 ? Number(t.slice(2, 4)) : 0;
    s = t.length >= 6 ? Number(t.slice(4)) : 0;
    if (!Number.isFinite(s)) s = Number(t.slice(4, 6)) || 0;
  }
  return Date.UTC(y, mo, d, h, mi, 0) + Math.round(s * 1000);
}

function suvParseDt(dt) {
  const text = suvFirst(dt);
  if (!text || !/^\d{8}/.test(text)) return null;
  const core = text.replace(/[+-]\d{4}$/, "");
  return suvParseDateTime(core.slice(0, 8), core.length > 8 ? core.slice(8) : null);
}

/**
 * -> { factor, unit: "SUVbw", details } (multiply Bq/ml by factor), or { factor: null, reason } when SUV cannot be
 * computed honestly. Non-PET input -> { factor: null, reason: "not PET" }.
 */
function suvBodyWeightFactor(metadata) {
  const m = metadata || {};
  const modality = String(suvFirst(m.Modality) || "").toUpperCase();
  if (modality && modality !== "PT") return { factor: null, reason: tr("not PET") };
  const units = String(suvFirst(m.Units) || "").toUpperCase();
  const type = String(suvFirst(m.SUVType) || "").toUpperCase();
  if (units === "GML" && type && type !== "BW") return { factor: null, reason: tr("SUV of type {type}, not by body weight", { type }) };
  if (units === "GML") return { factor: 1, unit: "SUVbw", details: { units } };
  if (units !== "BQML") return { factor: null, reason: units ? tr("units {units}, not Bq/ml", { units }) : tr("no Units (0054,1001)") };
  const weightKg = suvNumber(m.PatientWeight);
  if (!(weightKg > 0)) return { factor: null, reason: tr("no patient weight") };
  const drug = suvItem(m.RadiopharmaceuticalInformationSequence);
  if (!drug) return { factor: null, reason: tr("no radiopharmaceutical information") };
  const doseBq = suvNumber(drug.RadionuclideTotalDose);
  if (!(doseBq > 0)) return { factor: null, reason: tr("no injected dose") };
  const decay = String(suvFirst(m.DecayCorrection) || "").toUpperCase();
  let decayedDoseBq = doseBq;
  let elapsedS = 0;
  if (decay === "START") {
    const halfLifeS = suvNumber(drug.RadionuclideHalfLife);
    if (!(halfLifeS > 0)) return { factor: null, reason: tr("no half-life") };
    const scan = suvParseDateTime(m.SeriesDate || m.AcquisitionDate, m.SeriesTime || m.AcquisitionTime)
      ?? suvParseDateTime(m.AcquisitionDate || m.StudyDate, m.AcquisitionTime);
    if (scan == null) return { factor: null, reason: tr("no series time") };
    let injection = suvParseDt(drug.RadiopharmaceuticalStartDateTime);
    if (injection == null && suvFirst(drug.RadiopharmaceuticalStartTime) != null) {
      injection = suvParseDateTime(m.SeriesDate || m.AcquisitionDate || m.StudyDate, drug.RadiopharmaceuticalStartTime);
      if (injection != null && injection > scan) injection -= 24 * 3600 * 1000;
    }
    if (injection == null) return { factor: null, reason: tr("no injection time") };
    elapsedS = (scan - injection) / 1000;
    if (elapsedS < 0 || elapsedS > 48 * 3600) return { factor: null, reason: tr("injection time after the scan") };
    decayedDoseBq = doseBq * Math.pow(2, -elapsedS / halfLifeS);
  } else if (decay !== "ADMIN") {
    return { factor: null, reason: decay ? tr("decay correction {decay}", { decay }) : tr("no decay correction (0054,1102)") };
  }
  return {
    factor: (weightKg * 1000) / decayedDoseBq,
    unit: "SUVbw",
    details: { units, weightKg, doseBq, decayedDoseBq, elapsedS, decay },
  };
}

// Units (0054,1001) -> [as it is shown, UCUM, digits]
const PET_UNITS = {
  BQML: ["Bq/ml", "Bq/ml"],
  CNTS: ["counts", "{counts}"],
  CPS: ["counts/s", "{counts}/s"],
  GML: ["g/ml", "g/ml", 2],
  CM2ML: ["cm²/ml", "cm2/ml", 2],
  PCNT: ["%", "%"],
  UMOLML: ["µmol/ml", "umol/ml"],
  UMOLMINML: ["µmol/min/ml", "umol/min/ml"],
  MGMINML: ["mg/min/ml", "mg/min/ml"],
  MLMING: ["ml/min/g", "ml/min/g"],
  MLG: ["ml/g", "ml/g"],
};

/**
 * What the values of an image (the stored ones rescaled) are: -> { factor, unit, ucum, digits? }: value x factor is in
 * `unit` ("SUVbw", "HU", "Bq/ml", ...; "" and null when it isn't known). digits: the decimals of small numbers.
 * modality: where the metadata says none.
 */
function pixelUnit(metadata, modality = "") {
  const m = metadata || {};
  const kind = String(suvFirst(m.Modality) || modality || "").trim().toUpperCase();
  const none = { factor: 1, unit: "", ucum: null };
  if (kind === "CT") {
    const isHu = /^(HU)?$/i.test(suvFirst(m.RescaleType) || "");
    return isHu ? { factor: 1, unit: "HU", ucum: "[hnsf'U]" } : none;
  }
  // A dose's values are times its Dose Grid Scaling (src/dicom_io/render.rs resolve_rescale).
  if (kind === "RTDOSE") return String(suvFirst(m.DoseUnits) || "").toUpperCase() === "GY" ? { factor: 1, unit: "Gy", ucum: "Gy", digits: 2 } : none;
  if (kind !== "PT") return none;
  const suv = suvBodyWeightFactor({ ...m, Modality: "PT" });
  if (suv.factor > 0) return { factor: suv.factor, unit: "SUVbw", ucum: "g/ml{SUVbw}", digits: 2 };
  const [unit, ucum, digits] = PET_UNITS[String(suvFirst(m.Units) || "").toUpperCase()] || ["", null];
  return { factor: 1, unit, ucum, digits };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { pixelUnit, suvBodyWeightFactor, suvParseDateTime, suvParseDt, suvNumber };
}

// What other files use.
Object.assign(DV, { pixelUnit, suvBodyWeightFactor });
})((globalThis.DV = globalThis.DV || {}));
