# dcmnorm-wasm

WebAssembly bindings for `dcmnorm`, built with [wasm-bindgen](https://rustwasm.github.io/wasm-bindgen/) for browsers, bundlers (Vite/Webpack/esbuild), and Node.js. Runs 100% in-memory on `Uint8Array` buffers using pure-Rust DICOM transfer syntax codecs and ICC color management (`moxcms`) — with **no** bulky native libraries (no Kakadu, OpenJPEG C, or LittleCMS C).

- **Live interactive demo:** [https://pohcee.github.io/dcmnorm/](https://pohcee.github.io/dcmnorm/)
- **Built on it:** the [dcmnorm Viewer](https://pohcee.github.io/dcmnorm/viewer/) for whole studies ([docs](../../docs/viewer.md)), and its [labeling demo](https://pohcee.github.io/dcmnorm/labeling/)
- **npm package:** `npm install dcmnorm-wasm`

## Supported Transfer Syntax Codecs

The WASM build enables every pure-Rust codec in `dcmnorm`:

| Codec / Transfer Syntax | Decode | Encode | Backend |
| --- | :---: | :---: | --- |
| Native Uncompressed (Implicit/Explicit VR LE & BE) | Yes | Yes | `dcmnorm-encoding` |
| Deflated Explicit VR Little Endian (`1.2.840.10008.1.2.1.99`) | Yes | Yes | `flate2` (`miniz_oxide`) |
| Encapsulated Uncompressed (`1.2.840.10008.1.2.1.98`) | Yes | Yes | `dcmnorm-transcode` |
| JPEG Baseline (`1.2.840.10008.1.2.4.50`) | Yes | Yes | `dcmnorm-jpeg` / `jpeg-encoder` |
| JPEG Extended & JPEG Lossless / SV1 (`1.2.840.10008.1.2.4.51`, `.57`, `.70`) | Yes | No | `dcmnorm-jpeg` |
| JPEG-LS Lossless & Near-Lossless (`1.2.840.10008.1.2.4.80`, `.81`) | Yes | Yes | pure-Rust `dcmnorm-jpegls` |
| RLE Lossless (`1.2.840.10008.1.2.5`) | Yes | Yes | `dcmnorm-transcode` |
| JPEG 2000 & HTJ2K (`1.2.840.10008.1.2.4.90`, `.91`, `.92`, `.93`, `.201`, `.202`, `.203`) | Yes | Yes (`.90`, `.91`, `.201`, `.203`) | pure-Rust `j2k` (`dcmnorm-jpeg2000`) |
| JPEG-XL (`1.2.840.10008.1.2.4.110` encode/decode; `.111`, `.112` decode) | Yes | Lossless | `jxl-oxide` / `zune-jpegxl` |
| ICC Color Profiles (`(0028,2000)`) | Yes | — | pure-Rust `moxcms` |
| MPEG-2 video (`1.2.840.10008.1.2.4.100`, `.101`) | Yes | Yes | `dcmnorm-video` (pure Rust, built in) |
| MPEG-4 AVC/H.264 video (`1.2.840.10008.1.2.4.102`-`.106`) | Yes | `.102` and `.104` | `dcmnorm-video` (pure Rust, built in) |
| HEVC/H.265 video (`1.2.840.10008.1.2.4.107`, `.108`) | Yes | No | `dcmnorm-video` (pure Rust, built in) |

One frame of a video is decoded from the keyframe in front of it. A video with a single keyframe, at
its start, therefore gets slower to render towards its end: the last frame takes as long as decoding
all of them.

Call `listTransferSyntaxes()` at runtime to inspect the exact capability matrix of the loaded module.

## Quick Start

### Install from npm (Bundlers / TypeScript / Node.js)

```bash
npm install dcmnorm-wasm
```

```ts
import init, {
  checkDicom,
  readTags,
  readJson,
  editTags,
  transcode,
  renderFrame,
} from "dcmnorm-wasm";

await init();

if (!checkDicom(bytes)) throw new Error("Not a valid DICOM file");

const tags = JSON.parse(readTags(bytes, ["StudyInstanceUID", "PatientName"]));
const anonymized = editTags(bytes, {
  set: { PatientName: "ANONYMIZED", PatientID: "0000" },
  removePrivateTags: true,
});
const jpegls = transcode(anonymized, "1.2.840.10008.1.2.4.80");
const png = renderFrame(jpegls, { format: "png", scaleMaxSize: 512 });
```

### Browser (zero-build ES module)

```html
<script type="module">
  import init, { checkDicom, readJson, renderFrame } from "./pkg/dcmnorm_wasm.js";

  await init();

  const bytes = new Uint8Array(await (await fetch("./sample.dcm")).arrayBuffer());
  if (!checkDicom(bytes)) throw new Error("Not a valid DICOM file");

  const metadata = JSON.parse(readJson(bytes));
  const frame = renderFrame(bytes, { format: "png", scaleMaxSize: 512 });

  const blob = new Blob([frame.data], { type: frame.mimeType });
  document.querySelector("img").src = URL.createObjectURL(blob);
</script>
```

### Node.js (ESM)

```js
import fs from "node:fs";
import init, { readJson, renderFrame } from "dcmnorm-wasm";

const wasmBytes = fs.readFileSync(
  new URL("./node_modules/dcmnorm-wasm/pkg/dcmnorm_wasm_bg.wasm", import.meta.url),
);
await init({ module_or_path: wasmBytes });

const dcm = new Uint8Array(fs.readFileSync("sample.dcm"));
console.log(JSON.parse(readJson(dcm)).Modality);
const frame = renderFrame(dcm, { format: "jpeg", jpegQuality: 90 });
fs.writeFileSync("out.jpg", frame.data);
```

## API Reference

All functions operate synchronously on in-memory `Uint8Array` buffers after `await init()` completes. Full TypeScript definitions are emitted in `pkg/dcmnorm_wasm.d.ts`:

- `checkDicom(bytes: Uint8Array): boolean`
- `readTags(bytes: Uint8Array, tags: string[]): string`
- `readJson(bytes: Uint8Array, options?: ReadJsonOptions): string`
- `writeJson(json: string, options?: WriteJsonOptions): Uint8Array`
- `editTags(bytes: Uint8Array, options?: EditTagsOptions): Uint8Array` — a `set` value is read by
  the VR of its attribute (`"512"` for `Rows`, several separated by backslashes); one that does not
  fit, or a nested path (`"Seq[0].Attribute"`) to an item that does not exist, is an error and nothing is
  returned. A path without an index (`"Seq.Attribute"`) sets every item; when there is none, nothing is
  set for it and nothing reports that (the CLI warns).
  `remove` takes the same paths. An empty value empties the attribute, a sequence too.
- `transcode(bytes: Uint8Array, transferSyntaxUid: string): Uint8Array` —
  JPEG 2000 frames that lack image data are converted, and the new file says so in `LossyImageCompression` and
  `DerivationDescription`; `frameWarnings` of the source tells
  beforehand which they are;
  converting a video corrects NumberOfFrames to the frames that are there, without a warning;
  ask `videoFrameCountNote` about the file first if you need to know about missing frames.
- `frameWarnings(bytes: Uint8Array): FrameWarning[]` — the frames whose stored bytes have something wrong with them, as
  `{ frameIndex, warning }`, `warning` as that of `FrameDecoder` (below). A JPEG 2000 frame that isn't listed has
  everything. Of JPEG and JPEG-LS frames only the bit depth is checked, and others aren't. A frame is decoded only if
  its codestream is deeper than BitsStored.
- `readOverlays(bytes: Uint8Array, frames?: Uint32Array): OverlayPlane[]` — the overlay planes of an image (groups
  6000 to 601E) with their pixels on `frames` (from 0, default the first), to be drawn over the picture instead of
  into it (`renderFrame` with `showOverlays: false`). The bytes before Pixel Data are enough, except for a plane
  that is `isEmbedded` in it.
- `videoFrameCountNote(bytes: Uint8Array): string | undefined` — what to know before relying on the
  frames of a video: that NumberOfFrames is not the number the video stream holds (the one that
  counts when converting or rendering), that per-frame attributes are for another number, that only
  one view of a stereo video is read or each frame holds both, or that the video is incomplete.
  `undefined` if there is nothing to say, the data is no video, or its stream can't be read; bytes
  that can't be read as DICOM throw. Also a method of `DicomInstance` (below).
- `videoConversionNote(bytes: Uint8Array, transferSyntaxUid: string): string | undefined` — what converting to that transfer syntax changes
  for good: H.264 (`.102`, `.104`) makes colour of grey video, with the file's window fixed in or, if
  it shows next to nothing, ignored, and an odd Rows or Columns grows by one. Also says if the SOP
  Class allows grey only, so that strict readers may refuse the result. `undefined` if there is nothing
  of the kind to say; bytes that can't be read as DICOM throw. Also a method of
  `DicomInstance`, with the transfer syntax alone.
- `renderFrame(bytes: Uint8Array, options?: RenderFrameOptions): RenderedFrame` — `options.region: {x, y, width, height}` renders only that rectangle of the frame (source pixels), applied before `outputWidth`/`outputHeight`/`scaleMaxSize`, bounding boxes and padding (so `{ region, scaleMaxSize: 512 }` scales the ROI to fit 512px). A region partly outside the image is clamped to it; an empty or fully outside one throws.
- `describeWsi(files: Uint8Array[]): WsiLevel[]` — the pyramid formed by one or more VL Whole Slide Microscopy instances of the same series (one buffer per level), base level first: total pixel matrix and tile size, `TILED_FULL`/`TILED_SPARSE`, focal planes, optical paths, downsample, ...
- `describeWsiLayout(headers: Uint8Array[], seriesInstanceUid?: string): WsiSlideLayout` — what a viewer draws a slide from: its levels with their tile layouts, its LABEL/OVERVIEW images, the instances left out and its optical paths. A header is a whole file or its bytes before Pixel Data. The levels have to be of one series; `seriesInstanceUid` says which, where a correction of it isn't in the files yet.
- `renderWsi(files: Uint8Array[], options?: RenderWsiOptions): RenderedWsi` — stitches the slide's tiles into one JPEG/PNG/raw image. `region` is in base level pixels (default: the whole slide); the level is chosen as the coarsest one that still has the requested `outputWidth`/`outputHeight`/`scaleMaxSize` resolution (or forced with `level`), and only tiles intersecting the region are decoded. Missing `TILED_SPARSE` tiles are filled with `backgroundColor` (default white); `focalPlane`/`opticalPath` select the plane; outputs over `maxOutputPixels` (default 100 megapixels) throw. The result adds `level`, `region`, `levelRegion` and `tilesDecoded` to the usual `RenderedFrame` fields.

  ```js
  const levels = [l0Bytes, l1Bytes, l2Bytes];
  const roi = renderWsi(levels, { format: "png", region: { x: 600, y: 450, width: 400, height: 300 }, scaleMaxSize: 200 });
  console.log(roi.level.index, roi.width, roi.height);
  ```
- Vendor slide files (Aperio SVS, tiled pyramidal TIFF, OME-TIFF, Philips TIFF, Leica SCN,
  Ventana BIF, Hamamatsu NDPI), read through a synchronous `readAt(offset, length) => Uint8Array` callback so a
  multi-gigabyte `File` is never loaded whole (in a worker, `FileReaderSync`):
  - `isSlideFile(head: Uint8Array, name: string): string | null` — the format (`"aperio-svs"`,
    `"tiff"`, `"ome-tiff"`, `"philips-tiff"`, `"leica-scn"`, `"ventana-bif"`,
    `"hamamatsu-ndpi"`) from the first bytes (64 KiB is plenty) and the name, or `null`.
  - `slideOpen(readAt, size: number, name: string): SlideHandle` — reads the file's directories.
    `handle.format`; `handle.layout(): SlideLayout` (the `describeWsiLayout` shape plus `vendor`:
    scanner, µm per pixel, objective power, vendor properties); `handle.readTile(levelIndex,
    column, row, opticalPath?): { data, transferSyntax }` — the tile as one DICOM frame of that
    transfer syntax (JPEG with its tables merged, a JPEG 2000 codestream, or native pixels), so it
    decodes like a DICOM WSI frame; `handle.hasTile(...)` (false for a tile a sparse level leaves
    out); `handle.readExtra(index): { data, transferSyntax, columns, rows, samplesPerPixel,
    photometricInterpretation, bitsAllocated }` for the label / overview / thumbnail;
    `handle.free()`.
  - `convertSlide(readAt, size, name, attrsJson: string | null, sink, options?: { rawEncoding?,
    includeExtras? }): ConvertedSlideInstance[]` — converts the slide to DICOM VL Whole Slide
    Microscopy instances (as the CLI's `dcmnorm wsi convert`), streaming each into `sink`:
    `begin({ sopInstanceUid, kind, levelIndex?, extraIndex?, transferSyntaxUid, numberOfFrames })`,
    `write(chunk: Uint8Array)` (many times), `end()`. Memory use is about one tile.

  ```js
  const readAt = (offset, length) => new Uint8Array(new FileReaderSync().readAsArrayBuffer(file.slice(offset, offset + length)));
  const slide = slideOpen(readAt, file.size, file.name);
  const { levels } = slide.layout();
  const { data, transferSyntax } = slide.readTile(levels.length - 1, 0, 0);
  ```
- `editWsi(files: Uint8Array[], options?: EditWsiOptions): EditedWsi[]` — the DICOM files of
  one slide with the changes you ask for, as the CLI's `dcmnorm wsi edit`
  ([docs/cli.md](../../docs/cli.md#edit-a-slide-with-wsi-edit)): `redact` (`[{ x, y, width, height }]`
  in **base level** pixels, painted on every magnification level), `redactColor`, `drop`
  (`["LABEL", "OVERVIEW", "THUMBNAIL"]`), `set`, `remove` and `removePrivateTags`. Pass all the levels
  when you redact. One entry per input, with the new file in `bytes` (`null` where it was dropped).
- `new DicomInstance(bytes: Uint8Array)` — parses once for fast repeated multi-frame rendering:
  - `metadata(): InstanceMetadata` (detects Cine FPS / `FrameTimeVector`, WSI tile layout, and volumetric MPR eligibility)
  - `renderFrameRgba(options?: RenderFrameOptions): RenderedRgba` (8-bit RGBA pixels directly for `<canvas>` Cine playback and WSI tiling)
  - `renderFrame(options?: RenderFrameOptions): RenderedFrame`
  - `videoFrameCountNote(): string | undefined` (as the function above)
  - `videoConversionNote(transferSyntaxUid: string): string | undefined` (as the function above)
  - `renderMovie(options?: RenderMovieOptions): RenderedMovie` — every frame as an H.264 MP4,
    `{ mimeType: 'video/mp4', data: Uint8Array }`, as the Node binding's and byte for byte the same.
    Options: `fps` (default 24), `region`, `outputWidth`, `outputHeight`, `windowCenter`,
    `windowWidth`, `boundingBoxes`, `boundingBoxColor`. It blocks until the movie is done, so call it in a worker.
  - `renderWsi(options?: RenderWsiOptions): RenderedWsi` (stitch this one WSI instance, as `renderWsi` above)
  - `buildVolume(): MprVolume`
- `buildVolumeFromFiles(files: Uint8Array[]): MprVolume` — builds a 3D MPR volume from a volumetric multi-frame file or a multi-file slice series:
  - `info(): VolumeInfo`
  - `planeInfo(view: 'axial' | 'sagittal' | 'coronal', maxDim?: number): MprPlaneInfo`
  - `reformatPlaneRgba(view, options?: MprReformatOptions): RenderedRgba`
  - `reformatPlane(view, options?: MprReformatOptions): RenderedFrame`
  - `MprReformatOptions.region: {x, y, width, height}` reformats only that sub-rectangle of the plane's output grid
  - `renderVolumeRgba(options?: VolumeRenderOptions): RenderedRgba` — 3D volume rendering (CPU ray
    casting, single-threaded in WebAssembly) of the whole volume as RGBA for a `<canvas>`: `mode`
    (`'composite'` default, `'mip'`, `'minip'`, `'average'`), `view` (`'anterior'` default,
    `'posterior'`, `'left'`, `'right'`, `'superior'`, `'inferior'`), `rotationDeg`, `orbitDeg`,
    `preset` (`'ct-bone'`, `'ct-soft-tissue'`, `'ct-lung'`, `'ct-angio'`, `'mr-default'`),
    `transferFunction` (`'VALUE:R,G,B,A;...'`), `shading`, `cropVoxels`/`cropMm`, window, framing
    and `maxDim` (default 512) - the same options as the CLI's `--vr` and every other binding
    (see [docs/cli.md](../../docs/cli.md#render-a-3d-volume-rendering---vr)). Composite is
    straight-alpha, transparent where rays miss; projections are opaque gray.
  - `renderVolume(options?: VolumeRenderOptions): RenderedFrame` — the same, encoded
    (`format: 'jpeg' | 'png' | 'raw'`; composite over `background`).
- `new MovieWriter(width, height, fps, format?: 'mp4' | 'mov')` — an H.264 movie of frames that the
  page draws itself. Call `addRgba(data: Uint8ClampedArray)` (what `ctx.getImageData(...).data` is) or
  `addRgb(data: Uint8Array)` once for each frame, then `finish(): RenderedMovie`; `free()` gives up a
  movie before that. Each frame is encoded in its call, and only the encoded video is kept. An odd
  width or height gets one more column or row, because H.264 wants even ones.

  ```js
  const movie = new MovieWriter(canvas.width, canvas.height, 30);
  for (let n = 0; n < 90; n += 1) {
    draw(n);
    movie.addRgba(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
  }
  const { mimeType, data } = movie.finish();
  const url = URL.createObjectURL(new Blob([data], { type: mimeType }));
  ```
- `listTransferSyntaxes(): TransferSyntaxSupport[]`
- `version(): string`
- The typed dataset API (as the Node binding's, with plain objects): `datasetRead`,
  `datasetWrite`, `datasetWriteHeader`, `datasetToJson`. See below.
- GPU texture export (as the Node binding's): `exportFrameTexture`, `exportFrameTextureRgb`,
  `exportFrameStackTexture`, `exportFrameStackTextureRgb`, `exportVolumeTexture`. See below.
- DICOMDIR (as the Node binding's): `buildDicomdir`, `assignFileIds`. See below.
- `estimateTranslation(fixed, moving, options?): TranslationEstimate` and
  `registerVolumes(fixed, moving, options?, onProgress?): RegistrationResult`: the Node binding's
  registration over samples the page already holds, with the same results. See
  [Registration](#registration).
- `writeSpatialRegistration(specJson: string, copyFrom?: Uint8Array, date?: string, time?: string): WrittenSpatialRegistration` —
  builds a Spatial Registration instance (PS3.3 A.39) from the Node binding's
  `writeSpatialRegistration` spec, dated `date` (`YYYYMMDD`) and `time` (`HHMMSS`) when given (the
  caller's convention: the browser viewer gives the study's TimezoneOffsetFromUTC, else local time),
  else now (UTC). The spec must carry `sopInstanceUid` and
  `seriesInstanceUid` (there is no UID generator here). Returns `{ dataset, sopInstanceUid,
  seriesInstanceUid }`, `dataset` being standard DICOM JSON (hex keys) for
  `writeJson(dataset, { format: "standard" })`; no private elements are added. A spec that would
  not make a conformant object throws. The signature differs from the design sketch
  `(spec, sourceJson)`: it takes the spec JSON and optional DICOM bytes of a fixed-study instance.
- Frames: `indexFrames(source, options?)` (where every frame's bytes are, from the header and
  bounded windowed reads), `new FrameDecoder(pixelFacts)` (`decodeInto(span, out)`: one frame's
  span to stored `uint16`/`int16` grey or `rgba8`; `warning` then says what was wrong with a frame that was
  decoded nevertheless: `"end_marker_missing"` for a JPEG 2000 frame that is whole but for its end marker,
  `"bit_depth_uncertain"` for one with samples deeper than BitsStored (given as the codestream has them),
  `"color_order_uncertain"` for RGB packed into one 24-bit component (red and blue may be swapped),
  `"completeness_unknown"` for one of which that can't be told,
  `"image_data_missing"` for one that lacks part of its image data, which has less detail than it should or blank
  parts, so say so wherever it is shown, also for a frame that is cut off after a whole tile-part;
  else `undefined`), `frameDecoderSupport(pixelFacts)` and
  `singleFrameObject(header, frameIndex, span, pixelFacts)`; for volumes of such frames
  `planVolume`, `packStoredLayers` and `finishVolume`, and `finishedVolumeSize(plan, targetMaxDim?)`:
  the `{width, height, depth}` of `finishVolume`'s texture before any frame is decoded. The Node,
  Python and Java bindings have the same index and decoder (see their READMEs, "Frames");
  `test/frames-parity.mjs` checks the Node binding returns the same index and decoded bytes, and
  `test/frames/expected.json` (kept by it) is what the Python and Java tests and the CLI's
  `--index-frames` are checked against. Errors carry a `code` (the
  table in `src/frames.rs`).
  For a file that is still arriving, `indexFrames(source, { availableBytes })` indexes its first
  `availableBytes` bytes and reads nothing past them; `source.size` is still the whole file's, so
  pass `{ size, read }`. Until all of Pixel Data is there the result has `complete: false`, the
  `spans` of the first frames found whole in the prefix, and `needBytes` (no smaller prefix gives
  more). In a prefix that ends inside the header `pixel` and `spans` are null. A cut at the prefix
  is never an error; damage inside it is the one the whole file gives.
  **Spans are provisional until `complete` is true.** A later call may change or withdraw them: compare
  its `spans` with the ones you have, and drop what you drew from a span that changed or went.
  `unsupported` is final, in a prefix too: it wins, `needBytes` is never set with it, and no more
  bytes give spans. A frame is listed only when nothing in the prefix speaks against it. An encapsulated
  one needs the next frame's start (its item header and first 8 bytes) as well; from the first
  fragment on that doesn't start a frame as the offset table says, or (without a table) doesn't start
  one at all, nothing is listed before the end. So a file with several fragments per frame needs an
  offset table to be shown while it arrives, and one whose codec has no start to check (Deflated
  Image Frame Compression, video) waits for its end.
  Following a growing file: hand the last result's `resume` back, `indexFrames(source, {
  availableBytes, resume: last.resume })`, so that the fragments it covers aren't read again. It is
  opaque, a `Uint32Array` that can be posted or stored. **It is valid only while the bytes that were
  there stay the same**: drop it when the download starts again or the object is replaced, or the
  spans can be wrong, also in a complete result. Only a sample of the fragments is checked; a misfit that
  is noticed (another header or size, junk) is ignored.
  A call reads the header, the Basic Offset Table and 16 bytes per encapsulated fragment (64 KiB
  blocks where fragments are up to 16 KiB); with `resume` only the new fragments' and up to 32 old
  ones'. The header and the table are read and parsed every time, so don't call for every chunk that
  arrives: call once `needBytes` is there, at most a few times a second or every few tens of
  megabytes. These reads are many and small: for a growing file let `read` use a sync access handle
  (`createSyncAccessHandle`), not a `Blob` (18,004 of them took 43 ms against 7.9 s in Chromium).
- Segmentations: `readSegmentation(source)` reads the header of a segmentation (SEG, or label map) and
  returns a `Segmentation`. `describe()` gives its segments with their codes and colours, the images it
  was made from, and the segment and place of every frame, in the form of
  [`dcmnorm --seg-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#describe-a-segmentation-with---seg-info).
  For a frame's pixels, read the bytes of `frameRange(frame)` (`[offset, length]`) and hand them to
  `decodeFrame(frame, bytes)`: 0 or 1 (binary), 0 to `maxFractionalValue` (fractional) or segment
  numbers (label map). `frameRange` is `null` for a file that is deflated as a whole, which is read at
  once: give `decodeFrame` an empty array. `free()` it when done. Errors carry a `code` (the table in
  `src/segmentation.rs`). `writeSegmentation(spec, sources, data)` writes one and returns the file as a
  `Uint8Array`: `spec` is a description ([its members](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#write-a-segmentation-with---seg-create),
  and what `describe()` gives) with a `sopInstanceUid` and `seriesInstanceUid`, `sources` the headers of
  the images that it is of as DICOM JSON (what `readJson` gives), and `data` the pixels of all frames one
  after the other, or a function that returns those of frame `i`.
- Parametric maps: `readParametricMap(source)` reads the header of a parametric map (ADC, Ktrans, T1...) and
  returns a `ParametricMap`. `describe()` gives its maps with their quantity and unit, and the place of every
  frame, in the form of [`dcmnorm --pm-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#describe-a-parametric-map-with---pm-info). `decodeFrame(map, frame, bytes)` gives a `Float32Array` of the values in
  the map's unit, NaN where there is none, of the bytes of `frameRange(frame)`; both are used as for a
  segmentation. `writeParametricMap(spec, sources, data)` writes one and returns the file: `spec` is
  [a description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#write-a-parametric-map-with---pm-create) with a `sopInstanceUid` and
  `seriesInstanceUid`, and `data` the values of all frames as a `Float32Array` or `Float64Array`, or a function
  that returns those of frame `i`. The errors' codes are `DV_PM_CLASS`, `DV_PM_IO`, `DV_PM_INVALID` and
  `DV_PM_FRAME`.
- Structure sets: `readStructureSet(source)` gives an RT Structure Set as `{ description, points, offsets }`: its
  regions and the type and image of every contour ([the description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#structure-sets)),
  x, y and z of all points as one `Float64Array`, and where each contour begins (`Uint32Array`, counted in
  points, one more than there are contours). `writeStructureSet(spec, sources, points, offsets)` writes one
  of the same and returns the file. The errors' codes are `DV_RTSTRUCT_CLASS`, `DV_RTSTRUCT_IO` and
  `DV_RTSTRUCT_INVALID`.
- Surface segmentations: `readSurfaceSegmentation(source)` gives `{ description, points, triangles }`: the segments and
  their surfaces ([the description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#surface-segmentations)),
  x, y and z of all points (`Float32Array`) and three points for each triangle (`Uint32Array`).
  `writeSurfaceSegmentation(spec, sources, points, triangles)` writes one, such as of what `maskToMesh` gives. The
  errors' codes are `DV_SURFACE_CLASS`, `DV_SURFACE_IO` and `DV_SURFACE_INVALID`.
- Slide annotations: `readAnnotations(source)` gives Microscopy Bulk Simple Annotations as `{ description,
  points, offsets }`: their groups ([the description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#slide-annotations)),
  the columns and rows of all points as one `Float32Array` (`Float64Array` when the file has 64 bits or
  millimetres), and where each shape begins. `writeAnnotations(spec, sources, points, offsets)` writes them,
  `sources` being the header of the slide's base level. The errors' codes are `DV_ANN_CLASS`, `DV_ANN_IO` and
  `DV_ANN_INVALID`.
- Masks as shapes, for a worker: a mask is a `Uint8Array` with a byte for each pixel, its size `[columns,
  rows, slices]`. `maskToContours(mask, columns, rows)` gives the outlines as `{ points, offsets, parents }`
  (flat typed arrays; holes name the line they are in), `contoursToMask(points, offsets, columns, rows)`
  fills them again by the even-odd rule, and `joinHoles` makes one line of an outline and its holes.
  `removeIslands`, `fillHoles`, `smoothMask` and `interpolateSlices` (the empty slices between two drawn ones)
  give a new mask. `maskToMesh(mask, size, { toPatient, smoothing })` gives the closed surface as
  `{ positions, triangles, volume, area }`. Points count from the outer corner of the first pixel, whose centre
  is (0.5, 0.5). Errors have the code `DV_SHAPES_ARGUMENT`.
- Video, for a page that decodes in pieces: `indexVideo(source)` reads a file once and returns
  its frames, rate, segments, what is lost around the stream and which frames are unreadable.
  `new VideoSegmentDecoder(bytes, segment.index, index, firstFrame, frameCount)` then gives the
  frames of one segment with `next()`, as RGBA or grey, each with its `damage` (a reason, or
  null). It needs only that segment's bytes (its `spans`), so any worker can decode any segment.
  Rarely an H.264 segment needs the ones before it as well, see below.
  Errors carry a `code` (the table in `src/video.rs`). See below.
- C-FIND matching (as the Node binding's): `findMatches(identifierJson: string, candidatesJson:
  string[], options?: { caseInsensitivePersonNames?: boolean; caseInsensitiveText?: boolean; combinedDateTime?: boolean;
  emptyValue?: boolean; multipleValue?: boolean; matchMissingValues?: boolean }):
  string[]` returns each candidate that matches a C-FIND Identifier (PS3.4 C.2.2.2), pruned to
  the keys it asked for. Both are standard DICOM JSON. Useful to filter a worklist or study list
  kept in the browser the way a DICOM archive would.

## Registration

```ts
// In a worker of its own: both calls are synchronous.
const plan = planVolume(headers); // planVolume(headers, [[file, frame], ...]): of those frames alone, as of one time point
const samples = new Int16Array(plan.width * plan.height * plan.depth);
// In the order of plan.slices, not of the files: plan.positions are in that order.
// stored(file, frame): that frame's decoded samples.
plan.slices.forEach(([file, frame], k) => samples.set(stored(file, frame), k * plan.width * plan.height));
const fixed = { ...plan, samples, rescaleSlope, rescaleIntercept, modality: "CT" };
const result = registerVolumes(fixed, moving, { levelsMm: [8, 4, 2] }, ({ level, levels }) => {
  postMessage({ level, levels });
  return Atomics.load(stop, 0) === 0; // false cancels
});
if (result.qualityLabel !== "poor") show(result.matrix); // moving -> fixed, row-major, LPS mm
```

A volume is `samples` (an `Int16Array` or `Uint16Array`, slice after slice), `width`, `height`,
`depth`, `rowSpacingMm`, `colSpacingMm`, `rowDir`, `colDir`, the slices' places (`positions`, or
`origin` and `sliceSpacingMm`), `rescaleSlope` and `rescaleIntercept` (one, or one per slice) and
`modality`. These are the names `planVolume` and the texture exports use, so their results can be
spread into it. A sheared stack (gantry tilt, from `positions`) is straightened as `buildVolume` does.

- The samples, `positions` and per-slice rescale values must be in the same order. It can be any
  order, but with a plan's `positions` it is the order of `plan.slices`: samples in the files' order
  would give a wrong volume and no error.
- `rowDir`, `colDir` and `normalDir` must be unit vectors, each at right angles to the other two:
  lengths within 0.002 of 1, and the dot product of any two within 0.002 of 0. Values rounded to
  three decimals pass, and are made exact before use. Anything further off is refused, as it would
  scale or shear the volume. (`buildVolume` accepts a larger skew, for display.)
- `normalDir` must point from the first slice to the last. Leave it out when the slices come in
  another order.

Options and results are the Node binding's (see its README, "Registration");
`test/registration-parity.mjs` checks that both give the same transform. Differences:

- `onProgress` takes the place of the cancel token. It is called before the first level, at each
  level and every 10 metric evaluations with `{ level, levels, spacingMm, evaluations, elapsedMs }`.
  A worker receives no messages while it runs, so to cancel let it return `false` from a flag in a
  `SharedArrayBuffer`, or terminate the worker.
- `timeLimitMs` (30 seconds unless given) counts from after the samples are copied. A slow machine
  can reach it: check `stopReason`.
- It runs on one thread. 512x512x300 against the same size took 2.5 seconds on a desktop.
- Between two calls of `onProgress` nothing can stop it but ending the worker. The longest stretch is
  the starting estimate after the first call: 1 second for that pair, and longer with more slices.
  `estimateTranslation` as a whole, and the copy before the first call (0.1 seconds), can't be
  stopped either, and `timeLimitMs` is only checked in between.

wasm has 4 GiB of memory. Both volumes are held as 32-bit floats (4 bytes a voxel; a sheared stack
also needs its straightened copy, which is larger than the stack) next to the working images. That
is added up before anything is copied, and a pair that might not fit is refused with
`DV_REGISTRATION_MEMORY`: about 1,600 slices of 512x512 each still fit, 800 when both are sheared.
`maxMemoryBytes` (256 MiB unless given) is a cap on a level's working images, which get coarser to
stay under it, up to 16 mm: a cap that would need more than that is refused with the same code. It is
not a reservation, so a large value is no reason for a refusal. What else the
instance holds isn't known to the check, so give registration a worker of its own, and end it when
done: wasm memory never shrinks (707 MiB for the pair above).

An error without a `code` (a `RuntimeError`) means the instance itself failed and can't be used
again: end the worker and start a new one.

Errors have the native library's message and a `code`: `DV_REGISTRATION_ARGUMENT` (options, or
samples that don't fit their dimensions), `DV_REGISTRATION_GEOMETRY` (one slice, sheared beyond a
gantry tilt, directions that aren't unit vectors at right angles, NaN, ...), `DV_REGISTRATION_MEMORY`,
`DV_REGISTRATION_EMPTY` (no body in a volume), `DV_REGISTRATION_NO_OVERLAP` and
`DV_REGISTRATION_CANCELLED`.

## Video in segments

```ts
const index = indexVideo(fileBytes); // or { size, read(offset, length) } in a worker
const segment = index.segments[0];
const from = index.stream ?? fileBytes; // a container (MPEG-TS, MP4...) is taken apart
const parts = [];
for (let i = 0; i < segment.spans.length; i += 2) {
  parts.push(from.subarray(segment.spans[i], segment.spans[i] + segment.spans[i + 1]));
}
const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
const decoder = new VideoSegmentDecoder(bytes, segment.index, index, segment.firstFrame, segment.frameCount);
for (let frame = decoder.next(); frame; frame = decoder.next()) {
  if (frame.damage) console.warn(`frame ${frame.frame} is damaged: ${frame.damage}`);
  else draw(frame.data, index.columns, index.rows);
}
decoder.free();
```

`index.frames` is the number of frames that the stream holds, whatever NumberOfFrames says.

A keyframe of H.264 can promise that nothing behind it depends on what came before, when that is not
so. `next()` then throws an error with the code `DV_VIDEO_NEEDS_EARLIER`. Start over with the
`segment.earlier` segments before it: the bytes of all of them and of this one, joined in order, and
an array of their `index` values in place of the one, with the same `firstFrame` and `frameCount`.

## GPU texture export

```ts
exportFrameTexture(source: DatasetSource, options?: { frameIndex?: number; targetMaxDim?: number; windowCenter?: number; windowWidth?: number; compression?: 'gzip' | 'none' }): TextureExportResult
exportFrameTextureRgb(source: DatasetSource, options?: { frameIndex?: number; targetMaxDim?: number; compression?: 'gzip' | 'none' }): TextureExportResult
exportFrameStackTexture(sources: { source: DatasetSource; frameIndices?: number[] }[], options?: { windowCenter?: number; windowWidth?: number; compression?: 'gzip' | 'none' }): TextureExportResult
exportFrameStackTextureRgb(sources: { source: DatasetSource; frameIndices?: number[] }[], options?: { compression?: 'gzip' | 'none' }): TextureExportResult
exportVolumeTexture(files: DatasetSource[], options?: { targetMaxDim?: number; windowCenter?: number; windowWidth?: number; compression?: 'gzip' | 'none' }): TextureExportResult
```

The same textures the Node binding's `exportFrameTexture`, `exportFrameTextureRgb`,
`exportFrameStackTexture`, `exportFrameStackTextureRgb` and `DicomVolume.exportTexture` return,
byte for byte (`test/texture-parity.mjs` checks it), so a page that decodes in wasm shows exactly
what a server using the Node binding would send it: the raw, never windowed modality values
(rescale, modality LUT and per-frame functional groups applied) as little-endian `int16`/`uint16`
samples, or interleaved `rgb8` for color (RGB, YBR, PALETTE COLOR). `TextureExportResult` has
the Node binding's fields (`contentKind`, `sampleFormat`, `width`, `height`, `depth`,
`rescaleSlope`/`rescaleIntercept`, geometry, `defaultWindowCenter`/`Width` (absent when there
is none), `invert`, the per-layer windows of a frame stack, ...) and the bytes as `payload` (also
`data`, the same `Uint8Array`), gzip-compressed unless `compression: 'none'`.

- `exportFrameTexture` / `exportFrameTextureRgb` take a `DatasetSource`. From a random-access
  source, a native (uncompressed, not deflated) multi-frame file is read only for its header and
  the one frame: a frame of a multi-gigabyte file costs its own bytes (the rest of PixelData is
  reserved as untouched, zero-filled wasm memory, so the file must still fit in wasm's 4 GiB
  address space). Any other file (encapsulated, deflated, no File Meta Information) is read in
  full.
- `exportFrameStackTexture` / `exportFrameStackTextureRgb` pack the given frames of one or more
  sources (`frameIndices` default `[0]`) as layers of one texture array, in order; each source is
  read in full. `layerWindowCenters`/`layerWindowWidths` are each frame's own window, as
  `exportFrameTexture` gives it: the file's, else that frame's range (so the brightness can vary
  between the frames of a file without a window). `layerWindowFromRange` says which are a range,
  and `defaultWindowFromRange` whether the default window is one: narrower than 1, it is
  `LINEAR_EXACT`.
- `exportVolumeTexture` builds the volume as `buildVolumeFromFiles` does and packs its native
  voxel lattice (`targetMaxDim` caps the longest axis, trilinear).

## DICOMDIR

```ts
assignFileIds(instances: { data?: Uint8Array | ArrayBuffer; json?: string | object; format?: 'flat' | 'standard'; patientKey?: string; studyInstanceUid?: string; seriesInstanceUid?: string; sopInstanceUid?: string }[], options?: { root?: string[]; patientFolders?: 'auto' | 'always' | 'never' }): string[][]
buildDicomdir(entries: { fileId: string[]; data?: Uint8Array | ArrayBuffer; json?: string | object; format?: 'flat' | 'standard'; transferSyntaxUid?: string }[], options?: { fileSetId?: string; sopInstanceUid?: string; creationDate?: string }): { data: Uint8Array; records: number; recordTypes: { recordType: string; count: number }[]; synthesized: { recordType: string; entity: string; attribute: string; value: string; source?: string }[]; warnings: string[] }
```

Lay out patient media (a CD/DVD image, a USB tree, a ZIP) in the browser: `assignFileIds` gives
each instance its File ID, `<root>/[PAnnnnnn/]STnnnnnn/SEnnnnnn/IMnnnnnn` (default root `DICOM`,
a patient level only for several patients), numbered in the order each patient, study, series and
instance first appears, from its bytes, its DICOM JSON or explicit UIDs; `buildDicomdir` returns
the DICOMDIR that indexes them (Basic Directory IOD, Explicit VR Little Endian; PATIENT > STUDY >
SERIES > IMAGE / SR DOCUMENT / KEY OBJECT DOC / PRESENTATION / ENCAP DOC / ...). Both are the
Node binding's functions over in-memory input: the same File IDs, and given the same
`sopInstanceUid` and `creationDate`, the same bytes (`test/dicomdir-parity.mjs` checks it). By
default the DICOMDIR's SOP Instance UID is a new `2.25.` UID from `crypto.getRandomValues` and
`creationDate` (written only for a Type 1 date no instance has, and reported in `synthesized`) is
today. The rules, the synthesized keys and the refusals are those of `dcmnorm dicomdir`
([docs/cli.md](../../docs/cli.md#write-a-dicomdir)).

```js
const ids = assignFileIds(files.map((data) => ({ data })));
const { data: dicomdir } = buildDicomdir(files.map((data, i) => ({ fileId: ids[i], data })), { fileSetId: "DISC1" });
// write each file at ids[i].join("/") and `dicomdir` at the root as DICOMDIR
```

## Typed dataset API

```ts
datasetRead(source: DatasetSource, options?: { untilPixelData?: boolean; loadBulkData?: boolean }): DatasetDocument
datasetWrite(document: DatasetDocument, options?: { bulkDataSource?: DatasetSource; transferSyntax?: string }): Uint8Array
datasetWriteHeader(document: DatasetDocument, options?: { bulkDataSource?: DatasetSource; zeroPreamble?: boolean }): Uint8Array
datasetToJson(document: DatasetDocument, options?: DatasetToJsonOptions): string
```

- A `DatasetSource` is a `Uint8Array` / `ArrayBuffer`, or a random-access object
  `{ size: number, read(offset: number, length: number): Uint8Array }` whose `read` returns the
  bytes **synchronously** (up to `length`, fewer only at the end). It is read in 64 KiB chunks
  with seeks, so values left in the source are never read and `untilPixelData` reads only the
  header, whatever the file's size: parsing stops at the PixelData header, and `read` may be
  asked for at most one 64 KiB chunk past it (read-ahead). An exception thrown by `read` (or by
  an option's getter) becomes the call's error.
- Two kinds of source are always read in full, into wasm memory: a data set without File Meta
  Information (no preamble and `DICM`) and a deflated one (`1.2.840.10008.1.2.1.99`), whose data
  set is one compressed stream. Any other Part 10 source that can't be read until PixelData
  (truncated, malformed) is an error, never a full read.
- A `DatasetDocument` is `{ transferSyntaxUid, pixelDataElementOffset, fileMeta, dataset }`;
  `fileMeta` and `dataset` are arrays of elements `{ tag, vr, type, value }` in tag order, the
  shapes the Node binding's `DicomDataset` iterates: `type` is `'empty'` (`null`), `'strings'`,
  `'ints'`, `'doubles'`, `'tags'`, `'bytes'` (`Uint8Array`), `'bulkData'` (`{ offset, length }`
  in the source; `length` -1 for encapsulated pixel data whose end wasn't read), `'fragments'`
  or `'sequence'` (an array of items, each an array of elements). `'ints'` values are numbers, or
  `bigint`s beyond `Number.MAX_SAFE_INTEGER` (SV, UV, ...), so they round-trip exactly; a write
  accepts either. Edit a document as plain data
  (add, replace or remove elements, sequences included); when writing, `type` can be left out
  (it follows from the VR and the value, and a single string or number is one value).
- At most 64 sequences can be inside each other, in a source, a document and JSON; more are an
  error.
- `pixelDataElementOffset` is where the top-level PixelData element (its tag) starts in the
  source when the read left PixelData there; `null` when the source can't be spliced: a deflated
  data set, no File Meta Information, no PixelData, or PixelData loaded.
- `datasetWrite` writes a Part 10 file: File Meta Information created for the document, bulk data
  references read from `bulkDataSource`, transcoded with `transferSyntax`.
- `datasetWriteHeader` writes only the header: the 128-byte zero preamble (`zeroPreamble: false`
  leaves it out), `DICM`, File Meta Information (group length recomputed; Media Storage SOP
  Class/Instance UIDs equal to the data set's SOP Class/Instance UIDs) and every top-level
  element before PixelData, in the document's own transfer syntax and byte order, which must be
  the source's: a document whose `transferSyntaxUid` differs from the Transfer Syntax UID in its
  `fileMeta` (as read) is refused with an `InvalidArgument` error, since the spliced PixelData is
  encoded in the source's transfer syntax. To change the transfer syntax, write the whole file
  with `datasetWrite`. Bulk data references before PixelData are read from `bulkDataSource`;
  one that runs past the source's end is an `InvalidArgument` error.
- **The splice contract:** for a document read with `untilPixelData` from `source`, keeping its
  original `transferSyntaxUid`, `datasetWriteHeader(document)` followed by `source[pixelDataElementOffset..]` is a valid Part 10
  file: the edited header, then the source's PixelData and anything after it, byte for byte. Its
  header bytes are exactly what `datasetWrite` writes before PixelData for the same document.
- `datasetToJson` gives PS3.18 Annex F JSON: `includeTags`, `excludeTags`, `bulkData`
  (`'uri'` default, or `'inline'` read from `bulkDataSource`), `bulkDataUriBase`,
  `bulkDataUriBuilder(ref) => string`, `includeFileMeta`, `keywordAndVM`.
- Errors are `Error`s with `kind` (`'InvalidDicom'`, `'InvalidArgument'`, `'Io'`, ...), as the
  Node binding's.

### Large files: read and edit the header only

A file far larger than wasm memory (a multi-gigabyte multi-frame image) can have its header
edited in the browser without its pixel data ever being copied: read the header through a
`FileReaderSync` source in a worker, write the new header, and let a `Blob` put the new header
in front of the untouched rest of the file.

This holds for a Part 10 file (preamble, `DICM`, File Meta Information) in any transfer syntax
but deflated. A file without File Meta Information, or a deflated one, takes the full-read
fallback: `datasetRead` reads all of it into wasm memory before it returns (and its
`pixelDataElementOffset` is `null`), so check the first 132 bytes (`DICM` at offset 128) and
the Transfer Syntax UID first if the file may be too large for that. Keep the document's
`transferSyntaxUid` as read: the header must be in the source's transfer syntax.

```js
// worker.js (FileReaderSync is only available in workers)
import init, { datasetRead, datasetWriteHeader } from "dcmnorm-wasm";

self.onmessage = async ({ data: file }) => {   // a File from <input type="file">
  await init();
  const reader = new FileReaderSync();
  const source = {
    size: file.size,
    read: (offset, length) => new Uint8Array(reader.readAsArrayBuffer(file.slice(offset, offset + length))),
  };
  const doc = datasetRead(source, { untilPixelData: true });   // reads the header only
  if (doc.pixelDataElementOffset === null) throw new Error("this file can't be spliced");

  const set = (element) => {
    doc.dataset = doc.dataset.filter((e) => e.tag !== element.tag).concat([element]);
  };
  set({ tag: 0x00100010, vr: "PN", value: "Doe^Jane" });                  // PatientName
  set({ tag: 0x00101002, vr: "SQ", value: [[                              // OtherPatientIDsSequence
    { tag: 0x00100020, vr: "LO", value: "OLD-ID" },
    { tag: 0x00100021, vr: "LO", value: "ISSUER" },
  ]] });

  const header = datasetWriteHeader(doc, { bulkDataSource: source });
  const edited = new Blob([header, file.slice(doc.pixelDataElementOffset)], { type: "application/dicom" });
  self.postMessage(edited);   // download it, upload it, or write it to OPFS
};
```

The same works over an OPFS `FileSystemSyncAccessHandle` (`read: (o, n) => { const b = new
Uint8Array(n); handle.read(b, { at: o }); return b; }`) or, in Node, a file descriptor and
`fs.readSync`.

## Local Build, Test & Demo

```sh
cd bindings/wasm
npm run build        # host release build -> pkg/ (requires wasm32 target + matching wasm-bindgen-cli)
npm run build:debug  # faster debug build -> pkg/
npm run build:docker # reproducible release build inside node:22-slim + binaryen wasm-opt -O3 --converge
npm test             # runs test/smoke.mjs against ../../test/files
npm run test:parity  # texture export and DICOMDIR == the Node binding's (needs the Node addon, see the tests' headers)
npm run demo         # serves repo root on http://localhost:8080
```

Open `http://localhost:8080/bindings/wasm/demo/` to use the interactive demo locally.
