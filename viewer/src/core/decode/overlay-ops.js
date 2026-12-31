// The decode worker's op of an image's overlay planes (PS3.3 C.9.2, groups 6000 to 601E): their pixels, apart from the picture.
//
//   overlays  {file, frames: [k...], spans: [[offset, length] | null...], pixel | null, pixelDataOffset, wholeReadMaxBytes?}
//             -> {planes: [{group, rows, columns, type, label, origin: [row, column], isEmbedded, frames: [Uint8Array | null...]}], wholeRead?}
//                dcmnorm-wasm's readOverlays, with the frames asked for in their order.
//
// The header alone has the planes with data of their own. One that is kept in unused bits of Pixel Data (older CR and DX files) needs the
// frame as well, which is then read and, where it is compressed, decoded. Without a frame index the file is read whole.

import { wholeReadLimit } from "../index/file-index.js";

/** env: {wasm, syncSource, readWhole} of createDecodeHandler. */
export function createOverlayOps({ wasm, syncSource, readWhole }) {
  return {
    overlays(msg) {
      const { file, frames, spans, pixel, pixelDataOffset } = msg;
      const source = syncSource(file.readable);
      const answer = (planes, more) => ({
        result: { planes, ...more },
        transfer: planes.flatMap((plane) => plane.frames.filter(Boolean).map((bits) => bits.buffer)),
      });
      if (!pixel || !(pixelDataOffset > 0)) {
        const limit = wholeReadLimit(msg);
        if (source.size > limit) throw Object.assign(new Error(`a ${source.size}-byte file is too large to open here (limit ${limit} bytes)`), { code: "LOCAL_FILE_TOO_LARGE" });
        return answer(wasm.readOverlays(readWhole(file.readable), Uint32Array.from(frames)), { wholeRead: true });
      }
      const header = source.read(0, pixelDataOffset);
      const planes = wasm.readOverlays(header, Uint32Array.from(frames));
      if (!planes.some((plane) => plane.isEmbedded)) return answer(planes);
      frames.forEach((k, i) => {
        if (!spans[i]) return;
        const [offset, length] = spans[i];
        const span = source.read(offset, length);
        if (span.length !== length) throw Object.assign(new Error(`bad frame span: ${span.length} of ${length} bytes at ${offset} (the file is shorter)`), { code: "FRAME_SPAN_INVALID" });
        const own = wasm.readOverlays(wasm.singleFrameObject(header, k, span, pixel), Uint32Array.of(0));
        for (const plane of planes) if (plane.isEmbedded) plane.frames[i] = (own.find(({ group }) => group === plane.group) || { frames: [null] }).frames[0];
      });
      return answer(planes);
    },
  };
}
