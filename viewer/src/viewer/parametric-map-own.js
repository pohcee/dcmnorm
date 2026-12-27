/**
 * Parametric maps that code made in this session (extensions/parametric-maps.js): their record, what a draft keeps of one, and what is theirs in the save
 * (segmentation-part.js does the rest, as for the segmentations). Nothing changes in one once it is made: it is there or removed.
 *
 *   newRecord(studyUid, {id?, title, extension, grid, on, size, frames, values, info, source, isKeptElsewhere?})   -> a record of parametric-map-store.js, ready
 *       grid, on    segmentation-model.js's gridOf; which images. size {rows, columns} of a frame
 *       frames      [{plane, x, y}], x and y on a slide only: where in the map's matrix it begins. values: a Float32Array for each, NaN: none
 *       info        {name, quantity, unit, range}; the codes as {codeValue, codingSchemeDesignator, codeMeaning}. source {kind, name, version}
 *   pack(record) -> Uint8Array, unpack(bytes) -> {id, studyUid, title, ...what newRecord takes}
 *   PART            what segmentation-part.js's create takes for them
 *
 * Global `DVParametricMapOwn`. Bytes: "DVPM", the length of the head (4, little-endian), the head (JSON, UTF-8, spaces up to a multiple of 4), the values.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(root, require("./segmentation-model.js"));
  else root.DVParametricMapOwn = factory(root, root.DVSegmentationModel);
})(typeof globalThis !== "undefined" ? globalThis : this, function (root, M) {
  "use strict";
  const DV = (root.DV = root.DV || {});
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const MAGIC = [0x44, 0x56, 0x50, 0x4d];
  const VERSION = 1;

  function newUid() {
    const b = root.crypto.getRandomValues(new Uint8Array(16));
    return `2.25.${b.reduce((n, x) => (n << 8n) | BigInt(x), 0n)}`;
  }

  function newRecord(studyUid, { id = newUid(), title, extension = null, grid, on, size, frames, values, info, source, isKeptElsewhere = false }) {
    const byPlane = new Map();
    frames.forEach(({ plane, x = 0, y = 0 }, index) => {
      if (!byPlane.has(plane)) byPlane.set(plane, []);
      byPlane.get(plane).push({ index, x, y });
    });
    const model = {
      id, version: 1, encoding: "pm", grid, on, isMap: true, bytes: 0, readOnly: false, extension, isKeptElsewhere, origin: { date: "", time: "", creator: "" },
      made: { size, frames, values, info, source },
      middleOf(plane) {
        const p = grid.planes[plane];
        return p && p.geometry ? M.patientPoint(p.geometry, p.columns / 2, p.rows / 2) : null;
      },
    };
    return {
      id, studyUid, seriesUid: "", sop: null, sopClass: null, seriesNumber: null, title, seriesTitle: title, state: "ready", problem: "", visible: true, isOwn: true, kind: "pm", warnings: [],
      patientId: "", model, stored: "float", maps: [{ label: null, explanation: null, distinction: [], isTable: false, range: null, ...info, frames: frames.map((_, i) => i) }], at: 0, styles: [null],
      frames: [byPlane], size, palette: null, wanted: null, running: 0, savedVersion: null, savedAs: "", savedIsEmpty: false, from: "",
      slide: grid.kind === "slide" ? { levels: [], references: [...new Set(grid.planes.flatMap((p) => p.sources.map((s) => s.sop)))] } : null,
    };
  }

  function pack({ id, studyUid, title, copyOf = null, model: { grid, on, extension, made: { size, frames, values, info, source } } }) {
    let head = JSON.stringify({ v: VERSION, id, studyUid, title, copyOf, extension, grid, on, size, frames, info, source });
    const encoded = new TextEncoder().encode(head).length;
    head += " ".repeat((4 - (encoded % 4)) % 4);
    const text = new TextEncoder().encode(head);
    const each = size.rows * size.columns * 4;
    const out = new Uint8Array(8 + text.length + each * values.length);
    out.set(MAGIC);
    new DataView(out.buffer).setUint32(4, text.length, true);
    out.set(text, 8);
    values.forEach((v, i) => out.set(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), 8 + text.length + i * each));
    return out;
  }

  function unpack(bytes) {
    if (bytes.length < 8 || MAGIC.some((b, i) => bytes[i] !== b)) throw new Error("this is no map");
    const from = 8 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true);
    const { v, ...head } = JSON.parse(new TextDecoder().decode(bytes.subarray(8, from)));
    if (v !== VERSION) throw new Error("a newer version of the viewer wrote it");
    const each = head.size.rows * head.size.columns * 4;
    if (!(each > 0) || bytes.length !== from + each * head.frames.length || head.frames.some((f) => !head.grid.planes[f.plane])) throw new Error("the map's values aren't all there");
    return { ...head, values: head.frames.map((_, i) => new Float32Array(bytes.slice(from + i * each, from + (i + 1) * each).buffer)) };
  }

  const PART = Object.freeze({
    name: "parametricMaps",
    prefix: "pm:",
    store: () => DV.parametricMaps,
    pack,
    unpack,
    recordOf: (studyUid, found, { id }) => newRecord(studyUid, { ...found, id }),
    kindOf: () => "pm",
    builderOf: () => "buildParametricMap",
    noSink: "no_pm_sink",
    refOf: (id) => ({ parametricMap: id }),
    isBusy: () => false,
    forget: () => {},
    hold: (name) => DV.parametricMaps && DV.parametricMaps.setHeld(name),
    damaged: () => t("A parametric map of your unsaved work could not be read back: it is damaged, or gone from this browser"),
    unread: () => t("Your unsaved parametric maps could not be read back from this browser now; open the study again to try once more"),
  });

  return { newRecord, pack, unpack, PART };
});
