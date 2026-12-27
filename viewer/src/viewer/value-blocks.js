/**
 * A map of values made smaller: DVValueBlocks.shrunk(values, columns, rows, step) -> {values, width, height}: blocks of step x step values as one, the mean of those there
 * are, NaN where there is none. For the page (parametric-map-store.js) and the decode workers (core/decode/parametric-map-ops.js).
 */
(function (root) {
  "use strict";
  function shrunk(values, columns, rows, step) {
    const width = Math.ceil(columns / step);
    const height = Math.ceil(rows / step);
    const sums = new Float64Array(width * height);
    const counts = new Uint32Array(width * height);
    for (let y = 0, i = 0; y < rows; y++) {
      const row = Math.floor(y / step) * width;
      for (let x = 0; x < columns; x++, i++) {
        const v = values[i];
        if (v !== v) continue;
        const at = row + Math.floor(x / step);
        sums[at] += v;
        counts[at] += 1;
      }
    }
    return { values: Float32Array.from(sums, (sum, at) => (counts[at] ? sum / counts[at] : NaN)), width, height };
  }
  root.DVValueBlocks = Object.freeze({ shrunk });
})(globalThis);
