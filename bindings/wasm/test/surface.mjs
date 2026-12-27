// readSurfaceSegmentation and writeSurfaceSegmentation: the surface of a mask written and read again, and the
// errors' codes.
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import init, { maskToMesh, readJson, readSurfaceSegmentation, writeSurfaceSegmentation } from "../pkg/dcmnorm_wasm.js";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const here = dirname(fileURLToPath(import.meta.url));
await init({ module_or_path: readFileSync(join(here, "..", "pkg", "dcmnorm_wasm_bg.wasm")) });

const files = join(here, "..", "..", "..", "test", "files");
const file = (name) => new Uint8Array(readFileSync(join(files, name)));
const coded = (run, code, words = /./) => assert.throws(run, (e) => {
  assert.equal(e.code, code, e.message);
  assert.match(e.message, words);
  return true;
});

// Two balls, a segment each.
const N = 31;
const ball = (radius) => Uint8Array.from({ length: N ** 3 }, (_, at) =>
  Math.hypot(at % N - 15, Math.floor(at / N) % N - 15, Math.floor(at / N / N) - 15) <= radius ? 1 : 0);
const meshes = [12, 7].map((radius) => maskToMesh(ball(radius), [N, N, N]));
const points = Float32Array.from(meshes.flatMap((mesh) => [...mesh.positions]));
const before = meshes[0].positions.length / 3;
const triangles = Uint32Array.from([...meshes[0].triangles, ...meshes[1].triangles.map((at) => at + before)]);
const image = JSON.parse(readJson(file("mr_small.dcm")));
const spec = {
  sopInstanceUid: "2.25.71", seriesInstanceUid: "2.25.72",
  segments: [{ number: 1, label: "Large", color: "#ff8000" }, { number: 2, label: "Small" }],
  surfaces: meshes.map((mesh, i) => ({
    segment: i + 1, points: mesh.positions.length / 3, triangles: mesh.triangles.length / 3, opacity: 0.5,
  })),
  attributes: { "00080201": { vr: "SH", Value: ["+0100"] } },
};
const written = writeSurfaceSegmentation(spec, [image], points, triangles);
assert.equal(JSON.parse(readJson(written)).TimezoneOffsetFromUTC, "+0100");
const random = { size: written.length, read: (offset, length) => written.slice(offset, offset + length) };
for (const source of [written, written.slice().buffer, random]) {
  const found = readSurfaceSegmentation(source);
  assert.deepEqual(found.points, points);
  assert.deepEqual(found.triangles, triangles);
  const { segments, surfaces, references, warnings } = found.description;
  assert.deepEqual(warnings, []);
  assert.deepEqual(segments.map((s) => [s.label, s.surfaces]), [["Large", [1]], ["Small", [2]]]);
  assert.deepEqual(surfaces.map((s) => [s.finiteVolume, s.manifold, s.opacity, s.color]),
    [["YES", "YES", 0.5, "#ff8000"], ["YES", "YES", 0.5, "#c0c0c0"]]);
  surfaces.forEach((s, i) => assert.ok(Math.abs(s.volume * 1000 / meshes[i].volume - 1) < 1e-4));
  assert.equal(references[0].sopInstanceUid, image.SOPInstanceUID);
  const again = readSurfaceSegmentation(writeSurfaceSegmentation(found.description, [image], found.points, found.triangles));
  assert.deepEqual(again.description, found.description);
}

coded(() => readSurfaceSegmentation(file("ct.dcm")), "DV_SURFACE_CLASS", /not a surface segmentation/);
coded(() => readSurfaceSegmentation(file("notdicom.txt")), "DV_SURFACE_INVALID");
coded(() => readSurfaceSegmentation({ size: 5000, read() { throw new Error("offline"); } }), "DV_SURFACE_IO", /offline/);
coded(() => writeSurfaceSegmentation(spec, [image], points, triangles.subarray(3)), "DV_SURFACE_INVALID", /a triangle has point/);
coded(() => writeSurfaceSegmentation({ ...spec, surfaces: [] }, [image], points, triangles), "DV_SURFACE_INVALID", /surfaces is missing/);

console.log("surface tests passed");
