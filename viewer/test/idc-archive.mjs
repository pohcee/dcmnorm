// An archive like the Imaging Data Commons for the tests of src/sources, made from TestObjects (src/testing/synthetic.js): the answers of its API and of the
// buckets, by their real addresses. The unit tests give them to fetch, the UI tests to page.route: no test asks the real services.
import { API } from "../src/sources/idc/api.js";
import { STORAGE } from "../src/sources/buckets.js";
import { DICOMWEB } from "../src/sources/idc/frames.js";
import { part10, syntheticImage, syntheticStudy, uid } from "../src/testing/synthetic.js";

/** The object with another modality, for what is told by it: its file isn't a real one of that kind. */
export function asModality(object, modality, sopClass = object.sopClass) {
  const header = { ...object.header, "00080060": { vr: "CS", Value: [modality] }, "00080016": { vr: "UI", Value: [sopClass] } };
  return { ...object, sopClass, header, bytes: part10({ ...header, "7FE00010": { vr: "OW", bytes: object.bytes.slice(-8192) } }) };
}

/** A multipart answer with `parts`, as the DICOMweb service gives frames. */
export function multipart(boundary, transferSyntax, parts) {
  const text = (value) => new TextEncoder().encode(value);
  const all = [...parts.flatMap((part) => [text(`--${boundary}\r\nContent-Type: image/jpeg; transfer-syntax=${transferSyntax}\r\n\r\n`), part, text("\r\n")]), text(`--${boundary}--\r\n`)];
  const out = new Uint8Array(all.reduce((n, one) => n + one.length, 0));
  all.reduce((at, one) => (out.set(one, at), at + one.length), 0);
  return out;
}

/** An image of the kit's study `n`. */
export const image = (n, series, number, more = {}) => syntheticImage({ study: uid(n), series: uid(n, series), sop: uid(n, series, number), number, seriesNumber: series, levels: [40 + 10 * series], ...more });

const textOf = (object, tag) => String(object.header[tag]?.Value?.[0]?.Alphabetic ?? object.header[tag]?.Value?.[0] ?? "");

/**
 * studies: [{studyUid, objects}]. sizes: {series UID: bytes of all of it}, as the API says them. pageSize: files in one answer of the bucket's list.
 * sources: {series UID: {analysis_result_id, source_DOI, license_short_name}}, in the place of the others'. titles: {analysis_result_id: its title}.
 * frames(object, k): the bytes of its frame k, for the DICOMweb service.
 * -> {asked: [what was asked: "sql <statement> <params>", "list <series>", "read <sop> <from>-<to>", "frames <sop> <numbers>"], answer(url, {body, range}) -> {status, type, body},
 *     fail(test, status): what an `asked` that `test` matches is answered from now on (null: as it was)}
 */
export function archive(studies = [syntheticStudy(1)], { sizes = {}, collection = "synthetic_collection", license = "CC BY 4.0", doi = "10.5072/synthetic", pageSize = 100, frames = null, sources = {}, titles = {} } = {}) {
  const asked = [];
  let failing = [];
  const objects = studies.flatMap((study) => study.objects);
  const bySeries = Map.groupBy(objects, (object) => object.series);
  const files = new Map(objects.map((object, i) => [`folder-of-${object.series}/${String(i).padStart(4, "0")}.dcm`, object]));
  const seriesRow = ([series, own]) => ({
    StudyInstanceUID: own[0].study, SeriesInstanceUID: series, Modality: textOf(own[0], "00080060"), SeriesDescription: textOf(own[0], "0008103E"), instanceCount: own.length,
    series_size_MB: (sizes[series] || own.reduce((n, o) => n + o.bytes.length, 0)) / 1e6, aws_bucket: "idc-open-data-two", crdc_series_uuid: `folder-of-${series}`,
    collection_id: collection, license_short_name: license, source_DOI: doi, StudyDate: "2026-11-01", StudyDescription: textOf(own[0], "00081030"), PatientID: textOf(own[0], "00100020"), analysis_result_id: null,
    ...sources[series],
  });

  function sql({ sql: statement, params }) {
    asked.push(`sql ${statement} ${JSON.stringify(params)}`);
    const rows = [...bySeries].map(seriesRow);
    if (statement.includes("collections_index")) return [{ collection_id: collection, collection_name: "Synthetic Collection" }];
    if (statement.includes("analysis_results_index")) return params.filter((id) => titles[id]).map((id) => ({ analysis_result_id: id, analysis_result_title: titles[id] }));
    if (statement.startsWith("SELECT DISTINCT Modality")) return [...new Set(rows.map((r) => r.Modality))].map((Modality) => ({ Modality }));
    if (statement.startsWith("SELECT DISTINCT BodyPart")) return [{ BodyPartExamined: "CHEST" }, { BodyPartExamined: null }];
    if (!statement.includes("GROUP BY")) return rows.filter((row) => row.StudyInstanceUID === params[0]);
    // The search: the words and a modality are all that is looked at.
    const words = params.filter((param) => param !== params.find((one) => /^[A-Z]{2}$/.test(one)));
    const [, offset] = /OFFSET (\d+)$/.exec(statement);
    const [, limit] = /LIMIT (\d+)/.exec(statement);
    const found = [...Map.groupBy(rows, (row) => row.StudyInstanceUID).values()].filter((own) => words.every((word) => own.some((row) => `${row.StudyDescription} ${row.SeriesDescription} ${row.PatientID}`.toLowerCase().includes(word.toLowerCase()))));
    return found.slice(Number(offset), Number(offset) + Number(limit)).map((own) => ({
      StudyInstanceUID: own[0].StudyInstanceUID, date: own[0].StudyDate, description: own[0].StudyDescription, modalities: [...new Set(own.map((r) => r.Modality))].join(","), parts: "CHEST",
      patient: own[0].PatientID, collection, images: own.reduce((n, r) => n + r.instanceCount, 0), mb: own.reduce((n, r) => n + r.series_size_MB, 0), licenses: license,
    }));
  }

  function answer(address, { body = null, range = null } = {}) {
    const fault = () => failing.find(([test]) => test.test(asked.at(-1)));
    const json = (value) => ({ status: 200, type: "application/json", body: JSON.stringify(value) });
    const refused = () => ({ status: fault()[1], type: "text/plain", body: "no" });
    if (address === `${API}/sql`) {
      const rows = sql(JSON.parse(body));
      return fault() ? refused() : json({ rows });
    }
    if (address.startsWith(`${DICOMWEB}/`)) {
      const [, study, series, sop, numbers] = /\/studies\/([\d.]+)\/series\/([\d.]+)\/instances\/([\d.]+)\/frames\/([\d,]+)$/.exec(address);
      const object = objects.find((o) => o.study === study && o.series === series && o.sop === sop);
      asked.push(`frames ${sop} ${numbers}`);
      if (fault()) return refused();
      const parts = numbers.split(",").map((n) => frames(object, Number(n) - 1));
      return { status: 200, type: 'multipart/related; boundary=b0; transfer-syntax=*; type="application/octet-stream"', body: multipart("b0", object.transferSyntax, parts) };
    }
    const url = new URL(address);
    const [, bucket, name] = /^\/storage\/v1\/b\/([^/]+)\/o(?:\/([^/]+))?$/.exec(url.pathname) || [];
    if (url.origin !== STORAGE || bucket !== "idc-open-idc1") throw new Error(`the archive has no ${address}`);
    if (!name) {
      const prefix = url.searchParams.get("prefix");
      asked.push(`list ${prefix.slice("folder-of-".length, -1)}`);
      if (fault()) return refused();
      const all = [...files].filter(([file]) => file.startsWith(prefix));
      const from = Number(url.searchParams.get("pageToken") || 0);
      const more = from + pageSize < all.length ? { nextPageToken: String(from + pageSize) } : {};
      return json({ items: all.slice(from, from + pageSize).map(([file, object]) => ({ name: file, size: String(object.bytes.length), md5Hash: `md5 of ${object.sop}` })), ...more });
    }
    const object = files.get(decodeURIComponent(name));
    const [, from, to] = (range && /^bytes=(\d+)-(\d+)$/.exec(range)) || [null, 0, object.bytes.length - 1];
    asked.push(`read ${object.sop} ${from}-${to}`);
    if (fault()) return refused();
    return { status: range ? 206 : 200, type: "application/dicom", body: object.bytes.slice(Number(from), Number(to) + 1) };
  }
  return {
    asked,
    answer,
    fail(test, status) {
      failing = failing.filter(([other]) => String(other) !== String(test));
      if (status) failing.push([test, status]);
    },
  };
}
