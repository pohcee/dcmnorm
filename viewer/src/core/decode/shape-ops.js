// The decode worker's op on masks and outlines, dcmnorm-wasm's shape functions (removeIslands, fillHoles, smoothMask, interpolateSlices, maskToMesh):
//
//   shape  {name, args: [...]}  -> what the function gives. Typed arrays of the answer are handed over, not copied.
//          fillContours: [[{points, offsets}], columns, rows] -> [{x, y, w, h, data} | null], the inside of the closed lines of each group on an image
const NAMES = new Set(["removeIslands", "fillHoles", "smoothMask", "interpolateSlices", "maskToMesh"]);

function fillContours(wasm, groups, columns, rows) {
  return groups.map(({ points, offsets }) => {
    let [x0, y0, x1, y1] = [columns, rows, 0, 0];
    for (let i = 0; i < points.length; i += 2) {
      x0 = Math.min(x0, points[i]);
      x1 = Math.max(x1, points[i]);
      y0 = Math.min(y0, points[i + 1]);
      y1 = Math.max(y1, points[i + 1]);
    }
    const [x, y] = [Math.max(0, Math.floor(x0)), Math.max(0, Math.floor(y0))];
    const [w, h] = [Math.min(columns, Math.ceil(x1)) - x, Math.min(rows, Math.ceil(y1)) - y];
    if (!(w > 0) || !(h > 0)) return null;
    return { x, y, w, h, data: wasm.contoursToMask(points.map((v, i) => v - (i % 2 ? y : x)), offsets, w, h) };
  });
}

export function createShapeOps({ wasm }) {
  return {
    shape({ name, args }) {
      if (name === "fillContours") {
        const result = fillContours(wasm, ...args);
        return { result, transfer: result.filter(Boolean).map((c) => c.data.buffer) };
      }
      if (!NAMES.has(name)) throw new Error(`there is no shape function "${name}"`);
      const result = wasm[name](...args);
      const views = ArrayBuffer.isView(result) ? [result] : Object.values(result).filter((v) => ArrayBuffer.isView(v));
      return { result, transfer: views.map((v) => v.buffer).filter((b, i, all) => b instanceof ArrayBuffer && all.indexOf(b) === i) };
    },
  };
}
