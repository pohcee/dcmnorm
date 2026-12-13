// The one place a UID path segment is checked and an object's path built (spec section 5.3). Sinks write only
// <opened folder>/dcmnorm-viewer/<SeriesInstanceUID>/<SOPInstanceUID>.dcm.

export const ROOT_DIR = "dcmnorm-viewer";
// Components of digits joined by single dots: no leading, trailing or doubled dot (a trailing dot is dropped from file
// names on some systems, so two UIDs could name one file), so never "." or "..".
const SEGMENT = /^[0-9]+(\.[0-9]+)*$/;

/** The UID if it is safe as one path segment, else null: digit components joined by single dots, 1-64 characters. */
export function safeUidSegment(uid) {
  if (typeof uid !== "string" || uid.length > 64 || !SEGMENT.test(uid)) return null;
  return uid;
}

/** {dir, name, path} of a stored object, or {error: "unsafe UID: series" | "unsafe UID: sop"}. */
export function objectPath({ seriesUid, sopInstanceUid }) {
  const series = safeUidSegment(seriesUid);
  if (series === null) return { error: "unsafe UID: series" };
  const sop = safeUidSegment(sopInstanceUid);
  if (sop === null) return { error: "unsafe UID: sop" };
  const name = `${sop}.dcm`;
  return { dir: [ROOT_DIR, series], name, path: `${ROOT_DIR}/${series}/${name}` };
}

const firstValue = (ds, tag) => {
  const e = ds && ds[tag];
  return e && Array.isArray(e.Value) ? e.Value[0] : undefined;
};

/**
 * objectPath for a StoredObject, plus a check that the UIDs used for the path are the dataset's own (00080018, 0020000E)
 * when the object carries its `dataset`. Returns {dir, name, path} or {error}.
 */
export function checkedObjectPath(obj) {
  const p = objectPath({ seriesUid: obj && obj.seriesUid, sopInstanceUid: obj && obj.sopInstanceUid });
  if (p.error) return p;
  const ds = obj.dataset;
  if (ds) {
    const sop = firstValue(ds, "00080018");
    if (sop !== undefined && sop !== obj.sopInstanceUid) return { error: "UID mismatch: sop" };
    const series = firstValue(ds, "0020000E");
    if (series !== undefined && series !== obj.seriesUid) return { error: "UID mismatch: series" };
  }
  return p;
}
