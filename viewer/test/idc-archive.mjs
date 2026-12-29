// An archive like the Imaging Data Commons for the tests of app/idc, made from TestObjects (src/testing/synthetic.js): the answers of its DICOMweb service and
// of its API, by their real addresses. The unit tests give them to fetch, the UI tests to page.route: no test asks the real services.
import { API, DICOMWEB } from "../app/idc/services.js";
import { part10, syntheticImage, syntheticStudy, uid } from "../src/testing/synthetic.js";

const SEARCHED = ["00080016", "00080018", "00080060", "0020000D", "0020000E", "00200013", "00280008", "00280010", "00280011", "00280100"];
const some = (header, tags) => Object.fromEntries(tags.filter((tag) => header[tag]).map((tag) => [tag, header[tag]]));

/** The object with another modality, for what is told by it: its file isn't a real one of that kind. */
export function asModality(object, modality, sopClass = object.sopClass) {
  const header = { ...object.header, "00080060": { vr: "CS", Value: [modality] }, "00080016": { vr: "UI", Value: [sopClass] } };
  return { ...object, sopClass, header, bytes: part10({ ...header, "7FE00010": { vr: "OW", bytes: object.bytes.slice(-8192) } }) };
}

/** An image of the kit's study `n`. */
export const image = (n, series, number, more = {}) => syntheticImage({ study: uid(n), series: uid(n, series), sop: uid(n, series, number), number, seriesNumber: series, levels: [40 + 10 * series], ...more });

/**
 * study: {studyUid, objects}. sizes: {series UID: bytes of one of its objects}, as the API says them.
 * -> {asked: [path], answer(url) -> {status, type, body}, fail(test, status): what a path that `test` matches is answered from now on (null: as it was)}
 */
export function archive({ studyUid, objects } = syntheticStudy(1), { sizes = {}, collection = "synthetic_collection", license = "CC BY 4.0", doi = "10.5072/synthetic" } = {}) {
  const asked = [];
  let failing = [];
  const bySeries = Map.groupBy(objects, (o) => o.series);
  const json = (rows) => (rows.length ? { status: 200, type: "application/dicom+json", body: JSON.stringify(rows) } : { status: 204, type: "application/dicom+json", body: null });

  function answer(address) {
    if (address === `${API}/sql`) {
      asked.push("sql");
      const fault = failing.find(([test]) => test.test("sql"));
      if (fault) return { status: fault[1], type: "text/plain", body: "no" };
      const rows = [...bySeries].map(([series, own]) => ({ SeriesInstanceUID: series, collection_id: collection, license_short_name: license, source_DOI: doi, instanceCount: own.length, series_size_MB: ((sizes[series] || own[0].bytes.length) * own.length) / 1e6 }));
      return { status: 200, type: "application/json", body: JSON.stringify({ rows }) };
    }
    if (!address.startsWith(`${DICOMWEB}/`)) throw new Error(`the archive has no ${address}`);
    const path = address.slice(DICOMWEB.length);
    asked.push(path);
    const fault = failing.find(([test]) => test.test(path));
    if (fault) return { status: fault[1], type: "text/plain", body: "no" };
    const url = new URL(address);
    const at = /\/studies(?:\/([\d.]+))?(?:\/series\/([\d.]+))?(?:\/instances\/([\d.]+))?(\/series|\/instances|\/metadata)?$/.exec(url.pathname);
    const [, study = url.searchParams.get("StudyInstanceUID"), series, sop, what] = at;
    if (study !== studyUid) return what === "/metadata" || sop ? { status: 404, type: "text/plain", body: "no" } : json([]);
    if (sop) {
      const object = objects.find((o) => o.sop === sop);
      return object ? { status: 200, type: `application/dicom; transfer-syntax=${object.transferSyntax}`, body: object.bytes } : { status: 404, type: "text/plain", body: "no" };
    }
    if (what === "/metadata") return json(bySeries.get(series).map((o) => ({ ...o.header, "00020010": { vr: "UI", Value: [o.transferSyntax] } })));
    if (what === "/series") return json([...bySeries.values()].map(([o]) => some(o.header, ["00080060", "0008103E", "0020000D", "0020000E", "00200011"])));
    if (what === "/instances") {
      const [offset, limit] = ["offset", "limit"].map((name) => Number(url.searchParams.get(name)));
      return json(objects.slice(offset, offset + limit).map((o) => some(o.header, SEARCHED)));
    }
    return json([some(objects[0].header, ["00080020", "00080030", "00080050", "00081030", "00100010", "00100020", "00100030", "00100040", "0020000D"])]);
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
