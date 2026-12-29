// A DICOMweb server for the tests of src/sources, made from TestObjects (src/testing/synthetic.js). The unit tests give it to fetch, the UI tests to page.route.

const valueOf = (header, tag) => String(header[tag]?.Value?.[0]?.Alphabetic ?? header[tag]?.Value?.[0] ?? "");

/**
 * root: its address. token: what `Authorization: Bearer` has to have, null: open. onePart: answers a file only as application/dicom.
 * -> {asked: ["GET <path and query>"], tokens: what came as Authorization, answer(url, headers) -> {status, type, body}, token (may be set)}
 */
export function dicomwebServer(studies, { root = "https://pacs.example/dicom-web", token = null, onePart = false, changed = (dicom) => dicom } = {}) {
  const objects = studies.flatMap((study) => study.objects);
  const server = { asked: [], tokens: [], token, answer };
  const json = (value) => (value.length ? { status: 200, type: "application/dicom+json", body: JSON.stringify(value) } : { status: 204, type: "", body: null });
  const pick = (header, tags) => Object.fromEntries(tags.filter((tag) => header[tag]).map((tag) => [tag, header[tag]]));
  const first = (key) => [...Map.groupBy(objects, (object) => object[key]).values()].map(([one]) => one);

  function answer(address, headers = {}) {
    const url = new URL(address);
    const path = address.slice(root.length);
    if (!address.startsWith(`${root}/`)) throw new Error(`the server has no ${address}`);
    server.asked.push(path);
    server.tokens.push(headers.authorization || null);
    if (server.token && headers.authorization !== `Bearer ${server.token}`) return { status: 401, type: "text/plain", body: "no" };
    const [, , study, , series, , sop] = url.pathname.slice(new URL(root).pathname.length).split("/").map(decodeURIComponent);
    const isMetadata = url.pathname.endsWith("/metadata");
    if (!study) {
      const q = url.searchParams;
      const name = (q.get("PatientName") || "").replace(/\*$/, "").toLowerCase();
      const found = first("study").filter(({ header }) => valueOf(header, "00100010").toLowerCase().startsWith(name) && (!q.get("PatientID") || valueOf(header, "00100020") === q.get("PatientID")));
      const from = Number(q.get("offset") || 0);
      return json(found.slice(from, from + Number(q.get("limit") || 100)).map(({ header }) => pick(header, ["00080020", "00080050", "00081030", "00100010", "00100020", "0020000D"])));
    }
    if (!sop && !isMetadata) return json(first("series").filter((o) => o.study === study).map(({ header }) => pick(header, ["00080060", "0008103E", "0020000E"])));
    if (isMetadata) {
      return json(objects.filter((o) => o.series === series).map((o) => changed({
        "00020010": { vr: "UI", Value: [o.transferSyntax] }, ...o.header, "7FE00010": { vr: "OW", BulkDataURI: `${root}/bulk` },
      })));
    }
    const object = objects.find((o) => o.sop === sop);
    if (!object) return { status: 404, type: "text/plain", body: "none" };
    const isMultipart = /^multipart/.test(headers.accept);
    if (isMultipart && onePart) return { status: 406, type: "text/plain", body: "no" };
    if (!isMultipart) return { status: 200, type: "application/dicom", body: object.bytes };
    const text = (value) => new TextEncoder().encode(value);
    const parts = [text(`--of parts\r\nContent-Type: application/dicom\r\n\r\n`), object.bytes, text("\r\n--of parts--\r\n")];
    const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((at, p) => (body.set(p, at), at + p.length), 0);
    return { status: 200, type: 'multipart/related; type="application/dicom"; boundary="of parts"', body };
  }
  return server;
}
