// Vendor slide files through the Node binding: isSlideFile, describeSlideFile and
// convertSlideFile (attributes as an object), whose output describeWsiLayout reads back. The slide
// is a small tiled TIFF written here (uncompressed RGB, two levels, a label strip), described as an
// Aperio file.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const d = require("../dcmnorm.js");

/** A classic little-endian TIFF; each image is { width, height, tile?, rgb: (x, y) => [r, g, b], description }. */
function writeTiff(images) {
  const out = [];
  const push = (bytes) => { for (const b of bytes) out.push(b); };
  const u16 = (v) => [v & 255, (v >> 8) & 255];
  const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  push([0x49, 0x49, 42, 0, 0, 0, 0, 0]);
  let pointer = 4;
  for (const image of images) {
    const tile = image.tile;
    const [bw, bh] = tile ? [tile, tile] : [image.width, image.height];
    const across = Math.ceil(image.width / bw), down = Math.ceil(image.height / bh);
    const offsets = [], counts = [];
    for (let row = 0; row < down; row++) for (let col = 0; col < across; col++) {
      offsets.push(out.length);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        const px = Math.min(col * bw + x, image.width - 1), py = Math.min(row * bh + y, image.height - 1);
        push(image.rgb(px, py));
      }
      counts.push(bw * bh * 3);
    }
    const desc = [...new TextEncoder().encode(image.description), 0];
    const entries = [
      [256, 4, [u32(image.width)]], [257, 4, [u32(image.height)]], [258, 3, [u16(8), u16(8), u16(8)]],
      [259, 3, [u16(1)]], [262, 3, [u16(2)]], [270, 2, [desc]], [277, 3, [u16(3)]],
      ...(tile
        ? [[322, 4, [u32(tile)]], [323, 4, [u32(tile)]], [324, 4, offsets.map(u32)], [325, 4, counts.map(u32)]]
        : [[273, 4, offsets.map(u32)], [278, 4, [u32(image.height)]], [279, 4, counts.map(u32)]]),
    ].sort((a, b) => a[0] - b[0]);
    const fields = entries.map(([, , parts]) => {
      const bytes = parts.flat();
      if (bytes.length <= 4) return [...bytes, 0, 0, 0, 0].slice(0, 4);
      if (out.length % 2) out.push(0);
      const at = out.length;
      push(bytes);
      return u32(at);
    });
    if (out.length % 2) out.push(0);
    const ifd = out.length;
    out.splice(pointer, 4, ...u32(ifd));
    push(u16(entries.length));
    entries.forEach(([tag, type, parts], i) => {
      const count = type === 2 ? parts[0].length : parts.length;
      push([...u16(tag), ...u16(type), ...u32(count), ...fields[i]]);
    });
    pointer = out.length;
    push([0, 0, 0, 0]);
  }
  return new Uint8Array(out);
}

const rgb = (x, y) => [x & 255, y & 255, (x + y) & 255];
const head = "Aperio Image Library v12.0.0\r\n";
const file = writeTiff([
  { width: 96, height: 64, tile: 32, rgb, description: `${head}96x64 (32x32) RAW|AppMag = 40|MPP = 0.25|ScanScope ID = TEST` },
  { width: 48, height: 32, tile: 32, rgb: (x, y) => rgb(2 * x, 2 * y), description: `${head}96x64 -> 48x32` },
  { width: 20, height: 10, rgb: () => [9, 8, 7], description: `${head}label 20x10` },
]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dcmnorm-slide-"));
const slidePath = path.join(dir, "slide.svs");
fs.writeFileSync(slidePath, file);

(async () => {
  try {
    assert.strictEqual(d.isSlideFile(Buffer.from(file.subarray(0, 16)), "slide.svs"), "aperio-svs");
    assert.strictEqual(d.isSlideFile(Buffer.alloc(132), "x.dcm"), null);

    const layout = await d.describeSlideFile(slidePath);
    assert.strictEqual(layout.vendor.format, "aperio-svs");
    assert.strictEqual(layout.vendor.mppX, 0.25);
    assert.strictEqual(layout.levels.length, 2);
    assert.strictEqual(layout.levels[0].tiles.tilesAcross, 3);
    assert.deepStrictEqual(layout.extras.map((e) => e.kind), ["LABEL"]);

    const out = path.join(dir, "dicom");
    const result = await d.convertSlideFile(slidePath, out, { PatientID: "P1", AccessionNumber: "A1" }, { rawEncoding: "htj2k" });
    assert.strictEqual(result.format, "aperio-svs");
    assert.deepStrictEqual(result.instances.map((i) => i.kind), ["VOLUME", "VOLUME", "LABEL"]);
    assert.strictEqual(result.instances[0].numberOfFrames, 6);
    assert.strictEqual(result.instances[0].transferSyntaxUid, "1.2.840.10008.1.2.4.201");
    for (const instance of result.instances) assert.ok(fs.statSync(instance.path).size === instance.bytesWritten);
    const dicom = await d.describeWsiLayout(result.instances.map((i) => i.path));
    assert.strictEqual(dicom.levels.length, 2);
    assert.strictEqual(dicom.extras.length, 1);

    const noExtras = await d.convertSlideFile(slidePath, path.join(dir, "levels"), null, { includeExtras: false });
    assert.strictEqual(noExtras.instances.length, 2);
    await assert.rejects(d.convertSlideFile(slidePath, out, "{", {}));
    await assert.rejects(d.describeSlideFile(path.join(dir, "missing.svs")));

    // editWsi: the synthetic pyramid with its smallest level as a label
    const synth = path.join(__dirname, "..", "..", "..", "test", "files", "wsi_synth");
    const levels = ["pyramid_l0_jpeg.dcm", "pyramid_l1_jpeg.dcm"].map((name) => path.join(synth, name));
    const label = path.join(dir, "label.dcm");
    await d.editTags(path.join(synth, "pyramid_l2_native.dcm"), { outputPath: label, set: { ImageType: "ORIGINAL\\PRIMARY\\LABEL\\NONE" } });
    const edited = await d.editWsi([...levels, label], path.join(dir, "edited"), {
      redact: [{ x: 480, y: 480, width: 64, height: 64 }, { x: -10, y: 0, width: "1%", height: 10 }],
      redactColor: [0, 200, 40],
      drop: ["LABEL"],
      set: { ContainerIdentifier: "C1", IssuerOfTheContainerIdentifierSequence: null },
      remove: ["BarcodeValue"],
    });
    assert.deepStrictEqual(edited.files.map((file) => file.tilesRedacted), [5, 4, 0]);
    assert.deepStrictEqual(edited.files.map((file) => file.dropped), [false, false, true]);
    assert.strictEqual(edited.files[2].output, null);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, "edited")).sort(), ["pyramid_l0_jpeg.dcm", "pyramid_l1_jpeg.dcm"]);
    assert.match(await d.readJson(edited.files[1].output), /"C1"/);
    const refused = path.join(dir, "refused");
    await assert.rejects(d.editWsi(levels, refused, { redact: [{ x: 5000, y: 0, width: 1, height: 1 }] }), /covers no pixel/);
    await assert.rejects(d.editWsi(levels, refused, { redactBoxes: [] }), /unknown slide edit option/);
    // editTags takes a path into a sequence to remove
    const nested = path.join(dir, "nested.dcm");
    await d.editTags(levels[0], { outputPath: nested, remove: ["SpecimenDescriptionSequence.SpecimenIdentifier"] });
    assert.match(await d.readJson(levels[0]), /SYNTH-SPECIMEN-1/);
    assert.doesNotMatch(await d.readJson(nested), /SYNTH-SPECIMEN-1/);
    console.log("slide tests passed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
