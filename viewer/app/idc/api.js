// What IDC's API knows of a study and its DICOMweb service doesn't: the collection, the license, where it was published, and how large the series are.
import { ServiceError } from "./requests.js";

const SQL = "SELECT SeriesInstanceUID, collection_id, license_short_name, source_DOI, instanceCount, series_size_MB FROM index WHERE StudyInstanceUID = ?";

const each = (rows, name) => [...new Set(rows.map((row) => row[name]).filter(Boolean).map(String))];

/** -> {collections, licenses, dois, objectBytes: Map(series UID -> the size of one of its objects, on average)}. Rejects where there is no such answer. */
export async function aboutStudy(root, study, signal) {
  const response = await fetch(`${root}/sql`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: SQL, params: [study] }),
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal,
  });
  if (!response.ok) throw new ServiceError("failed", `HTTP ${response.status}`, response.status);
  const { rows } = await response.json();
  if (!Array.isArray(rows)) throw new ServiceError("failed", "no rows");
  const sized = rows.filter((row) => row.series_size_MB > 0 && row.instanceCount > 0);
  return {
    collections: each(rows, "collection_id"),
    licenses: each(rows, "license_short_name"),
    dois: each(rows, "source_DOI").filter((doi) => /^10\.\d+\/\S+$/.test(doi)),
    objectBytes: new Map(sized.map((row) => [row.SeriesInstanceUID, (row.series_size_MB * 1e6) / row.instanceCount])),
  };
}
