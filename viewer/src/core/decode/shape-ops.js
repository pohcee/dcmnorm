// The decode worker's op on masks and outlines, dcmnorm-wasm's shape functions (removeIslands, fillHoles, smoothMask, interpolateSlices...):
//
//   shape  {name, args: [...]}  -> what the function gives. Typed arrays of the answer are handed over, not copied.
const NAMES = new Set(["removeIslands", "fillHoles", "smoothMask", "interpolateSlices"]);

export function createShapeOps({ wasm }) {
  return {
    shape({ name, args }) {
      if (!NAMES.has(name)) throw new Error(`there is no shape function "${name}"`);
      const result = wasm[name](...args);
      const views = ArrayBuffer.isView(result) ? [result] : Object.values(result).filter((v) => ArrayBuffer.isView(v));
      return { result, transfer: views.map((v) => v.buffer).filter((b, i, all) => b instanceof ArrayBuffer && all.indexOf(b) === i) };
    },
  };
}
