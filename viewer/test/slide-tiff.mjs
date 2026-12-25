// Synthetic vendor slide files for the viewer's tests: small tiled TIFFs written here, nothing of a real scan.
//
//   writeTiff(images) -> Uint8Array   a classic little-endian TIFF; each image {width, height, tile?, rgb(x, y) -> [r, g, b],
//                                     description?, jpegTile?(column, row) -> Uint8Array (a whole JPEG: compression 7)}
//   syntheticSvs(opts) -> Uint8Array  an Aperio-style file: a tiled base, a coarser tiled level, a label strip
//   svsPixel(level, x, y) -> [r, g, b]   what syntheticSvs' level `level` holds at (x, y) of that level
//   LABEL_RGB                          the label's one colour
//   plainTiff() -> Uint8Array          a one-strip TIFF picture that is no slide
//   jpegOf(wasm, w, h, rgb) -> Uint8Array   a baseline JPEG (YCbCr 4:2:2) of w x h pixels, made by dcmnorm-wasm's transcode

const u16 = (v) => [v & 255, (v >> 8) & 255];
const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];

export function writeTiff(images) {
  const out = [];
  const push = (bytes) => {
    for (const b of bytes) out.push(b);
  };
  push([0x49, 0x49, 42, 0, 0, 0, 0, 0]);
  let pointer = 4;
  for (const image of images) {
    const tile = image.tile;
    const [bw, bh] = tile ? [tile, tile] : [image.width, image.height];
    const across = Math.ceil(image.width / bw);
    const down = Math.ceil(image.height / bh);
    const offsets = [];
    const counts = [];
    for (let row = 0; row < down; row++) {
      for (let col = 0; col < across; col++) {
        offsets.push(out.length);
        if (image.jpegTile) {
          const jpeg = image.jpegTile(col, row);
          push(jpeg);
          counts.push(jpeg.length);
          if (out.length % 2) out.push(0);
          continue;
        }
        for (let y = 0; y < bh; y++) {
          for (let x = 0; x < bw; x++) {
            const px = Math.min(col * bw + x, image.width - 1);
            const py = Math.min(row * bh + y, image.height - 1);
            push(image.rgb(px, py));
          }
        }
        counts.push(bw * bh * 3);
      }
    }
    const desc = [...new TextEncoder().encode(image.description || ""), 0];
    const entries = [
      [256, 4, [u32(image.width)]],
      [257, 4, [u32(image.height)]],
      [258, 3, [u16(8), u16(8), u16(8)]],
      [259, 3, [u16(image.jpegTile ? 7 : 1)]],
      [262, 3, [u16(image.jpegTile ? 6 : 2)]],
      [270, 2, [desc]],
      [277, 3, [u16(3)]],
      [284, 3, [u16(1)]],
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

const APERIO = "Aperio Image Library v12.0.0\r\n";
export const LABEL_RGB = [9, 8, 7];

/** Level 0 is a smooth ramp; level `n` holds level 0's pixel at (2^n x, 2^n y). */
export function svsPixel(level, x, y) {
  const f = 2 ** level;
  const bx = x * f;
  const by = y * f;
  return [(bx * 255 / 1023) & 255, (by * 255 / 767) & 255, 128];
}

export function jpegOf(wasm, w, h, rgb) {
  const px = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set(rgb(x, y), 3 * (y * w + x));
  const el = (tag, vr, value) => ({ tag, vr, value });
  const dataset = [
    el(0x00080016, "UI", "1.2.840.10008.5.1.4.1.1.7"), el(0x00080018, "UI", "2.25.5"), el(0x00280002, "US", 3), el(0x00280004, "CS", "RGB"),
    el(0x00280006, "US", 0), el(0x00280010, "US", h), el(0x00280011, "US", w), el(0x00280100, "US", 8), el(0x00280101, "US", 8),
    el(0x00280102, "US", 7), el(0x00280103, "US", 0), el(0x7fe00010, "OB", px),
  ];
  const native = wasm.datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset }, {});
  const jpeg = wasm.transcode(native, "1.2.840.10008.1.2.4.50");
  const index = wasm.indexFrames({ size: jpeg.length, read: (o, l) => jpeg.subarray(o, o + l) }, {});
  return jpeg.slice(index.spans[0] + 8, index.spans[0] + index.spans[1]);
}

/**
 * An Aperio-style slide: base `width` x `height` in `tile` tiles, a level at half that size, a level at a quarter, a label.
 * opts: {width = 1024, height = 768, tile = 128, mpp = 0.25, jpeg (a dcmnorm-wasm: JPEG tiles, else raw ones)}.
 */
export function syntheticSvs({ width = 1024, height = 768, tile = 128, mpp = 0.25, jpeg = null } = {}) {
  const level = (n) => ({
    width: Math.ceil(width / 2 ** n),
    height: Math.ceil(height / 2 ** n),
    tile,
    rgb: (x, y) => svsPixel(n, x, y),
    ...(jpeg ? { jpegTile: (column, row) => jpegOf(jpeg, tile, tile, (x, y) => svsPixel(n, column * tile + x, row * tile + y)) } : {}),
    description: n === 0
      ? `${APERIO}${width}x${height} [0,0 ${width}x${height}] (${tile}x${tile}) ${jpeg ? "JPEG/RGB Q=90" : "RAW"}|AppMag = 20|MPP = ${mpp}|ScanScope ID = SYNTHETIC|Date = 12/01/26|Time = 10:11:12`
      : `${APERIO}${width}x${height} -> ${Math.ceil(width / 2 ** n)}x${Math.ceil(height / 2 ** n)}`,
  });
  return writeTiff([level(0), level(1), level(2), { width: 40, height: 20, rgb: () => LABEL_RGB, description: `${APERIO}label 40x20` }]);
}

/** A one-strip TIFF picture (no tiles, no slide description): not a slide. */
export function plainTiff() {
  return writeTiff([{ width: 20, height: 10, rgb: (x) => [x * 10, 0, 0], description: "a picture" }]);
}
