// The decode worker's ops of a parametric map (a number for each pixel): what the file says of itself, and the values of its frames.
//
//   parametricMap        {file}                                      -> dcmnorm-wasm's ParametricMapDescription (from the header alone)
//   parametricMapFrames  {file, map, frames: [index...], shrink = 0}  -> {frames: [{index, values, width, height}]}
//                        values: Float32Array, row by row, in the map's unit; NaN: none. shrink k: 2^k x 2^k pixels as one, the mean
//                        of those that have a value. That is for a picture that is smaller than the map, never for a value that is read.

import "../../viewer/value-blocks.js"; // sets globalThis.DVValueBlocks
import { openFiles } from "./segmentation-ops.js";

/** env: {wasm, syncSource} of createDecodeHandler. */
export function createParametricMapOps({ wasm, syncSource }) {
  const open = openFiles({ syncSource, read: (source) => wasm.readParametricMap(source) });
  const nothing = new Uint8Array(0);
  return {
    ops: {
      parametricMap(msg) {
        return { result: open.of(msg.file).entry.description };
      },
      parametricMapFrames(msg) {
        const { entry: { handle, description: { columns, rows } }, source } = open.of(msg.file);
        const frames = msg.frames.map((index) => {
          const range = handle.frameRange(index);
          const values = handle.decodeFrame(msg.map, index, range ? source.read(range[0], range[1]) : nothing);
          return { index, ...(msg.shrink > 0 ? globalThis.DVValueBlocks.shrunk(values, columns, rows, 2 ** msg.shrink) : { values, width: columns, height: rows }) };
        });
        return { result: { frames }, transfer: frames.map((f) => f.values.buffer) };
      },
    },
    dispose: () => open.dispose(),
  };
}
