// How a study of IDC is named: ?idc=<StudyInstanceUID>[&series=<SeriesInstanceUID>] of the page, and what may be pasted on its start screen: a study's
// UID, or a link to a study in one of IDC's viewers, this page or a DICOMweb service.

/** The UID, or null for what is none. */
export function uidOf(text) {
  const uid = String(text || "").trim();
  return uid.length <= 64 && /^\d+(\.\d+)+$/.test(uid) ? uid : null;
}

const named = (study, series) => (uidOf(study) ? { study: uidOf(study), series: uidOf(series) } : null);

/** What the page's own address asks for -> {study, series (or null)}, null: nothing, or no UID. */
export const askedOf = (query) => named(query.get("idc"), query.get("series"));

// Several UIDs, separated by commas, in one parameter: the first.
function parameter(query, ...names) {
  for (const [name, value] of query) if (names.includes(name.toLowerCase())) return value.split(",")[0];
  return null;
}

/** What was pasted -> {study, series (or null)}, null: neither a UID nor a link with one. */
export function pastedStudy(text) {
  const given = String(text || "").trim();
  if (uidOf(given)) return named(given);
  let url;
  try {
    url = new URL(given);
  } catch {
    return null;
  }
  const series = parameter(url.searchParams, "seriesinstanceuids", "seriesinstanceuid", "series");
  const study = parameter(url.searchParams, "studyinstanceuids", "studyinstanceuid", "idc");
  if (study) return named(study, series);
  const path = /\/(?:viewer|studies)\/([\d.]+)(?:\/series\/([\d.]+))?/.exec(url.pathname);
  return path && named(path[1], path[2] || series);
}
