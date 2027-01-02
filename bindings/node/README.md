<img src="https://raw.githubusercontent.com/pohcee/dcmnorm/main/docs/images/dcmnorm-icon.png" alt="dcmnorm" width="96">

# dcmnorm (Node.js binding)

Native Node.js bindings for dcmnorm, built with [napi-rs](https://napi.rs). Calls
straight into the `dcmnorm` lib crate in-process (no CLI subprocess, no stdio/JSON
round trip) with the blocking work offloaded to libuv's threadpool so it doesn't
block the JS event loop.

## Browser demo

Want to try `dcmnorm` in a browser without running a Node server? Use the 100% client-side
[WebAssembly demo](https://pohcee.github.io/dcmnorm/) (powered by [`dcmnorm-wasm`](../wasm/README.md)).

## Install

```sh
npm i dcmnorm
```

```js
const dcmnorm = require("dcmnorm");
const json = await dcmnorm.readJson("image.dcm");
```

Prebuilt for Linux x64 and arm64 (glibc 2.31+: Ubuntu 20.04+, Debian 11+), macOS arm64 (11+) and
x64 (10.15+), and Windows x64, with every codec built in, MPEG-2, H.264 and
HEVC video and MP4 movies included (HEVC is only read). Nothing else has to be installed. npm
installs only your platform's addon; see Packaging below.
Node.js 18 or newer.

## Build

```sh
npm install
npm run build        # release build -> dcmnorm-node.<platform>.node + index.js/index.d.ts
npm run build:debug  # debug build, faster to iterate
npm run build:docker # Linux release build inside node:22-bullseye-slim (glibc 2.31) - see Packaging below
npm test             # runs test/smoke.js against the fixtures in ../../test/files
```

## Typed datasets

`require("dcmnorm")` (the package entry point, `dcmnorm.js`) adds a typed dataset API to the
calls below (#6). A source is a path, a `Buffer`/`Uint8Array`, or a readable stream (collected
into a Buffer first: the native reader needs the bytes).

```js
const { read, toDicomJson, write, writeHeader, renderPixels, Tag, VR, TransferSyntax } = require("dcmnorm");

const ds = await read("in.dcm", { untilPixelData: true });   // DicomDataset, no native handles
ds.getString(Tag.StudyInstanceUID);
ds.getInt(Tag.NumberOfFrames, 1);
ds.getSequence(Tag.ReferencedSeriesSequence);                // DicomDataset[]
ds.getPersonName(Tag.PatientName).familyName;
ds.getBulkDataRef(Tag.PixelData);                            // { tag, vr, offset, length }

const json = await toDicomJson("in.dcm", {                   // PS3.18 Annex F, PixelData never read
  excludeTags: [Tag.PatientComments],
  bulkDataUriBuilder: (ref) => `${base}/bulk/${ref.offset}/${ref.length}`,
});

const edited = (await read("in.dcm")).toBuilder().set(Tag.PatientName, VR.PN, "Doe^Jane").build();
await write(edited, "out.dcm", { transferSyntax: TransferSyntax.ExplicitVRLittleEndian });

const { width, height, channels, pixels } = await renderPixels("in.dcm", 0, { windowCenter: 40, windowWidth: 400 });

// edit the header of a file of any size; its PixelData is copied through, never parsed
const header = await read("big.dcm", { untilPixelData: true });
const newHeader = await writeHeader(header.toBuilder().set(Tag.PatientID, VR.LO, "NEW-ID").build());
// out = newHeader + bytes of big.dcm from header.pixelDataElementOffset on
```

- `read(source, { untilPixelData, loadBulkData })`: `untilPixelData` stops at the PixelData
  header; bulk values (PixelData, binary values over 32 bytes) stay in the source as references
  unless `loadBulkData`. Accessors: `getString`, `getStrings`, `getInt`, `getFloat`,
  `getNumbers`, `getBytes`, `getSequence`, `getNestedDataset`, `getPersonName`,
  `getBulkDataRef`, `vr`, `tags`, `fileMeta`, `transferSyntaxUid`, `numberOfFrames`,
  `frameTimeMillis`, `pixelAspectRatio`; iterate for `{ tag, vr, type, value }` elements.
  Integers are JS numbers (SV/UV beyond 2^53 lose precision).
- `toDicomJson(source | dataset, options)`: `includeTags`, `excludeTags`, `bulkData`
  (`"uri"` | `"inline"`), `bulkDataUriBase`, `bulkDataUriBuilder(ref)`, `includeFileMeta`,
  `keywordAndVM`.
- `toBuilder()` → `set(tag, vr, ...values)` / `set(tag, [values])` (dictionary VR), `setInt`,
  `setDouble`, `setTags`, `setBytes`, `setSequence`, `addSequenceItem`, `editSequenceItem`,
  `remove`, `removePrivateTags`, `build()`. `write(dataset, path | null, { transferSyntax,
  bulkDataSource })` / `toBuffer`: File Meta Information is created; references (PixelData) are
  read natively from the source, not passed through JS. Values are checked when written: text or a
  `setDouble` number that is not one of the VR (a fraction for US, say) is an `InvalidArgument`
  error. `setInt` is the exception: it cuts a fraction off (`setInt(tag, "US", 1.9)` writes 1).
- `writeHeader(dataset, { zeroPreamble, bulkDataSource })`: only the header, as Part 10 bytes:
  the preamble (zeros; `zeroPreamble: false` leaves it out), `DICM`, File Meta Information
  (group length recomputed, Media Storage SOP Class/Instance UIDs from the data set) and every
  element before PixelData, in the data set's own transfer syntax. `dataset.pixelDataElementOffset`
  (from `read`, when PixelData was left in the source; null for a deflated or File-Meta-less
  source) is where the source's PixelData element starts: `writeHeader(dataset)` followed by the
  source's bytes from that offset is a valid file with the edited header and the original
  PixelData (and anything after it) byte for byte. Edit sequences with `setSequence` /
  `editSequenceItem` (e.g. OtherPatientIDsSequence, OriginalAttributesSequence).
- `renderPixels(source, frame, params)`: 8-bit pixels without image encoding, `pixels` a
  Buffer of `width * height * channels` (1 gray, 3 RGB). Params: `windowCenter`/`windowWidth`,
  `voiLut`, `modalityLut`, `iccProfile`, `outputWidth`, `outputHeight`, `showOverlays`,
  `overlayIndex`, `overlayColor`, `region` (`{ x, y, width, height }`, see `renderFrame`). The pipeline is the one described in
  [the Java guide](../java/GUIDE.md#3-frame-rendering).
- `frameWarnings(source)`: the frames whose stored bytes have something wrong with them, `[{ frameIndex, warning }]`,
  `warning` as `FrameDecoder.warning` (see "Frames"). A JPEG 2000 frame that isn't listed has everything. Of JPEG and
  JPEG-LS frames only the bit depth is checked, and others aren't. A frame is decoded only if its codestream is deeper
  than BitsStored. `renderFrame` and `renderPixels` give the `warning` of their frame.
- `transcodeTo(source, uid, path?)`, `transferSyntaxSupport()`, `keywordOf` / `vrOf` /
  `tagForKeyword`, `sopClassName(uid)`.
- Generated constants: `Tag`, `VR`, `VR_KIND`, `TransferSyntax`, `TRANSFER_SYNTAX_INFO`
  (`lossy`, `encapsulated`, `explicitVR`, ...), `SOPClassUID`.
- Errors: `DcmnormError` and `InvalidDicomError`, `UnsupportedTransferSyntaxError`,
  `DecodeError`, `EncodeError`, `RenderError`, `DimseError`, with `kind`, `code`
  (`ERR_DCMNORM_<KIND>`), `sourceTransferSyntaxUid`, `targetTransferSyntaxUid`, `frameIndex`.

## API

- `readTags(filePath, tags: string[]): Promise<string>` — JSON (flat, hex-keyed,
  bulk data as a URI reference) containing only the requested tags. Stops
  parsing right after the highest requested tag, same fast path as `dcmnorm
  --filter`. Filtering for a bulk-data-eligible tag (e.g. `PixelData`) falls
  back to inlining it rather than a URI reference, unlike `readJson` below -
  see the comment on `ReadTagsTask` in `src/lib.rs`.
- `readJson(filePath, options?: { format?: 'flat'|'standard', keyStyle?: 'name'|'hex', bulkData?: 'uri'|'inline', omitKeywordVm?: boolean }): Promise<string>`
  — full-file JSON dump. `bulkData` defaults to `'uri'`, matching the CLI's own
  default (`--bulk-data uri`) - not the Rust library's own default, which is
  `'inline'`. Getting this wrong makes a huge difference: `'inline'`
  base64-embeds elements like `PixelData` directly, ~1000x larger output for a
  typical image, instead of a small `"?offset=..&length=.."` reference.
  `omitKeywordVm: true` drops the non-standard `Keyword` and `VM` members from
  `format: 'standard'` output, leaving only what PS3.18 Annex F defines.
- `editTags(filePath, options?: { outputPath?, set?: Record<string,string>, remove?: string[], removePrivateTags?: boolean }): Promise<void>`
  — set/remove attributes; writes back in place unless `outputPath` is given. A value is read by
  the VR of its attribute (`"512"` for `Rows`, several separated by backslashes); one that does not
  fit, or a nested path (`"Seq[0].Attribute"`) to an item that does not exist, is an error and nothing is
  written. A path without an index (`"Seq.Attribute"`) sets every item; when there is none, nothing is
  set for it and nothing reports that (the CLI warns).
  `remove` takes the same paths. An empty value empties the attribute, a sequence too.
- `transcode(filePath, outputPath, transferSyntaxUid): Promise<void>`.
  JPEG 2000 frames that lack image data are converted, and the new file says so in `LossyImageCompression` and
  `DerivationDescription` (see `--check-dicom-logic` in `docs/cli.md`); `frameWarnings(filePath)` of the source
  tells beforehand which they are.
  Converting a video corrects NumberOfFrames to the frames that are there, without a warning;
  ask `videoFrameCountNote` about the file first if you need to know about missing frames.
- `videoFrameCountNote(filePath): Promise<string | null>` — what to know before relying on the
  frames of a video: that NumberOfFrames is not the number the video stream holds (the one that
  counts when converting or rendering), that per-frame attributes are for another number, that only
  one view of a stereo video is read or each frame holds both, or that the video is incomplete.
  `null` if there is nothing to say, the file is no video, or its stream can't be read; an
  unreadable file rejects. The frames are counted without
  decoding them.
- `videoConversionNote(filePath, transferSyntaxUid): Promise<string | null>` — what converting to that transfer syntax changes
  for good: H.264 (`.102`, `.104`) makes colour of grey video, with the file's window fixed in or, if
  it shows next to nothing, ignored, and an odd Rows or Columns grows by one. Also says if the SOP
  Class allows grey only, so that strict readers may refuse the result. `null` if there is nothing
  of the kind to say; an unreadable file rejects.
- `checkDicom(filePath): Promise<boolean>`.
- `writeDicomdir(entries: { fileId: string[], json?: string, format?: 'flat'|'standard', path?: string, transferSyntaxUid?: string }[], outputPath, options?: { fileSetId?, sopInstanceUid?, creationDate? }): Promise<{ records, recordTypes: { recordType, count }[], synthesized: { recordType, entity, attribute, value, source? }[], warnings: string[] }>`
  — writes a DICOMDIR (Media Storage Directory, Explicit VR Little Endian) for a File-set, the
  in-process form of `dcmnorm dicomdir ROOT`. Each entry is one file of the File-set: its File ID
  components (1-8 of 1-8 characters from `A-Z 0-9 _`, PS3.10 8.2) and its header, either as the
  DICOM JSON `readJson` returns (`json`; BulkDataURI elements are ignored, so the default `'uri'`
  output is fine) or a file to read it from (`path`; pixel data isn't loaded). With `json`, the
  referenced file's transfer syntax is `transferSyntaxUid`, else the JSON's TransferSyntaxUID,
  else Explicit VR Little Endian. Records are PATIENT > STUDY > SERIES > one per entry, typed by
  SOP Class (IMAGE, SR DOCUMENT, KEY OBJECT DOC, PRESENTATION, ENCAP DOC, ...; PS3.3 F.5).
  `synthesized` lists the Type 1 keys the instances lacked and the values written (IHE PDI
  Table 4.47.4-1: Patient ID, Study ID, Study Date/Time, Modality, Series Number, Instance
  Number), with `source` naming the attribute a value was copied from, if any. Rejects a bad File
  ID or File-set ID (at most 16 of `A-Z 0-9 _`), a Patient ID shared by two patients, a study
  under two patients, a series in two studies, and duplicate files or SOP Instance UIDs.
  `options.creationDate` (YYYYMMDD) is the date written for a Type 1 date no instance supplies
  (default today); with `sopInstanceUid` it makes the output byte-identical from run to run.
- `buildDicomdir(entries, options?): Promise<{ data: Buffer, records, recordTypes, synthesized, warnings }>`
  — `writeDicomdir` in memory: the same entries, options and result, plus the DICOMDIR file as
  `data` instead of writing it, for a caller that assembles the media somewhere else (an ISO
  image, a ZIP, an object store).
- `assignFileIds(instances: { patientKey?, studyInstanceUid?, seriesInstanceUid?, sopInstanceUid?, json?, format?, path? }[], options?: { root?: string[], patientFolders?: 'auto'|'always'|'never' }): string[][]`
  — File IDs to lay out a File-set with, one per instance in input order:
  `<root>/[PAnnnnnn/]STnnnnnn/SEnnnnnn/IMnnnnnn` (root default `["DICOM"]`), numbered from 1 in
  the order each patient, study, series and instance first appears, so the same input always
  gives the same IDs (sort it first to choose the order). The UIDs come from the header (`json`
  or `path`) or the explicit fields, which win; the patient key defaults to the DICOMDIR writer's
  rule (Patient ID, else name and birth date). The patient level is there only for several
  patients unless `patientFolders` says `'always'`/`'never'` (studies then numbered across the
  File-set). Throws on a SOP Instance UID given twice, a study under two patients, a series in
  two studies or missing UIDs. Synchronous (headers given by `path` are read on the calling
  thread). `dcmnorm dicomdir --assign-ids` is the CLI form.
- `renderFrame(filePath, options?: { format?: 'jpeg'|'png', outputWidth?, outputHeight?, windowCenter?, windowWidth?, frameIndex?, jpegQuality?, showOverlays?: boolean, overlayIndex?: number, overlayColor?: string, region?: { x, y, width, height } }): Promise<{ mimeType, width, height, data: Buffer, overlays: OverlaySummary[], selectedOverlayIndex?: number }>`
  — renders a single frame to JPEG or PNG. If the instance has one or more DICOM overlay planes
  (group `60xx`), the first available overlay composites onto the image by default; `overlayIndex`
  selects a different one (0-based, by `OverlaySummary.index`, matching the CLI's
  `--overlay-index`), `showOverlays: false` disables overlay rendering, and `overlayColor` (`"R,G,B"`
  or `"#RRGGBB"`, default green) sets the fill color. `overlays` in the result always lists every
  overlay present on the instance (even when none was rendered), so a caller can offer overlay
  selection without a separate metadata call; `selectedOverlayIndex` says which one (if any) is
  actually in `data`. `OverlaySummary` is `{ index, group, rows, columns, overlayType?, label? }`.
  `region` renders only that rectangle of the frame (source pixels; `x`/`y` top-left), cropped
  after rendering and overlay compositing and *before* `outputWidth`/`outputHeight` scaling, so
  `{ region, outputWidth: 512 }` is "this ROI, 512 px wide". A region partly outside the frame is
  clamped to it; an empty or fully outside one rejects. Same as the CLI's `--region`.
- `renderMovie(filePath, options?: { outputWidth?, outputHeight?, windowCenter?, windowWidth?, fps?, region? }): Promise<{ mimeType, data: Buffer }>`
  — renders every frame of a multiframe instance to an H.264 MP4, each
  cropped to `region` when given. Does not currently support the overlay options `renderFrame` does.
- `renderWsi(filePaths: string[], options?: RenderWsiOptions): Promise<RenderedWsi>` — stitches a
  VL Whole Slide Microscopy image (`TILED_FULL` or `TILED_SPARSE`) into one JPEG/PNG: the whole
  slide or `region` (in **base level** pixels), optionally downsampled with `outputWidth` /
  `outputHeight` / `scaleMaxSize`. Pass every pyramid level file of the slide (same series, any
  order): the coarsest level that still has the requested output resolution is used (or force one
  with `level`), only that file is read in full, and only the tiles intersecting the region are
  decoded. Options: `format`, `jpegQuality`, `region`, `outputWidth`, `outputHeight`,
  `scaleMaxSize`, `backgroundColor` (fill for missing sparse tiles, default white), `level`,
  `focalPlane`, `opticalPath`, `maxOutputPixels` (default 100 million; larger outputs reject),
  `windowCenter`/`windowWidth` (monochrome slides). `RenderedWsi` is `{ mimeType, width, height,
  data, level: WsiLevel, region, levelRegion, tilesDecoded }`. Mirrors the CLI's `--wsi`.
- `describeSlideFile(path: string): Promise<SlideLayout>` — the same layout for a vendor slide
  file (Aperio SVS, tiled pyramidal TIFF, OME-TIFF, Philips TIFF, Leica SCN, Ventana BIF, Hamamatsu NDPI), plus
  `vendor` (`format`, `scanner`, `mppX`/`mppY`, `objectivePower`, `properties`, ...). Only the
  file's directories are read. `isSlideFile(head: Buffer, name: string): string | null` names the
  format from the file's first bytes (64 KiB is plenty) and name, or `null`.
- `convertSlideFile(path, outputDir, attrs?, options?: { rawEncoding?, includeExtras? }):
  Promise<{ format, instances }>` — converts a vendor slide file to DICOM VL Whole Slide
  Microscopy files in `outputDir` (`level-0.dcm`, ..., `label.dcm`, `overview.dcm`,
  `thumbnail.dcm`), as the CLI's `dcmnorm wsi convert` does: JPEG / JPEG 2000 tiles copied without
  recompression, uncompressed / LZW / deflate tiles as native pixels or, with `rawEncoding`
  `"jpeg2000"` / `"htj2k"`, lossless JPEG 2000. `attrs` (object or JSON text: keyword, tag or path
  to value) is set on every instance. Each instance is `{ path, sopInstanceUid, kind, levelIndex,
  extraIndex, transferSyntaxUid, numberOfFrames, bytesWritten }`.
- `editWsi(filePaths: string[], outputDir: string, options?: EditWsiOptions):
  Promise<{ files: EditedWsiFile[] }>` — writes the DICOM files of one slide to `outputDir` under the
  same names, with the changes you ask for, as `dcmnorm wsi edit` does
  ([docs/cli.md](../../docs/cli.md#edit-a-slide-with-wsi-edit)). `redact` (`[{ x, y, width, height }]`
  in **base level** pixels) is painted with `redactColor` on every magnification level, encoding only
  the tiles it touches again; `drop` (`["LABEL", "OVERVIEW", "THUMBNAIL"]`) leaves images out; `set`,
  `remove` and `removePrivateTags` change attributes of every file, by keyword, tag or path. Pass all
  the levels when you redact. Each file is `{ input, output, kind, dropped, tiles, tilesRedacted,
  allTilesEncoded, specimenLabelInImage, notes }`. Inputs are never changed.

  ```js
  await editWsi(files, "edited", {
    redact: [{ x: 52000, y: 1200, width: 8000, height: 3000 }],
    drop: ["LABEL", "OVERVIEW"],
    set: { PatientID: "ANON-1", "SpecimenDescriptionSequence.SpecimenIdentifier": "ANON-1-A" },
    remove: ["BarcodeValue", "LabelText"],
  });
  ```
- `describeWsiLayout(filePaths: string[]): Promise<WsiSlideLayout>` — the slide's tile layout
  from any of its files (levels, LABEL, OVERVIEW; headers only): `{ levels: [{ level, tiles }],
  extras, skipped, opticalPaths }`, where `tiles` is `{ kind: "full", tilesAcross, tilesDown,
  frameOrder }` or `{ kind: "sparse", frames: [{ frame, columnPx, rowPx, focalPlane,
  opticalPath }] }`; and `channels: [{ levels, opticalPaths }]` for a slide with a file per
  channel. The same JSON as the wasm package's `describeWsiLayout` and the CLI's
  `--wsi-layout` ([docs/cli.md](../../docs/cli.md)).
- `describeWsi(filePaths: string[]): Promise<WsiLevel[]>` — the pyramid those files form, base
  level first, from their headers alone: `{ index, inputIndex, totalColumns, totalRows,
  tileColumns, tileRows, numberOfFrames, dimensionOrganization, focalPlanes, opticalPaths,
  samplesPerPixel, photometricInterpretation, transferSyntaxUid, imageType, sopInstanceUid?,
  seriesInstanceUid?, pixelSpacingMm?, downsample }`.
- `computeHistogram(filePath, options?: { binCount?, frameIndex?, minValue?, maxValue? }): Promise<FrameHistogram[]>`
  — computes a pixel-value histogram per frame, over the same modality-LUT-applied grayscale
  values `renderFrame` decodes from (so e.g. a CT frame's bins are in Hounsfield units). Mirrors
  the CLI's `--histogram`/`--histogram-bins`/`--histogram-frame`/`--histogram-min`/`--histogram-max`
  — see the [CLI docs](../../docs/cli.md#compute-a-pixel-histogram-with---histogram) for the
  field-by-field output shape. `binCount` defaults to 256; `frameIndex` (0-based) restricts the
  result to one frame instead of every frame in the instance (and, like `renderFrame`, reads only
  that frame's bytes of a native multi-frame file, and decodes only that frame of a compressed
  one); `minValue`/`maxValue` (must be set
  together) pin the bin range instead of defaulting to each frame's own observed min/max.
  `FrameHistogram` is `{ frameIndex, channel: 'red'|'green'|'blue'|null, binCount, rangeMin,
  rangeMax, binWidth, counts: number[], pixelCount, minValue, maxValue, mean, stdDev }`.
  `channel` is `null` for a grayscale frame; an RGB/color frame (YBR variants converted to RGB
  first) instead resolves to **three** entries per frame index, one per channel, each over that
  channel's own 8-bit (0-255) samples with the bin range defaulted to the full 0-255 domain
  rather than each channel's own min/max.

### Which association a request came from

`startDicomServer`'s `onFind`, `onMove` and `onAssociationComplete` get, as their last argument,
`associationJson`: `{"callingAeTitle","calledAeTitle","peer"}` for the association the request came on
(`peer` is the requestor's `ip:port`), so an application can log which association a request came
from. `calledAeTitle` is the title that the requestor called, here and in `onFindDataset`,
`onFindPage` and `onNormalizedRequest`. The server accepts any title, so it can differ from the
server's own; it is the server's own if the requestor left it blank. Callbacks that don't take it keep working unchanged.

```js
const who = (associationJson) => {
  const { callingAeTitle, peer } = JSON.parse(associationJson);
  return `${callingAeTitle} (${peer})`;
};
const server = dcmnorm.startDicomServer(104, cacheDir, "MY-SCP", null, null,
  async (err, filterJson, associationJson) => {
    console.log(`C-FIND from ${who(associationJson)}`);
    return JSON.stringify(await findStudies(JSON.parse(filterJson)));
  },
  // onMove gets the study and the destination as one array.
  async (err, [studyInstanceUid, moveDestinationAe], associationJson) => {
    console.log(`C-MOVE of ${studyInstanceUid} to ${moveDestinationAe} from ${who(associationJson)}`);
    return JSON.stringify(await queueMove(studyInstanceUid, moveDestinationAe));
  },
  async (err, storedInstancesByStudyJson, associationJson) => {
    console.log(`stored from ${who(associationJson)}: ${storedInstancesByStudyJson}`);
    return "";
  });
```

### Refused images

`startDicomServer` answers a C-STORE whose data set has no Study, Series or SOP Instance UID with
0xC000 and stores nothing. The Error Comment (`missing attribute: StudyInstanceUID`) and the Offending
Element name what is missing. A sender that hears success may delete its copy, so an image that can't
be filed under a study must not get one. `onStoreRefused` (its 16th argument) is told of every C-STORE
that was answered with a failure, for this or another reason:

```js
const server = dcmnorm.startDicomServer(104, cacheDir, "MY-SCP", null, null,
  onFind, onMove, onAssociationComplete, onLog, null, null, null, null, null, null,
  async (err, refusalJson) => {
    const { error, missingAttributes, sopInstanceUid, callingAeTitle, peer } = JSON.parse(refusalJson);
    activityLog.add(`refused ${sopInstanceUid} from ${callingAeTitle} (${peer}): ${error}`);
  },
  ["StudyInstanceUID", "SeriesInstanceUID", "SOPInstanceUID"]); // requiredStoreAttributes
```

The refusal also has `status`, `sopClassUid`, `studyInstanceUid` and `seriesInstanceUid` (null if not
known) and `calledAeTitle`. `missingAttributes` is empty if the C-STORE failed for another reason.
`error` names attributes and technical causes, never a value of the data set. `peer` is the same text
as in `associationJson` and the `onLog` lines. The callback is called after the answer has gone out, so
it can't delay or change it, also if it is slow or throws. It is always called before the `onLog` line
for the end of the association and before `onAssociationComplete`, but its Promise isn't waited for.

`requiredStoreAttributes` (the 17th argument) is a list of DICOM keywords. Without it, objects that
belong to no patient (Non-Patient Object Storage, PS3.4 GG.3: hanging protocols, color palettes,
implant templates and so on) need only a SOP Instance UID, as they have no study by design. A list goes
for every SOP class, so give the three keywords if the application can't keep those objects either.
`[]` stores whatever comes. `supportsStoreRefusals()` tells whether the installed version has this.

### Searches with a great many matches

`onFind` resolves every match at once, so nothing is sent until the last one has been found, and a
requestor may give up before that. Give `startDicomServer` an `onFindPage` (its 14th argument, used
instead of `onFind`) to answer a page at a time, each sent as soon as it is there:

```js
const server = dcmnorm.startDicomServer(104, cacheDir, "MY-SCP", null, null,
  onFind, onMove, onAssociationComplete, onLog, null, null, null, null,
  async (err, pageJson, associationJson) => {
    const { filter, level, cursor } = JSON.parse(pageJson); // cursor: null for the first page
    const { studies, more, last } = await searchStudies(filter, { after: cursor, limit: 500 });
    return JSON.stringify({ matches: studies, next: more ? last : null });
  });
```

`next` is any string (an offset, a key). It isn't called again once the requestor has cancelled the
search or gone away; `onLog` then says how many matches had been sent. `supportsFindPages()` tells
whether the installed version has it.

Matches are sent in the order given. `level` is the request's Query/Retrieve Level. The callbacks
may always give studies: a Patient Root search at `PATIENT` level is answered with one response per
patient (PS3.4 C.4.1.3.1), known by Patient ID, within `IssuerOfPatientID` if the matches have one. To
decide that yourself, add `asGiven: true` to the page and its matches are sent as they are; give each a
`QueryRetrieveLevel: "PATIENT"` then.

### What a search asks for

`onFind`'s filter has every key of the search that has a value, as it was sent. `onFindPage` also gets them
taken apart, in `keys`: each has its `keyword`, `tag`, `vr` and `match`, the type of matching (PS3.4 C.2.2.2):

| `match` | Example | Also has |
|---|---|---|
| `universal` | no value, or `*`: only asks for the attribute back | |
| `single` | `A123` | `value`; for a date or time also `from` and `to` |
| `wildcard` | `SMI*`, `SM?TH` | `value` |
| `range` | `20261201-20261203`, `20261201-`, `-1200` | `from` and `to`, inclusive; an open end has none |
| `list` | `CT\PT` | `values`: any of them |
| `sequence` | | `keys`, those of its item |
| `invalid` | `2026-12-01` | `problem` |

```js
  async (err, pageJson) => {
    const { keys } = JSON.parse(pageJson);
    const columns = { AccessionNumber: "accession", PatientBirthDate: "birth_date", StudyDate: "study_date" };
    const wanted = keys.filter((key) => key.match !== "universal");
    const invalid = wanted.find((key) => key.match === "invalid");
    if (invalid) return JSON.stringify({ status: 0xA900, errorComment: `${invalid.keyword} is not valid` });
    const matches = await searchStudies(wanted.filter((key) => key.keyword in columns));
    const unsupportedKeys = wanted.filter((key) => !(key.keyword in columns)).map((key) => key.keyword);
    return JSON.stringify({ matches, unsupportedKeys });
  }
```

Name the keys that you don't match on in `unsupportedKeys` (keywords or tags): the matches then go out with
status `0xFF01`, which tells the requestor that they may be more than it asked for. Without it a key you leave
out gives too many studies, and nobody is told but `onLog`. A `status` instead of `matches` ends the search with
that failure.

`negotiated` says which options the requestor and the server agreed on, `findNegotiation` (the 15th argument)
which ones your handler can do. Unless `combinedDateTime` was agreed on, a StudyDate and a StudyTime range are to
be matched separately. `findKeys(identifierJson)` takes apart the Identifier that `onFindDataset` gets.
`supportsFindKeys()` tells whether the installed version has all this.

`findScu` sends the same kinds of values. Its option `negotiation: ["combinedDateTime"]` proposes options, and
`onLog` says which ones the peer refused, and whether it did not support every key.

### Modality Worklist

`startDicomServer` answers Modality Worklist C-FIND when given its two arguments
`onFindDataset` and `datasetFindSopClasses` (default: Modality Worklist only). `onFindDataset`
gets the request with its whole Identifier as standard DICOM JSON, sequences included, and
resolves the matches. `findMatches` does the PS3.4 C.2.2.2 matching and pruning for you over
records you keep as standard DICOM JSON:

```js
const server = dcmnorm.startDicomServer(104, cacheDir, "MY-SCP", null, null,
  onFind, onMove, onAssociationComplete, onLog,
  async (err, requestJson) => {
    const { callingAeTitle, identifier } = JSON.parse(requestJson);
    const items = await loadWorklistItemsFor(callingAeTitle); // standard DICOM JSON strings
    const matches = dcmnorm.findMatches(JSON.stringify(identifier), items);
    return JSON.stringify({ status: 0, matches: matches.map((m) => JSON.parse(m)) });
    // or: JSON.stringify({ status: 0xC000, errorComment: "worklist unavailable" })
  });
```

`findScu(destination, {}, { informationModel: "worklist", identifierJson })` queries a worklist
(nested keys go in `identifierJson`) and resolves each item as standard DICOM JSON. Its
`timeoutMs` bounds the whole exchange, association release included.

### Modality Performed Procedure Step (N-CREATE / N-SET)

`startDicomServer` answers DIMSE-N N-CREATE and N-SET when given two more trailing arguments,
`onNormalizedRequest` and `normalizedSopClasses` (default: Modality Performed Procedure Step,
`1.2.840.10008.3.1.2.3.3`). Those SOP classes are then accepted at association negotiation;
without `onNormalizedRequest` the MPPS SOP classes are refused there, and everything else behaves
as before. `supportsNormalizedServices()` returns `true` in a build that has this.

`onNormalizedRequest(err, requestJson)` gets `{command: "N-CREATE"|"N-SET", sopClassUid,
sopInstanceUid, callingAeTitle, calledAeTitle, peer, dataset}`, `dataset` being the request's data
set (Attribute List or Modification List) as standard DICOM JSON (`{}` if none). An N-CREATE
without an Affected SOP Instance UID gets a generated `2.25.<decimal>` UID, passed here as
`sopInstanceUid` and returned in the response. It resolves a JSON string `{status, dataset?,
errorComment?, sopInstanceUid?}`: `dataset` goes back in the response, `sopInstanceUid` only
replaces a generated UID. A throw, a rejection, an answer that is not such a JSON string, or no
answer within the idle timeout is sent as 0x0110 (processing failure). The SCP keeps no state: an
N-SET may arrive on another association than its N-CREATE, so the callback keeps the steps, and it
also decides who may change one: knowing a step's UID is no authority. Remember who created it (the
calling AE title and `peer`, or whatever identifies a sender in your setup) and check that at each
N-SET, as the example does; the calling AE title is only what the sender says it is, so where that
matters, restrict who can reach the SCP at all.

```js
const steps = new Map();
const server = dcmnorm.startDicomServer(104, cacheDir, "MY-SCP", null, null,
  onFind, onMove, onAssociationComplete, onLog, null, null,
  async (err, requestJson) => {
    const { command, sopInstanceUid, callingAeTitle, dataset } = JSON.parse(requestJson);
    if (command === "N-CREATE") {
      if (steps.has(sopInstanceUid)) return JSON.stringify({ status: 0x0111 }); // duplicate
      steps.set(sopInstanceUid, { owner: callingAeTitle, dataset });
      return JSON.stringify({ status: 0 });
    }
    const step = steps.get(sopInstanceUid);
    if (!step) return JSON.stringify({ status: 0x0112 }); // no such SOP instance
    if (step.owner !== callingAeTitle) {
      return JSON.stringify({ status: 0x0110, errorComment: "step belongs to another station" });
    }
    if (step.dataset["00400252"].Value[0] !== "IN PROGRESS") {
      return JSON.stringify({ status: 0xC310, errorComment: "step is no longer in progress" });
    }
    Object.assign(step.dataset, dataset);
    return JSON.stringify({ status: 0 });
  });
```

Statuses the SCP sends itself: 0x0122 for an N-CREATE/N-SET of a SOP class not in
`normalizedSopClasses` (accepted only because the SCP accepts any abstract syntax) or sent on a
presentation context not accepted for that SOP class, 0x0117 for an N-SET without a Requested SOP
Instance UID, 0x0110 for a data set that cannot be decoded, 0x0213 for a data set over 4 MiB or
when too many callbacks are still running, and 0x0211 (unrecognized operation) for N-GET,
N-DELETE, N-ACTION and N-EVENT-REPORT (the last two reach the callback for a listed SOP class other
than MPPS, see [storage commitment](#storage-commitment-n-action--n-event-report)). A data set the callback won't get is read and dropped as it
arrives, never held in memory. The association stays usable after each.

`normalizedScu(destination, requestJson, options?, onLog?)` sends one N-CREATE or N-SET (or
N-ACTION or N-EVENT-REPORT) on an
association of its own: `requestJson` is `{command, sopClassUid, sopInstanceUid?, dataset?}`
(`dataset` standard DICOM JSON; absent or `null` sends none; an N-SET needs `sopInstanceUid`).
`options` are `{callingAeTitle?, calledAeTitle?, maxPduLength?, timeoutMs?, transferSyntaxes?}`.
It resolves `{status, sopInstanceUid, dataset, errorComment}` whatever the status (`dataset` is
`{}` when the response had none; `sopInstanceUid` is the request's when the response leaves it
out). It rejects for a bad request, a failed exchange (no association, the SOP class not accepted,
a timeout or cancel before the response) or a response about another SOP class or instance, or a
successful N-CREATE-RSP that doesn't name the instance it created. Once the response is in, a late
or failed association release is only logged: the result is never lost to it.

```js
const ris = { callingAeTitle: "CT1", calledAeTitle: "RIS", timeoutMs: 30000 };
const { status, sopInstanceUid } = await dcmnorm.normalizedScu("ris:104",
  JSON.stringify({ command: "N-CREATE", sopClassUid: "1.2.840.10008.3.1.2.3.3", dataset: inProgress }), ris);
await dcmnorm.normalizedScu("ris:104",
  JSON.stringify({ command: "N-SET", sopClassUid: "1.2.840.10008.3.1.2.3.3", sopInstanceUid, dataset: completed }), ris);
```

### Storage commitment (N-ACTION / N-EVENT-REPORT)

Storage Commitment Push Model (`1.2.840.10008.1.20.1`, PS3.4 J.3) is one N-ACTION, "will you keep
these instances?", and later one N-EVENT-REPORT with the answer, usually on an association that the
provider opens. Both go through the two functions above; `supportsStorageCommitment()` returns
`true` in a build that has them. List the SOP class in `normalizedSopClasses`, next to MPPS if you
take that too. Unlisted, it is refused at association negotiation.

`onNormalizedRequest` then gets `command: "N-ACTION"` with `actionTypeId` (1), or `command:
"N-EVENT-REPORT"` with `eventTypeId` (1 all committed, 2 failures exist), `dataset` being the Action
or Event Information. `sopInstanceUid` is the same for every request, `1.2.840.10008.1.20.1.1`; the
Transaction UID (0008,1195) tells requests apart. `normalizedScu` takes the same `command`,
`sopInstanceUid` and `actionTypeId` or `eventTypeId`, and rejects without them.

A provider answers the N-ACTION at once and sends the result when it has it, under the AE title the
request was sent to:

```js
const COMMITMENT = "1.2.840.10008.1.20.1";
const server = dcmnorm.startDicomServer(104, cacheDir, "ARCHIVE", null, null,
  onFind, onMove, onAssociationComplete, onLog, null, null,
  async (err, requestJson) => {
    const { command, callingAeTitle, calledAeTitle, dataset } = JSON.parse(requestJson);
    if (command !== "N-ACTION") return JSON.stringify({ status: 0x0211 });
    const address = addressOf(callingAeTitle); // your own list: the request doesn't say where to answer
    if (!address) return JSON.stringify({ status: 0x0110, errorComment: "unknown AE title" });
    queue.add(() => report(address, { callingAeTitle: calledAeTitle, calledAeTitle: callingAeTitle }, dataset));
    return JSON.stringify({ status: 0 });
  }, [COMMITMENT]);

async function report(address, aeTitles, asked) {
  const { kept, failed } = await check(asked["00081199"].Value); // items with 00081150 and 00081155
  const dataset = { "00081195": asked["00081195"] };
  if (kept.length) dataset["00081199"] = { vr: "SQ", Value: kept };
  if (failed.length) dataset["00081198"] = { vr: "SQ", Value: failed }; // each with a 00081197 reason
  await dcmnorm.normalizedScu(address, JSON.stringify({
    command: "N-EVENT-REPORT", sopClassUid: COMMITMENT, sopInstanceUid: "1.2.840.10008.1.20.1.1",
    eventTypeId: failed.length ? 2 : 1, dataset,
  }), { ...aeTitles, timeoutMs: 30000 });
}
```

A sender does the reverse: `normalizedScu` with the N-ACTION, and a server whose
`onNormalizedRequest` takes the N-EVENT-REPORT.

- Roles (PS3.7 D.3.3.4): an N-EVENT-REPORT comes from the provider, so `normalizedScu` proposes the
  SCP role for its side. It rejects if the peer refuses that. If the peer accepts the SOP class but
  doesn't answer the proposal, the report is sent all the same, and `onLog` says so. The server
  accepts whichever roles are proposed for a listed SOP class.
- `normalizedScu` ends its association after the response, so it doesn't take a result that the
  provider tries to send on the association of the N-ACTION. A provider has to be able to use
  another one.
- Statuses the server sends itself, besides those above: 0x0117 for a request without a SOP Instance
  UID, 0x0123 for an N-ACTION without an Action Type ID, 0x0113 for an N-EVENT-REPORT without an
  Event Type ID, and 0x0211 for an N-CREATE or N-SET of this SOP class. The 4 MiB limit leaves room
  for some 30,000 instances in one request.

### MPR (Multiplanar Reformation)

- `buildVolume(filePaths: string[]): Promise<DicomVolumeHandle>` — reads and decodes every slice
  of a parallel stack (e.g. one CT/MR/PT series), spatially re-sorted by `ImagePositionPatient`
  regardless of input order.
  - Enhanced multi-frame objects work too: a single Enhanced CT/MR/PET file is a whole volume.
    Each frame's Plane Position, Plane Orientation and Pixel Measures functional groups and its
    own rescale are used. Frames that repeat a position are skipped (later temporal positions or
    echoes): the first in file and frame order is kept.
  - A gantry-tilted stack, whose slice origins drift within the slice plane, is desheared onto an
    orthogonal grid that covers every slice. `rows`/`cols` can then exceed the source images.
  - Rejects fewer than 2 slices, mismatched Rows/Columns, or a non-parallel stack.
  - This is the expensive step. Build once per series and keep the returned handle resident (e.g.
    in a volume cache), so every later `reformat()` call is cheap.
- `DicomVolumeHandle` — an opaque, read-only handle around the built volume:
  - getters: `rows`, `cols`, `numSlices`, `nativeBasis` (`[rowDir(3), colDir(3)]`, the volume's own
    acquisition-native orientation — a reasonable seed for an "axial" reformat), `center`
    (`[x,y,z]` LPS mm, the volume's physical center), `minSpacingMm` (its smallest voxel
    dimension, a reasonable default output spacing), `modality`, `frameOfReferenceUid`,
    `seriesInstanceUid`, `studyInstanceUid` (from the files, or `null`), `gantryTiltDeg`,
    `desheared`, `irregularSpacing`, `voxelToPatient` (row-major 4x4, `(col, row, slice, 1)` to LPS mm)
  - `reformat(options): Promise<RenderedFrame>` — resamples one plane through the volume and
    encodes it exactly like `renderFrame`'s output shape, so callers reuse their existing
    image-display code path. `options`: `{ origin: number[3], rowDir: number[3], colDir: number[3],
    outputWidth, outputHeight, spacingMm, windowCenter?, windowWidth?, format?: 'jpeg'|'png',
    jpegQuality?, interpolation?: 'trilinear'|'nearest', slabThicknessMm?, slabProjection?:
    'mip'|'minip'|'average', region?: { x, y, width, height } }`. `region` reformats only that
    sub-rectangle of the `outputWidth` x `outputHeight` plane grid (same spacing and orientation;
    the result is the region's size, and only its pixels are sampled). `interpolation` defaults to `'trilinear'`; use `'nearest'` (faster)
    for a live-drag preview frame. `slabThicknessMm` (default 0, an infinitely-thin plane) turns on
    a thick-slab reformat centered on `origin`, combined per `slabProjection` (default `'mip'`).
  - `exportTexture(options?): Promise<TextureExportResult>` — see
    [Texture export](#texture-export) below.
  - `renderVolume(options?): Promise<RenderedFrame>` — 3D volume rendering (CPU ray casting, all
    cores) of the whole volume, encoded like `reformat()`. `options` (all optional; the same set as
    the CLI's `--vr` flags and every other binding): `{ mode?: 'composite'|'mip'|'minip'|'average',
    view?: 'anterior'|'posterior'|'left'|'right'|'superior'|'inferior', rotationDeg?: [yaw, pitch,
    roll], orbitDeg?, center?: number[3], spacingMm?, zoom?, outputWidth?, outputHeight?, maxDim?,
    stepMm?, preset?: 'ct-bone'|'ct-soft-tissue'|'ct-lung'|'ct-angio'|'mr-default',
    transferFunction?: 'VALUE:R,G,B,A;...', shading?, perspectiveFovDeg?, cropVoxels?: number[6],
    cropMm?: number[6], windowCenter?, windowWidth?, background?: '#RRGGBB'|'R,G,B',
    interpolation?, format?: 'jpeg'|'png'|'raw', jpegQuality? }`. `mode` defaults to `'composite'`
    (color, through a transfer function - a `preset`, default `ct-bone` for CT and `mr-default`
    otherwise, or a custom `transferFunction` whose VALUE is in modality units or `'40%'` of the
    value range and whose A is opacity per mm), composited over `background`. `mip`/`minip`/
    `average` are grayscale and take `windowCenter`/`windowWidth`. `view` is where the viewer stands
    (`'anterior'`: patient's right on the image left, head up); `orbitDeg` spins a turntable. The
    default output frames the whole (cropped) volume at its smallest voxel spacing. See
    [docs/cli.md](../../docs/cli.md#render-a-3d-volume-rendering---vr) for details.
  - `renderVolumePixels(options?): Promise<RenderedVolumePixels>` — the same rendering unencoded:
    `{ width, height, samplesPerPixel, data }`, gray (1) for the projections or straight-alpha RGBA
    (4, transparent where rays miss) for composite.

### Registration

Every matrix is 16 numbers, row-major, mapping MOVING patient LPS mm to FIXED patient LPS mm
(`p_fixed = M * [x, y, z, 1]`). That is the DICOM Spatial Registration convention, with the item's
Frame of Reference the moving one and the REG's own the fixed one, so a result goes into
`writeSpatialRegistration` unchanged. Volumes are `buildVolume` handles. The algorithm is described
in [the CLI docs](../../docs/cli.md#register-two-volumes).

- `registerVolumes(fixed, moving, options?, cancel?: RegistrationCancelToken): Promise<RegistrationResult>`
  - What it does: rigid 6-DOF registration of any CT/MR/PT pairing.
  - `options`:
    - `metric` (`'auto'` | `'ncc'` | `'mattes-mi'`)
    - `fixedModality` / `movingModality`: override the files' Modality
    - `initialMatrix` (number[16]): a starting moving -> fixed transform
    - `initialize` (`'translation'` default | `'centroid'` | `'none'` | `'multi'`): used without
      `initialMatrix`, except `'multi'`: several starts (the `initialMatrix` and `starts` given,
      the translation estimate, the body centroids, identity), the best plausible one refined
    - `starts` (number[16][]): extra starting matrices; implies `'multi'`
    - `maxRotationDeg` (default 30; 0 for no limit): a larger rotation is `'poor'`, `plausible: false`
    - `levelsMm` (default `[8, 4, 2]`)
    - `maxIterations` (per level, default 40)
    - `timeLimitMs` (default 30000)
    - `mask` (`'auto'` | `'none'`)
    - `roiMinMm` / `roiMaxMm`: a box in fixed patient coordinates
    - `histogramBins` (32), `maxSamples` (100000), `maxMemoryBytes` (256 MiB; a level that would
      exceed it is coarsened, and one that would need more than 16 mm fails the call)
  - Result fields:
    - `matrix`, `rotationDeg` and `translationMm` (of the matrix), `centerMm`
    - `metric`, `metricValue`, `initialMetricValue`, `normalizedMetric`, `overlapFraction`
    - `quality` (0..1) and `qualityLabel` (`'good'` | `'fair'` | `'poor'`), from `bodyMetric` (the
      metric where both bodies are, so FOV truncation and cropping don't count against it) and
      `bodyOverlapFraction`, lowered when the result isn't a local optimum
    - `rotationAngleDeg`, `plausible`
    - multi-start: `consistent` (absent for one start): true when a start that began 40 mm or more
      from the best one converged within 3 mm of it, false when other starts ran and none of them
      agrees. When only nearer ones agree, or no other start gave a result, and no start ended
      elsewhere with a metric within a fifth of the best one's, a result that isn't "poor" has to be
      found again from a little way off (12 to 25 mm, up to 45 mm in z) along x, y and z. False
      doesn't mean wrong: scans with less than about 60 mm in common are too short for that test,
      thin slabs and small parts often fail it, and it is false when the time limit ended the test
      (`stopReason` is the result's own). True is no proof: two scans with no anatomy in common can
      pass, above all two PET scans
    - `starts[]`: `start` (`'matrix'` | `'translation'` | `'centroid'` | `'none'` | `'start-<n>'`),
      `matrix`, `normalizedMetric`, `quality`, `qualityLabel`, `rotationAngleDeg`, `plausible`,
      `agrees`, `refined`
    - `iterations`, `metricEvaluations`, `levels[]`, `initialization`
    - `converged`, `stopReason` (`'converged'` | `'max-iterations'` | `'time-limit'`)
    - `timingMs`, `workingBytes`
  - Rejects when a volume was released, when there are no body voxels or no overlap, on invalid
    options, and when cancelled (the message starts "registration cancelled"). Results are
    deterministic across runs and thread counts.
- `new RegistrationCancelToken()`: `.cancel()`, `.cancelled`.
- `estimateTranslation(fixed, moving, options?): Promise<TranslationEstimate>`
  - What it does: the fast translation-only estimate, which also seeds `registerVolumes`.
  - `options`: `fixedModality`, `movingModality`, `minOverlapMm` (60), `maxShiftMm`,
    `minOverlapFraction` (0.4: the smallest overlap is 40% of the shorter scan, 20 to
    `minOverlapMm`; when only `minOverlapMm` is given it is used exactly; 0 turns it off).
  - Result: `matrix`, `translationMm`, `confidence`, `peakCorrelation`, `secondPeakCorrelation`
    (the best score more than 20 mm from the answer, 0 when there is none), `overlapMm`,
    `profiles`, `channelAgreement`, `xyCorrelation`, `minOverlapMm`, `timingMs`.
  - `confidence` is 0..1. Below 0.3, fall back to capture-on-link. Most wrong answers stay below.
    **Not so for short scans taken at different heights**, about 50 to 110 mm long and sharing
    little or nothing: there more than half of the answers with 0.3 or more can be wrong, some with
    1.0. Don't use the estimate alone there: check the result, or use capture-on-link. A wrong
    answer can also have more when a small `maxShiftMm` left out the right one. It always stays
    below 0.3 when the search was too narrow to tell: no shift more than 20 mm from the answer was
    tried, or the answer is within 10 mm of the last one tried. Often low across modalities even
    when right, because the body's outline alone may not tell one height from another.
- `readSegmentation(filePath): Promise<string>`
  - What it does: describes a segmentation (SEG `.66.4`, or label map `.66.7`) from its header, as a
    JSON string: its segments with their codes and colours, the images it was made from, and the
    segment and place of every frame. The form is that of
    [`dcmnorm --seg-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#describe-a-segmentation-with---seg-info).
  - Rejects any other SOP Class.
- `readSegmentationFrames(filePath, frames: number[]): Promise<Buffer>`
  - What it does: the pixels of these frames (from 0), one frame after the other, each row by row:
    0 or 1 (binary), 0 to `maxFractionalValue` (fractional) or segment numbers (label map), in
    `bytesPerPixel` bytes each. Only the bytes of these frames are read.
- `writeSegmentation(specJson: string, sourcePaths: string[], data: Buffer, outputPath?): Promise<{ sopInstanceUid, seriesInstanceUid, data? }>`
  - What it does: writes a segmentation of a description ([its members](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#write-a-segmentation-with---seg-create)),
    the images that it is of (only their headers are read) and the pixels, one frame after the other
    as `readSegmentationFrames` gives them. The JSON of `readSegmentation` is such a description.
  - `data` in the result is the file's bytes when there is no `outputPath`.
  - Rejects a description or pixels that make no segmentation, with what is wrong.
- `readParametricMap(filePath): Promise<string>`
  - What it does: describes a parametric map (`1.2.840.10008.5.1.4.1.1.30`) from its header, as a JSON string:
    its maps with their quantity and unit, the images it was made from, and the place of every frame. The form
    is that of [`dcmnorm --pm-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#describe-a-parametric-map-with---pm-info).
  - Rejects any other SOP Class.
- `readParametricMapFrames(filePath, map: number, frames: number[]): Promise<Float32Array>`
  - What it does: the values of these frames in map `map` (both from 0), in the map's unit, one frame after
    the other and each row by row. NaN where there is no value. Only the bytes of these frames are read.
- `writeParametricMap(specJson: string, sourcePaths: string[], values: Float32Array | Float64Array, outputPath?): Promise<{ sopInstanceUid, seriesInstanceUid, data? }>`
  - What it does: writes a parametric map of a description ([its members](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#write-a-parametric-map-with---pm-create)),
    the images that it is of (only their headers are read) and the values in the map's unit, one frame after
    the other. The JSON of `readParametricMap` is such a description.
- `readCadReport(filePath): Promise<string>`
  - What it does: describes a Mammography CAD report as a JSON string: what an algorithm marked, on which image and
    where, and what it looked for. The form is that of [`dcmnorm --cad-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#cad-reports).
  - Rejects any other SOP Class.
- `writeCadReport(specJson: string, sourcePaths: string[], outputPath?): Promise<{ sopInstanceUid, seriesInstanceUid, data? }>`
  - What it does: writes one of [such a description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#cad-reports) and of the mammograms that it is of (only their headers are
    read).
- `readStructureSet(filePath): Promise<{ json, points, offsets }>`
  - What it does: reads an RT Structure Set. `json` is [its description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#structure-sets):
    the regions, and the type and the image of every contour. `points` is a `Float64Array` with x, y and z of
    all points (mm in the patient), `offsets` a `Uint32Array` with where each contour begins, counted in
    points, and where the last one ends.
  - Rejects any other SOP Class.
- `writeStructureSet(specJson: string, sourcePaths: string[], points: Float64Array, offsets: Uint32Array, outputPath?): Promise<{ sopInstanceUid, seriesInstanceUid, data? }>`
  - What it does: writes a structure set of what `readStructureSet` gives, or of a new description, and of
    the images that it is about.
- `readSurfaceSegmentation(filePath): Promise<{ json, points, triangles }>`
  - What it does: reads a surface segmentation. `json` is [its description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#surface-segmentations):
    the segments and their surfaces. `points` is a `Float32Array` with x, y and z of all points (mm in the
    patient), `triangles` a `Uint32Array` with three points for each triangle, counted from 0.
  - Rejects any other SOP Class.
- `writeSurfaceSegmentation(specJson: string, sourcePaths: string[], points: Float32Array, triangles: Uint32Array, outputPath?): Promise<{ sopInstanceUid, seriesInstanceUid, data? }>`
  - What it does: writes what `readSurfaceSegmentation` gives, or a new description and its surfaces.
- `readAnnotations(filePath): Promise<{ json, points, offsets }>`
  - What it does: reads slide annotations (Microscopy Bulk Simple Annotations). `json` is [their description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#slide-annotations):
    the groups, with how many shapes of which type each has. `points` has the column and row of all points (x, y
    and z in mm when `dimensions` is 3), `offsets` where each shape begins, counted in points, and where the last
    one ends.
  - Rejects any other SOP Class.
- `writeAnnotations(specJson: string, sourcePaths: string[], points: Float64Array, offsets: Uint32Array, outputPath?): Promise<{ sopInstanceUid, seriesInstanceUid, data? }>`
  - What it does: writes what `readAnnotations` gives, or a new description and its shapes. `sourcePaths` is the
    one image that they are on, the base level of the slide.
- `readSpatialRegistration(filePath): Promise<string>`
  - What it does: a Spatial Registration object (`.66.1`, or the pre/post matrices of a
    Deformable `.66.3`) as a JSON string.
  - Top-level fields: `frameOfReferenceUid` (the REG's own registered frame), the SOP, series,
    study and patient identifiers, `contentLabel`, `contentDate`, `deformable`.
  - `registrations[]`: `frameOfReferenceUid`, `matrix` (the item frame -> REG frame, composed over
    its Matrix Sequence in order), `matrixType`, `matrices[]`, `registrationType`, `comment`,
    `referencedImages[]`, `isIdentity`.
  - Also `referencedSeries[]` (the Common Instance Reference) and `warnings[]` (IOD problems).
  - Rejects any other SOP Class.
- `writeSpatialRegistration(specJson: string, outputPath?): Promise<{ json, dataset, sopInstanceUid, seriesInstanceUid, data? }>`
  - What it does: builds a conformant REG in the fixed study. Item 1 holds the fixed Frame of
    Reference with the identity, item 2 the moving one with `matrix`.
  - Spec fields:
    - `matrix`, `matrixType` (`'RIGID'` default, validated orthonormal; `'RIGID_SCALE'`; `'AFFINE'`)
    - `registrationType` (`'auto'` → DCM 125024 | `'manual'` → 125025 | `'identity'` → 125021)
    - `fixed` / `moving`: `{ frameOfReferenceUid, studyInstanceUid, seriesInstanceUid, instances?: [{ sopClassUid, sopInstanceUid }] }`
    - `copyPatientStudyFrom`: a path to one fixed-study file
    - `patient` / `study` overrides
    - `sopInstanceUid`, `seriesInstanceUid` (generated when omitted), `seriesNumber` (9902),
      `seriesDescription`, `instanceNumber`, `contentLabel`, `contentDescription`,
      `contentCreatorName`, `manufacturer`, `comment`
  - Returns:
    - `json`: the object in `readSpatialRegistration`'s form
    - `dataset`: standard PS3.18 DICOM JSON, ready for `writeJson`
    - `data`: the Part 10 bytes, when `outputPath` is omitted
  - Rejects specs that would not make a conformant object, for example fixed and moving in one
    Frame of Reference, or a non-rigid `'RIGID'` matrix.

### Frames: index and decode single frames

Where every frame of a file is, and one frame decoded without reading the rest of the file: the
same API as the WebAssembly package's `indexFrames` / `FrameDecoder` (same index, same decoded
bytes, same error codes; `bindings/wasm/test/frames-parity.mjs` checks it), over a path or a
Buffer.

- `indexFrames(source, options?: { window?, useOffsetTables? }): Promise<FrameIndex>` (`dcmnorm.js`)
  — reads the header and, for encapsulated Pixel Data, the Extended / Basic Offset Table when it
  validates, else bounded windowed reads of the fragment item headers (`window` bytes each,
  default 4 MiB). Pixel data is never read from a path. `useOffsetTables: false` always scans
  (the recovery path when a span from an offset table turned out wrong). `FrameIndex`: `{ version:
  1, pixel: PixelFacts | null, pixelDataOffset, valueOffset, valueLength, complete, method:
  'native' | 'eot' | 'bot' | 'scan' | null, spans: Float64Array | null ([offset0, length0, ...],
  absolute file offsets), fragments, unsupported: 'bitpacked' | 'byteswapped' |
  'fragments_ambiguous' | 'no_pixel_data' | null, values: { slope, intercept, windowCenter,
  windowWidth (Float64Array per frame, NaN = absent), invert } | null (colour), header: Buffer
  (the bytes before Pixel Data; empty without it) }`. `PixelFacts` is the layout a decoder needs
  (`transferSyntaxUid`, `rows`, `columns`, `samplesPerPixel`, `bitsAllocated`, `bitsStored`,
  `highBit`, `pixelRepresentation`, `photometricInterpretation`, `planarConfiguration`,
  `numberOfFrames`, `encapsulated`, `hasIccProfile`, `hasModalityLutSequence`, `byteSwapped`,
  and `overlayInPixels: true` if an overlay lies in the bits above `bitsStored`).
- `decodeFrame(source, frame = 0, options?: { index? }): Promise<{ width, height, sampleFormat,
  data }>` (`dcmnorm.js`) — frame `frame` (0-based) as stored samples (`'uint16'` / `'int16'`
  grey, little-endian, masked to BitsStored and sign-extended (JPEG 2000: to the depth of the codestream if that is greater); no rescale or window applied) or
  `'rgba8'`. Reads only that frame's span of a file, off the main thread. Pass `index` (from
  `indexFrames` of the same source) to decode many frames without re-indexing; without it, a
  `bad_span` from offset-table spans re-indexes by scanning once.
- `new FrameDecoder(pixel: PixelFacts)` — synchronous: `width`, `height`, `sampleFormat`,
  `frameBytes`, `warning`, `decodeInto(span, out)` (into a `Uint8Array` of `frameBytes`) and
  `decode(span): Buffer`, `span` being the bytes of one `spans` entry. Keeps its scratch buffer
  between frames. `warning` says what was wrong with the last frame, which was decoded nevertheless,
  and is null if nothing was: `"end_marker_missing"` (a JPEG 2000 codestream that lacks only its end marker; the samples are right),
  `"bit_depth_uncertain"` (samples deeper than BitsStored, given as the JPEG 2000, JPEG or JPEG-LS codestream has them; the header's window may be about other values),
  `"color_order_uncertain"` (RGB packed into one 24-bit JPEG 2000 component; red and blue may be swapped),
  `"completeness_unknown"` (it can't be told whether image data is missing) or `"image_data_missing"` (part of the JPEG 2000 image data isn't there: less detail than there should be, or blank
  parts, so say so wherever it is shown). A frame that is cut off gives this too, if a tile-part of it is there in
  full; transcoding such a frame is an error.
  `decodeFrame`'s result has it too, and so have the texture exports (`layerWarnings` for each layer).
- `frameDecoderSupport(pixel): { supported, reason }` — whether `FrameDecoder` handles the layout
  (`reason`: `'bits_allocated'`, `'samples_per_pixel'`, `'photometric'`, `'transfer_syntax'`).
- `singleFrameObject(header, frameIndex, span, pixel): Buffer` — one frame as its own 1-frame
  Part 10 object (the header with only that frame's per-frame item, NumberOfFrames 1), for
  `renderFrame` and the other whole-object APIs.

Errors are plain `Error`s with a `code`: `DV_FRAMES_IMPOSSIBLE` (a NumberOfFrames the Pixel Data
can't hold), `DV_FRAMES_IO` (reading the file failed), `DV_FRAMES_INVALID` (not a readable Part 10
file, or a deflated one), `DV_FRAME_ARGUMENT` (a bad option, facts or frame number),
`unsupported:<reason>` (a layout the decoder leaves to `renderFrame`, e.g. 32-bit RT Dose, or a
J2K codestream that disagrees with the header: `unsupported:codestream_mismatch`), `bad_span`
(not one frame's bytes: re-index with `useOffsetTables: false`), `output_size` (`out` is not
`frameBytes` long) and `codec` (the codec failed, or "frame too large": a frame decodes to at
most 2 GiB - 1 bytes, so a header claiming e.g. 65535 x 65535 RGB is refused before anything is
allocated).

```js
const { indexFrames, decodeFrame } = require("dcmnorm");
const index = await indexFrames("cine.dcm");
const { width, height, sampleFormat, data } = await decodeFrame("cine.dcm", 100, { index });
const samples = new Uint16Array(data.buffer, data.byteOffset, data.length / 2); // sampleFormat 'uint16'
```

### Texture export

Packs a volume, a single frame, or several independent frames as a lossless, GPU-upload-ready
payload (16-bit samples, row-major, optionally gzip-compressed) instead of an 8-bit windowed
render — the client does its own window/level and oblique reslicing in a GPU shader instead of
round-tripping to the server per interaction. Mirrors the CLI's `--output-type texture`/`.gputex`
(`exportTexture`/`exportFrameTexture`) — see the [CLI docs](../../docs/cli.md#export-a-gpu-texture-gputex)
and `dcmnorm::dicom_io::texture_export`'s own module doc for the full format contract.

- `DicomVolumeHandle.exportTexture(options?: { targetMaxDim?, compression?: 'gzip'|'none', windowCenter?, windowWidth? }): Promise<TextureExportResult>`
  — packs the volume's own NATIVE voxel lattice (not a resampled oblique plane — that's
  `reformat()`). `targetMaxDim` caps the longest of width/height/depth, proportionally
  downsampling (trilinear) if the native volume exceeds it; omitted means full native resolution.
  `compression` defaults to `'gzip'`. `windowCenter`/`windowWidth` are purely informational,
  carried through to the result for the client's initial render — the exported samples are never
  windowed.
- `exportFrameTexture(filePath, options?: { frameIndex?, targetMaxDim?, compression?, windowCenter?, windowWidth? }): Promise<TextureExportResult>`
  — packs one decoded 2D frame as a depth-1 "1-slice volume" texture, so a large diagnostic 2D
  image (DX/CR/mammography) can reuse the same client GPU texture/shader pipeline as an MPR
  volume. `frameIndex` defaults to 0.
- `exportFrameStackTexture(sources: FrameStackSource[], options?: { compression?, windowCenter?, windowWidth? }): Promise<TextureExportResult>`
  — packs several independent original frames (no resampling, no cross-layer interpolation, no
  physical geometry) as one texture-array upload: a cine/multiframe instance supplies one source
  with several `frameIndices` (its file is parsed once), a multi-image series supplies one source
  per instance file (`frameIndices` defaulting to `[0]`). `FrameStackSource` is `{ filePath,
  frameIndices?: number[] }`. The result's layer order is the flattened source order followed by
  each source's own `frameIndices` order — callers must supply sources in the exact order the
  client's own frame/instance index expects. `layerWindowCenters`/`layerWindowWidths` are each
  frame's own window, as `exportFrameTexture` gives it: the file's, else that frame's range (so the
  brightness can vary between the frames of a file without a window). `layerWindowFromRange` says
  which are a range (`defaultWindowFromRange`: the default window): narrower than 1, such a window is
  `LINEAR_EXACT`. This has no CLI equivalent —
  it's Node-bindings-only.
- `TextureExportResult`: `{ contentKind: 'volume'|'image2d'|'framestack', sampleFormat:
  'int16'|'uint16', compression: 'none'|'gzip', lossless, width, height, depth, rescaleSlope,
  rescaleIntercept, rowSpacingMm, colSpacingMm, sliceSpacingMm, origin: number[3], rowDir:
  number[3], colDir: number[3], normalDir: number[3], defaultWindowCenter?, defaultWindowWidth?,
  defaultWindowFromRange,
  nativeWidth, nativeHeight, nativeDepth, downsampled, payloadBytesRaw, payloadBytesStored, data:
  Buffer }`. `texel * rescaleSlope + rescaleIntercept` recovers the physical value (e.g. HU).
  Geometry fields (`rowSpacingMm`/`origin`/`rowDir`/etc.) carry no meaning for `contentKind:
  'framestack'` — only `'volume'` makes a real spatial claim.

All return values that carry data are JSON strings — parse them JS-side. This
sidesteps a napi-rs constraint (`Task::JsValue` requires `TypeName`, which
`serde_json::Value` doesn't implement) and matches how the CLI already talks
JSON everywhere else in this project.

Every entry point runs through `catch_unwind` (see `guarded()` in `src/lib.rs`):
DICOM files come from arbitrary, sometimes-malformed vendor equipment, and unlike
a subprocess call, a panic in an in-process addon takes the whole host process
down unless it's caught at the FFI boundary. A stack overflow can't be caught, so at most 64
sequences can be inside each other, in DICOM, JSON and a `DicomDataset`; more are an ordinary error.

## Packaging

Published to npm by the [`Build and release`](../../.github/workflows/release.yml) workflow on
every `v*.*.*` release tag, with the release version, in the per-platform layout esbuild and the
napi-rs projects use:

| Package | Contents |
| --- | --- |
| `dcmnorm` | `index.js` (the loader), `index.d.ts`, README, LICENSE; `optionalDependencies` on the five below |
| `@dcmnorm/linux-x64-gnu` | `dcmnorm-node.linux-x64-gnu.node` only (`os: linux`, `cpu: x64`, `libc: glibc`) |
| `@dcmnorm/linux-arm64-gnu` | `dcmnorm-node.linux-arm64-gnu.node` only (`os: linux`, `cpu: arm64`, `libc: glibc`) |
| `@dcmnorm/darwin-arm64` | `dcmnorm-node.darwin-arm64.node` only (`os: darwin`, `cpu: arm64`) |
| `@dcmnorm/darwin-x64` | `dcmnorm-node.darwin-x64.node` only (`os: darwin`, `cpu: x64`) |
| `@dcmnorm/win32-x64-msvc` | `dcmnorm-node.win32-x64-msvc.node` only (`os: win32`, `cpu: x64`) |

npm skips the optional dependencies whose `os`/`cpu`/`libc` don't match, so an install downloads
one addon (about 9 MB packed, 26 MB unpacked on Linux x64). `index.js` (generated by napi-rs)
first tries a `dcmnorm-node.<platform>.node` next to itself, which is what a local build produces,
then `@dcmnorm/<platform>`. napi-rs names platform packages `<name>-<platform>`, so
`npm run build` (and `build-in-docker.sh`) runs `node prepare-npm.js --fix-loader` to rewrite the
generated requires to the `@dcmnorm` scope; CI fails if a committed `index.js` misses that.

`prepare-npm.js` lays the packages out for a release (`--artifacts <dir>` with every platform's
`.node`) and checks them with `npm pack --dry-run`: exact file lists, versions and
`optionalDependencies` in step. Pull requests run it with `--placeholder` (empty stand-in addons),
so the package metadata can't drift between releases. No `.node` file is committed; `npm/`,
`artifacts/` and the copied `LICENSE` are build outputs (`.gitignore`).

How each addon is built (Rust and a linker are all it takes; the codecs are the same everywhere):

- **Linux** (x64 on `ubuntu-24.04`, arm64 on `ubuntu-24.04-arm`): `build-in-docker.sh` builds in a
  `node:22-bullseye-slim` container (glibc 2.31, GCC 10), so the addon needs at most GLIBC 2.31 /
  GLIBCXX 3.4.28; the script fails if a newer symbol version sneaks in, then runs `test/smoke.js`
  and `load-check.js` inside the container. A plain `npm run build` links the host's glibc and is
  for local iteration only.
- **macOS** (arm64 on `macos-15`, deployment target 11.0; x64 on `macos-15-intel`, 10.15) and
  **Windows** (`windows-latest`, MSVC): `npx napi build --platform --release --target <target>`,
  then `node prepare-npm.js --fix-loader` and `load-check.js`.

Publishing setup (npm org, trusted publisher, the `NPM_PUBLISH` variable):
[`packaging/README.md`](../../packaging/README.md).
