// Series whose images hold two values in all, as a mask saved as a CT image does. The decode worker says of each grey frame
// whether it has more than two (frame-texture.js withStoredRange: storedAtMax), so that nothing is scanned again here. A scan
// is out of it with its first frame; of a mask every frame that was decoded is counted.

const lowHigh = (values) => [...values].sort((a, b) => a - b);

export class TwoValues {
  constructor() {
    this._series = new Map(); // "study|series" -> {values: Set, frames: Map("sop|frame" -> {sop, frameIndex, min, max, atMax, size})}, or null: it has more
  }

  /**
   * A decoded frame. result: {storedMin, storedMax, storedAtMax?, dataBytes}; its values are stored * slope + intercept.
   * -> whether what of() says of the series is another thing now.
   */
  note({ study, series, sop, frameIndex }, result, { slope, intercept }) {
    const key = `${study}|${series}`;
    const known = this._series.get(key);
    if (known === null || !series || typeof result.storedMin !== "number" || !(result.storedMin <= result.storedMax)) return false;
    const [min, max] = lowHigh([result.storedMin * slope + intercept, result.storedMax * slope + intercept]);
    const values = new Set([...(known ? known.values : []), min, max]);
    if (typeof result.storedAtMax !== "number" || values.size > 2) {
      this._series.set(key, null);
      return !!known && known.values.size === 2;
    }
    const size = result.dataBytes.byteLength >> 1;
    const atMax = slope < 0 && min < max ? size - result.storedAtMax : result.storedAtMax;
    const frames = known ? known.frames : new Map();
    frames.set(`${sop}|${frameIndex}`, { sop, frameIndex, min, max, atMax, size });
    this._series.set(key, { values, frames });
    return values.size === 2;
  }

  /**
   * {low, high, seen: how many of the series' frames were decoded, marked: [{sop, frameIndex, pixels}] of those with the rarer
   * of the two values}, or null for a series that has more than two, or of which only one is known so far.
   */
  of(study, series) {
    const known = this._series.get(`${study}|${series}`);
    if (!known || known.values.size !== 2) return null;
    const [low, high] = lowHigh(known.values);
    const all = [...known.frames.values()].map((f) => ({ ...f, atHigh: f.max === high ? f.atMax : 0 }));
    const sum = (name) => all.reduce((n, f) => n + f[name], 0);
    const isHigh = sum("atHigh") * 2 <= sum("size");
    const marked = all.map(({ sop, frameIndex, atHigh, size }) => ({ sop, frameIndex, pixels: isHigh ? atHigh : size - atHigh })).filter((f) => f.pixels > 0);
    return { low, high, seen: all.length, marked };
  }
}
