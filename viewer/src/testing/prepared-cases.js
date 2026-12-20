// The conformance suite's cases about the prepared store (docs/viewer-host-contract.md 5.3): the suite prepares its studies
// itself, as a host does it (dcmnorm-viewer/prepare over the storage under test), and gives the assets to host.prepare(). Each
// is a function over conformance.js's Kit.

import { readAll } from "./answers.js";
import { opfsDisk } from "./disks.js";
import { quoted, RULES } from "./rules.js";
import { corrected, encapsulatedImage, jpegLosslessFragments, rleFragments, syntheticImage, uid } from "./synthetic.js";

// The transfer syntaxes of case 4, and whether their frames are stored prepared. `as`: the syntax that dcmnorm-wasm writes in
// its place, whose codestream is given its name: the viewer decodes both alike, and what else the standard asks of it (the
// order of its packets) isn't there. `fragments`: written here.
const HTJ2K = "1.2.840.10008.1.2.4.201";
const SYNTAXES = [
  ["1.2.840.10008.1.2.1", false], // Explicit VR Little Endian
  ["1.2.840.10008.1.2", false], // Implicit VR Little Endian
  ["1.2.840.10008.1.2.2", false], // Explicit VR Big Endian
  ["1.2.840.10008.1.2.1.99", false], // Deflated
  ["1.2.840.10008.1.2.5", false, { fragments: (samples, { frameBytes }) => rleFragments(samples, frameBytes) }], // RLE
  ["1.2.840.10008.1.2.4.57", true, { fragments: jpegLosslessFragments }], // JPEG Lossless
  ["1.2.840.10008.1.2.4.70", true, { fragments: jpegLosslessFragments }], // JPEG Lossless, first-order prediction
  ["1.2.840.10008.1.2.4.80", true], // JPEG-LS
  ["1.2.840.10008.1.2.4.81", true], // JPEG-LS near-lossless
  ["1.2.840.10008.1.2.4.90", true], // JPEG 2000 lossless
  ["1.2.840.10008.1.2.4.91", true], // JPEG 2000
  ["1.2.840.10008.1.2.4.92", true, { as: "1.2.840.10008.1.2.4.90" }], // JPEG 2000 multi-component lossless
  ["1.2.840.10008.1.2.4.110", true], // JPEG XL lossless
  ["1.2.840.10008.1.2.4.112", true, { as: "1.2.840.10008.1.2.4.110" }], // JPEG XL
  [HTJ2K, true], // HTJ2K lossless
  ["1.2.840.10008.1.2.4.202", true, { as: HTJ2K }], // HTJ2K lossless RPCL
  ["1.2.840.10008.1.2.4.203", true], // HTJ2K
];

// The file with another transfer syntax, of as many letters, in its File Meta.
function renamed(bytes, from, to) {
  const at = new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).indexOf(from);
  bytes.set(new TextEncoder().encode(to), at);
  return bytes;
}

// The case's study becomes one object of two frames for each [transfer syntax, levels, how (SYNTAXES)], each in a series of its
// own, and all of it is stored.
async function compressed(kit, list) {
  const { loadWasmModule } = await import("../core/decode/wasm-module.js");
  const wasm = await loadWasmModule();
  const { studyUid } = kit.made;
  const objects = list.map(([transferSyntax, levels, { as = transferSyntax, fragments } = {}], i) => {
    const series = uid(...studyUid.split(".").slice(-1), i + 1);
    const object = syntheticImage({ study: studyUid, series, sop: `${series}.1`, seriesNumber: i + 1, levels });
    if (fragments) return encapsulatedImage(object, transferSyntax, fragments);
    const bytes = renamed(wasm.transcode(object.bytes, as), as, transferSyntax);
    return { ...object, transferSyntax, bytes, size: bytes.length };
  });
  kit.made = { studyUid, objects };
  await kit.list();
  await kit.arrive(objects);
  return objects;
}

// The study prepared. `correct`: what is made of each header first.
async function assetsOf(kit, correct = (dicom) => dicom) {
  const { createPreparer } = await import("../prepare/index.js");
  const { objects } = kit.made;
  const held = await kit.hold();
  const now = await kit.state(held, (s) => objects.every((o) => (s.of(o) || {}).bytes === "complete"), "every object is said to be complete", RULES.truth);
  if (now.instances.some((i) => i.header !== "ready")) kit.untested("the storage gives no headers, and it is of them that the suite makes the assets");
  const preparer = createPreparer({ workers: 2 });
  try {
    const headers = (await held.headers(now.instances.map((i) => i.sop))).map(({ sop, dicom }) => ({ sop, dicom: correct(dicom) }));
    const assets = [];
    for (const item of preparer.plan(now.instances, headers, now.listing)) assets.push(...(await preparer.run(item, { handle: held.handle })));
    return assets;
  } finally {
    preparer.close();
    held.close();
  }
}

// Every frame of every series as the first pane shows it.
async function pictures(kit) {
  const { made: { objects }, page } = kit;
  await kit.until(() => page.series().length === objects.length, "every series is laid out");
  const out = [];
  for (const [i, object] of objects.entries()) {
    page.open(i);
    for (const [k, level] of object.levels.entries()) {
      if (k > 0) page.scroll();
      const what = `frame ${k + 1} in ${object.transferSyntax}`;
      await kit.shows(level, what, { by: 4 }); // some are stored with a loss
      out.push({ what, ...page.picture() });
    }
  }
  return out;
}

// What the viewer made of `object` from its file because the store was too slow for it, or had been a moment before: keys of
// assets. It is the viewer's own account, as it is its clock that counts and a get() alone doesn't show a slow disk.
const passedOver = ({ series, sop }) => {
  const { studySource } = globalThis.DV || {};
  return ((studySource && studySource.preparedPassedOver) || []).filter(({ uid: of, params }) => of === sop || of === series || params === sop);
};

// As text, whatever the order of its names.
const plain = (value) =>
  JSON.stringify(value, (name, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

// What is wrong with `given`, the store's answer for `asset`, which was prepared; null: nothing.
async function differsFrom(asset, given) {
  if (!given) return "gave nothing";
  if (given.format !== asset.format) return `gave another \`format\` ("${given.format}") than was prepared ("${asset.format}")`;
  const made = (from) => plain((Array.isArray(from) ? from : []).map((f) => ({ sop: f && f.sop, content: f && f.content })).sort((a, b) => (a.sop < b.sop ? -1 : 1)));
  if (made(given.from) !== made(asset.from)) return `gave frames that name other content in \`from\` (${made(given.from)}) than was prepared (${made(asset.from)})`;
  const meta = given.meta || {};
  const other = Object.keys(asset.meta).find((name) => plain(meta[name]) !== plain(asset.meta[name]));
  if (other) return `gave frames whose \`meta\` has another "${other}" than was prepared`;
  const { fault, bytes } = await readAll(given.readable, "the prepared frames");
  if (fault) return `gave frames that can't be read: ${fault[0]}`;
  const own = new Uint8Array(asset.bytes);
  return bytes.length === own.length && own.every((b, i) => b === bytes[i]) ? null : "gave other bytes than were prepared";
}

export async function preparedAndNot(kit) {
  // Levels that no two frames share.
  const objects = await compressed(kit, SYNTAXES.map(([syntax, , how], i) => [syntax, [30 + 13 * i, 36 + 13 * i], how]));
  await kit.open({ prepared: null });
  const unprepared = await pictures(kit);
  await kit.leave();
  const assets = await assetsOf(kit);
  await kit.host.prepare(kit.made.studyUid, assets);
  await kit.open();
  const prepared = await pictures(kit);
  const notes = kit.handles.at(-1);
  const read = new Set(notes.flatMap((note) => note.read));
  // What the store gave for the frames of each instance, once it has answered (however late).
  const asked = notes.flatMap((note) => note.asked).filter(({ key }) => key.kind === "frames");
  const answers = await kit.within(() => Promise.all(asked.map(async ({ key, given }) => ({ sop: key.uid, ...(await given) }))), "the prepared store's get()");
  // A store that doesn't give an asset within a second has it made from the file, and isn't asked for some seconds (5.3):
  // then the pixels below are what is checked, and that the store has the frames as they were prepared, however late: the suite
  // asks for them itself. The viewer says which frames those were. A file that was opened for another asset that was late (a
  // thumbnail) isn't one of them: its frames were asked for and given. All others have to have been used.
  const late = [];
  const held = await kit.hold();
  const faultOf = async ({ sop }) => {
    if (!held.handle.prepared) return "isn't there";
    const asset = assets.find((a) => a.key.kind === "frames" && a.key.uid === sop);
    const what = `prepared.get() of the frames of ${sop}`;
    const given = await kit.answer(() => held.handle.prepared.get(asset.key, [asset.format]), what, RULES.identical);
    return kit.within(() => differsFrom(asset, given), `the bytes of ${what}`, RULES.identical);
  };
  const faults = await Promise.all(SYNTAXES.map(([, isStored], i) => (isStored && read.has(objects[i].sop) ? faultOf(objects[i]) : null)));
  held.close();
  for (const [i, [syntax, isStored]] of SYNTAXES.entries()) {
    if (!isStored || !read.has(objects[i].sop)) continue;
    const of = answers.filter((a) => a.sop === objects[i].sop);
    const missed = passedOver(objects[i]);
    if (!faults[i] && missed.some(({ kind }) => kind === "frames")) late.push(syntax);
    else if (faults[i] || !missed.length || !of.some((a) => a.has)) {
      const put = "though host.prepare() was to put them in it (docs/viewer.md, the kit's host)";
      const why = faults[i] ? `${faults[i]}, ${put}` : !of.length ? `was never asked for its frames, and wasn't slow, ${put}` : of.some((a) => a.has)
        ? "gave its frames within a second, and the viewer didn't take them (do they fit the instance as the storage says it is now?)"
        : `gave nothing for its frames, ${put}`;
      kit.check(false, `the image in ${syntax} comes from the prepared store, not from its file: the store's get() ${why}; prepared opening (contract 11) isn't tried without them`, RULES.identical);
    }
  }
  if (late.length) kit.note(`the frames in ${late.join(", ")} were read from their files: the prepared store didn't give them within a second, or wasn't asked after it had been that slow (${quoted(RULES.slowStore)})`);
  for (const [i, { what, width, height, data }] of unprepared.entries()) {
    const other = prepared[i];
    const rule = late.some((syntax) => what.endsWith(` in ${syntax}`)) ? RULES.identical : RULES.assetBytes;
    kit.check(other.width === width && other.height === height && data.every((v, at) => v === other.data[at]), `${what} looks the same, prepared and not`, rule);
  }
}

export async function staleAssets(kit) {
  const { page, host } = kit;
  const what = ["format", "content", "headerContent", "length"];
  const objects = await compressed(kit, what.map((_, i) => [HTJ2K, [60 + 20 * i, 70 + 20 * i]]));
  // The assets of other bytes and of an older header: the images are nearly white, and the patient is another one.
  const stale = (await assetsOf(kit, (dicom) => corrected(dicom, { "00100010": "OTHER^PATIENT" }))).map((asset) => {
    const { key, format, from, bytes } = asset;
    const wrong = what[objects.findIndex((o) => o.series === key.uid || o.sop === key.uid)];
    const differs = (name) => from.map((f) => ({ ...f, [name]: `${f[name]}-before` }));
    // An index alone has a header.
    const isOld = wrong === "headerContent" && key.kind !== "index" ? "content" : wrong;
    return {
      ...asset,
      wrong: isOld,
      format: isOld === "format" ? format.replace(/\d+$/, "0") : format,
      from: isOld === "content" || isOld === "headerContent" ? differs(isOld) : from,
      bytes: (key.kind === "index" ? bytes : new Uint8Array(bytes.byteLength).fill(0xdc).buffer).slice(0, isOld === "length" ? bytes.byteLength >> 1 : undefined),
    };
  });
  const nameOf = ({ kind, uid: of, params = null }) => JSON.stringify([kind, of, params]);
  // The host's store doesn't give them.
  const kept = stale.filter((asset) => asset.wrong !== "length");
  await host.prepare(kit.made.studyUid, kept.map(({ wrong, ...asset }) => asset));
  const held = await kit.hold();
  const { prepared } = held.handle;
  kit.check(prepared, "the study has a prepared store");
  for (const { key, wrong } of kept) {
    const given = await kit.answer(() => prepared.get(key, [`${key.kind}/1`]), `prepared.get() of the ${key.kind} of ${key.uid}`, RULES.noAsset);
    kit.check(given === null, `the store doesn't give the ${key.kind} asset with another ${wrong}`);
  }
  held.close();
  // And the viewer doesn't use them where a store does.
  const disk = opfsDisk("dv-conformance-stale");
  const asked = new Set();
  const given = new Map();
  for (const [i, { key, bytes, ...asset }] of stale.entries()) {
    const { format, from, meta } = asset;
    const handle = await disk.write(`stale-${i}`, new Uint8Array(bytes));
    given.set(nameOf(key), { format, from, meta, readable: { kind: "opfs", handle } });
  }
  const careless = {
    get: async (key) => {
      asked.add(nameOf(key));
      return given.get(nameOf(key)) || null;
    },
    put: async () => "declined",
  };
  try {
    await kit.open({ prepared: careless });
    await pictures(kit);
    kit.check(!kit.element.innerText.includes("OTHER"), "no text comes from an older header");
    kit.check(page.patient().includes("SYNTHETIC"), "the patient is the one of the header now");
    for (const { key } of stale) {
      if (key.kind === "thumb" || asked.has(nameOf(key))) continue;
      const object = objects.find((o) => o.series === key.uid || o.sop === key.uid);
      kit.check(passedOver(object).some((missed) => nameOf(missed) === nameOf(key)), `the viewer asked for the ${key.kind} asset`);
      kit.note(`the viewer wasn't given the ${key.kind} asset of ${key.uid} to refuse: the page was too slow with another one (${quoted(RULES.slowStore)})`);
    }
  } finally {
    await kit.leave();
    await disk.clear().catch(() => {});
  }
}
