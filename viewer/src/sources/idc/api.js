// The Imaging Data Commons' API (https://api.imaging.datacommons.cancer.gov/v3/docs): what the archive has, asked with SQL over its index of series. It needs no
// account, and answers any page.
import { json, request } from "../requests.js";

export const API = "https://api.imaging.datacommons.cancer.gov/v3";
export const PAGE = 25;

// The index has the names of the files' folders in AWS's buckets; the same files are in Google's, some under another name.
const GOOGLE = Object.freeze({ "idc-open-data": "idc-open-data", "idc-open-data-two": "idc-open-idc1", "idc-open-data-cr": "idc-open-cr" });

// `params` for the statement's question marks -> its rows.
async function ask(api, sql, params, { rows = 1000, ...options } = {}) {
  const answer = await request(`${api}/sql`, {
    ...options, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sql, params, max_rows: rows }), read: json,
  });
  if (!Array.isArray(answer.rows)) throw new Error("no rows");
  return answer.rows;
}

const marks = (list) => list.map(() => "?").join(", ");
const list = (text) => String(text || "").split(",").map((one) => one.trim()).filter(Boolean);
const each = (rows, name) => [...new Set(rows.map((row) => row[name]).filter(Boolean).map(String))];

// The conditions of a search on the rows of the index -> {where, params}. only: what a page's idc() keeps it to.
function conditions({ text = "", study = null, collection = "", modality = "", bodyPart = "" }, only) {
  const parts = [];
  const params = [];
  const add = (sql, ...values) => {
    parts.push(sql);
    params.push(...values);
  };
  if (only.collections) add(`collection_id IN (${marks(only.collections)})`, ...only.collections);
  if (only.modalities) add(`Modality IN (${marks(only.modalities)})`, ...only.modalities);
  if (study) add("StudyInstanceUID = ?", study);
  if (collection) add("collection_id = ?", collection);
  if (modality) add("Modality = ?", modality);
  if (bodyPart) add("BodyPartExamined = ?", bodyPart);
  // Every word, in whichever of them.
  for (const word of text.split(/\s+/).filter(Boolean)) {
    add("contains(lower(concat_ws(' ', StudyDescription, SeriesDescription, PatientID, collection_id, BodyPartExamined)), lower(?))", word);
  }
  return { where: parts.length ? `WHERE ${parts.join(" AND ")}` : "", params };
}

/**
 * The studies with a series that is asked for, PAGE at a time -> {studies: [{study, date, description, modalities, bodyParts, patient, collection,
 * images, bytes, licenses}], more: whether there are others after them}. The sizes and modalities are of the whole study.
 */
export async function findStudies(api, given, only, { offset = 0, ...options } = {}) {
  const { where, params } = conditions(given, only);
  const sql = `SELECT StudyInstanceUID, min(StudyDate) AS date, any_value(StudyDescription) AS description, string_agg(DISTINCT Modality, ',') AS modalities,
    string_agg(DISTINCT BodyPartExamined, ',') AS parts, any_value(PatientID) AS patient, any_value(collection_id) AS collection, sum(instanceCount) AS images,
    sum(series_size_MB) AS mb, string_agg(DISTINCT license_short_name, ',') AS licenses
    FROM index WHERE StudyInstanceUID IN (SELECT StudyInstanceUID FROM index ${where}) GROUP BY StudyInstanceUID
    ORDER BY collection, patient, date, StudyInstanceUID LIMIT ${PAGE + 1} OFFSET ${Number(offset)}`;
  const rows = await ask(api, sql.replace(/\s+/g, " "), params, options);
  return {
    more: rows.length > PAGE,
    studies: rows.slice(0, PAGE).map((row) => ({
      study: row.StudyInstanceUID, date: String(row.date || "").replaceAll("-", ""), description: row.description || "", modalities: list(row.modalities).sort(),
      bodyParts: list(row.parts).sort(), patient: row.patient || "", collection: row.collection || "", images: Number(row.images) || 0, bytes: (Number(row.mb) || 0) * 1e6,
      licenses: list(row.licenses).sort(),
    })),
  };
}

/** What can be chosen -> {collections: [{id, name}], modalities, bodyParts}. */
export async function choices(api, only, options) {
  const { where, params } = conditions({}, only);
  const [collections, modalities, bodyParts] = await Promise.all([
    ask(api, `SELECT collection_id, collection_name FROM collections_index WHERE collection_id IN (SELECT collection_id FROM index ${where}) ORDER BY lower(collection_name)`, params, options),
    ask(api, `SELECT DISTINCT Modality FROM index ${where} ORDER BY Modality`, params, options),
    ask(api, `SELECT DISTINCT BodyPartExamined FROM index ${where} ORDER BY BodyPartExamined`, params, options),
  ]);
  return {
    collections: collections.map((row) => ({ id: row.collection_id, name: row.collection_name || row.collection_id })),
    modalities: each(modalities, "Modality"),
    bodyParts: each(bodyParts, "BodyPartExamined"),
  };
}

const isDoi = (text) => /^10\.\d+\/\S+$/.test(text || "");

// What a study is made of: its series by the publication and license that they come under. A collection's own come before results of an analysis of it.
function sourcesOf(rows) {
  const all = new Map();
  for (const row of rows) {
    const { collection_id: collection, analysis_result_id: analysis, license_short_name: license } = row;
    const doi = isDoi(row.source_DOI) ? row.source_DOI : null;
    const key = JSON.stringify([collection, analysis, license, doi]);
    if (!all.has(key)) all.set(key, { collection: collection || "", analysis: analysis || null, license: license || "", doi, series: [] });
    all.get(key).series.push({ uid: row.SeriesInstanceUID, modality: row.Modality || "", name: row.SeriesDescription || "" });
  }
  return [...all.values()].sort((a, b) => !!a.analysis - !!b.analysis || b.series.length - a.series.length);
}

/** The titles of studyOf()'s `sources` -> Map of the id of a collection or of an analysis -> its title. */
export async function titlesOf(api, sources, options) {
  const namesIn = async (table, name, title, ids) => {
    if (!ids.length) return [];
    return (await ask(api, `SELECT ${name}, ${title} FROM ${table} WHERE ${name} IN (${marks(ids)})`, ids, options)).filter((row) => row[title]).map((row) => [row[name], row[title]]);
  };
  const idsOf = (list, name) => [...new Set(list.map((source) => source[name]).filter(Boolean))];
  const found = await Promise.all([
    namesIn("collections_index", "collection_id", "collection_name", idsOf(sources.filter(({ analysis }) => !analysis), "collection")),
    namesIn("analysis_results_index", "analysis_result_id", "analysis_result_title", idsOf(sources, "analysis")),
  ]);
  return new Map(found.flat());
}

/**
 * A study's series, and what is to be said of where it is from -> null: there is no such study.
 * about.sources: [{collection, analysis: the id of the result it is (null: images of the collection), license, doi (or null), series: [{uid, modality, name}]}]
 */
export async function studyOf(api, study, options) {
  const rows = await ask(api, `SELECT SeriesInstanceUID, Modality, SeriesDescription, instanceCount, series_size_MB, aws_bucket, crdc_series_uuid, collection_id,
    license_short_name, source_DOI, analysis_result_id, StudyDate, StudyDescription, PatientID, PatientSex FROM index WHERE StudyInstanceUID = ?`.replace(/\s+/g, " "), [study], { ...options, rows: 10000 });
  if (!rows.length) return null;
  const [first] = rows;
  return {
    summary: {
      studyDate: String(first.StudyDate || "").replaceAll("-", "") || undefined, studyDescription: first.StudyDescription || undefined,
      patientId: first.PatientID || undefined, patientSex: first.PatientSex || undefined,
    },
    about: { collections: each(rows, "collection_id"), licenses: each(rows, "license_short_name"), dois: each(rows, "source_DOI").filter(isDoi), sources: sourcesOf(rows) },
    series: rows.map((row) => ({
      uid: row.SeriesInstanceUID, modality: row.Modality || "", name: row.SeriesDescription || "", objects: Number(row.instanceCount) || 0,
      bytes: (Number(row.series_size_MB) || 0) * 1e6, bucket: GOOGLE[row.aws_bucket] || row.aws_bucket, prefix: `${row.crdc_series_uuid}/`,
    })),
  };
}
