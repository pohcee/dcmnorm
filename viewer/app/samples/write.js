// What the samples' images are written with.

/** The samples' studies are under this UID. */
export const ROOT = "1.2.826.0.1.3680043.10.1512.78";

export const element = (tag, vr, value) => ({ tag, vr, value });

/** An image, from its elements. -> {name, bytes} */
export function file(wasm, name, dataset) {
  dataset.sort((a, b) => a.tag - b.tag);
  return { name, bytes: wasm.datasetWrite({ transferSyntaxUid: "1.2.840.10008.1.2.1", pixelDataElementOffset: null, fileMeta: [], dataset }, {}) };
}

/** Random numbers from 0 to 1, the same in each run. */
export function dice(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
