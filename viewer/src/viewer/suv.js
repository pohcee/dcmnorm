/**
 * PET standardized uptake value, body weight (SUVbw): the factor that turns a PET voxel's activity concentration
 * (Bq/ml, the R16F volume's physical value) into SUVbw = concentration x weight (g) / injected dose decay-corrected to
 * the images' reference time (Bq). Pure, from one PET instance's DICOM JSON (keyword-keyed, as the study metadata
 * carries it: dcmnorm readJson, strings for numbers, "\" for multiple values, sequences as arrays of objects).
 *
 * Follows the QIBA / vendor-neutral recipe for the common case and refuses anything else, with the reason, so the
 * viewer shows Bq/ml instead of a wrong SUV:
 *  - Units (0054,1001) BQML; GML is already SUV (factor 1); anything else (CNTS, ...) has no SUV here.
 *  - DecayCorrection (0054,1102) START: the dose decays from the injection to the series start (SeriesDate/Time, else
 *    AcquisitionDate/Time); ADMIN: the images are already corrected to the injection, no decay; NONE refuses (each
 *    frame would need its own acquisition time).
 *  - PatientWeight (0010,1030) kg, RadiopharmaceuticalInformationSequence (0054,0016) item 1: RadionuclideTotalDose
 *    (0018,1074) Bq, RadionuclideHalfLife (0018,1075) s, RadiopharmaceuticalStartDateTime (0018,1078), else the series
 *    date with RadiopharmaceuticalStartTime (0018,1072) (an injection "after" the scan on that date is the day before).
 * No Philips/GE private scale factors, no SUVlbm/SUVbsa.
 */
(function (DV) {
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
  if (modality && modality !== "PT") return { factor: null, reason: "not PET" };
  const units = String(suvFirst(m.Units) || "").toUpperCase();
  if (units === "GML") return { factor: 1, unit: "SUVbw", details: { units } };
  if (units !== "BQML") return { factor: null, reason: units ? `units ${units}, not Bq/ml` : "no Units (0054,1001)" };
  const weightKg = suvNumber(m.PatientWeight);
  if (!(weightKg > 0)) return { factor: null, reason: "no patient weight" };
  const drug = suvItem(m.RadiopharmaceuticalInformationSequence);
  if (!drug) return { factor: null, reason: "no radiopharmaceutical information" };
  const doseBq = suvNumber(drug.RadionuclideTotalDose);
  if (!(doseBq > 0)) return { factor: null, reason: "no injected dose" };
  const decay = String(suvFirst(m.DecayCorrection) || "").toUpperCase();
  let decayedDoseBq = doseBq;
  let elapsedS = 0;
  if (decay === "START") {
    const halfLifeS = suvNumber(drug.RadionuclideHalfLife);
    if (!(halfLifeS > 0)) return { factor: null, reason: "no half-life" };
    const scan = suvParseDateTime(m.SeriesDate || m.AcquisitionDate, m.SeriesTime || m.AcquisitionTime)
      ?? suvParseDateTime(m.AcquisitionDate || m.StudyDate, m.AcquisitionTime);
    if (scan == null) return { factor: null, reason: "no series time" };
    let injection = suvParseDt(drug.RadiopharmaceuticalStartDateTime);
    if (injection == null && suvFirst(drug.RadiopharmaceuticalStartTime) != null) {
      injection = suvParseDateTime(m.SeriesDate || m.AcquisitionDate || m.StudyDate, drug.RadiopharmaceuticalStartTime);
      if (injection != null && injection > scan) injection -= 24 * 3600 * 1000;
    }
    if (injection == null) return { factor: null, reason: "no injection time" };
    elapsedS = (scan - injection) / 1000;
    if (elapsedS < 0 || elapsedS > 48 * 3600) return { factor: null, reason: "injection time after the scan" };
    decayedDoseBq = doseBq * Math.pow(2, -elapsedS / halfLifeS);
  } else if (decay !== "ADMIN") {
    return { factor: null, reason: decay ? `decay correction ${decay}` : "no decay correction (0054,1102)" };
  }
  return {
    factor: (weightKg * 1000) / decayedDoseBq,
    unit: "SUVbw",
    details: { units, weightKg, doseBq, decayedDoseBq, elapsedS, decay },
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { suvBodyWeightFactor, suvParseDateTime, suvParseDt, suvNumber };
}

// What other files use.
Object.assign(DV, { suvBodyWeightFactor });
})((globalThis.DV = globalThis.DV || {}));
