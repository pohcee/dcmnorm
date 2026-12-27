// The decode worker's ops of a segmentation (SEG or label map): what the file says of itself, and its frames.
//
//   segmentation        {file}                      -> dcmnorm-wasm's SegmentationDescription (from the header alone)
//   structureSet        {file}                      -> what dcmnorm-wasm's readStructureSet gives: {description, points, offsets}
//   annotations         {file}                      -> the same of readAnnotations: {description, points, offsets}
//   surfaces            {file}                      -> the same of readSurfaceSegmentation: {description, points, triangles}
//   segmentationFrames  {file, frames: [index...]}  -> {frames: [{index, crop: {x, y, w, h, data} | null}]}
//                       crop: the smallest rectangle that holds every pixel that isn't 0, one value a pixel (Uint8Array, or
//                       Uint16Array of a label map of 16 bits); null: the frame has none. Masks are mostly empty, so most of a frame
//                       isn't sent.
//
// A file's header is read once and kept (the oldest given up past OPEN_MAX): the frames of one come in many jobs.

const OPEN_MAX = 8;

/** The part of a frame that isn't 0. `values`: rows * columns, one a pixel. */
export function cropOf(values, columns, rows) {
  let top = -1;
  let bottom = -1;
  let left = columns;
  let right = -1;
  for (let y = 0; y < rows; y++) {
    const from = y * columns;
    let first = 0;
    while (first < columns && values[from + first] === 0) first += 1;
    if (first === columns) continue;
    let last = columns - 1;
    while (values[from + last] === 0) last -= 1;
    if (top < 0) top = y;
    bottom = y;
    if (first < left) left = first;
    if (last > right) right = last;
  }
  if (top < 0) return null;
  const w = right - left + 1;
  const h = bottom - top + 1;
  const data = new values.constructor(w * h);
  for (let y = 0; y < h; y++) data.set(values.subarray((top + y) * columns + left, (top + y) * columns + right + 1), y * w);
  return { x: left, y: top, w, h, data };
}

/** The files whose headers are read, each with its wasm handle: of(file) -> {entry: {handle, description}, source}. read(source) -> handle. */
export function openFiles({ syncSource, read }) {
  const open = new Map(); // file id -> {size, handle, description}, oldest first
  const free = (entry) => {
    try {
      entry.handle.free();
    } catch {
      // already freed
    }
  };
  return {
    of(file) {
      const source = syncSource(file.readable);
      let entry = open.get(file.id);
      if (entry) open.delete(file.id);
      if (entry && entry.size !== source.size) {
        free(entry);
        entry = null;
      }
      if (!entry) {
        const handle = read(source);
        entry = { size: source.size, handle, description: handle.describe() };
      }
      open.set(file.id, entry);
      while (open.size > OPEN_MAX) {
        const [oldest, old] = open.entries().next().value;
        open.delete(oldest);
        free(old);
      }
      return { entry, source };
    },
    dispose() {
      for (const entry of open.values()) free(entry);
      open.clear();
    },
  };
}

/** env: {wasm, syncSource} of createDecodeHandler. */
export function createSegmentationOps({ wasm, syncSource }) {
  const open = openFiles({ syncSource, read: (source) => wasm.readSegmentation(source) });
  const nothing = new Uint8Array(0);
  return {
    ops: {
      segmentation(msg) {
        return { result: open.of(msg.file).entry.description };
      },
      structureSet(msg) {
        const { description, points, offsets } = wasm.readStructureSet(syncSource(msg.file.readable));
        return { result: { description, points, offsets }, transfer: [points.buffer, offsets.buffer] };
      },
      annotations(msg) {
        const { description, points, offsets } = wasm.readAnnotations(syncSource(msg.file.readable));
        return { result: { description, points, offsets }, transfer: [points.buffer, offsets.buffer] };
      },
      surfaces(msg) {
        const { description, points, triangles } = wasm.readSurfaceSegmentation(syncSource(msg.file.readable));
        return { result: { description, points, triangles }, transfer: [points.buffer, triangles.buffer] };
      },
      segmentationFrames(msg) {
        const { entry, source } = open.of(msg.file);
        const { handle, description: { columns, rows, bytesPerPixel } } = entry;
        const wide = bytesPerPixel === 2;
        const transfer = [];
        const frames = msg.frames.map((index) => {
          const range = handle.frameRange(index);
          const bytes = handle.decodeFrame(index, range ? source.read(range[0], range[1]) : nothing);
          let values = bytes;
          if (wide) values = bytes.byteOffset % 2 ? new Uint16Array(bytes.slice().buffer) : new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
          const crop = cropOf(values, columns, rows);
          if (crop) transfer.push(crop.data.buffer);
          return { index, crop };
        });
        return { result: { frames }, transfer };
      },
    },
    dispose: () => open.dispose(),
  };
}
