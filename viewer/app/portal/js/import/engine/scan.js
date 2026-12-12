// The import engine's scan (#1489, docs/browser-built-ingest.md "Implementation contract" > Browser engine, `scan`): every
// candidate file's header read with dcmnorm-wasm (until Pixel Data, bulk values left in the file), grouped patient > study >
// series > SOP; the declared patient values per study; counts, skipped kinds, warnings; one thumbnail per series when it is
// cheap. A large file is never held in memory: headers are read through a synchronous source over Blob slices.
//
// `scan(params, env)` -> {result (the protocol's answer), catalog (kept by the worker for `build`)}.
//   env.syncSource(blob) -> {size, read(offset, length)}   (FileReaderSync in the worker)
//   env.readWhole(blob) -> Uint8Array                       (only small files: DICOMDIR, thumbnails)
//   env.spool.writer(name) -> {write(bytes), close() -> File, abort()}   (OPFS: archive entries)
//   env.progress(event)                                     ({phase, files, instances, done, total})
//
// No path or file name leaves here except inside the catalog (worker memory).

import * as D from "./dicom.js";
import * as S from "./sources.js";

export const MEDIA_STORAGE_DIRECTORY = "1.2.840.10008.1.3.10";
const THUMBNAIL_MAX_BYTES = 32 * 1024 * 1024;
const THUMBNAIL_BUDGET_MS = 20000;
const META_PEEK_BYTES = 4096;

/** The transfer syntax named in a Part 10 file's meta group (explicit VR LE after DICM), or "". */
export function metaTransferSyntax(bytes) {
  let at = 132;
  while (at + 8 <= bytes.length) {
    const group = bytes[at] | (bytes[at + 1] << 8);
    const elem = bytes[at + 2] | (bytes[at + 3] << 8);
    if (group !== 0x0002) return "";
    const vr = String.fromCharCode(bytes[at + 4], bytes[at + 5]);
    let len;
    let value;
    if (["OB", "OW", "OF", "SQ", "UT", "UN", "UC", "UR", "OD", "OL", "OV", "SV", "UV"].includes(vr)) {
      len = (bytes[at + 8] | (bytes[at + 9] << 8) | (bytes[at + 10] << 16) | (bytes[at + 11] << 24)) >>> 0;
      value = at + 12;
    } else {
      len = bytes[at + 6] | (bytes[at + 7] << 8);
      value = at + 8;
    }
    if (elem === 0x0010) {
      let s = "";
      for (let i = value; i < Math.min(bytes.length, value + len); i += 1) s += String.fromCharCode(bytes[i]);
      return s.replace(/[\0 ]+$/, "");
    }
    at = value + len;
  }
  return "";
}

function counter() {
  const map = new Map();
  return {
    add(key, n = 1) {
      map.set(key, (map.get(key) || 0) + n);
    },
    entries: () => Array.from(map.entries()),
    get: (key) => map.get(key) || 0,
  };
}

// Normalized path for comparing with DICOMDIR references (ISO 9660 ";1", case).
export const normPath = (p) =>
  String(p)
    .replace(/\\/g, "/")
    .split("/")
    .map((c) => c.replace(/;1$/, "").replace(/\.$/, "").toUpperCase())
    .join("/");

/** The candidates of a source as [{path, blob?, handle?}], spooling archive entries. */
export async function collect({ source, paths }, env, skipped, warn) {
  const progress = env.progress || (() => {});
  let list;
  if (source && typeof source === "object" && source.kind === "directory" && typeof source.entries === "function") {
    list = await S.walkDirectory(source, "", [], (n) => n % 200 === 0 && progress({ phase: "list", files: n }));
    return { kind: "folder", items: await openNested(list, env, skipped, warn) };
  }
  const files = Array.isArray(source) ? source : source ? [source] : [];
  if (files.length === 1 && S.archiveKind(files[0].name || "")) {
    const file = files[0];
    const kind = S.archiveKind(file.name);
    return { kind, items: await openArchive(file, kind, "", env, skipped, warn) };
  }
  return { kind: "files", items: await openNested(S.listFiles(files, paths), env, skipped, warn) };
}

function openArchive(file, kind, prefix, env, skipped, warn) {
  return kind === "zip" ? collectZip(file, env, skipped, warn, prefix) : collectTar(file, env, skipped, prefix);
}

// One archive level inside a folder or a file list is opened too (an archive inside an archive is skipped, as "archive").
async function openNested(items, env, skipped, warn) {
  const out = [];
  for (const item of items) {
    const kind = S.archiveKind(item.path);
    if (!kind) {
      out.push(item);
      continue;
    }
    try {
      const file = item.blob || (await item.handle.getFile());
      out.push(...(await openArchive(file, kind, `${item.path}/`, env, skipped, warn)));
    } catch {
      warn.add("unreadable");
    }
  }
  return out;
}

const looksDicom = (head) => D.sniff(head) !== null;
let spoolSeq = 0;

async function collectZip(file, env, skipped, warn, prefix = "") {
  const entries = await S.readZipDirectory(file);
  const items = [];
  let n = 0;
  for (const entry of entries) {
    n += 1;
    if (n % 50 === 0) env.progress({ phase: "read", files: n, done: n, total: entries.length });
    if (S.kindOf(entry.path) === "os") {
      skipped.add("os");
      continue;
    }
    if (entry.flags & 0x1) {
      warn.add("unreadable");
      continue;
    }
    const dataAt = await S.zipDataOffset(file, entry);
    const raw = file.slice(dataAt, dataAt + entry.compressedSize);
    if (entry.method === 0) {
      items.push({ path: prefix + entry.path, blob: raw });
      continue;
    }
    if (entry.method !== 8) {
      warn.add("unreadable");
      continue;
    }
    const r = S.byteReader(raw.stream().pipeThrough(new DecompressionStream("deflate-raw")));
    try {
      const got = await S.spoolEntry({
        path: entry.path,
        size: entry.size,
        read: (k) => r.read(k),
        pipe: (k, fn) => r.pipeTo(k, fn),
        spool: env.spool,
        name: `z${(spoolSeq += 1)}`,
        looksDicom,
      });
      if (got.skipped) skipped.add(got.skipped);
      else items.push({ path: prefix + entry.path, blob: got.blob });
    } catch {
      warn.add("unreadable");
    } finally {
      r.cancel();
    }
  }
  return items;
}

async function collectTar(file, env, skipped, prefix = "") {
  const items = [];
  let read = 0;
  let n = 0;
  const counted = file.stream().pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        read += chunk.length;
        controller.enqueue(chunk);
      },
    })
  );
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const stream = S.isGzip(head) ? counted.pipeThrough(new DecompressionStream("gzip")) : counted;
  let last = 0;
  await S.readTar(stream, async ({ path, size, reader }) => {
    n += 1;
    const now = Date.now();
    if (now - last > 250) {
      last = now;
      env.progress({ phase: "read", files: n, done: read, total: file.size });
    }
    if (S.kindOf(path) === "os") {
      skipped.add("os");
      return;
    }
    const got = await S.spoolEntry({
      path,
      size,
      read: (k) => reader.read(k),
      pipe: (k, fn) => reader.pipeTo(k, fn),
      spool: env.spool,
      name: `t${(spoolSeq += 1)}`,
      looksDicom,
    });
    if (got.skipped) skipped.add(got.skipped);
    else items.push({ path: prefix + path, blob: got.blob });
  });
  return items;
}

/**
 * Scans `params.source`. Returns {result, catalog}; catalog: {studies: Map(study -> {facts, series: Map(series -> {facts,
 * instances: [{sop, instanceNumber, size, blob, handle, path}]})})}.
 */
export async function scan(params, env) {
  const progress = env.progress || (() => {});
  const skipped = counter();
  const warn = counter(); // code -> count (import-wide)
  const studyWarn = new Map(); // study -> counter
  const warnStudy = (study, code) => {
    if (!studyWarn.has(study)) studyWarn.set(study, counter());
    studyWarn.get(study).add(code);
  };
  const { kind, items } = await collect(params, env, skipped, warn);
  const studies = new Map();
  const sops = new Map(); // sop -> instance
  const dicomdirs = [];
  const seenPaths = [];
  let found = 0;
  let last = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const now = Date.now();
    if (now - last > 200 || i === items.length - 1) {
      last = now;
      progress({ phase: "scan", files: i + 1, instances: found, done: i + 1, total: items.length });
    }
    let blob = item.blob;
    try {
      if (!blob && item.handle) blob = await item.handle.getFile();
    } catch {
      warn.add("unreadable");
      continue;
    }
    if (S.isDicomdirName(item.path)) {
      skipped.add("dicomdir");
      try {
        if (blob.size <= D.WHOLE_FILE_MAX_BYTES) {
          const dir = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/") + 1) : "";
          dicomdirs.push(D.dicomdirFiles(D.bytesSource(env.readWhole(blob))).map((p) => normPath(dir + p)));
        }
      } catch {
        // an unreadable DICOMDIR is just not used: every file is read anyway
      }
      continue;
    }
    let source;
    let head;
    try {
      source = env.syncSource(blob);
      head = S.HEAD_BYTES <= blob.size ? source.read(0, Math.min(META_PEEK_BYTES, blob.size)) : source.read(0, blob.size);
    } catch {
      warn.add("unreadable");
      continue;
    }
    const sniffed = D.sniff(head);
    if (!sniffed) {
      skipped.add(S.kindOf(item.path));
      continue;
    }
    // dcmnorm reads a deflated file, or one without File Meta, in full: only up to the whole-file limit.
    const deflated = sniffed === "part10" && metaTransferSyntax(head) === D.DEFLATED;
    if ((sniffed === "raw" || deflated) && blob.size > D.WHOLE_FILE_MAX_BYTES) {
      warn.add("too_big");
      continue;
    }
    let facts;
    try {
      facts = D.headerFacts(D.readHeader(source));
    } catch {
      if (sniffed === "part10") warn.add("unreadable");
      else skipped.add(S.kindOf(item.path));
      continue;
    }
    if (facts.sopClass === MEDIA_STORAGE_DIRECTORY) {
      skipped.add("dicomdir");
      continue;
    }
    if (!facts.study || !facts.series || !facts.sop) {
      warn.add("missing_uids");
      continue;
    }
    seenPaths.push(normPath(item.path));
    if (sniffed === "raw") warn.add("no_preamble");
    const dup = sops.get(facts.sop);
    if (dup) {
      const same = dup.size === blob.size && (await sameBytes(dup.blob, blob));
      warnStudy(facts.study, same ? "duplicate_sop_same" : "duplicate_sop_different");
      continue;
    }
    found += 1;
    let st = studies.get(facts.study);
    if (!st) {
      st = { facts, series: new Map(), modalities: new Set(), bytes: 0, count: 0 };
      studies.set(facts.study, st);
    }
    let se = st.series.get(facts.series);
    if (!se) {
      se = { facts, instances: [], bytes: 0 };
      st.series.set(facts.series, se);
    }
    const instance = { sop: facts.sop, instanceNumber: facts.instanceNumber, size: blob.size, blob, handle: item.handle || null, frames: facts.frames };
    se.instances.push(instance);
    se.bytes += blob.size;
    st.bytes += blob.size;
    st.count += 1;
    if (facts.modality) st.modalities.add(facts.modality);
    if (facts.lossy) warnStudy(facts.study, "lossy");
    sops.set(facts.sop, instance);
  }

  // DICOMDIR: a listing only. What it lists that isn't there, and DICOM files it doesn't list.
  if (dicomdirs.length) {
    const listed = new Set(dicomdirs.flat());
    const present = new Set(seenPaths);
    let missing = 0;
    listed.forEach((p) => {
      if (!present.has(p)) missing += 1;
    });
    const unlisted = seenPaths.filter((p) => !listed.has(p)).length;
    if (missing) warn.add("dicomdir_missing_files", missing);
    if (unlisted) warn.add("dicomdir_unlisted_files", unlisted);
  }

  const thumbs = await thumbnails(studies, env);
  const result = shape(studies, thumbs, skipped, warn, studyWarn);
  result.dicomdir = dicomdirs.length > 0;
  result.source = kind;
  return { result, catalog: { studies } };
}

async function sameBytes(a, b) {
  if (a.size !== b.size) return false;
  const step = 8 * 1024 * 1024;
  for (let at = 0; at < a.size; at += step) {
    const [x, y] = await Promise.all([a.slice(at, at + step).arrayBuffer(), b.slice(at, at + step).arrayBuffer()]);
    const u = new Uint8Array(x);
    const v = new Uint8Array(y);
    for (let i = 0; i < u.length; i += 1) if (u[i] !== v[i]) return false;
  }
  return true;
}

// One PNG per series: the middle instance (by instance number) that is small enough to read whole; within a time budget.
async function thumbnails(studies, env) {
  const out = new Map();
  if (env.thumbnails === false) return out;
  const started = Date.now();
  for (const st of studies.values()) {
    for (const [uid, se] of st.series) {
      if (Date.now() - started > THUMBNAIL_BUDGET_MS) return out;
      const sorted = se.instances.slice().sort((a, b) => (Number(a.instanceNumber) || 0) - (Number(b.instanceNumber) || 0));
      const pick = sorted[Math.floor(sorted.length / 2)];
      const small = pick && pick.size <= THUMBNAIL_MAX_BYTES ? pick : sorted.find((x) => x.size <= THUMBNAIL_MAX_BYTES);
      if (!small) continue;
      try {
        const png = D.thumbnail(env.readWhole(small.blob));
        if (png) out.set(uid, new Blob([png], { type: "image/png" }));
      } catch {
        // no thumbnail
      }
      await Promise.resolve();
    }
  }
  return out;
}

const seriesNumber = (s) => {
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
};

/** The protocol's scan answer from the catalog. */
export function shape(studies, thumbs, skipped, warn, studyWarn) {
  const patients = new Map();
  for (const [uid, st] of studies) {
    const f = st.facts;
    const key = f.patientId ? `id:${f.patientId}|${f.issuer}` : `nm:${f.patientName}|${f.birthDate}`;
    let p = patients.get(key);
    if (!p) {
      p = { key, patientId: f.patientId, patientName: f.patientName, birthDate: f.birthDate, sex: f.sex, issuer: f.issuer, studies: [] };
      patients.set(key, p);
    }
    if (!f.patientId) studyWarn && (studyWarn.get(uid) || studyWarn.set(uid, counter()).get(uid)).add("no_patient_id");
    const series = Array.from(st.series.entries())
      .map(([suid, se]) => ({
        series: suid,
        number: seriesNumber(se.facts.seriesNumber),
        modality: se.facts.modality,
        description: se.facts.seriesDescription,
        instances: se.instances.length,
        bytes: se.bytes,
        thumbnail: (thumbs && thumbs.get(suid)) || null,
      }))
      .sort((a, b) => (a.number ?? 1e9) - (b.number ?? 1e9) || (a.series < b.series ? -1 : 1));
    p.studies.push({
      study: uid,
      date: f.studyDate,
      time: f.studyTime,
      description: f.studyDescription,
      accession: f.accession,
      institution: f.institution,
      modalities: Array.from(st.modalities),
      instances: st.count,
      bytes: st.bytes,
      series,
    });
  }
  const list = Array.from(patients.values());
  list.forEach((p) => p.studies.sort((a, b) => (b.date || "").localeCompare(a.date || "") || (a.study < b.study ? -1 : 1)));
  list.sort((a, b) => (a.patientName || "").localeCompare(b.patientName || "") || (a.key < b.key ? -1 : 1));
  const warnings = warn.entries().map(([code, count]) => ({ code, count }));
  if (studyWarn) studyWarn.forEach((c, study) => c.entries().forEach(([code, count]) => warnings.push({ code, count, study })));
  return { patients: list, skipped: { byKind: Object.fromEntries(skipped.entries()) }, warnings };
}
