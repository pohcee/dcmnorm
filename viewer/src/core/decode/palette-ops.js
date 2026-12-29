// The decode worker's op of a presentation state's Palette Color Lookup Table (PS3.3 C.7.9): its numbers are bulk data, which a header
// has no more than a place of.
//
//   palette  {file}  -> {rgba: Uint8Array of 256 x 4, opaque}: the whole table spread over the window, as a colour map's
//                       (colormaps.js cmBuildLookupTable); null for an object that has none

const MOST_BYTES = 64 * 1024 * 1024; // more than any presentation state is; an image named by mistake isn't read whole

const bytesOf = (element) => {
  if (!element) return new Uint8Array(0);
  if (element.InlineBinary) return Uint8Array.from(atob(element.InlineBinary), (c) => c.charCodeAt(0));
  // A few words may be written as numbers.
  const words = Uint16Array.from((element.Value || []).map(Number));
  return new Uint8Array(words.buffer);
};

/** The table of `dataset` (standard DICOM JSON, hex keys, bulk data inline), or null. */
export function paletteOf(dataset, size = 256) {
  const channels = [];
  for (const c of [1, 2, 3]) {
    const [count] = ((dataset[`0028110${c}`] || {}).Value || []).map(Number);
    const entries = count === 0 ? 65536 : count & 0xffff;
    const bytes = bytesOf(dataset[`0028120${c}`]);
    if (!(entries > 0) || bytes.length < entries) return null;
    // 8 bits an entry, packed; or a word each, little-endian. Words that are all below 256 are 8-bit colours, whatever is said.
    const isWide = bytes.length >= entries * 2;
    const at = (i) => (isWide ? bytes[i * 2] | (bytes[i * 2 + 1] << 8) : bytes[i]);
    channels.push({ entries, at, isWide });
  }
  const isHigh = channels.some(({ entries, at, isWide }) => {
    for (let i = 0; isWide && i < entries; i += 1) if (at(i) > 255) return true;
    return false;
  });
  const rgba = new Uint8Array(size * 4);
  for (let i = 0; i < size; i += 1) {
    channels.forEach(({ entries, at }, c) => {
      const value = at(Math.min(entries - 1, Math.floor(((i + 0.5) / size) * entries)));
      rgba[i * 4 + c] = isHigh ? value >> 8 : value;
    });
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

/** env: {wasm, syncSource} of createDecodeHandler. */
export function createPaletteOps({ wasm, syncSource }) {
  return {
    ops: {
      palette({ file }) {
        const source = syncSource(file.readable);
        if (source.size > MOST_BYTES) return { result: { rgba: null } };
        const dataset = JSON.parse(wasm.readJson(source.read(0, source.size), { format: "standard", keyStyle: "hex", bulkData: "inline" }));
        const rgba = paletteOf(dataset);
        return { result: { rgba }, transfer: rgba ? [rgba.buffer] : [] };
      },
    },
  };
}
