// The one place a UID path segment is checked and an object's path built (spec section 5.3). Sinks write only
// <opened folder>/dcmnorm-viewer/<SeriesInstanceUID>/<SOPInstanceUID>.dcm.

export const ROOT_DIR = "dcmnorm-viewer";
const SEGMENT = /^[0-9.]{1,64}$/;

/** The UID if it is safe as one path segment, else null: digits and dots, 1-64 characters, not "." or "..". */
export function safeUidSegment(uid) {
  if (typeof uid !== "string" || !SEGMENT.test(uid) || uid === "." || uid === "..") return null;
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
