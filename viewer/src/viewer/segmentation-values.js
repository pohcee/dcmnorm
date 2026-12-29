/**
 * The values of the images that a segmentation lies on, for the tools that go by them (a brush within a range, growing a region): in the unit
 * that the readout has them in (suv.js pixelUnit), from the stored pixels and not from the picture.
 *
 *   new DV.SegmentValues({ask})          ask(action, payload): of a study source
 *   valuesOf(grid, {entry, image, volume}) -> {unit, digits, factor (from the images' rescaled values to the unit), isReady(planes), load(planes) -> Promise, read(plane, crop) -> Float32Array}
 *       or {why}: text, why there are none
 *     image    {sop, frame}: one of them, whose metadata says what the values are
 *     volume   {renderer, meta} of an MPR pane, whose voxels are read then: all of them are there already. Not of one that was made of the images
 *              by interpolation (tilted or uneven slices, a very large stack): the values at its edges are between those of the images
 *     without it, or then: an image's own pixels, which are asked for one image at a time
 *     isReady(planes), load(planes): null for all of them
 *   within(crop, values, [from, to])     the crop without the pixels whose value isn't in the range; null: none is left
 */
(function (DV) {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const MAX_BYTES = 384 * 1024 * 1024;

  const every = (grid, planes) => planes || grid.planes.map((_, plane) => plane);

  const voxelAt = (meta, geometry, x, y) => DV.pxpVoxelFromPatientPoint(meta, DVSegmentationModel.patientPoint(geometry, x + 0.5, y + 0.5)); // eslint-disable-line no-undef

  // Whether the voxels of a volume are the images' pixels: the corners of the grid's planes lie in the middle of some.
  function hasPixelsOf(meta, { planes }) {
    const isWhole = (v) => Math.abs(v - Math.round(v)) < 0.02;
    return planes.every(({ geometry, rows, columns }) => geometry && [[0, 0], [columns - 1, rows - 1]].every(([x, y]) => {
      const at = voxelAt(meta, geometry, x, y);
      return isWhole(at.x) && isWhole(at.y) && isWhole(at.z);
    }));
  }

  class SegmentValues {
    constructor({ ask, limit = MAX_BYTES }) {
      Object.assign(this, { ask, limit });
      this.held = new Map(); // key -> {samples, slope, intercept, width, height}, the one used last at the end
      this.coming = new Map(); // key -> promise
      this.bytes = 0;
      this.volumes = new WeakMap(); // texture -> a number for the keys
      this.lastVolume = 0;
    }

    _hold(key, one) {
      this.held.set(key, one);
      this.bytes += one.samples.byteLength;
      for (const [oldest, { samples }] of this.held) {
        if (this.bytes <= this.limit || oldest === key) break;
        this.held.delete(oldest);
        this.bytes -= samples.byteLength;
      }
      return one;
    }

    _get(key) {
      const one = this.held.get(key);
      if (one) {
        this.held.delete(key);
        this.held.set(key, one);
      }
      return one || null;
    }

    valuesOf(grid, { entry, image, volume = null }) {
      const metadata = DV.findInstanceMetadataInStudy(entry.metadata, null, image.sop) || {};
      if (Number(metadata.SamplesPerPixel) > 1 || /^PALETTE/.test(metadata.PhotometricInterpretation || "")) return { why: t("A color image has no values to go by") };
      const { factor, unit, digits = 0 } = DV.pixelUnit(metadata, metadata.Modality);
      const bytes = grid.planes.reduce((n, { rows, columns }) => n + rows * columns, 0) * (Number(metadata.BitsAllocated) > 16 ? 4 : 2);
      const of = volume && (hasPixelsOf(volume.meta, grid) || bytes > this.limit) ? this._ofVolume(grid, volume) : this._ofImages(grid, entry);
      return { unit, digits, factor, isReady: of.isReady, load: of.load, read: (plane, crop) => of.read(plane, crop, factor) };
    }

    // ---- an image's own pixels ----

    _ofImages(grid, entry) {
      const sourceOf = (plane) => grid.planes[plane].sources[0] || null;
      const keyOf = ({ sop, frame }) => `${sop}/${frame}`;
      return {
        isReady: (planes) => every(grid, planes).every((plane) => !sourceOf(plane) || this.held.has(keyOf(sourceOf(plane)))),
        load: async (planes) => {
          const left = every(grid, planes).map(sourceOf).filter(Boolean);
          const next = async () => {
            for (let source = left.shift(); source; source = left.shift()) await this._load(entry, source, keyOf(source));
          };
          await Promise.all([next(), next(), next(), next()]);
        },
        read: (plane, crop, factor) => {
          const one = sourceOf(plane) && this._get(keyOf(sourceOf(plane)));
          const out = new Float32Array(crop.w * crop.h).fill(NaN);
          if (!one) return out;
          const { rows, columns } = grid.planes[plane];
          const { samples, slope, intercept, width, height } = one;
          for (let y = 0; y < crop.h; y++) {
            const from = Math.floor(((crop.y + y + 0.5) * height) / rows) * width;
            for (let x = 0; x < crop.w; x++) out[y * crop.w + x] = (samples[from + Math.floor(((crop.x + x + 0.5) * width) / columns)] * slope + intercept) * factor;
          }
          return out;
        },
      };
    }

    _load(entry, { sop, frame }, key) {
      if (this.held.has(key)) return this._get(key);
      if (!this.coming.has(key)) {
        const metadata = DV.findInstanceMetadataInStudy(entry.metadata, null, sop) || {};
        const work = this.ask("studies.imageTexture", {
          studyInstanceUID: entry.studyInstanceUID, seriesInstanceUID: metadata.SeriesInstanceUID, sopInstanceUID: sop, frameIndex: frame, priority: "interactive",
        }).then(async ({ texture, dataBytes }) => {
          const bytes = texture.compression === "gzip" ? await DV.gpuGunzipBytes(dataBytes) : dataBytes;
          const { samples, effectiveIntercept } = DV.gpuGraySamplesFromBytes(texture, bytes);
          return this._hold(key, { samples, slope: texture.rescaleSlope, intercept: effectiveIntercept, width: texture.width, height: texture.height });
        }).finally(() => this.coming.delete(key));
        this.coming.set(key, work);
      }
      return this.coming.get(key);
    }

    /** One image's own samples, {samples, slope, intercept, width, height}: a promise, or what is held under the caller's `key`. */
    imageOf(entry, { sop, frame }, key) {
      return this._load(entry, { sop, frame }, key);
    }

    // ---- the volume of an MPR pane ----

    _ofVolume(grid, { renderer, meta }) {
      const texture = renderer.volumeTexture;
      if (!this.volumes.has(texture)) this.volumes.set(texture, (this.lastVolume += 1));
      const id = this.volumes.get(texture);
      const isWhole = () => !("filled" in meta); // it is there while the volume still comes in
      const layer = (z) => {
        const key = `volume ${id}/${z}`;
        const there = this._get(key);
        if (there) return there.samples;
        const samples = renderer.readVolumeFloats(z, 0, 0, meta.width, meta.height);
        return samples && this._hold(key, { samples }).samples;
      };
      return {
        isReady: isWhole,
        load: async () => {
          while (!isWhole() && renderer.volumeTexture === texture) await new Promise((resolve) => setTimeout(resolve, 100));
        },
        read: (plane, crop, factor) => {
          const out = new Float32Array(crop.w * crop.h).fill(NaN);
          const { geometry } = grid.planes[plane];
          if (!geometry) return out;
          // Voxels go evenly along the pixels: three of them say where all are.
          const at = (x, y) => voxelAt(meta, geometry, x, y);
          const [o, right, down] = [at(0, 0), at(1, 0), at(0, 1)];
          const step = (k) => [right[k] - o[k], down[k] - o[k]];
          const [xs, ys, zs] = [step("x"), step("y"), step("z")];
          const inside = (v, size) => (v >= -DV.GPU_VOLUME_EDGE && v <= size - 1 + DV.GPU_VOLUME_EDGE ? Math.max(0, Math.min(size - 1, Math.round(v))) : -1);
          for (let y = 0; y < crop.h; y++) {
            for (let x = 0; x < crop.w; x++) {
              const [px, py] = [crop.x + x, crop.y + y];
              const vx = inside(o.x + px * xs[0] + py * xs[1], meta.width);
              const vy = inside(o.y + px * ys[0] + py * ys[1], meta.height);
              const vz = inside(o.z + px * zs[0] + py * zs[1], meta.depth);
              if (vx < 0 || vy < 0 || vz < 0) continue;
              const samples = layer(vz);
              if (samples) out[y * crop.w + x] = (samples[vy * meta.width + vx] * meta.rescaleSlope + meta.effectiveIntercept) * factor;
            }
          }
          return out;
        },
      };
    }
  }

  function within(crop, values, [from, to]) {
    let any = false;
    const data = crop.data.map((v, i) => {
      const isIn = v > 0 && values[i] >= from && values[i] <= to;
      any = any || isIn;
      return isIn ? v : 0;
    });
    return any ? { ...crop, data } : null;
  }

  /** The value in the middle of those around a pixel, 3 by 3: one noisy pixel doesn't count. NaN where nothing is. */
  function valueAround(values, plane, x, y, { rows, columns }) {
    const [x0, y0] = [Math.max(0, x - 1), Math.max(0, y - 1)];
    const crop = { x: x0, y: y0, w: Math.min(columns, x + 2) - x0, h: Math.min(rows, y + 2) - y0 };
    const sorted = [...values.read(plane, crop)].filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
    return sorted.length ? sorted[sorted.length >> 1] : NaN;
  }

  Object.assign(DV, { SegmentValues, segmentValuesWithin: within, segmentValueAround: valueAround });
  if (typeof module !== "undefined" && module.exports) module.exports = { SegmentValues, within, valueAround };
})((globalThis.DV = globalThis.DV || {}));
