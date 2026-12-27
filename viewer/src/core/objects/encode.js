// Dataset -> Part 10 bytes with dcmnorm-wasm's writeJson, and the StoredObject shape the sinks take (spec section 5.3).
import { initDicom, wasm } from "../import/dicom.js";
import { objectPath } from "../sinks/path.js";

let ready = false;

/** Loads the wasm module once (idempotent). `module` (tests): bytes or a WebAssembly.Module for initSync. */
export async function initObjects(module) {
  await initDicom(module);
  ready = true;
}

/**
 * @param {{kind: string, dataset: object, sopInstanceUid: string, seriesInstanceUid: string, bulk?: Uint8Array}} built; of a segmentation
 *   with {spec, sources, data} for writeSegmentation (seg.js), where `dataset` is only what isn't of its pixels, and of a
 *   structure set with {spec, sources, trace} for writeStructureSet (rtstruct.js), and of
 *   slide annotations with {spec, sources, shapes} for writeAnnotations (ann.js), and of surfaces with {spec, sources, surfaces} for
 *   writeSurfaceSegmentation (surface.js), and of a parametric map with {spec, sources, data} for writeParametricMap (pm.js)
 * @returns {{kind, sopInstanceUid, studyUid, seriesUid, bytes: Uint8Array, suggestedPath: string}} suggestedPath is "" for an
 *   unsafe UID: the sink fails it.
 */
export function encodeObject({ kind, dataset, sopInstanceUid, seriesInstanceUid, bulk, spec, sources, data, trace, shapes, surfaces }) {
  if (!ready) throw new Error("initObjects() has not run");
  if (kind === "seg") return stored({ kind, dataset, sopInstanceUid, seriesInstanceUid }, wasm.writeSegmentation(spec, sources, data));
  if (kind === "rtstruct") {
    const { contours, points, offsets } = trace(wasm);
    return stored({ kind, dataset, sopInstanceUid, seriesInstanceUid }, wasm.writeStructureSet({ ...spec, contours }, sources, points, offsets));
  }
  if (kind === "ann") return stored({ kind, dataset, sopInstanceUid, seriesInstanceUid }, wasm.writeAnnotations(spec, sources, shapes.points, shapes.offsets));
  if (kind === "pm") return stored({ kind, dataset, sopInstanceUid, seriesInstanceUid }, wasm.writeParametricMap(spec, sources, data));
  if (kind === "surface") return stored({ kind, dataset, sopInstanceUid, seriesInstanceUid }, wasm.writeSurfaceSegmentation(spec, sources, surfaces.points, surfaces.triangles));
  let json = dataset;
  if (bulk) {
    const tags = Object.keys(dataset).filter((t) => dataset[t] && dataset[t].vr === "OB" && dataset[t].BulkDataURI !== undefined);
    if (tags.length !== 1) throw new Error(`expected exactly one OB BulkDataURI element, found ${tags.length}`);
    json = { ...dataset, [tags[0]]: { ...dataset[tags[0]], BulkDataURI: `?offset=0&length=${bulk.length}` } };
  }
  const options = bulk ? { format: "standard", bulkDataSource: bulk } : { format: "standard" };
  return stored({ kind, dataset, sopInstanceUid, seriesInstanceUid }, wasm.writeJson(JSON.stringify(json), options));
}

function stored({ kind, dataset, sopInstanceUid, seriesInstanceUid }, bytes) {
  const p = objectPath({ seriesUid: seriesInstanceUid, sopInstanceUid });
  const study = dataset["0020000D"];
  return {
    kind,
    sopInstanceUid,
    studyUid: study && study.Value ? study.Value[0] : "",
    seriesUid: seriesInstanceUid,
    bytes,
    dataset,
    suggestedPath: p.error ? "" : p.path,
  };
}

/** The dataset of a Part 10 file as DICOM JSON, keyed by tags in hex; throws when the bytes are no DICOM. */
export const readDataset = (bytes) => JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex" }));
