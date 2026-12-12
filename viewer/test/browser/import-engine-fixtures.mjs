import zlib from "node:zlib";

// Synthetic DICOM for the import engine tests (#1489): no real person. Made with dcmnorm-wasm's datasetWrite, so any runtime
// that loads the vendored wasm (Node for the unit tests, the browser test's setup) gets the same files.
//
//   makeFixtures(wasm) -> [{path, bytes, sop?, study?, series?, kind}]
//     study 1 (patient SYN-001): series 1: 3 CT, Explicit VR LE (64x64x16); series 2: one multi-frame CT (3 frames);
//                                series 3: one JPEG-LS lossless (encapsulated); series 4: one Deflated Explicit VR LE (whole-file path)
//     study 2 (patient SYN-002): series 1: one CT with no preamble / File Meta (raw Implicit VR LE)
//     DICOMDIR listing study 1's series-1 files and one file that isn't there; README.TXT; AUTORUN.INF
//   tarBytes(files) / zip via the storage-v2 zip builder (zipBytes)

export const STUDY_1 = "1.2.826.0.1.3680043.10.1489.1";
export const STUDY_2 = "1.2.826.0.1.3680043.10.1489.2";
export const EDITS_PREFIX = {
  set: { "00100020": "EXT-SYN-001", "00100021": "OUTSIDE", "00080050": "EXT-ACC1" },
  sequences: {
    "00101002": [{ "00100020": { vr: "LO", Value: ["SYN-001"] }, "00100021": { vr: "LO" }, "00100022": { vr: "CS", Value: ["TEXT"] } }],
    "04000561": [
      {
        "04000550": { vr: "SQ", Value: [{ "00100020": { vr: "LO", Value: ["SYN-001"] }, "00100021": { vr: "LO" }, "00080050": { vr: "SH", Value: ["ACC1"] } }] },
        "04000562": { vr: "DT", Value: ["20261206120000"] },
        "04000563": { vr: "LO", Value: ["SAFEBRIDGE"] }, // compat: SafeBridge (the creator an old object carries)
        "04000564": { vr: "LO", Value: ["OUTSIDE"] },
        "04000565": { vr: "CS", Value: ["COERCE"] },
      },
    ],
  },
};

const el = (tag, vr, value) => ({ tag, vr, value });

function pixels(rows, cols, frames, seed) {
  const px = new Uint16Array(rows * cols * frames);
  for (let i = 0; i < px.length; i += 1) px[i] = (i * 7 + seed * 131) % 4096;
  return new Uint8Array(px.buffer);
}

function ctDoc({ study, series, sop, number, seriesNumber, patientId, patientName, frames = 1, seed = 1 }) {
  const rows = 64;
  const cols = 64;
  const dataset = [
    el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.2"),
    el(0x00080018, "UI", sop),
    el(0x00080020, "DA", "20261101"),
    el(0x00080030, "TM", "101500"),
    el(0x00080050, "SH", "ACC1"),
    el(0x00080060, "CS", "CT"),
    el(0x00080080, "LO", "Synthetic Imaging"),
    el(0x00081030, "LO", "CT CHEST SYNTHETIC"),
    el(0x0008103e, "LO", `Series ${seriesNumber}`),
    el(0x00100010, "PN", patientName),
    el(0x00100020, "LO", patientId),
    el(0x00100030, "DA", "19700101"),
    el(0x00100040, "CS", "O"),
    el(0x0020000d, "UI", study),
    el(0x0020000e, "UI", series),
    el(0x00200011, "IS", String(seriesNumber)),
    el(0x00200013, "IS", String(number)),
    el(0x00280002, "US", 1),
    el(0x00280004, "CS", "MONOCHROME2"),
  ];
  if (frames > 1) dataset.push(el(0x00280008, "IS", String(frames)));
  dataset.push(
    el(0x00280010, "US", rows),
    el(0x00280011, "US", cols),
    el(0x00280100, "US", 16),
    el(0x00280101, "US", 12),
    el(0x00280102, "US", 11),
    el(0x00280103, "US", 0),
    el(0x7fe00010, "OW", pixels(rows, cols, frames, seed))
  );
  return { transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset };
}

/** Strips preamble and File Meta from an Implicit VR LE Part 10 file: the raw data set. */
function rawDataset(bytes) {
  const groupLength = bytes[140] | (bytes[141] << 8) | (bytes[142] << 16) | (bytes[143] << 24);
  return bytes.slice(144 + groupLength);
}

export function makeFixtures(wasm) {
  const out = [];
  const s1 = (n) => `${STUDY_1}.${n}`;
  const p1 = { study: STUDY_1, patientId: "SYN-001", patientName: "SYNTHETIC^ONE" };
  for (let i = 1; i <= 3; i += 1) {
    const sop = `${s1(1)}.${i}`;
    out.push({ path: `DISC/DICOM/S1/I${i}`, bytes: wasm.datasetWrite(ctDoc({ ...p1, series: s1(1), sop, number: i, seriesNumber: 1, seed: i }), {}), sop, study: STUDY_1, series: s1(1), kind: "dicom" });
  }
  const mf = `${s1(2)}.1`;
  out.push({ path: "DISC/DICOM/S2/I1", bytes: wasm.datasetWrite(ctDoc({ ...p1, series: s1(2), sop: mf, number: 1, seriesNumber: 2, frames: 3, seed: 9 }), {}), sop: mf, study: STUDY_1, series: s1(2), kind: "dicom" });
  const jls = `${s1(3)}.1`;
  const explicit = wasm.datasetWrite(ctDoc({ ...p1, series: s1(3), sop: jls, number: 1, seriesNumber: 3, seed: 5 }), {});
  out.push({ path: "DISC/DICOM/S3/I1", bytes: wasm.transcode(explicit, "1.2.840.10008.1.2.4.80"), sop: jls, study: STUDY_1, series: s1(3), kind: "dicom" });
  const dfl = `${s1(4)}.1`;
  const plain = wasm.datasetWrite(ctDoc({ ...p1, series: s1(4), sop: dfl, number: 1, seriesNumber: 4, seed: 7 }), {});
  out.push({ path: "DISC/DICOM/S4/I1", bytes: wasm.transcode(plain, "1.2.840.10008.1.2.1.99"), sop: dfl, study: STUDY_1, series: s1(4), kind: "dicom" });
  const raw = `${STUDY_2}.1.1`;
  const implicit = wasm.datasetWrite(ctDoc({ study: STUDY_2, series: `${STUDY_2}.1`, sop: raw, number: 1, seriesNumber: 1, patientId: "SYN-002", patientName: "SYNTHETIC^TWO", seed: 3 }), { transferSyntax: "1.2.840.10008.1.2" });
  out.push({ path: "DISC/OLD/RAW1", bytes: rawDataset(implicit), sop: raw, study: STUDY_2, series: `${STUDY_2}.1`, kind: "dicom" });
  const record = (parts) => [el(0x00041430, "CS", "IMAGE"), el(0x00041500, "CS", parts)];
  const dicomdir = {
    transferSyntaxUid: "1.2.840.10008.1.2.1",
    pixelDataElementOffset: null,
    fileMeta: [],
    dataset: [
      el(0x00041130, "CS", "SYNTHETIC"),
      el(0x00041220, "SQ", [record(["DICOM", "S1", "I1"]), record(["DICOM", "S1", "I2"]), record(["DICOM", "S1", "I3"]), record(["DICOM", "S9", "GONE"])]),
      el(0x00080016, "UI", "1.2.840.10008.1.3.10"),
      el(0x00080018, "UI", `${STUDY_1}.999`),
    ],
  };
  out.push({ path: "DISC/DICOMDIR", bytes: wasm.datasetWrite(dicomdir, {}), kind: "dicomdir" });
  out.push({ path: "DISC/README.TXT", bytes: new TextEncoder().encode("Synthetic test disc.\n"), kind: "other" });
  out.push({ path: "DISC/AUTORUN.INF", bytes: new TextEncoder().encode("[autorun]\nopen=viewer.exe\n"), kind: "viewer" });
  return out;
}

/** A ustar archive of [{path, bytes}] (the browser test gzips it for .tgz). */
export function tarBytes(files) {
  const parts = [];
  const enc = new TextEncoder();
  const field = (h, at, len, text) => h.set(enc.encode(text).subarray(0, len), at);
  for (const f of files) {
    const h = new Uint8Array(512);
    field(h, 0, 100, f.path);
    field(h, 100, 8, "0000644\0");
    field(h, 108, 8, "0000000\0");
    field(h, 116, 8, "0000000\0");
    field(h, 124, 12, `${f.bytes.length.toString(8).padStart(11, "0")}\0`);
    field(h, 136, 12, "00000000000\0");
    h[156] = 0x30;
    field(h, 257, 6, "ustar\0");
    field(h, 263, 2, "00");
    h.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    field(h, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
    parts.push(h, f.bytes, new Uint8Array((512 - (f.bytes.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) out.set(p, (at += p.length) - p.length);
  return out;
}

/** A ZIP of [{path, bytes}] (Node: zlib), deflated except the paths in `stored`; ZIP64 fields when `zip64` (sizes in the extra). */
export function zipBytes(files, stored = new Set(), { zip64 = false } = {}) {
  const enc = new TextEncoder();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.path);
    const method = stored.has(f.path) ? 0 : 8;
    const data = method === 8 ? zlib.deflateRawSync(f.bytes) : f.bytes;
    const crc = zlib.crc32(f.bytes) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(f.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const extra = zip64 ? Buffer.alloc(4 + 24) : Buffer.alloc(0);
    if (zip64) {
      extra.writeUInt16LE(1, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(f.bytes.length), 4);
      extra.writeBigUInt64LE(BigInt(data.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(45, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(zip64 ? 0xffffffff : data.length, 20);
    central.writeUInt32LE(zip64 ? 0xffffffff : f.bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(zip64 ? 0xffffffff : offset, 42);
    centrals.push(central, name, extra);
    offset += 30 + name.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, dir, end]));
}
