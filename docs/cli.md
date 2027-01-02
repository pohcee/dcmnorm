# dcmnorm CLI

## dcmnorm CLI Usage

Examples use the sample fixtures in [`test/files/`](../test/files/). When working from a source checkout without installing, substitute `cargo run -p dcmnorm-cli --` for `dcmnorm`.

Get the full option reference from either help form:

```bash
dcmnorm -h
dcmnorm --help
```

Command shape:

```text
dcmnorm [OPTIONS] [INPUT]... [OUTPUT]
```

`dcmnorm` infers the conversion direction from the input and output file types:

- DICOM input + JSON output, or no output, runs DICOM to JSON
- DICOM input + DICOM output with `--transfer-syntax <UID>` runs DICOM to DICOM transcoding
- DICOM input + `.png` / `.jpg` / `.jpeg` / `.raw` output runs DICOM frame rendering
- JSON input + DICOM output runs JSON to DICOM (requires an output path)

### Options reference

Positional arguments - a single trailing list, split by convention rather than as two separate
flags (shell globs work as usual, since the shell expands them before `dcmnorm` ever sees them):

- 0 or 1 path: `[INPUT]`, with OUTPUT defaulting to stdout JSON - e.g. `dcmnorm in.dcm`
- 2 paths: `[INPUT] [OUTPUT]` - e.g. `dcmnorm in.dcm out.png`
- 3+ paths, no `--mpr`: every path is an independent `[INPUT]`, each processed on its own (same
  as piping via `-I`/`--stdin-paths` - see [Batch mode](#batch-mode-with--i----stdin-paths-or-a-file-list) below) -
  e.g. `dcmnorm *.dcm --set SOPClassUID=... --overwrite`
- 2+ paths with `--mpr`: every path but the last is an `[INPUT]` slice combined into one volume,
  the last is `[OUTPUT]` - see [Render a Multiplanar Reformation (MPR)](#render-a-multiplanar-reformation-mpr)
- 2+ paths with `--vr`: the same split as `--mpr` - see
  [Render a 3D volume rendering (`--vr`)](#render-a-3d-volume-rendering---vr)

General:

- `-h`, `--help`
- `-V`, `--version`
- `--list-transfer-syntaxes`
- `--check-dicom`
- `--check-dicom-logic` / `--strict`
- `--jpeg2000-codec <auto|openjpeg|kakadu>`
- `--verbose`
- `-I`, `--stdin-paths`
- `--filter <KEY>`
- `--overwrite`
- `--input-type <dicom|json>`
- `--output-type <dicom|json|raw|png|jpeg|mpeg4|texture>`

DICOMDIR (a command of its own, see [Write a DICOMDIR](#write-a-dicomdir)):

- `dcmnorm dicomdir <ROOT> [--file-set-id <ID>] [-o <PATH>] [--json] [--sop-instance-uid <UID>] [--creation-date <YYYYMMDD>]`
- `dcmnorm dicomdir --from-json <MANIFEST> [ROOT] [-o <PATH>] [...]`
- `dcmnorm dicomdir --assign-ids <SOURCE>... [--id-root <PATH>] [--patient-folders <auto|always|never>]`

Registration (see [Register two volumes](#register-two-volumes)):

- `--register` (the paths are `FIXED MOVING [OUTPUT]`)
- `--register-metric <auto|ncc|mattes-mi>`
- `--register-translation-only`
- `--register-multi`
- `--register-time-limit-ms <MS>`
- `--register-levels <MM,...>`
- `--write-registration` (the paths are `SPEC OUTPUT`; see [Write a Spatial Registration from a spec](#write-a-spatial-registration-from-a-spec))

DICOM editing:

- `--set <KEY=VALUE>`
- `--remove <KEY>`
- `--remove-private-tags`

JSON conversion:

- `--format <flat|standard>`
- `--keys <name|hex>`
- `--bulk-data <inline|uri>`
- `--bulk-data-source [<SOURCE>]`

DICOM transcoding:

- `--transfer-syntax <UID>`

Rendering:

- `--render-frame <N>`
- `--region <X,Y,W,H>`
- `--render-all-frames`
- `--render-fps <FPS>`
- `--no-modality-lut`
- `--no-voi-lut`
- `--no-icc-profile`
- `--window-center <FLOAT>`
- `--window-width <FLOAT>`
- `--jpeg-quality <1-100>`
- `--output-width <PIXELS>`
- `--output-height <PIXELS>`
- `--scale-max-size <PIXELS>`
- `--redact-box <X,Y,W,H>`
- `--redact-color <R,G,B|#RRGGBB>`
- `--pad`
- `--pad-color <R,G,B|#RRGGBB>`
- `--no-overlays`
- `--overlay-index <N>`
- `--overlay-color <R,G,B|#RRGGBB>`

MPR (Multiplanar Reformation):

- `--mpr <axial|coronal|sagittal|YAW,PITCH,ROLL>`
- `--mpr-origin <X,Y,Z>`
- `--mpr-depth <MM>`
- `--mpr-spacing <MM>`
- `--mpr-thickness <MM>`
- `--mpr-projection <mip|minip|average>`

Whole Slide Imaging (WSI):

- `--wsi`
- `--wsi-level <N>`
- `--wsi-focal-plane <N>`
- `--wsi-optical-path <N>`
- `--wsi-background <R,G,B|#RRGGBB>`
- `--no-wsi-stitch`

Volume Rendering (3D):

- `--vr <mip|minip|average|composite>`
- `--vr-view <anterior|posterior|left|right|superior|inferior>`
- `--vr-rotate <YAW,PITCH,ROLL>`
- `--vr-center <X,Y,Z>`
- `--vr-spacing <MM>`
- `--vr-zoom <FACTOR>`
- `--vr-step <MM>`
- `--vr-preset <ct-bone|ct-soft-tissue|ct-lung|ct-angio|mr-default>`
- `--vr-tf <VALUE:R,G,B,A;...>`
- `--vr-shading <on|off>`
- `--vr-perspective <DEGREES>`
- `--vr-crop <C0:C1,R0:R1,S0:S1>`
- `--vr-crop-mm <X0:X1,Y0:Y1,Z0:Z1>`
- `--vr-background <R,G,B|#RRGGBB>`
- `--vr-turntable <N>`
- `--vr-turntable-axis <vertical|horizontal>`

Texture Export:

- `--texture-max-dim <N>`
- `--texture-compression <none|gzip>`

Histogram:

- `--histogram`
- `--histogram-bins <N>`
- `--histogram-frame <N>`
- `--histogram-min <FLOAT>`
- `--histogram-max <FLOAT>`

Frames (see [Index the frames of a file](#index-the-frames-of-a-file-with---index-frames)):

- `--index-frames`
- `--index-frames-scan`
- `--wsi-layout` (see [Describe a slide's tile layout](#describe-a-slides-tile-layout-with---wsi-layout))

Segmentations (see [Describe a segmentation](#describe-a-segmentation-with---seg-info),
[Export a segmentation as a volume](#export-a-segmentation-as-a-volume-with---seg-export),
[Write a segmentation](#write-a-segmentation-with---seg-create), [Structure sets](#structure-sets),
[Surface segmentations](#surface-segmentations) and [Slide annotations](#slide-annotations)):

- `--seg-info`
- `--seg-export`
- `--segment <N[,N...]>`
- `--seg-create`
- `--seg-convert`
- `--seg-type <binary|fractional|labelmap|rtstruct|surface>`
- `--seg-description <JSON_FILE>`

Parametric maps (see [Describe a parametric map](#describe-a-parametric-map-with---pm-info),
[Export a parametric map as a volume](#export-a-parametric-map-as-a-volume-with---pm-export) and
[Write a parametric map](#write-a-parametric-map-with---pm-create)):

- `--pm-info`
- `--pm-export`
- `--pm-map <N>`
- `--pm-create`
- `--pm-description <JSON_FILE>`

CAD reports (see [CAD reports](#cad-reports)):

- `--cad-info`
- `--cad-create`

Vendor slide files (see [Vendor slide files](#vendor-slide-files-svs-tiff-ome-tiff-scn-bif-ndpi)):

- `dcmnorm wsi convert SLIDE -o DIR [--attrs FILE|JSON] [--raw-encoding native|jpeg2000|htj2k] [--no-extras]`

Edit a slide (see [Edit a slide with `wsi edit`](#edit-a-slide-with-wsi-edit)):

- `dcmnorm wsi edit FILES... -o DIR [--redact-box X,Y,W,H]... [--redact-color COLOR] [--drop label,overview,thumbnail] [--set KEY=VALUE]... [--remove KEY]... [--remove-private-tags]`

### JSON conversion defaults

DICOM to JSON defaults to:

- flattened JSON output
- named lookup keys where possible
- relative `BulkDataURI` bulk data output (`?offset=...&length=...`)
- `file://` `BulkDataURI` output when `--bulk-data-source` is passed without a value
- automatic `InlineBinary` fallback for bulk values of 32 bytes or less

JSON to DICOM defaults to:

- flattened JSON input
- optional `--bulk-data-source` when resolving `BulkDataURI`

Flattened JSON carries no VR (except for private tags, written as `{"vr": ..., "Value": ...}`),
so reading it back gives each element the dictionary VR of its tag, resolved by the shape of the
value where that is ambiguous:

- a bulk value (`InlineBinary` / `BulkDataURI`) of a tag whose dictionary VR is not binary was a
  `UN` element (e.g. a sequence or text stored as `UN`) and comes back as `UN`
- `US` or `SS` (e.g. `LUTDescriptor`): `SS` when a value is negative, `US` otherwise
- `US` or `OW` (`LUTData`): `OW` for a bulk value, numbers as `US` / `SS` above
- `OB` or `OW` (e.g. `PixelData`): `OW`

The bytes written are the same; only the VR can differ from the source (`OB` PixelData comes back
`OW`, a non-negative `SS` comes back `US`). Use `--format standard` to keep every VR.

### Runtime environment variables

- `DCMNORM_PERF` — enables scoped performance timing logs to stderr. Truthy values: `1`, `true`, `yes`, `on`.
- `DCMNORM_JPEG2000_CODEC` — classic JPEG 2000 decoder preference: `auto`, `openjpeg` (pure-Rust `j2k`, kept under the `openjpeg` flag name for CLI compatibility), or `kakadu`. The CLI always sets this from `--jpeg2000-codec` (default `auto`). HTJ2K always uses pure-Rust `j2k` regardless.
- `DCMNORM_JPEG2000_THREADS` — threads per JPEG 2000 / HTJ2K decode/encode call. Default: min(available CPUs, 8). See [JPEG 2000 codec selection](#jpeg-2000-codec-selection).
- `DCMNORM_HTJ2K_SIMD` — historical diagnostic variable retained for compatibility (no-op with pure-Rust `j2k`).
- `DCMNORM_JPEG2000_DEBUG` — enables JPEG 2000 debug logging when truthy. `--verbose` sets this to `1`.
- `LD_LIBRARY_PATH` — used to discover Kakadu shared libraries (`libkdu*.so`) at runtime.

(Build-time Kakadu variables are covered under [Kakadu FFI](building.md#kakadu-ffi-jpeg-2000).)

### Convert DICOM ⇄ JSON

Convert a DICOM file to flattened JSON using named keys:

```bash
dcmnorm test/files/dx.dcm
```

Convert a DICOM file to standard JSON with hex keys and write to a file:

```bash
dcmnorm test/files/dx.dcm out.json --format standard --keys hex
```

Convert JSON back to a DICOM file:

```bash
dcmnorm out.json out.dcm
```

Convert JSON with `BulkDataURI` references back to DICOM using a source file:

```bash
dcmnorm out.json out.dcm --bulk-data-source test/files/dx.dcm
```

`--format standard` adds non-standard `Keyword` and `VM` members to each top-level attribute. Pass
`--omit-keyword-vm` for output with only what PS3.18 Annex F defines (`vr` and the value). JSON
converts back to DICOM with or without them:

```bash
dcmnorm test/files/dx.dcm out.json --format standard --keys hex --omit-keyword-vm
```

At most 64 sequences can be inside each other, in DICOM and in JSON. Real files stay far below
that; a file with more is refused with an error, like any other that can't be read.

### Filter attributes

Filter DICOM attributes before conversion (only filtered tags are parsed and emitted):

```bash
dcmnorm test/files/dx.dcm --filter StudyInstanceUID
```

Use multiple filters (repeat `--filter` or comma-separate values):

```bash
dcmnorm test/files/dx.dcm out.json --filter StudyInstanceUID,PatientID
```

`--filter` applies only to DICOM input. The parser reads until the requested attributes are
available, drops non-filtered attributes, and then continues with the normal conversion
pipeline (for example, DICOM to JSON output).

### Bulk data / `BulkDataURI`

By default, bulk data is emitted as relative `BulkDataURI` values (`?offset=...&length=...`)
when converting DICOM to JSON, and values of 32 bytes or less are automatically emitted as
`InlineBinary`.

To embed absolute `file://` URIs in `BulkDataURI`, pass `--bulk-data-source` without a value:

```bash
dcmnorm test/files/dx.dcm --bulk-data uri --bulk-data-source
```

A `BulkDataURI` points at the value's bytes in the file, in the byte order of the file's transfer
syntax, so they are big-endian for Explicit VR Big Endian. `InlineBinary` is always little-endian.
Converting JSON back to DICOM handles both, going by the document's `TransferSyntaxUID`, so keep
that attribute (for example in `--filter`) when `BulkDataURI`s of a big-endian file are to be read
back. Files whose values can't be addressed (deflated, or big-endian without a file meta group)
inline them.

### Validate files with `--check-dicom`

Checks for a Part 10 header first, then falls back to dataset parsing up to `SOPClassUID`
for streams without file meta.

Single file:

```bash
dcmnorm --check-dicom test/files/dx.dcm
```

Read paths from stdin (`-I` / `--stdin-paths`) and print only valid DICOM paths:

```bash
find . -type f | dcmnorm -I --check-dicom
```

Behavior:

- prints only successful (valid DICOM) paths to stdout
- suppresses per-file failure messages
- returns exit code `0` when all inputs are valid
- returns exit code `1` if any input is invalid, unreadable, or not a regular file

### Validate DICOM semantics with `--check-dicom-logic`

Checks that a *parseable* DICOM file's metadata is internally consistent - as opposed to
`--check-dicom`, which only checks that the bytes parse as DICOM at all. Catches the kind of
mismatch that will break downstream decompress/render/routing but doesn't stop the file from
parsing: `BitsStored`/`HighBit`/`BitsAllocated` relationships, `SamplesPerPixel` vs
`PhotometricInterpretation`, native `PixelData` length vs `Rows`/`Columns`/`NumberOfFrames`,
an encapsulated frame's first bytes not matching what its transfer syntax claims (e.g. a file
labeled JPEG 2000 whose fragment doesn't start with a JPEG 2000 marker), malformed or
mismatched UIDs, and (checked but non-fatal by default) suspect geometry/window/CT-rescale
metadata. No pixel codec ever runs, so it stays cheap enough for a full-archive batch scan.

JPEG 2000 frames that are whole but for their end marker (EOC) are a warning
(`pixel/jpeg2000-end-marker-missing`): dcmnorm decodes them, other software may not. So are those
that lack part of their image data (`pixel/jpeg2000-image-data-missing`): dcmnorm shows what is there,
with less detail than the image had or with blank parts. Of a frame that is cut off, these are the
tile-parts that are there in full; one that has none can't be shown.

JPEG 2000 samples deeper than `BitsStored` are a warning too (`pixel/jpeg2000-deeper-than-bits-stored`): dcmnorm decodes them as the
codestream says (PS3.5 8.2.4), other software may cut them off. Deeper than `BitsAllocated` is an error. An RGB image whose
codestream packs the three colors into one 24-bit component (`pixel/jpeg2000-packed-colors`) is shown with red from the high byte,
but red and blue may be swapped.

JPEG, JPEG Lossless and JPEG-LS samples can be deeper than `BitsStored` too. That isn't reported here: many files have a deeper
codestream without using its bits, and only decoding tells. `dcmnorm` decodes such an image as it is coded, and says
`"bit_depth_uncertain"` in the `warning` of the frames that it gives.

A conversion to another transfer syntax takes such frames as they are shown, and the new file says so for good, since its
frames look whole:

- `LossyImageCompression` is `01`. Unless the source was marked as lossy already, `LossyImageCompressionRatio` gets the
  measured ratio and `LossyImageCompressionMethod` gets `ISO_15444_1` or, for HTJ2K, `ISO_15444_15`.
- `DerivationDescription` names the frames, counted from 1, after any text that is there: "Image data missing: frames 2, 5 to 7
  of 120 lacked part of their JPEG 2000 data when this file was converted. They have less detail than the original or
  blank parts." If the 1024 characters of the attribute have no room for the list, it gives the number of frames; if there
  is no room for that either, the text goes into `ImageComments`.
- `ImageType` and `SOPInstanceUID` stay as they are, since the new file shows what the source shows. If you want it to be a
  derived image of its own, set the first value of `ImageType` to `DERIVED` and give it a new `SOPInstanceUID`.

Redaction, slide redaction (for the tiles that are encoded again), sending and receiving do the same. A frame that lacks only
its end marker gets no note, and nor does one of which it can't be told whether all of it is there.

For video it also compares `NumberOfFrames` with the pictures in the stream (an error), and the
length of `FrameTimeVector` and `PerFrameFunctionalGroupsSequence` (a warning). It doesn't decode
them, so it doesn't look for damaged frames. A stream that can't be read at all (not the codec its transfer
syntax names, or damaged beyond indexing) is reported as `pixel/video-stream-unreadable` (an error);
a valid one that uses something dcmnorm does not read, such as MPEG-2 with 4:2:2 chroma or H.264
with 4:4:4, is a warning. A video in more than one fragment is an error (`pixel/video-fragmented`) unless its
transfer syntax allows that: the HEVC ones (`.107` and `.108`) and the fragmentable ones, such as
`1.2.840.10008.1.2.4.100.1`.

```bash
dcmnorm --check-dicom-logic --verbose test/files/dx.dcm
```

Add `--output-type json` for a structured report (NDJSON, one object per line, when combined
with `-I`/`--stdin-paths`) instead of the one-line-per-file text summary:

```bash
dcmnorm --check-dicom-logic --output-type json test/files/dx.dcm
```

Behavior:

- prints `OK <path>` / `WARN <path>: N warning(s)` / `FAIL <path>: N error(s), M warning(s)`
  per file; `--verbose` also prints each finding's rule ID and message
- findings are `error` (will plausibly break decompress/render/routing) or `warning`
  (suspicious/non-conformant but usually survivable) severity
- returns exit code `0` unless any file has an `error`-level finding (or fails to parse);
  `--strict` also fails on `warning`-only files
- supports `-I`/`--stdin-paths` for batch scans, same as `--check-dicom`

### Compute a pixel histogram with `--histogram`

Computes a value histogram per frame (Hounsfield units for CT, the rescaled physical value
otherwise - the same modality-LUT-applied values rendering and `--render-frame` use) and prints
it as JSON to `OUTPUT` or stdout, instead of the default DICOM/JSON conversion. Bin range defaults
to each frame's own observed min/max; `--histogram-min`/`--histogram-max` (must be given together)
pin it to a fixed range instead, e.g. to compare several frames or instances on the same axis.

For an RGB/color frame (`SamplesPerPixel` 3 - YBR variants are converted to RGB first, same as 2D
rendering), each frame produces **three** entries instead of one - one per `"red"`/`"green"`/
`"blue"` `channel` - each over that channel's own decoded 8-bit (0-255) samples, defaulting the
bin range to the full 0-255 domain (not each channel's own min/max) so all three stay directly
comparable. A grayscale frame's entry has `channel: null`.

Every frame in the instance:

```bash
dcmnorm --histogram test/files/ct.dcm
```

One frame, with a custom bin count, written to a file:

```bash
dcmnorm --histogram --histogram-frame 0 --histogram-bins 64 test/files/ct.dcm histogram.json
```

Output shape (`{"frames": [...]}`, one entry per computed frame - or three, for an RGB/color
frame; `counts` has `binCount` entries):

```json
{
  "frames": [
    {
      "frameIndex": 0,
      "channel": null,
      "binCount": 8,
      "rangeMin": -1000.0,
      "rangeMax": 2540.0,
      "binWidth": 442.5,
      "counts": [130793, 6601, 116719, 7134, 883, 4, 3, 7],
      "pixelCount": 262144,
      "minValue": -1000.0,
      "maxValue": 2540.0,
      "mean": -469.71,
      "stdDev": 530.11
    }
  ]
}
```

### Index the frames of a file with `--index-frames`

Prints where every frame of `INPUT` is, as JSON to `OUTPUT` or stdout: the byte offset and length
of each frame, how they were found, the pixel layout and the per-frame rescale and window values.
Only the header is read, plus, for encapsulated (compressed) Pixel Data, the Extended or Basic
Offset Table when it validates, else the fragment item headers in bounded windows; the pixel data
itself never is, so a multi-gigabyte file indexes in milliseconds. This is the index the bindings'
`indexFrames` / `index_frames` return, and their frame decoders take a frame's bytes from it.
An `OUTPUT` that is the input file is refused, and `--index-frames`, `--write-registration` and
`--register` can't be combined.

```bash
dcmnorm --index-frames test/files/us2.dcm                 # a 227-frame cine
dcmnorm --index-frames wsi.dcm index.json                 # into a file
dcmnorm --index-frames --index-frames-scan ct.dcm         # ignore the offset tables, scan the fragments
```

```json
{
  "version": 1,
  "method": "bot",
  "complete": true,
  "pixelDataOffset": 2084,
  "valueOffset": 2096,
  "valueLength": 87804,
  "fragments": 1,
  "unsupported": null,
  "pixel": {
    "transferSyntaxUid": "1.2.840.10008.1.2.4.91", "rows": 512, "columns": 512,
    "samplesPerPixel": 1, "bitsAllocated": 16, "bitsStored": 12, "highBit": 11,
    "pixelRepresentation": 0, "photometricInterpretation": "MONOCHROME2",
    "planarConfiguration": 0, "numberOfFrames": 1, "encapsulated": true,
    "hasIccProfile": false, "hasModalityLutSequence": false, "byteSwapped": false
  },
  "frames": [{ "offset": 2108, "length": 87784 }],
  "values": { "slope": [1.0], "intercept": [-1000.0], "windowCenter": [50.0], "windowWidth": [350.0], "invert": false },
  "headerLength": 2084
}
```

The output itself has every object's keys in alphabetical order (the example above groups them
for reading). Compare layouts as parsed JSON, not as text.

- `method`: `native` (uncompressed: arithmetic), `eot` (Extended Offset Table), `bot` (Basic
  Offset Table) or `scan` (fragment item headers).
- `frames[].offset` / `length`: absolute byte offsets into the file. For uncompressed data, the
  frame's raw bytes; for encapsulated data, from the first fragment's item tag (FFFE,E000)
  through the end of its last fragment.
- `complete: false`: the file ends inside Pixel Data (a truncated file; the frames that are there
  are listed).
- `frames: null` with `unsupported` saying why: `no_pixel_data`, `bitpacked` (1-bit),
  `byteswapped` (an odd-sized byte-swapped 8-bit frame) or `fragments_ambiguous` (fragments that
  can't be grouped into the frames).
- `values`: grey images only, one entry per frame; `null` where the file has no window.
- `pixelDataOffset` is -1 without Pixel Data. `headerLength` is the number of bytes before the
  Pixel Data element (the bindings' `header`); it is 0 without Pixel Data, where no header is kept.

A file that isn't Part 10 DICOM (no File Meta), is deflated, or declares more frames than its
Pixel Data can hold is an error.

### Describe a slide's tile layout with `--wsi-layout`

`dcmnorm --wsi-layout FILES... [OUTPUT]` prints the tile layout of a whole slide image (VL Whole
Slide Microscopy) as JSON, to `OUTPUT` or stdout. `FILES` are the slide's instances: its pyramid
levels and any LABEL or OVERVIEW image, in any order (the levels must share one series).
`OUTPUT` is the last path when it ends in
`.json` (a lone `.json` path is therefore `OUTPUT` with no `FILES`, and is refused); an `OUTPUT`
that is one of the inputs is refused. An `OUTPUT` that already exists is
replaced only when it is a previous layout (a JSON object with `levels` and `opticalPaths`);
any other file is refused and left as it is. This guards a shell glob over a folder of DICOM
files without extensions that also holds a `.json` file (`dcmnorm --wsi-layout slide/*` would
otherwise take that file as `OUTPUT`): name the slide's files only to print to stdout, or give a
new file. Only each file's header is read, so a
slide of tens of thousands of tiles per level is described in milliseconds. This is what the
bindings' `describeWsiLayout` / `describe_wsi_layout` return, and what the browser viewer draws a
slide from. `--wsi-layout` can't be combined with the other modes (`--index-frames`, `--wsi`,
`--register`, ...). The layout is always JSON: `--output-type json` is accepted, and any other
`--output-type` is refused.

```bash
dcmnorm --wsi-layout slide/*.dcm                 # to stdout
dcmnorm --wsi-layout slide/*.dcm layout.json     # into a file
```

For a slide whose `FILES` are its one level and then its LABEL image (keys in a readable order
here; see below):

```json
{
  "levels": [
    {
      "level": {
        "index": 0, "inputIndex": 0, "totalColumns": 1000, "totalRows": 750,
        "tileColumns": 256, "tileRows": 256, "numberOfFrames": 12,
        "dimensionOrganization": "TILED_FULL", "focalPlanes": 1, "opticalPaths": 1,
        "samplesPerPixel": 3, "photometricInterpretation": "YBR_FULL_422",
        "transferSyntaxUid": "1.2.840.10008.1.2.4.50",
        "imageType": ["ORIGINAL", "PRIMARY", "VOLUME", "NONE"],
        "sopInstanceUid": "2.25.4242424242.10.0", "seriesInstanceUid": "2.25.4242424242.2",
        "pixelSpacingMm": [0.0005, 0.0005], "downsample": 1.0
      },
      "tiles": {
        "kind": "full", "tilesAcross": 4, "tilesDown": 3,
        "frameOrder": "((opticalPath*focalPlanes+focalPlane)*tilesDown+row)*tilesAcross+column"
      }
    }
  ],
  "extras": [{ "kind": "LABEL", "inputIndex": 1, "sopInstanceUid": "2.25.4001", "columns": 128, "rows": 128 }],
  "skipped": [],
  "opticalPaths": [{ "identifier": "1", "objectiveLensPower": 20.0, "hasIccProfile": false }]
}
```

The output itself has every object's keys in alphabetical order (the example above groups them
for reading). Compare layouts as parsed JSON, not as text.

- `levels`: the pyramid levels (the instances that aren't a LABEL or OVERVIEW), base (largest)
  first. Of two instances with the same total pixel matrix only the first in `FILES` that fits the
  base level (its optical paths and focal planes, see `skipped`) is kept; the other is in neither
  `levels` nor `skipped`. `inputIndex` is the
  instance's position in `FILES`; `downsample` is base `totalColumns` / this level's.
  `sopInstanceUid`, `seriesInstanceUid` and `pixelSpacingMm` are left out when the file has none.
- `tiles.kind: "full"` (TILED_FULL): no frame is listed. The frame (0-based) of the tile at
  `column`, `row` of focal plane `focalPlane` and optical path `opticalPath` is `frameOrder`:
  `((opticalPath * focalPlanes + focalPlane) * tilesDown + row) * tilesAcross + column`, with
  `tilesAcross` = ceil(totalColumns / tileColumns) and `tilesDown` = ceil(totalRows / tileRows).
  Tile (`column`, `row`) is at (`column` x `tileColumns`, `row` x `tileRows`).
- `tiles.kind: "sparse"` (TILED_SPARSE): `frames` lists the frames, in frame order, with their
  top-left `columnPx` / `rowPx` in the level's pixels (0-based) and their `focalPlane` and
  `opticalPath`. A position need not be on the tile grid, and a position no frame covers has no
  tile. On a level with several optical paths, a frame whose optical path identifier matches none
  of the declared paths is left out; a frame with no identifier at all makes the level `skipped`.
- `extras`: the LABEL, OVERVIEW and THUMBNAIL images (ImageType value 3), with their size, in
  input order. A LABEL or OVERVIEW given alone gives a layout with no levels. (A DICOM THUMBNAIL
  instance is a small pyramid level, so it is listed in `levels`; only a vendor slide file's
  thumbnail, below, is an extra.)
- `skipped`: level candidates that couldn't be described (a missing total pixel matrix, sparse
  frames that can't be placed, optical paths that aren't the base level's in the base level's
  order, or - a sparse level beside a sparse base - focal planes whose Z offsets aren't the base
  level's first ones), each with its `reason`, in input order. A TILED_FULL level declares no Z
  offset per plane, so when it or the base is TILED_FULL the focal planes are not compared: plane
  i is taken to be the base's plane i.
- `opticalPaths`: the base level's optical paths in order, with `description` and
  `objectiveLensPower` when present and whether the path has an ICC profile.
- `channels`: only for a slide that keeps optical paths in files of their own, as fluorescence
  slides with one file per channel do. Each is `{ levels, opticalPaths }`, a pyramid over the same
  total pixel matrix as the slide's `levels`, for paths that these don't have; the `opticalPath`
  of its frames counts its own `opticalPaths`. They, and which of them is the slide's first, are in the
  order of the files' InstanceNumber.

### Describe a segmentation with `--seg-info`

`dcmnorm --seg-info INPUT [OUTPUT]` describes a DICOM segmentation as JSON, to `OUTPUT` or stdout: a
Segmentation (`1.2.840.10008.5.1.4.1.1.66.4`, binary or fractional) or a Label Map Segmentation
(`.66.7`). It reads only the header, so one of thousands of frames takes milliseconds. (A file in
Deflated Explicit VR Little Endian is inflated whole.) Any other object is refused.

```bash
dcmnorm --seg-info organs.dcm                    # its segments, images and frames
dcmnorm --seg-info organs.dcm organs.json
```

Cut short, for a segmentation of a CT series:

```json
{
  "type": "binary",
  "rows": 512, "columns": 512, "numberOfFrames": 240, "bytesPerPixel": 1,
  "segments": [{
    "number": 1, "label": "Liver", "color": "#dd8265",
    "category": { "codeValue": "123037004", "codingSchemeDesignator": "SCT", "codeMeaning": "Anatomical Structure" },
    "type": { "codeValue": "10200004", "codingSchemeDesignator": "SCT", "codeMeaning": "Liver" },
    "algorithmType": "AUTOMATIC", "algorithmName": "organs", "frames": 120
  }],
  "layout": "planes",
  "planes": [{ "position": [-250, -250, 100], "orientation": [1, 0, 0, 0, 1, 0] }],
  "references": [{ "sopClassUid": "1.2.840.10008.5.1.4.1.1.2", "sopInstanceUid": "1.2.3", "seriesInstanceUid": "1.2" }],
  "frames": { "segment": [1], "plane": [0], "column": null, "row": null, "source": [0], "sourceFrame": [0] },
  "problem": null,
  "warnings": []
}
```

- `type`: `binary` (a frame is of one segment, its pixels 0 or 1), `fractional` (of one segment, 0 to
  `maxFractionalValue`; `fractionalType` says what the share means) or `labelmap` (of all segments: a
  pixel is the number of its segment, and `background`, if given, the number of none).
- `segments[]`: `number`, `label`, `description`, the codes `category`, `type` and `anatomicRegion`,
  the `laterality` of the type (`R`, `L`, `B` for both, `U` for one side), the algorithm (type, name,
  version and the code `algorithmFamily`), `trackingId` / `trackingUid`, `color` as sRGB (from the CIELab value, or a label map's
  palette) and how many `frames` it has (null in a label map).
- `layout` says where the frames lie, and with it what `planes` holds:
  - `planes`: slices in the patient, each with `position` (the first pixel's centre, mm) and
    `orientation`. Sorted along the normal when they are parallel. In a 4D scan the images of several moments
    lie in one place: each image that the file names has a plane of its own then.
  - `image`: frames of an image without a position in the patient (an X-ray, an ultrasound cine), each
    with the `source` image and its `sourceFrame`.
  - `slide`: tiles of a whole slide image, placed by `frames.column` / `frames.row` in the
    `totalPixelMatrix`; a plane is a focal plane (`zOffset`).
  - `null`: the file doesn't say where the frames lie, or contradicts itself; `problem` says how.
- `frames` has one list per property with an entry per frame: the `segment`'s number, the index in
  `planes`, and the index in `references` of the image it was made from, with that image's frame. -1 is
  none. Everything counts from 0, except the segments' numbers, which are the file's.
- `warnings`: what is wrong in a file that can still be read, e.g. a frame of a segment that isn't listed, or
  frames in one place of which nothing says which moment each is of.

The bindings give the same description: `readSegmentation` (Node, Java, WebAssembly) and
`read_segmentation` (Python), with the frames' pixels from `readSegmentationFrames` /
`read_segmentation_frames`, or `decodeFrame` in WebAssembly.

### Export a segmentation as a volume with `--seg-export`

`dcmnorm --seg-export INPUT OUTPUT` writes a segmentation as one volume that other programs read:
NIfTI (`.nii`, `.nii.gz`) or NRRD (`.nrrd`). It lies where the images lie in the patient.

```bash
dcmnorm --seg-export organs.dcm organs.nii.gz                 # all segments, by number
dcmnorm --seg-export organs.dcm liver.nrrd --segment 1        # only segment 1
dcmnorm --seg-export organs.dcm two.nii.gz --segment 1,4
```

- A voxel is the number of its segment (8 bits, or 16 when a number is over 255) or 0. Of a fractional
  segment it is the share, 0 to 1, as 32-bit float; fractional segments go one at a time.
- Segments that share a voxel can't be in one volume: they are refused, and `--segment` takes them one
  at a time.
- The volume reaches from the first slice in the file to the last. Slices between them that the file
  leaves out are empty; empty slices of the images beyond them aren't there, since the segmentation
  doesn't tell of them.
- Only slices that are parallel, evenly spaced and straight above each other make a volume. Anything
  else is refused with the reason: segmentations of X-rays, cines, slides and several moments of a 4D scan too.

### Write a segmentation with `--seg-create`

`dcmnorm --seg-create MASK IMAGES... OUTPUT` makes a DICOM segmentation of a mask from another program
and the DICOM images that it was made on:

```bash
dcmnorm --seg-create organs.nii.gz ct-series/ organs.dcm                       # binary
dcmnorm --seg-create organs.nii.gz ct-series/ organs.dcm --seg-type labelmap
dcmnorm --seg-create organs.nrrd ct-series/ organs.dcm --seg-description organs.json
```

- `MASK` is a NIfTI-1 (`.nii`, `.nii.gz`) or NRRD file with one volume whose voxels are the numbers of
  segments, 0 for none. With `--seg-type fractional` they can also be shares from 0 to 1 of one segment.
- `IMAGES` are the files or the folder of one DICOM series. The patient, the study, the frame of
  reference and the positions come from them. Other files in a folder are left aside. Images of another
  patient, study, frame of reference, size or pixel spacing than the first are refused.
- The mask has to lie on the images pixel for pixel, with its axes in any order and direction. It is
  never resampled: another grid is refused, and so is a mask with segments where no image is given.
  Images without a position (an X-ray, a cine) take a mask of their columns, rows and frames; several of
  them are taken by their Instance Number, and refused when two have the same or one has none. When only
  some of the images have a position, or a frame of reference, they are refused too.
- Of an NRRD file with `line skip` or `byte skip`, what they say is skipped; a `byte skip` of -1 is refused.
- Slices without a segment aren't written. A binary or fractional segmentation has a frame for each segment
  and slice, and its segments are numbered 1, 2, 3 in the order of the description.

`--seg-description` names a JSON file with what the object says of itself, in the words of `--seg-info`:

```json
{
  "segments": [{
    "number": 5, "label": "Left kidney", "color": "#c8643c", "laterality": "L",
    "category": { "codeValue": "123037004", "codingSchemeDesignator": "SCT", "codeMeaning": "Anatomical Structure" },
    "type": { "codeValue": "64033007", "codingSchemeDesignator": "SCT", "codeMeaning": "Kidney" },
    "algorithmType": "AUTOMATIC", "algorithmName": "organs", "algorithmVersion": "2"
  }],
  "seriesDescription": "Kidneys", "contentLabel": "KIDNEYS", "contentCreator": "Doe^Jane"
}
```

- `segments[].number` is the number in the mask. Every number that the mask has must be there. Without
  `segments` they are "Segment 1" and so on. `category` and `type` default to Tissue, `algorithmType` to `MANUAL`;
  the others need `algorithmName`.
- `seriesDescription`, `seriesNumber` (9910), `instanceNumber`, `contentLabel` (upper case, up to 16),
  `contentDescription`, `contentCreator`, `contentDate`, `contentTime`, `manufacturer`,
  `manufacturerModelName`, `deviceSerialNumber`, `softwareVersions`.
- `sopInstanceUid` and `seriesInstanceUid`, else new ones.
- Where the pixels lie follows from the images, or from the segmentation that is converted. `planes` and `frames`
  of a description that `--seg-info` wrote are left aside for a mask or a structure set; a `pixelSpacing`,
  `frameOfReferenceUid`, `spacingBetweenSlices` or size that is another is refused.
- `maxFractionalValue` (255) and `fractionalType` (`PROBABILITY`, the default, or `OCCUPANCY`) of a fractional one.
- `attributes`: more attributes of the data set as standard DICOM JSON, such as private ones. They can't
  change what the object is made of, nor whose it is.

`dcmnorm --seg-convert INPUT OUTPUT --seg-type KIND` writes a segmentation as another kind: a label map for
a viewer that wants one, or a binary one for the many that don't know label maps yet. It is a new object
with UIDs of its own, and says the rest that the first one said; `--seg-description` changes it. A label
map can't hold segments that overlap, so those are refused, and so are frames in one place of which nothing
says which moment of a 4D scan each is of. Of a fractional segment, what is in it by half or more is taken. A
value of a label map that it describes no segment for becomes a segment too, "Value 9".

```bash
dcmnorm --seg-convert organs-labels.dcm organs.dcm --seg-type binary
```

The bindings write segmentations from pixels: `writeSegmentation` (Node, Java, WebAssembly) and
`write_segmentation` (Python) take a description, the images and the frames' pixels. The description has the
members above and those of `--seg-info` that say where the frames lie, so that one that was read can be
written again:

```json
{
  "type": "binary", "layout": "planes",
  "segments": [{ "number": 1, "label": "Lesion" }],
  "planes": [{ "source": 11 }, { "source": 12 }],
  "frames": { "segment": [1, 1], "plane": [0, 1] }
}
```

- A plane with `source`, the index of an image (or of `references`, when given), takes its place from that
  image, and `sourceFrame` from that frame of it. `position` and `orientation` say it outright; then
  `pixelSpacing` and `frameOfReferenceUid` are needed too if they aren't the first image's.
- `layout` is `planes`, `image` for images without a position (every plane with its `source`), or `slide`: then
  the first image is the slide's level that the pixels are of, `rows` and `columns` are a tile's size, and
  `frames.column` and `frames.row` say where in the level each tile starts.
- `rows` and `columns` default to the first image's.
- `bytesPerPixel` is 2 in a label map with numbers over 255.
- A description that contradicts itself or the images is refused with the reason, and so are pixels that
  aren't of a segment.

### Structure sets

An RT Structure Set (`1.2.840.10008.5.1.4.1.1.481.3`) holds regions of interest as contours in the patient.
`--seg-info`, `--seg-create` and `--seg-convert` take it like a segmentation:

```bash
dcmnorm --seg-info plan-structures.dcm                                  # its regions and contours
dcmnorm --seg-convert organs.dcm structures.dcm --seg-type rtstruct     # outlines of a segmentation
dcmnorm --seg-create organs.nii.gz ct-series/ structures.dcm --seg-type rtstruct
dcmnorm --seg-create structures.dcm ct-series/ organs.dcm               # pixels of its contours
```

- `--seg-info` lists the regions as `rois[]`, in the words of `segments[]` with `interpretedType` (such as
  `ORGAN`, `PTV` or `EXTERNAL`), `volume` (cm³, if the file says it) and how many `contours` each has.
  `contours` has one list per property with an entry per contour: the number of its region (`roi`), its
  `type` (`CLOSED_PLANAR`, `CLOSEDPLANAR_XOR`, `OPEN_PLANAR`, `OPEN_NONPLANAR` or `POINT`), and the index in
  `references` of the image it was drawn on with that image's frame, or -1.
- Outlines of pixels go along the pixels' edges. A hole is joined to the line around it by a channel of no
  width, which every program reads. Only slices in the patient have outlines: X-rays, cines and slides don't.
- From contours to pixels, a pixel is in a region when its centre is inside, so that a mask comes back as it
  was. A contour is of the image it lies on, or of the nearest one by less than half the way to the next;
  images between contours are left empty. Where a region has one line inside another on an image, the inner
  one cuts a hole, whichever of the two closed types they are. A warning says what was left out: points, open
  lines, contours beside the images. The segments are numbered 1, 2, 3.
- With `--seg-type rtstruct`, `--seg-description` can also have `structureSetName`, and `interpretedType` in
  its `segments`; `contentLabel` is any text of up to 16 characters.

The bindings read the points too: `readStructureSet` (Node, Java, WebAssembly) and `read_structure_set`
(Python) give that description, `points` (x, y and z in millimetres of every point, contour after contour) and
`offsets` (where each contour begins, counted in points, and where the last one ends). `writeStructureSet` /
`write_structure_set` take the same three and the images. The least description of a new one:

```json
{
  "rois": [{ "number": 1, "label": "Lesion", "color": "#ff8000", "interpretedType": "GTV" }],
  "contours": { "roi": [1, 1] }
}
```

Contours are `CLOSED_PLANAR` unless `contours.type` says otherwise, and each is given the image that it lies on
unless `contours.source` (and `sourceFrame`) names one of `references`, which are the images by default.

### Surface segmentations

A Surface Segmentation (`1.2.840.10008.5.1.4.1.1.66.5`) holds segments as surfaces of triangles in the patient.
`--seg-info` describes one, and `--seg-type surface` makes one of a mask or of a segmentation:

```bash
dcmnorm --seg-info organs-surface.dcm
dcmnorm --seg-convert organs.dcm organs-surface.dcm --seg-type surface
dcmnorm --seg-create organs.nii.gz ct-series/ organs-surface.dcm --seg-type surface
```

- A segment gets one closed surface halfway between the pixels inside and outside, smoothed without shrinking it. The
  slices must be parallel and evenly spaced. A segment without pixels is left out, with a warning.
- `segments[]` is that of a segmentation, with `surfaces`, the numbers of its surfaces. `surfaces[]` has for each its
  `segment`, how many `points` and `triangles` it has and which of all is its first (`firstPoint`, `firstTriangle`),
  `finiteVolume` and `manifold` as the file says them, the `volume` (cm³) when its triangles are closed, `color`,
  `opacity` (0 to 1), `presentation` (`SURFACE`, `WIREFRAME` or `POINTS`), `comments`, `processing` (what was done to it
  afterwards), `algorithmName`, `algorithmVersion`, `algorithmFamily`, and `sources`, the images it was made of as
  indices of `references`.
- Triangle strips, fans and facets are read as triangles. Lines are left out, with a warning.

The bindings read and write the surfaces: `readSurfaceSegmentation` and `writeSurfaceSegmentation` (Python:
`read_surface_segmentation`, `write_surface_segmentation`) give and take that description, `points` (x, y and z in
millimetres, 32 bits) and `triangles` (three points each, counted from 0 through all surfaces, anticlockwise as seen
from outside). The least description of a new one:

```json
{
  "segments": [{ "number": 1, "label": "Liver", "color": "#ff8000" }],
  "surfaces": [{ "segment": 1, "points": 5202, "triangles": 10400 }]
}
```

Whether a surface is closed is found out from its triangles, and one that is closed but inside out is turned.

### Slide annotations

Slide annotations (Microscopy Bulk Simple Annotations, `1.2.840.10008.5.1.4.1.1.91.1`) are groups of points, lines,
polygons, ellipses and rectangles on a slide, up to millions of them. `--seg-info` describes them:

```bash
dcmnorm --seg-info nuclei.dcm
```

- `dimensions` is 2 for pixels: a point is a column and a row, from 0 at the top left corner of the image's
  total pixel matrix (`pixelOrigin` `VOLUME`) or of its frame `frame` (`FRAME`). With 3 a point is x, y and z in
  millimetres on the slide (`frameOfReferenceUid`). `references` has the image that they are on.
- `groups[]` are shapes of one type and meaning, in the words of `segments[]`: `number`, `label`, `description`,
  `category`, `type`, `laterality`, `anatomicRegion`, `algorithmType`, `algorithmName`, `algorithmVersion`,
  `algorithmFamily` and `color`. `uid` is the group's own; `graphicType` is `POINT`, `POLYLINE`, `POLYGON`,
  `ELLIPSE` or `RECTANGLE`; `shapes` is how many it has, and `firstShape` which of all is its first.
  `coordinates` says whether the file has 32 bits (`float`) or 64 (`double`) for each number.
- `opticalPaths` has the identifiers of the optical paths that a group is of, or `null` for all. `zPlanes` is
  the z that all its points have, with other planes that it is of; `allZPlanes` says it is of all.
- `measurements[]` of a group have a `type` and a `unit` (codes), and `values`: one per shape, `null` where a
  shape has none, or only those of the `shapes` listed (counted in the group from 0).
- `warnings[]` says what is wrong. A group whose shapes can't be read has 0 `shapes`.

The bindings read and write the shapes: `readAnnotations` and `writeAnnotations` (Python: `read_annotations`,
`write_annotations`) give and take that description, `points` (all coordinates in one list, `dimensions` for each
point, shape after shape, the groups in their order) and `offsets` (where each shape begins, counted in points, and
where the last one ends). The image is the base level of the slide. The least description of new ones:

```json
{ "groups": [{ "label": "Nuclei", "graphicType": "POLYGON", "shapes": 2 }] }
```

- A polygon can't have a hole, a channel to one, or lines that cross: such a one is refused. It may touch itself in a
  point. Its direction is corrected, and so is where a rectangle begins and which axis of an ellipse comes first.
- An ellipse is the two ends of its long axis and then those of its short one; a rectangle is its four corners.
- Numbers are written with 32 bits when all of a group's fit, else with 64, unless `coordinates` says which.

### Describe a parametric map with `--pm-info`

`dcmnorm --pm-info INPUT [OUTPUT]` describes a DICOM Parametric Map (`1.2.840.10008.5.1.4.1.1.30`) as JSON,
to `OUTPUT` or stdout. The pixels of such an object are measured or computed values: a diffusion
coefficient, Ktrans, T1, a fat fraction, a probability. Only the header is read, except of a file in
Deflated Explicit VR Little Endian. Any other object is refused.

```bash
dcmnorm --pm-info adc.dcm                    # its maps with their units, its images and frames
dcmnorm --pm-info adc.dcm adc.json
```

Cut short, for a map of an MR series:

```json
{
  "stored": "float",
  "rows": 256, "columns": 256, "numberOfFrames": 30,
  "maps": [{
    "name": "Apparent Diffusion Coefficient", "label": "ADC", "explanation": "ADC, b 0 to 1000",
    "quantity": { "codeValue": "113041", "codingSchemeDesignator": "DCM", "codeMeaning": "Apparent Diffusion Coefficient" },
    "unit": { "codeValue": "um2/s", "codingSchemeDesignator": "UCUM", "codeMeaning": "um2/s" },
    "distinction": [], "isTable": false, "range": [0, 3000], "frames": [0, 1, 2]
  }],
  "palette": null, "paletteName": null,
  "layout": "planes",
  "planes": [{ "position": [-120, -120, 40], "orientation": [1, 0, 0, 0, 1, 0] }],
  "frames": { "plane": [0], "column": null, "row": null, "source": [0], "sourceFrame": [0] },
  "problem": null,
  "warnings": []
}
```

- `maps[]`: one object can hold several, of several quantities, of several moments or b-values in one place,
  or of one quantity in two units.
  - `name` is that of the `quantity`, else the mapping's `explanation` or its `label`.
  - `unit` is null when the file has no real world values for the map. Its values are then the stored
    ones, and mean nothing by themselves. A file that says its numbers have no unit has UCUM's `1`.
  - `distinction`: what tells it from the other maps in the same place, such as a time or a b-value, as
    `{ name, value }`.
  - `isTable`: its values come from a table, not from a slope and an intercept.
  - `range`: the values that the file wants its colours, or else its window, to span.
  - `frames`: the object's frames that are of it.
- `stored`: `integer`, `float` (32 bits) or `double` (64 bits).
- `palette`: the file's own colours from the lowest value of the range to the highest, `paletteName` the
  standard palette that it names.
- `layout`, `planes`, `references`, `frames`, `problem` and `warnings` are those of
  [a segmentation](#describe-a-segmentation-with---seg-info), without the segments. Everything counts from 0.

The bindings give the same description: `readParametricMap` (Node, Java, WebAssembly) and
`read_parametric_map` (Python). They give the values of a map's frames in its unit from
`readParametricMapFrames` / `read_parametric_map_frames`, or `decodeFrame` in WebAssembly. NaN is no value:
padding, NaN and infinity in the file, and numbers that no mapping is for. The values have 32 bits: a frame of a
`double` map with one that doesn't fit is refused, except by `decodeFrame`, which gives infinity for it.
`decodeFrameF64` gives all 64 bits.

### Export a parametric map as a volume with `--pm-export`

`dcmnorm --pm-export INPUT OUTPUT` writes one map as a volume of 32-bit values in its unit: NIfTI (`.nii`,
`.nii.gz`) or NRRD (`.nrrd`). It lies where the images lie in the patient.

```bash
dcmnorm --pm-export adc.dcm adc.nii.gz
dcmnorm --pm-export perfusion.dcm ktrans.nrrd --pm-map 0      # which of several, as --pm-info lists them
```

- An object with several maps needs `--pm-map`; without it, the error lists them.
- A voxel without a value is NaN, and so are slices that the file leaves out between the first and the last.
- A NIfTI file has the map's name and unit as its description, "T1 Map (ms)".
- Only slices that are parallel, evenly spaced and straight above each other make a volume. Anything else is
  refused with the reason: maps of X-rays and slides too. So is a value that doesn't fit in 32 bits.

### Write a parametric map with `--pm-create`

`dcmnorm --pm-create VALUES IMAGES... OUTPUT` makes a DICOM parametric map of a volume of values from another
program and the DICOM images that it was made on:

```bash
dcmnorm --pm-create fat.nii.gz dixon-series/ fat.dcm --pm-description fat.json
```

- `VALUES` is a NIfTI-1 or NRRD file with one volume. NaN and infinity are no value; 0 is one. A map that has 0
  where nothing was measured should have NaN there, or the viewer shows a value of 0.
- `IMAGES` are the files or the folder of one DICOM series, and the volume has to lie on them pixel for pixel,
  as a mask does for [`--seg-create`](#write-a-segmentation-with---seg-create). It is never resampled. Where
  there is no image it may hold 0 or NaN, nothing else.
- Slices without any value aren't written.

`--pm-description` names a JSON file with what the object says of itself, in the words of `--pm-info`:

```json
{
  "maps": [{
    "name": "Fat fraction", "range": [0, 50],
    "unit": { "codeValue": "%", "codingSchemeDesignator": "UCUM", "codeMeaning": "percent" }
  }],
  "seriesDescription": "Fat fraction", "contentCreator": "Doe^Jane"
}
```

- `maps` has the one map, with its `name`, its `quantity` as a code, or both, and its `unit`, a code of
  [UCUM](https://ucum.org/). Without a unit the file says that the values have none, and a warning tells you.
- `maps[].range`: what the colours span when the map is shown. Default: from its lowest to its highest value.
- `maps[].label` (up to 16 characters) and `explanation` (up to 64) default to the name.
- `stored`: `double` keeps 64 bits of each value; else it has 32.
- `contentQualification`: `RESEARCH` (default), `PRODUCT` or `SERVICE`.
- Where the values lie follows from the images. `planes` and `frames` of a description that `--pm-info` wrote are
  left aside; a `pixelSpacing`, `frameOfReferenceUid`, `spacingBetweenSlices` or size other than theirs is refused.
- `seriesDescription`, `seriesNumber` (9920), `contentLabel`, the other members and `attributes` as for
  `--seg-description`.

The bindings write parametric maps from values: `writeParametricMap` (Node, Java, WebAssembly) and
`write_parametric_map` (Python) take a description, the images and the frames' values in the map's unit. The
description has the members above and those that say where the frames lie, as for
[a segmentation](#write-a-segmentation-with---seg-create), so that one that was read can be written again:

```json
{
  "layout": "planes",
  "maps": [
    { "name": "Ktrans", "unit": { "codeValue": "/min", "codingSchemeDesignator": "UCUM", "codeMeaning": "/min" }, "frames": [0, 1] },
    { "name": "ve", "frames": [2, 3] }
  ],
  "planes": [{ "source": 11 }, { "source": 12 }],
  "frames": { "plane": [0, 1, 0, 1] }
}
```

- `planes[].source` and `frames.source` are places in `references` when it is given, else among the images.
- Each frame is of one map, and with several maps each says its `frames`. In a file that was read, two maps can
  have the same frame, when its pixels have several mappings. That isn't written: it is refused with "which is
  there twice". Give every map frames of its own then: name the frame's plane once more in `frames.plane` for
  each, and give the values that `readParametricMapFrames` has of it in that map. Maps of one quantity are told apart by
  their `label`, or by `distinction`, `[{ "name": "Time", "value": "30 s" }]`.
- NaN stands for no value. Infinity is refused: `decodeFrame` gives it for a number that 32 bits have no room for,
  and `decodeFrameF64` has the number.
- The values are stored as they are, with a slope of 1. Whole numbers of a file that was read become 32-bit ones.

### CAD reports

A Mammography CAD report (Mammography CAD SR, `1.2.840.10008.5.1.4.1.1.88.50`, PS3.16 TID 4000) is a DICOM structured
report of what an algorithm marked on mammograms, and of what it looked for. It holds no pixels: it names the images that
it is of.

#### Describe one with `--cad-info`

`dcmnorm --cad-info INPUT [OUTPUT]` describes one as JSON, to `OUTPUT` or stdout. Any other object is refused.

```bash
dcmnorm --cad-info cad.dcm
```

Cut short:

```json
{
  "summary": { "codeValue": "111242", "codingSchemeDesignator": "DCM", "codeMeaning": "All algorithms succeeded; with findings" },
  "references": [{
    "sopClassUid": "1.2.840.10008.5.1.4.1.1.1.2", "sopInstanceUid": "1.2.9.1.1", "seriesInstanceUid": "1.2.9.1",
    "laterality": { "codeValue": "80248007", "codingSchemeDesignator": "SCT", "codeMeaning": "Left breast" },
    "view": { "codeValue": "399368009", "codingSchemeDesignator": "SCT", "codeMeaning": "medio-lateral oblique" },
    "pixelSpacing": [0.07, 0.07]
  }],
  "detectionStatus": "succeeded",
  "detections": [{
    "finding": { "codeValue": "129769006", "codingSchemeDesignator": "SCT", "codeMeaning": "Calcification Cluster" },
    "succeeded": true, "algorithm": { "name": "Finder", "version": "2.1" }, "images": [0]
  }],
  "analysisStatus": "not-attempted", "analyses": [],
  "findings": [{
    "kind": "single",
    "finding": { "codeValue": "129769006", "codingSchemeDesignator": "SCT", "codeMeaning": "Calcification Cluster" },
    "intent": "required", "algorithm": { "name": "Finder", "version": "2.1" }, "certainty": 87,
    "image": 0, "center": [1210.5, 1804],
    "outline": { "type": "POLYLINE", "points": [[1180, 1770], [1240, 1770], [1240, 1840], [1180, 1840], [1180, 1770]] },
    "properties": [{
      "name": { "codeValue": "111038", "codingSchemeDesignator": "DCM", "codeMeaning": "Number of calcifications" },
      "number": 7, "unit": { "codeValue": "1", "codingSchemeDesignator": "UCUM", "codeMeaning": "no units" }
    }]
  }],
  "warnings": []
}
```

A member that the report has nothing for is left out, except at the top. Images and frames count from 0; `image` and
`images` are places in `references`.

- `patient` and `study`: whose images these are, in the words that writing takes.
- `references[]`: the images, with their study and what the report says of each: `laterality`, `view`, `viewModifiers`,
  `patientOrientation`, `pixelSpacing` (down a column, along a row, in mm), `studyDate`, `studyTime`, `contentDate` and
  `contentTime`.
- `detections[]`: what was looked for, each with its `finding`, the `algorithm`, the `images`, and whether it `succeeded`.
  This is where a report says that nothing was found, and that something failed. `maximumOperatingPoint` and
  `recommendedOperatingPoint` are there for an algorithm that has several.
- `analyses[]`: the same of what was computed from detections, with `analysis` instead of `finding`.
- `detectionStatus` and `analysisStatus`: `succeeded`, `partially-succeeded`, `failed` or `not-attempted`.
- `findings[]`: what was found.
  - `kind`: `single` is on one image. `composite` is made of others, its `parts`, that belong together by their
    `relation` (`spatial`, `temporal`, `contralateral`); its `scope` is `only-image`, `one-of-several`, `several-images` or
    `several-modalities`.
  - `intent`: `required`, `optional` or `not-for-presentation`: whether a display should show it. `operatingPoint` is there
    for some that are optional.
  - `center`, `outline` and `shapes[]` (each with a `name`): column and row in pixels of the image, from the top left
    corner of its first pixel, so that the middle of the first pixel is 0.5, 0.5. `frame` is there when the mark is on one
    frame of the image. A type is that of a DICOM SCOORD: `POINT`, `MULTIPOINT`, `POLYLINE`, `CIRCLE` (centre, a point on
    it) or `ELLIPSE` (the ends of the long axis, then of the short one).
  - `certainty` and `probabilityOfCancer`: in percent, as the algorithm gives them.
  - `properties[]`: what else it says of it, each a `name` with a `code`, a `number` and its `unit`, a `text`,
    or a `date` (`YYYYMMDD`).
  - `parts` of a calcification cluster are its individual calcifications.
  - `trackingId`, `trackingUid`, `impression`.
  - `impressionIntent`: that of the impression that the finding is in, where it is another than `intent`. A display goes by both.
- `impression`: an overall one, such as an assessment category: its `algorithm` and its `properties`.
- `warnings`: what is in the report and not in the description.

#### Write one with `--cad-create`

`dcmnorm --cad-create DESCRIPTION IMAGES... OUTPUT` writes a report of a JSON file in the same words:

```bash
dcmnorm --cad-create result.json mammograms/ cad.dcm
```

```json
{
  "algorithm": { "name": "Finder", "version": "2.1", "manufacturer": "Example" },
  "detections": [
    { "finding": { "codeValue": "129769006", "codingSchemeDesignator": "SCT", "codeMeaning": "Calcification Cluster" } },
    { "finding": { "codeValue": "129793001", "codingSchemeDesignator": "SCT", "codeMeaning": "Mammography breast density" }, "images": [0, 1] }
  ],
  "findings": [{
    "finding": { "codeValue": "129769006", "codingSchemeDesignator": "SCT", "codeMeaning": "Calcification Cluster" },
    "image": 0, "center": [1210.5, 1804], "certainty": 87
  }]
}
```

- `IMAGES` are the mammograms, files or folders, also of several series; all of one study. Their order is that of `image`
  and `images`, unless the description has `references`, which names them by `sopInstanceUid`: do that for a folder. The
  patient, the study, and what the report says of each image come from their headers. A description whose `patient` has
  another `patientId` than the images is refused.
- `detections` or `analyses` is needed, also without a finding: a report that only lists findings can't say that
  nothing was found. Without `images` a detection is of all of them; `succeeded` is true unless it says false. Each image
  has to be in one. The summary and the two statuses follow from this, and are not read from the description.
- `algorithm`, with a `name` and a `version`, goes for everything that has none of its own.
- A finding needs its `image` and its `center`, but for a composite one, a breast composition, a breast geometry and an
  image quality. A mark that isn't on its image is refused, and so is a number out of its range.
- `finding` is a code of [CID 6014](https://dicom.nema.org/medical/dicom/current/output/chtml/part16/sect_CID_6014.html),
  for a composite one of [CID 6016](https://dicom.nema.org/medical/dicom/current/output/chtml/part16/sect_CID_6016.html);
  `analysis` one of [CID 6043](https://dicom.nema.org/medical/dicom/current/output/chtml/part16/sect_CID_6043.html). Codes
  aren't checked against these lists.
- `intent` is `required` unless it says otherwise.
- `seriesDescription`, `seriesNumber` (9917), `contentDate`, the UIDs, `manufacturer` and `attributes` are as for
  [`--seg-description`](#write-a-segmentation-with---seg-create). The report is complete and unverified: no person has
  checked it.
- Not written: a change between two values, where a value was measured, and the table of operating points.

The bindings have both: `readCadReport` and `writeCadReport` (Node, Java), `read_cad_report` and `write_cad_report`
(Python). The [viewer](viewer.md#cad-marks) shows the marks on the images.

### Vendor slide files (SVS, TIFF, OME-TIFF, SCN, BIF, NDPI)

dcmnorm reads the TIFF-based whole slide formats scanners write and converts them to DICOM VL Whole
Slide Microscopy Image instances (SOP class `1.2.840.10008.5.1.4.1.1.77.1.6`), one per pyramid
level plus the label, overview (macro) and thumbnail images.

| Format | Detected by | `vendor.format` |
| --- | --- | --- |
| Aperio SVS | ImageDescription starting `Aperio` | `aperio-svs` |
| Philips TIFF | ImageDescription holding Philips DP XML (`DPUfsImport`) | `philips-tiff` |
| Leica SCN | ImageDescription holding Leica SCN XML | `leica-scn` |
| Ventana BIF | XMP holding `iScan` | `ventana-bif` |
| Hamamatsu NDPI | NDPI format tag (65420), or a `.ndpi` name | `hamamatsu-ndpi` |
| OME-TIFF | ImageDescription holding OME-XML | `ome-tiff` |
| Generic tiled pyramidal TIFF | any other tiled TIFF (levels in SubIFDs or in later tiled IFDs) | `tiff` |

Classic TIFF and BigTIFF, either byte order, are read, and NDPI's 64-bit variant of classic TIFF
(offsets past 4 GiB: an 8-byte first and next directory offset, and the high 32 bits of every
entry's value or offset stored after each directory). Tiles may be JPEG (with or without shared
JPEGTables), JPEG 2000 (Aperio 33003/33005 and 34712), uncompressed, LZW, deflate or PackBits (with
or without the horizontal predictor, chunky or planar). Only the bytes the file's directories and
the requested tiles need are read, so multi-gigabyte slides are opened in milliseconds.

`--wsi-layout` accepts one slide file in place of DICOM instances and prints the same layout JSON
(levels, extras, optical paths), plus a `vendor` object: `format`, `vendor`, `scanner`,
`scannerSerial`, `software`, `acquisitionDateTime`, `mppX` / `mppY` (µm per pixel at the base level),
`objectivePower` and `properties` (the vendor's own key/value metadata). There `inputIndex` is the
level's index, or the extra's index among the extras.

```bash
dcmnorm --wsi-layout CMU-1.svs
dcmnorm wsi convert CMU-1.svs -o CMU-1/
dcmnorm wsi convert slide.tif -o out/ --attrs attrs.json --raw-encoding htj2k
dcmnorm --wsi CMU-1/*.dcm thumb.png --scale-max-size 1024     # render the result
```

`dcmnorm wsi convert SLIDE -o DIR` writes `level-0.dcm` (the base), `level-1.dcm`, ...,
`label.dcm`, `overview.dcm` and `thumbnail.dcm` (numbered when a kind repeats) into `DIR` (created
if missing), and prints a JSON summary: `{"format", "instances": [{"path", "sopInstanceUid",
"kind", "levelIndex", "transferSyntaxUid", "numberOfFrames", "bytes"}]}`. Each file is written
under a temporary name and renamed when complete, and tiles are streamed: memory use is about one
tile, not one level.

- JPEG and JPEG 2000 tiles are copied as they are (no recompression): each tile is one frame of an
  encapsulated JPEG Baseline / Extended / Lossless or JPEG 2000 (lossless when the codestream is
  reversible) instance. Shared JPEGTables are merged into every tile, and an RGB JPEG (no JFIF,
  TIFF Photometric RGB, as Aperio writes) gets an Adobe APP14 marker so decoders don't convert it
  from YCbCr. Lossy JPEG of YCbCr is `YBR_FULL_422` whatever its chroma subsampling, 4:4:4
  included: it is the only YCbCr value the VL Whole Slide Microscopy IOD allows with lossy JPEG,
  and the sampling factors in each tile's frame header govern decoding (PS3.5 8.2.1). Lossless
  JPEG of YCbCr, which the IOD has no value for, is refused.
- Every tile of a level must be coded as its first (same size, the tile size; codec; components;
  precision; chroma subsampling). A file that mixes them is refused, naming the tile.
- An encapsulated level of more than one frame gets an Extended Offset Table (7FE0,0001 /
  7FE0,0002; the Basic Offset Table stays empty), so readers find each frame without walking the
  fragments, past 4 GiB too. The CLI and the Node / Python bindings write it after the frames; the
  wasm `convertSlide` does too when its sink has a `patch(offset, bytes)` method, and otherwise
  reads the tiles of a level of 1024 frames or more (or 4 GiB or more) twice, once for their
  lengths, and leaves smaller levels without one.
- Aperio 33003 tiles hold YCbCr coded without the JPEG 2000 colour transform. When the chroma is at
  full resolution the codestream's MCT flag is set, which makes it decode to RGB unchanged, and the
  instance is `YBR_ICT`. With the chroma subsampled inside the codestream (what Aperio usually
  writes) no flag can do that: the tiles stay as they are and the instance is `YBR_FULL`, which
  PS3.5 allows for JPEG 2000 but the VL Whole Slide Microscopy IOD does not list (re-coding them
  would not be lossless). A label, overview or thumbnail coded so is decoded to native RGB.
- Hamamatsu NDPI stores each level as one JPEG with restart markers. It is cut into tiles without
  recompression: a tile is a rectangle of whole restart intervals (about 512 x 512), written as a
  complete baseline JPEG (the level's tables, a frame header of the tile's size, the intervals with
  their restart markers renumbered). Tiles at the right and bottom edges are completed with flat
  padding MCUs coded with the level's own Huffman tables. The interval positions come from the
  file's McuStarts tags, checked against the restart markers; when they are missing or wrong the
  level's JPEG is scanned for its markers once. A level without restart markers (or whose
  intervals don't divide its MCU rows evenly) is decoded whole, when it is at most 64 Mi pixels,
  and written as 512 x 512 native tiles (or `--raw-encoding`); a larger one is left out. The macro
  image is the overview (NDPI has no label); other focal planes and the focus map are left out.
  The µm per pixel come from X/YResolution, the objective power from the source lens tag, and the
  scanner's property map, reference and slide offsets go into `properties`.
- Uncompressed, LZW, deflate and PackBits tiles are decoded and written as native pixels (Explicit
  VR Little Endian, default), or as lossless JPEG 2000 / HTJ2K with `--raw-encoding jpeg2000|htj2k`.
  MinIsWhite (MONOCHROME1, which the IOD doesn't allow) samples are inverted exactly to
  MONOCHROME2; compressed MinIsWhite tiles are refused.
- A tiled level whose file leaves tiles out (offset or byte count 0, as Philips writes for
  background) becomes a TILED_SPARSE instance listing only the tiles present.
- Label, overview and thumbnail images (stripped or tiled) are single-frame instances with Image
  Type `ORIGINAL\PRIMARY\LABEL|OVERVIEW|THUMBNAIL\NONE`.
- All instances share a new Study, Series, Frame of Reference and specimen (Container Identifier =
  the end of the Series Instance UID), pixel spacing from the file's µm per pixel, the objective
  power and an optical path (brightfield, or one per channel for a fluorescence OME-TIFF). Colour
  levels and the thumbnail carry the file's ICC profile (sRGB when it has none); a label or
  overview, a photograph by another camera, carries its own directory's profile or sRGB, never the
  slide's.
- The IOD's conditional attributes are written: Lossy Image Compression Ratio (the stored tiles'
  size against the uncompressed frames), Imaged Volume Depth and Slice Thickness (0: slide files
  don't record them), Rescale Slope / Intercept for MONOCHROME2, and the empty Label Text and
  Barcode Value of a label.
- Pixel Spacing and Imaged Volume Width / Height are type 1, so they come from the file's µm per
  pixel or, when the file doesn't record it, from a `PixelSpacing` attribute in `--attrs` (the base
  level's spacing in mm, `"row\\column"` or one value; it also overrides the file's). A file with
  neither is refused, with that reason: there is no value to write that is both present and true.
- `--attrs` (a JSON file or inline JSON object: keyword, tag `"00100020"` or a path such as
  `"SpecimenDescriptionSequence[0].SpecimenIdentifier"` to a value) sets attributes on every
  instance, after the defaults: patient and study identity, accession number, the container and
  specimen identifiers and so on. SOP Class and SOP Instance UIDs, File Meta Information and the
  attributes that describe the pixel data (Rows, Columns, Samples per Pixel, Photometric
  Interpretation, bits, Number of Frames, Total Pixel Matrix size) can't be set, by any spelling.
- `--no-extras` leaves out the label, overview and thumbnail (the label often shows identifying
  text).

The bindings do the same: Node `describeSlideFile(path)` / `convertSlideFile(path, outDir, attrs,
options)`, Python `describe_slide_file` / `convert_slide_file`, and the wasm build reads a slide
through a `readAt(offset, length)` callback (`slideOpen`, `isSlideFile`, `convertSlide` streaming
each instance into a sink), so a browser converts a local file without loading it whole.

Not supported, or only in part:

- 3DHISTECH MRXS and Zeiss CZI (not read).
- Hamamatsu NDPI: only focal plane 0 (the other planes are listed as left out); the older
  Hamamatsu VMS/VMU formats are not read.
- Old-style JPEG (compression 6), floating-point or signed samples, compressed tiles stored one
  sample plane at a time, and WebP, JPEG XL or Zstandard tiles.
- Ventana BIF: tile overlaps (`TileJointInfo`) are ignored, so tiles sit on the plain grid. The
  `Label Image` / `Label_Image` directory is a photograph of the whole slide, so it becomes the
  overview; `Thumbnail` the thumbnail.
- Trestle TIFF (MedScan; tiles overlap by `OverlapsXY`) is refused: laid on the TIFF grid the slide
  would come out too large, with repeated strips at the tile edges.
- Leica SCN: the largest image of the collection is the slide; further regions are not converted.
- OME-TIFF: the first image (series); with several Z planes or time points only the first plane.
  Channels stored as separate grey images, or as the samples of one MINISBLACK image (chunky or
  planar, uncompressed / LZW / deflate / PackBits), become optical paths.
- Philips TIFF: level sizes are the TIFF's (padded to whole tiles).
- A native (uncompressed) level over 4 GiB can't be written (native Pixel Data has a 32-bit
  length); use `--raw-encoding jpeg2000` or `htj2k`.
- Generic TIFF label / macro / overview / thumbnail directories are found by the first word of
  their ImageDescription (`Label`, `Label_Image`, `macro image`, ...), not by the word appearing
  anywhere in it.

### Override type detection with `--input-type` / `--output-type`

Useful for files with no extension or a misleading one. Supported `--output-type` values are
`dicom`, `json`, `raw`, `png`, `jpeg`, `mpeg4`, `texture`.

```bash
# Convert a DICOM file with no extension to JSON
dcmnorm dicom_data --input-type dicom

# Write DICOM output without an extension
dcmnorm input.json output --output-type dicom

# Render a DICOM file to an arbitrary extension as PNG
dcmnorm test/files/dx.dcm frame.img --output-type png

# Render a DICOM file as MPEG4 without a recognized extension
dcmnorm test/files/ct.dcm output.video --output-type mpeg4 --render-fps 24
```

### Edit DICOM elements with `--set`

Set one or more DICOM element values while converting by repeating `--set KEY=VALUE`. `KEY`
can be a DICOM keyword (for example, `SOPClassUID`) or a tag expression (for example,
`(0008,0016)`):

```bash
dcmnorm test/files/dx.dcm out.dcm --transfer-syntax 1.2.840.10008.1.2.1 --set SOPClassUID=1.2.840.10008.5.1.4.1.1.2 --set StudyDescription=Normalized
```

`KEY` can also be a path into a sequence, with items counted from 0:
`RequestAttributesSequence[0].ScheduledProcedureStepID` (or `RequestAttributesSequence.0.ScheduledProcedureStepID`).
Without an index (`RequestAttributesSequence.ScheduledProcedureStepID`) the value is set in every
item that has the rest of the path; when none has, a warning names the path and the rest of the
command goes on. An item asked for by its index that does not exist is an error: `--set` adds
attributes, not sequences or items. A private attribute in an item can be set only if the file
gives its VR.

`VALUE` is read according to the element's VR:

- US, SS, UL, SL, UV, SV, FL, FD: numbers, several separated by backslashes (`--set 'RedPaletteColorLookupTableDescriptor=256\0\16'`).
- AT: tags or keywords (`--set "FrameIncrementPointer=(0018,1063)"` or `FrameIncrementPointer=FrameTime`).
- Text VRs (PN, LO, DS, IS, ...): the text as given.
- An empty `VALUE` (`--set Manufacturer=`) makes an empty element, or a sequence without items. Use
  `--remove` to delete one.
- OB, OW, OF, OD, OL, OV, UN and SQ (unless empty) have no text form and are refused; edit them through
  [DICOM JSON](#convert-dicom--json).

A value that does not fit (`Rows=abc`, `Rows=70000`) is an error that names the element, its VR and
the value, and no output is written. An element that can be US or SS (`PixelPaddingValue`,
`SmallestImagePixelValue`, ...) keeps the VR it has in the file; a new one is SS when
`PixelRepresentation` is 1 and US otherwise. A `PixelRepresentation` in the same command counts,
wherever it stands. To give an element that the file has as US a negative value, remove it first
(`--remove PixelPaddingValue`), in a command of its own.

Use `--overwrite` to write DICOM output back to the input path — useful for in-place edits:

```bash
dcmnorm test/files/dx.dcm --set SOPClassUID=1.2.840.10008.5.1.4.1.1.2 --overwrite
```

### Render frames

Render the first frame of a DICOM file to PNG:

```bash
dcmnorm test/files/dx.dcm out.png
```

Render frame 2 to JPEG with explicit quality:

```bash
dcmnorm test/files/ct.dcm out.jpg --render-frame 1 --jpeg-quality 95
```

Render to raw 8-bit frame bytes:

```bash
dcmnorm test/files/dx.dcm out.raw
```

Render all frames from a multiframe dataset to numbered PNG files (`out_000001.png`, `out_000002.png`, ...):

```bash
dcmnorm test/files/ct.dcm out.png --render-all-frames
```

Render all frames from a multiframe dataset to a single `.mp4` video:

```bash
dcmnorm test/files/ct.dcm out.mp4 --render-fps 24
```

If `--render-fps` is omitted for `.mp4` output, `dcmnorm` uses frame-rate metadata from the
DICOM instance when available (`RecommendedDisplayFrameRate`, `CineRate`, `FrameTime`, or
`FrameTimeVector`) and falls back to 24 FPS otherwise.

Movies are H.264 (High profile, 4:2:0, BT.601 limited range, constant quality, a keyframe at least
every second) in an MP4 or, for `.mov`, a QuickTime file, written by `dcmnorm` itself: nothing has
to be installed. The same frames give the same file on every platform. H.264 needs even sizes, so an
odd width or height gets one more column or row, which repeats the last. Frames can have up to 8192
columns and rows, and up to 35,651,584 pixels in all, such as 8192x4352; make larger ones smaller
with `--output-width`. The file appears under its name once it is complete, so a full disk neither
leaves half a movie nor costs an earlier one.

Rendering supports 1-bit, 8-bit, and 16-bit monochrome pixel data, as well as RGB data. The
render pipeline includes decompression when needed and applies modality LUT and VOI
LUT/windowing by default. Use `--no-modality-lut` and/or `--no-voi-lut` to disable those
steps, and `--window-center` / `--window-width` to override VOI windowing.

Photometric interpretations supported by rendering:

- `MONOCHROME1`
- `MONOCHROME2`
- `PALETTE COLOR`
- `RGB`

Both planar configurations are supported for RGB rendering (`PlanarConfiguration` 0 and 1).

### Render a region of interest with `--region`

`--region X,Y,W,H` renders only that rectangle of the image, in source pixels (`X,Y` is the
top-left corner, `W x H` the size). The crop happens after the frame is rendered (LUTs, color
conversion, ICC profile, overlay) and *before* `--output-width`/`--output-height`/
`--scale-max-size`/`--pad` and `--redact-box`, so "this ROI, scaled to fit 512 px" is:

```bash
dcmnorm test/files/mr.dcm roi.png --region 100,200,200,100 --scale-max-size 512   # 512x256
```

It applies to whichever frame `--render-frame` selects, to every frame with
`--render-all-frames` and MPEG4 output (each frame cropped the same), to raw output (stored
pixel bytes are cropped too), and to `--mpr` (see below). A region that hangs partly off the
image is clamped to the part that overlaps it (the output is then smaller than requested); an
empty region, or one entirely outside the image, is an error. `--region` is not valid with texture
(`.gputex`) output.

### Whole slide images (WSI)

A VL Whole Slide Microscopy Image (SOP class `1.2.840.10008.5.1.4.1.1.77.1.6`) stores one
pyramid level of a slide as tiles: each frame is a tile of the `TotalPixelMatrixColumns` x
`TotalPixelMatrixRows` total pixel matrix. Rendering such a file to PNG/JPEG/raw stitches the
tiles into the slide (or the `--region` of it, in total pixel matrix coordinates) instead of
rendering frame 0:

```bash
dcmnorm slide.dcm whole.jpg --scale-max-size 2048            # whole slide, downsampled
dcmnorm slide.dcm roi.png --region 40000,22000,2048,2048     # full-resolution region
```

- `DimensionOrganizationType` `TILED_FULL` places tiles by frame order (column fastest, then
  row, then focal plane, then optical path); `TILED_SPARSE` reads each frame's
  `PlanePositionSlideSequence` column/row position. Positions without a tile are filled with
  `--wsi-background` (default white); overlapping tiles are allowed. Edge tiles that extend past
  the matrix are clipped.
- Only the tiles that intersect the region are decoded. A large downsample is box-averaged while
  stitching, so the full-resolution region is never held in memory; outputs over 100 megapixels
  (or 65535 px per side) are refused with an error that suggests `--scale-max-size`.
- `--wsi-focal-plane N` / `--wsi-optical-path N` pick the plane / path (default 0).
  Monochrome slides use `--window-center`/`--window-width` if given, otherwise the full
  BitsStored range for every tile (not each tile's own automatic window).
- `--no-wsi-stitch`, `--render-frame N` (N > 0) or `--render-all-frames` render individual tiles
  like any multi-frame image.

To render from a pyramid, pass every level of the slide (the instances of one series) with
`--wsi`: all paths but the last are INPUTs, the last is OUTPUT (or pipe the inputs with `-I`).
`--region` stays in base (largest) level pixels; the coarsest level that still has the requested
output resolution is chosen (only that file is read in full) and the region is mapped onto it by
the ratio of the levels' total pixel matrix sizes. `--wsi-level N` forces a level (0 = base).
LABEL and OVERVIEW images in the input are ignored.

The viewer names the parts of a slide in the same pixels: labels made from such a picture can be shown on the slide in the
[labeling mode](viewer.md#labeling), after a place `x, y` on the picture is turned into `X + x * W / width, Y + y * H / height`.

```bash
dcmnorm --wsi slide/*.dcm thumb.png --scale-max-size 1024
dcmnorm --wsi slide/*.dcm roi.jpg --region 30000,12000,8000,6000 --output-width 1000 --verbose
ls slide/*.dcm | dcmnorm -I --wsi overview.png --scale-max-size 512
```

`--verbose` reports the chosen level, the region in base and level pixels and the number of
tiles decoded.

### Edit a slide with `wsi edit`

`dcmnorm wsi edit FILES... -o DIR` reads the DICOM files of one slide (its magnification levels,
label, overview and thumbnail) and writes them to `DIR` under the same names, with the changes you
ask for:

```bash
dcmnorm wsi edit slide/*.dcm -o edited/ \
  --redact-box 52000,1200,8000,3000 \
  --drop label,overview \
  --set PatientID=ANON-1 --set ContainerIdentifier=ANON-1-A \
  --set SpecimenDescriptionSequence.SpecimenIdentifier=ANON-1-A-1 \
  --remove BarcodeValue --remove LabelText --remove-private-tags
```

You decide what to redact, leave out and change: the command looks for nothing by itself, and only
does what it is given.

**Regions.** `--redact-box X,Y,W,H` (repeatable) is in pixels of the base level, the largest total
pixel matrix. It is painted on every level that shows it, the thumbnail included, in every focal
plane and optical path. On a smaller level a region grows to whole pixels and by one more, because
those pixels mix in their neighbours. Negative `X` or `Y` count from the right or bottom, `W` and `H`
may be percentages (`25%`), and `--redact-color` sets the color (default black).

- Give all the levels, the base level included: a level that isn't among the inputs is not painted.
- A label or overview is taken by another camera, so a place on the slide says nothing about it.
  Regions are not painted there: leave these images out with `--drop`, or paint one on its own with
  [`--redact-box`](#redaction).
- An input on which the regions can't be placed (another slide, a level that starts elsewhere or whose
  pixel spacing contradicts its size, a file that is no slide image) is an error, and so is a region that covers no pixel. Nothing is written
  then.

Only the tiles that a region touches are decoded and encoded again. The others are copied byte for
byte. The new tiles are held in memory until the file is written, and nothing else of the slide is, so
memory use follows the size of the regions. JPEG tiles are encoded with their own quantization
tables and chroma subsampling, so what the region doesn't cover in them changes very little; an ICC
profile or other metadata inside such a tile isn't kept (the profile in the header is). Where a tile
can't be encoded to fit the file's header, or the file is deflated or big endian, all tiles of that
file are encoded again, in memory, and `allTilesEncoded` says so.

A redacted file also loses the other copies of its pixels, as with [`--redact-box`](#redaction): icon
images, former pixel data and overlays inside the regions.

**Images.** `--drop label,overview,thumbnail` leaves out images of these kinds, by the third value of
their Image Type. A label or overview that stays is copied with its pixels as they are.
`specimenLabelInImage` in the output repeats what a file says about itself (Specimen Label in Image,
`0048,0010`): with `YES` it shows the label of the slide, whatever its kind.

**Attributes.** `--set KEY=VALUE`, `--remove KEY` and `--remove-private-tags` work as for
[single files](#edit-dicom-elements-with---set), on every file written. `--set KEY=` empties an
attribute, a sequence too, which suits those that must be present but may be empty. Attributes that
describe the pixels or place the tiles (`Rows`, `NumberOfFrames`, `TotalPixelMatrixColumns`,
`PerFrameFunctionalGroupsSequence`, ...) can't be changed, and
`SOPInstanceUID` can be set for one file at a time only. Besides the patient and study attributes,
these often identify a slide:

- `ContainerIdentifier`, `IssuerOfTheContainerIdentifierSequence`,
  `AlternateContainerIdentifierSequence`, `ContainerDescription`
- `BarcodeValue` and `LabelText`
- in `SpecimenDescriptionSequence`: `SpecimenIdentifier`, `SpecimenUID`,
  `IssuerOfTheSpecimenIdentifierSequence`, `SpecimenShortDescription`, `SpecimenDetailedDescription`,
  `SpecimenPreparationSequence`

The inputs are never changed. The files appear in `DIR` when all are complete, or, on an error, none
does. `DIR` can't be the directory of an input, and a file of the same name that is there already is an
error: nothing is replaced. **File names are kept**, so check those too. The
command prints what it did:

```json
{"files": [
  {"input": "slide/level-0.dcm", "output": "edited/level-0.dcm", "inputIndex": 0, "kind": "LEVEL",
   "dropped": false, "tiles": 4096, "tilesRedacted": 170, "allTilesEncoded": false,
   "specimenLabelInImage": "NO", "notes": []}
]}
```

The bindings do the same with the same options: Node `editWsi`, Python `edit_wsi`, Java
`Dcmnorm.editWsi`, and the wasm build's `editWsi` for files in memory.

### Export a GPU texture (`.gputex`)

`--output-type texture` (or a `.gputex` output extension) packs a frame or volume as a lossless,
GPU-upload-ready payload instead of an 8-bit windowed render: the raw `int16`/`uint16` sample
lattice (row-major, little-endian, gzip-compressed by default), plus a `rescaleSlope`/
`rescaleIntercept` pair for recovering physical values (e.g. HU). This lets a client do its own
window/level and oblique reslicing in a GPU shader instead of round-tripping to the server per
interaction - see `dicom_io::texture_export`'s module doc for the full rationale.

Every export writes two files: `OUTPUT` (the payload bytes) and `OUTPUT.json` (a `TextureMeta`
sidecar - dimensions, physical spacing/origin/orientation, rescale slope/intercept, a default
window/level, and whether/how the payload is compressed). Always read `compression` from the
sidecar rather than assuming gzip - `--texture-compression none` disables it per export.

Export a single frame as a depth-1 texture:

```bash
dcmnorm test/files/dx.dcm frame.gputex
```

Export a specific frame with an explicit default window, capping the longest axis at 1024 samples:

```bash
dcmnorm test/files/ct.dcm frame.gputex --render-frame 1 --window-center 40 --window-width 400 --texture-max-dim 1024
```

Export a whole CT/MR series as one volume texture (its own native voxel lattice, not a reformatted
plane - `--mpr`'s plane/depth/spacing flags don't apply here, only the volume-building/plane-value
is needed to select `--mpr`'s multi-file mode):

```bash
dcmnorm --mpr axial series_dir/*.dcm volume.gputex
```

Skip gzip compression (e.g. when the transport already compresses, such as a websocket permessage-deflate connection):

```bash
dcmnorm --mpr axial series_dir/*.dcm volume.gputex --texture-compression none
```

A third texture kind, `ContentKind::FrameStack` (`"framestack"` in the sidecar), packs several
independent original frames — a cine instance's own frames, or one file per instance in a
non-MPR-eligible multi-image series — as one texture-array upload with no resampling and no
physical geometry (`rowSpacing`/`origin`/etc. are meaningless for this kind). The sidecar's
`layerWindowCenters`/`layerWindowWidths` hold each frame's own window: the file's, else the range of
that frame, as the CLI renders it, so the brightness can vary between the frames of a file without a
window. `defaultWindowCenter`/`Width` is one window for the whole stack. `defaultWindowFromRange` and
`layerWindowFromRange` (each layer's) say that a window is such a range, as neither the file nor the
caller gave one. It is a DICOM linear window, except one narrower than 1, which is `LINEAR_EXACT`
(PS3.3 C.11.2.1.3.2): the linear function has no window for a range below 1. `layerWarnings` has each
layer's `warning`, and is empty if none has one. This kind has no CLI
invocation today; it's exposed only via each binding's own `exportFrameStackTexture`/
`export_frame_stack_texture` — see [`bindings/node`](../bindings/node/)'s,
[`bindings/python`](../bindings/python/)'s, or [`bindings/java`](../bindings/java/)'s own README.

### Render a Multiplanar Reformation (MPR)

MPR builds one 3D volume from multiple DICOM slice files (sharing a parallel stack - e.g. one
CT/MR series) and reformats it into either one 2D plane or a STACK of slices, honoring each
slice's real `ImagePositionPatient`/`ImageOrientationPatient`/`PixelSpacing`/`SliceThickness`
rather than just stacking images. Depending on `OUTPUT`'s extension, the result is a rendered
2D image (or a numbered series of them), a proper multi-instance DICOM series, or a single
whole-volume NIfTI/NRRD file - see [Reformatting a STACK of
slices](#reformatting-a-stack-of-slices-----mpr-depth-ranges) below. This is the same
`dicom_io::volume` code the Node bindings use for the interactive viewer, exposed directly for
scripting/testing. The whole file set is always read and combined within this single `dcmnorm`
process - one `build_volume` call sees every slice given - so a series can never end up silently
split across separate volumes.

`--mpr` supplies its input files the same way as any other multi-file operation (see
[Batch mode](#batch-mode-with--i----stdin-paths-or-a-file-list) above) - directly as positional
arguments (shell globs work as usual) or piped via `-I`/`--stdin-paths`. Either way, `--mpr` is
what says "combine these into one volume, with the last path as OUTPUT" instead of the default
"process each independently" - its value is either a canonical view or an oblique rotation, not
both combined:

```bash
dcmnorm --mpr axial series_dir/*.dcm out.png
find series_dir -name "*.dcm" | dcmnorm -I --mpr axial out.png
```

The three canonical, patient-anatomy-aligned views:

```bash
dcmnorm --mpr coronal series_dir/*.dcm coronal.png
dcmnorm --mpr sagittal series_dir/*.dcm sagittal.png
```

An arbitrary oblique camera angle - `YAW,PITCH,ROLL` (degrees, about the patient's Z/X/Y axes
respectively), applied to the volume's own native acquisition basis:

```bash
dcmnorm --mpr 15,30,0 series_dir/*.dcm oblique.png
```

`--mpr-origin X,Y,Z` (patient/LPS millimeters) recenters the reformat; it defaults to the volume's
own physical center. For the common case of stepping along the CURRENT view's own depth axis,
`--mpr-depth MM` is more convenient than recomputing a 3D point - it offsets `--mpr-origin` (or
the default center) along the resolved plane's own normal:

```bash
dcmnorm --mpr coronal --mpr-depth -15 series_dir/*.dcm coronal-anterior.png
```

By default MPR reformats an infinitely-thin plane (one voxel thick). `--mpr-thickness MM`
reformats a thick slab instead - multiple depths spanning that many millimeters, centered on the
plane, combined per `--mpr-projection` (`mip`, the default - maximum intensity projection, the
radiology-standard way to make a thin vessel or bright structure visible across a slab even if it
only crosses the exact center plane at one point; `minip` - minimum intensity projection; or
`average`):

```bash
dcmnorm --mpr coronal --mpr-thickness 20 --mpr-projection mip series_dir/*.dcm coronal-mip.png
```

`--mpr-spacing MM` sets the physical size of one output pixel (the same in both axes, so the
reformat is never distorted even when slice spacing differs from in-plane pixel spacing); it
defaults to the volume's own smallest voxel dimension. `--output-width`/`--output-height` (shared
with normal rendering) size the output image, defaulting to the volume's own row/column count.
`--window-center`/`--window-width` apply VOI windowing (for `.png`/`.jpg`/`.dcm` output - see below, VOI windowing never applies to `.nii`/`.nii.gz`/
`.nrrd`, which always carry true rescaled values). The window is applied exactly as given - values
below it are black, above it white - without the fallback to min/max normalization a 2D render uses
when a file's own window barely overlaps its pixels; the same holds for `--vr` projections.

`--region X,Y,W,H` reformats only that sub-rectangle of the `--output-width` x `--output-height`
plane grid: the plane center moves onto the region and the grid shrinks to it (same spacing and
orientation), so only the region's pixels are sampled, and it works for every MPR output kind
(images, DICOM series, NIfTI/NRRD). Without an explicit `--window-center`/`--window-width`, the
automatic window is computed over the region alone.

```bash
dcmnorm --mpr coronal --region 128,96,256,192 series_dir/*.dcm coronal-roi.png
```

`--mpr-origin`/`--mpr-depth`/`--mpr-spacing`/`--mpr-thickness`/`--mpr-projection` all require
`--mpr` itself (they carry no "which plane" information on their own, so using them without it is
a clear error rather than a silently-ignored flag); `--mpr-projection` additionally requires a
positive `--mpr-thickness`. MPR mode is incompatible with `--filter`/`--transfer-syntax`/`--set`/
`--remove`/`--render-all-frames`/`--render-fps`/`--scale-max-size` and the 2D-only
`--redact-box`/`--redact-color` (a reformat would be written unredacted), `--pad`/`--pad-color` and
overlay flags, and fails with a clear error
(rather than a silently wrong reformat) if the given files don't share a consistent
`ImageOrientationPatient` - e.g. an accidentally mixed set of series. A gantry-tilted stack
(parallel slices whose origins drift within the slice plane) is fine: it is desheared onto an
orthogonal grid. One Enhanced CT/MR/PET multi-frame file is a whole volume on its own.

#### Reformatting a STACK of slices - `--mpr-depth` ranges

A bare `--mpr-depth MM` (or omitting it, default `0`) offsets a single plane, as above - exactly
one output slice. `--mpr-depth` also accepts a RANGE, which switches the whole `--mpr` invocation
from "one reformatted plane" to "a stack of slices spanning that depth range":

```bash
--mpr-depth START:END          # e.g. -20:20
--mpr-depth START:END:STEP     # explicit step, e.g. -20:20:2
--mpr-depth all                # the volume's own full extent along the plane's normal
--mpr-depth all:STEP           # full extent, explicit step
```

The step defaults to `--mpr-thickness` (contiguous, non-overlapping slabs - the natural default
when you're already asking for a thick reformat) if it's set, else `--mpr-spacing`. `all` computes
the volume's own physical extent along the resolved plane's normal by projecting its bounding box
onto that normal - correct even for an oblique (rotated) plane whose normal isn't the volume's own
acquisition axis.

What a multi-slice stack produces depends entirely on `OUTPUT`'s extension:

- **`.png`/`.jpg`/`.jpeg`**: one numbered file per slice - `OUTPUT_000001.png`,
  `OUTPUT_000002.png`, ... (the same `{stem}_{NNNNNN}.{ext}` convention `--render-all-frames`
  already uses) - each one an independent, VOI-windowed, 8-bit render exactly like a single-plane
  `--mpr` output.
- **`.dcm`/`.dicom`**: one numbered, spatially-valid DICOM file per slice (see below) sharing a
  single `SeriesInstanceUID`, so any PACS/viewer groups them as one loadable series.
- **`.nii`/`.nii.gz`/`.nrrd`**: the entire stack as ONE whole-volume file (see below).

A single depth (the default, or an explicit non-range `--mpr-depth MM`) still writes exactly one
file at `OUTPUT` for every extension, including `.dcm`/`.nii`/`.nrrd`.

```bash
# 41 coronal slices, 2mm apart, as a numbered PNG stack:
dcmnorm --mpr coronal --mpr-depth -40:40:2 series_dir/*.dcm coronal.png

# The same slices as a proper multi-instance DICOM series:
dcmnorm --mpr coronal --mpr-depth -40:40:2 series_dir/*.dcm coronal.dcm

# The whole volume, reformatted to a 1mm-isotropic coronal-oriented NIfTI:
dcmnorm --mpr coronal --mpr-depth all --mpr-spacing 1 series_dir/*.dcm coronal.nii.gz
```

`--output-type` is not valid with `.nii`/`.nii.gz`/`.nrrd`/`.dcm` output - the format is
determined entirely by `OUTPUT`'s extension for these.

#### Whole-volume export - NIfTI and NRRD

`.nii`/`.nii.gz` (gzip-compressed) and `.nrrd` write the ENTIRE reformatted stack as a single
volumetric file - float32 voxels carrying true rescaled values (e.g. Hounsfield units for CT),
never VOI-windowed or 8-bit-encoded, so the export is suitable for real volumetric analysis (3D
Slicer, ITK-SNAP, FSL, etc.), not just visual inspection. Neither format is available via an
existing well-maintained Rust crate, so both are written directly by `dcmnorm`:

- **NIfTI-1** (`.nii`/`.nii.gz`) uses `sform` for orientation. NIfTI's coordinate convention is
  RAS+ (Right/Anterior/Superior), while DICOM (and `dcmnorm`'s own geometry) is LPS+
  (Left/Posterior/Superior) - every direction vector and the origin get their X/Y components
  negated on export, the same convention `dcm2niix`/`nibabel` use for DICOM-derived NIfTI files.
- **NRRD** (`.nrrd`) names its space directly (`space: left-posterior-superior`), so no axis flip
  is needed - arguably the more direct/less error-prone choice for a DICOM-derived export.

#### Multi-file DICOM series output

`.dcm`/`.dicom` output wraps each reformatted slice in a standalone, spatially-valid DICOM object
using **Multi-frame Grayscale Word Secondary Capture Image Storage**
(`1.2.840.10008.5.1.4.1.1.7.3`, `NumberOfFrames=1` per file) - not plain "Secondary Capture Image
Storage", which is 8-bit-only per its IOD and can't carry signed 16-bit rescaled values. Each
slice's `ImagePositionPatient`/`ImageOrientationPatient`/`PixelSpacing`/`SliceThickness` reflect
its actual reformatted geometry (not copied from the source series), so the output is a genuinely
reconstructable spatial series, not just a flat picture with DICOM headers bolted on. `PixelData`
is stored as signed 16-bit with `RescaleSlope=1`/`RescaleIntercept=0` - the stored value IS the
physical value - so any DICOM viewer can window it however it likes, rather than getting a
pre-baked 8-bit render. Patient/study-identifying attributes (`PatientName`, `PatientID`,
`StudyInstanceUID`, `Modality`, etc.) are copied best-effort from the first input file, so the
derived series stays associated with its source study; `SeriesDescription` is fixed to
`"MPR Reformat"` and `SeriesNumber` to `9901`, deliberately unlikely to collide with a real
acquired series. `SeriesInstanceUID` is generated once per `--mpr` invocation and shared across
every file in the output stack; `SOPInstanceUID`/`StudyInstanceUID` (when not copied from the
source) use the UUID-derived DICOM UID scheme (PS3.5 Annex B, `2.25.<uuid>`), needing no
registered organization root.

#### Redaction

`--redact-box` paints a filled box over the pixels, in a rendered image or, with DICOM output, in
every frame of the file. Repeat it for more boxes; `--redact-color` sets the color (default black):

```bash
dcmnorm --redact-box 0,0,100%,40 us.dcm redacted.dcm
```

In a rendered image the boxes are placed on what is written, after `--region` and scaling. A box that
covers no pixel gives a warning.

The frames of a whole slide image are tiles of one image. With DICOM output, and where tiles are
rendered one by one (`--render-all-frames`, `--render-frame`, `--no-wsi-stitch`, movies), the boxes
are in pixels of the total pixel matrix, before `--region` and scaling, and each tile is painted where
a box lies on it, in every focal plane and optical path. If the place of a tile isn't known, or the
matrix is larger than a frame and the file says that it isn't tiled (`3D`), the command refuses and
writes nothing. Where the slide is rendered as one image, the boxes are in its
output pixels, which are those of the matrix if it is neither cropped nor scaled. The same goes for
other images with a total pixel matrix. **The other files of a slide are separate images and are not
redacted with it**: other resolutions, the label, which often has the patient's name on it, and the
overview. Other resolutions need boxes of their own size.
[`dcmnorm wsi edit`](#edit-a-slide-with-wsi-edit) paints a region on all of them at once.

Raw output is painted too: the covered samples get the value for the color, or black where the image
has no colors. It is never scaled, so boxes can't be combined with an output size there. In native
`YBR_FULL_422` images two pixels share their color, so raw and DICOM output cover such pairs as a
whole. A `PALETTE COLOR` image gets a palette index, so the color of the box depends on the palette.
Layouts that can't be painted are refused, and so are files with more frames declared than their pixel
data holds. Nothing is written then. A video is an exception: if its file says another number of frames than
the stream has, the stream's is used, with a warning. It is refused only if it says more frames than there
are bytes.

A DICOM file can hold the covered pixels a second time. With DICOM output, redaction also removes:

- every Icon Image Sequence (`0088,0200`), the embedded thumbnail, at the top level and in the items
  of sequences, private ones included, and in values of unknown representation (`UN`) that hold a
  sequence. A `UN` element that seems to hold an icon or former pixel data but can't be read is
  removed as a whole, with a warning
- Float and Double Float Pixel Data (`7FE0,0008`/`0009`) next to the Pixel Data
- former pixel data of the image, at any depth: in the Modified Attributes and the Nonconforming
  Modified Attributes Sequence (`0400,0550`/`0551`)
- Data Set Trailing Padding (`FFFC,FFFC`)
- the part of overlay planes (`60xx,3000`) inside the boxes. The rest of the overlay stays. If an
  overlay doesn't say where it lies, all of it stays, with a warning. If it isn't sure where its
  second frame begins, more than the box is cleared, also with a warning

It leaves what need not show the same image, so check for these when you de-identify:

- private elements and other images inside sequences. `--remove-private-tags` removes the private
  elements at the top level, with all they hold, but not those inside the items of standard sequences
- private elements of known representation with data in a format of their own (`OB`)
- other elements with identifying text (the header), and other files, such as a `DICOMDIR` with icons

Files written without `--redact-box` keep all of this.

#### Overlay planes

DICOM overlay planes (group `60xx`, up to 16 per instance: `6000,eeee` .. `601E,eeee`) are
composited onto the rendered image. Both encodings defined by the standard are supported:

- **Distinct `OverlayData`** (`60xx,3000`, current standard): `OverlayBitsAllocated`=1, a
  separately-stored 1-bit-per-pixel bitmap, packed LSB-first.
- **Embedded in `PixelData`** (legacy CR/DX): `OverlayBitsAllocated` equals the image's own
  `BitsAllocated`, and `OverlayBitPosition` names a specific high bit unused by `BitsStored`.

If an instance has one or more overlays, the first available overlay (ascending by DICOM group)
renders by default:

```bash
dcmnorm test/files/overlay.dcm out.png
```

Select a different overlay by its 0-based index (ordinal among the overlays present, not the raw
DICOM group), or disable overlay rendering entirely:

```bash
dcmnorm test/files/overlay_multi.dcm out.png --overlay-index 1
dcmnorm test/files/overlay.dcm out.png --no-overlays
```

Overlay pixels render in a fill color, `R,G,B` (0-255 each) or `#RRGGBB` hex, defaulting to
green (`0,255,0`):

```bash
dcmnorm test/files/overlay.dcm out.png --overlay-color 255,0,0
```

`--overlay-index`/`--overlay-color` require overlays to be enabled (they conflict with
`--no-overlays`), and an `--overlay-index` beyond the number of overlays present is an error
rather than being silently clamped.

Three small synthetic (no PHI, not derived from any real study) fixtures exercise overlay
rendering: `test/files/overlay.dcm` (one overlay, distinct `OverlayData`), `test/files/
overlay_multi.dcm` (two overlays, distinct `OverlayData`), and `test/files/overlay_embedded.dcm`
(one overlay, legacy embedded-in-`PixelData` encoding).

Use `--verbose` to print render/conversion diagnostics. For stage-by-stage performance timing,
set `DCMNORM_PERF=1` (or `true`/`yes`/`on`):

```bash
DCMNORM_PERF=1 dcmnorm test/files/mr.dcm out.jpg --output-width 920 --output-height 758

# or with an explicit render format for a file without a recognized extension
DCMNORM_PERF=1 dcmnorm test/files/mr.dcm output.img --output-type jpeg --output-width 920 --output-height 758
```

### Render a 3D volume rendering (`--vr`)

`--vr` builds the same 3D volume `--mpr` does (positional slice files with the last path as
OUTPUT, or `-I`/`--stdin-paths`; one Enhanced CT/MR/PET multi-frame file is a whole volume; gantry
tilt is desheared) and ray-casts the WHOLE volume into one image instead of cutting a plane. It runs
on the CPU (all cores), in patient millimeters, so anisotropic voxels and oblique acquisitions
render undistorted.

```bash
dcmnorm --vr mip series_dir/*.dcm mip.png                      # maximum intensity projection
dcmnorm --vr composite series_dir/*.dcm bone.png               # color DVR, ct-bone preset for CT
find series_dir -name "*.dcm" | dcmnorm -I --vr minip airways.png
```

Modes:

- `mip` / `minip` - maximum / minimum intensity along each ray (vessels and bone / airways).
- `average` - the mean along each ray, a ray-sum or DRR-like radiograph.
- `composite` (alias `dvr`) - front-to-back alpha compositing through a color + opacity transfer
  function, with gradient shading (a Blinn-Phong headlight; `--vr-shading off` disables it) and
  early ray termination.

`mip`/`minip`/`average` write grayscale and honor `--window-center`/`--window-width` (on the
modality values - HU for CT - like a 2D render; without them the output spans the rendered
range, as MPR does). `composite` writes RGB composited over `--vr-background` (default black);
window flags are an error with it.

Camera: `--vr-view` names where the viewer stands - `anterior` (default: the patient's right on the
image left, head up, the coronal convention), `posterior`, `left`, `right` (head up), `superior`
(from above the head, anterior up) or `inferior` (from below the feet, anterior up, patient's right
on the image left - the axial convention). `coronal`, `sagittal` and `axial` are accepted as aliases
(`axial` uses the volume's own acquisition basis, like `--mpr axial`). `--vr-rotate YAW,PITCH,ROLL`
then rotates the camera by degrees about the patient Z/X/Y axes (the `--mpr YAW,PITCH,ROLL`
convention). Projection is orthographic; `--vr-perspective DEGREES` switches to a perspective camera
with that vertical field of view.

Framing: the image is centered on `--vr-center X,Y,Z` (patient mm; default the crop box's center,
else the volume's) and by default is just large enough to show the whole (cropped) volume from that
camera, at `--vr-spacing MM` per pixel (default the volume's smallest voxel spacing).
`--output-width`/`--output-height` set the size explicitly, and `--vr-zoom FACTOR` magnifies (it
divides the pixel size and keeps the image size). `--vr-step MM` is the sample distance along each
ray (default half the smallest voxel spacing; larger is faster and coarser).

Clipping: `--vr-crop C0:C1,R0:R1,S0:S1` keeps an inclusive range of voxel columns, rows and slices
(slices in spatial order); `--vr-crop-mm X0:X1,Y0:Y1,Z0:Z1` keeps an axis-aligned box in patient
(LPS) millimeters. Both can be combined.

```bash
dcmnorm --vr composite --vr-view left --vr-rotate 0,0,20 series_dir/*.dcm left.png
dcmnorm --vr mip --vr-crop-mm=-80:80,-200:200,-50:150 --window-center 300 --window-width 700 \
        series_dir/*.dcm chest-mip.png
```

#### Transfer functions

`composite` maps each sample's modality value through a transfer function: color and opacity
control points with linear interpolation between them (the end points hold beyond the range).
Pick a built-in preset with `--vr-preset`, or give your own with `--vr-tf` (not both):

| Preset | Shows |
|---|---|
| `ct-bone` | Bone ivory to white; soft tissue transparent. The default for CT. |
| `ct-soft-tissue` | Faint skin and fat, muscle and organs red-brown, bone white. |
| `ct-lung` | Lung parenchyma pale pink; air and soft tissue transparent, bone faint. |
| `ct-angio` | Contrast-filled vessels red, bone white. |
| `mr-default` | Relative to the volume's value range (works for MR, PT, anything). The default for non-CT. |

`--vr-tf` takes the same `VALUE:R,G,B,A;VALUE:R,G,B,A;...` form every binding's
`transferFunction` option takes: `VALUE` in modality units (HU for CT) or a percentage of the
volume's own value range (`40%`), `R,G,B` 0-255, and `A` an opacity 0-1 **per millimeter** of ray
travel (so changing `--vr-step` changes quality, not brightness). Quote it - `;` is a shell
separator:

```bash
dcmnorm --vr composite --vr-tf '-1000:0,0,0,0;150:0,0,0,0;300:220,60,50,0.5;1200:255,255,255,0.9' \
        series_dir/*.dcm custom.png
dcmnorm --vr composite --vr-tf '0%:0,0,0,0;30%:0,0,0,0;60%:255,200,150,0.4;100%:255,255,255,0.8' \
        mr_series/*.dcm mr.png
```

#### Turntables

`--vr-turntable N` renders N frames of a full turn, starting from the chosen view: numbered
`.png`/`.jpg` files (`out_000001.png`, ...), concatenated `.raw` frames, or one `.mp4`/`.mov` movie
(`--render-fps` sets the rate, default 24). The last frame is one step before the first, so a movie
that repeats turns without a stop.

`--vr-turntable-axis` chooses the axis of the screen that the volume turns about: `vertical` (the
default) turns its front to the image right, so a quarter turn from `anterior` shows the patient's
right side; `horizontal` turns its front up, so a quarter turn shows the patient from below.

Unless `--output-width`/`--output-height`/`--vr-spacing` are given, every frame shares one default
framing that fits the volume at every angle about that axis, so a long or wide volume is not clipped
as it turns. The grayscale modes without `--window-center`/`--window-width` also share one window, the
range of the values of all frames, so that the brightness does not change during the turn (finding it
takes a second pass, about twice the time):

```bash
dcmnorm --vr composite --vr-turntable 72 --render-fps 24 series_dir/*.dcm spin.mp4
dcmnorm --vr mip --vr-turntable 72 --vr-turntable-axis horizontal series_dir/*.dcm tumble.mp4
```

`--vr` cannot be combined with `--mpr`; every other `--vr-*` flag requires `--vr`, and `--vr-preset`
/`--vr-tf`/`--vr-shading`/`--vr-background` require `composite`. Like MPR it is incompatible with
`--filter`/`--transfer-syntax`/`--set`/`--remove`/`--render-all-frames`/`--scale-max-size` and the
texture flags, and it rejects the 2D render options it would otherwise ignore - `--redact-box`/
`--redact-color` (the output would be unredacted), `--pad`/`--pad-color`, the overlay flags,
`--region`, `--render-frame`, `--no-modality-lut`/`--no-voi-lut`/`--no-icc-profile` and the `--wsi*`
flags. The library API is `dicom_io::resolve_volume_render_params` +
`render_volume`/`render_volume_pixels`/`render_volume_values`, the same options the bindings expose
as `renderVolume`/`render_volume`.

Rough speed (22-core desktop, 512x512x200 CT, 512x512 output): MIP ~0.15 s, composite (ct-bone)
~0.1 s, composite (ct-soft-tissue) ~0.6 s, average ~0.6 s; single-threaded (and in the
WebAssembly build) roughly 5-10x longer.

### Batch mode with `-I` / `--stdin-paths` or a file list

`dcmnorm` has two interchangeable ways to run the same options across multiple input files
instead of just one - pick whichever fits how the file list is produced. Both apply the same
options to every path; errors for individual files are printed to stderr with the filename, and
`dcmnorm` exits non-zero if any file fails. (`--mpr` repurposes the same file list to mean
something different - combine every file into one volume instead of processing each
independently - see [Render a Multiplanar Reformation (MPR)](#render-a-multiplanar-reformation-mpr).)

Give 3 or more files directly as positional arguments - no special flag needed, shell globs work
as usual since the shell expands them into separate arguments before `dcmnorm` ever sees them:

```bash
dcmnorm *.dcm
```

(2 or fewer positional arguments are always `[INPUT] [OUTPUT]`, per the single-file convention
above - batch mode only kicks in at 3+, since that shape was otherwise always a "too many
arguments" error.)

Or pipe input paths from stdin, one path per line, via `-I`/`--stdin-paths` - best for a file list
produced by another command (`find`, a database query, ...) or too large for a shell command line:

```bash
find . -name "*.dcm" | dcmnorm -I
```

`--set` also applies in batch mode, and combines with `--overwrite` to update each file in place:

```bash
find . -name "*.dcm" | dcmnorm -I --set SOPClassUID=1.2.840.10008.5.1.4.1.1.2
find . -name "*.dcm" | dcmnorm -I --set SOPClassUID=1.2.840.10008.5.1.4.1.1.2 --overwrite
```

To emit `file://` `BulkDataURI` values in batch mode, also pass `--bulk-data-source` without a value:

```bash
find . -name "*.dcm" | dcmnorm -I --bulk-data uri --bulk-data-source
```

### Transcode and inspect transfer syntaxes

Transcode a DICOM file to Explicit VR Big Endian:

```bash
dcmnorm test/files/dx.dcm out.dcm --transfer-syntax 1.2.840.10008.1.2.2
```

List the transfer syntaxes known to the current build and whether dataset read/write and
pixel decode/encode are available:

```bash
dcmnorm --list-transfer-syntaxes
```

Transfer-syntax support is build-specific. The default build in this repository enables the
JPEG-LS, JPEG XL and JPEG 2000 encode codec features in addition to the DICOM library support that
is available without extra native imaging libraries:

- native uncompressed syntaxes
- deflated dataset syntaxes
- encapsulated uncompressed pixel data
- MPEG-2 (`.100`/`.101`) decode/encode, built in (see
  [Video transfer syntaxes](#video-transfer-syntaxes))
- MPEG-4 AVC/H.264 decode (`.102`-`.106`) and encode (`.102`, `.104`), built in (same section)
- HEVC/H.265 decode (`.107`, `.108`), built in (same section); it is not encoded
- JPEG baseline decode/encode
- JPEG extended and JPEG lossless decode-only
- JPEG-LS lossless and near-lossless decode/encode (`dcmnorm-jpegls`, pure Rust)
- JPEG 2000 decode, plus encode to `.90`/`.91` (pure-Rust `j2k`)
- High-Throughput JPEG 2000 (HTJ2K) decode for `.201`-`.203`, plus lossless encode to `.201`/`.203` (pure-Rust `j2k`)
- JPEG XL decode for `.110`-`.112` (jxl-oxide), plus lossless encode to `.110` (zune-jpegxl,
  pure Rust; unsigned 8/16-bit samples, 1 or 3 samples per pixel, at least 2x2 pixels)
- RLE lossless decode/encode (pure Rust; 8 or 16 bits allocated; grey, palette, RGB and YBR_FULL)

Transfer syntaxes which the current build cannot encode or decode are reported explicitly by
`--list-transfer-syntaxes` and by transcoding errors.

### Video transfer syntaxes

**MPEG-2** (`.100` Main Profile at Main Level, `.101` Main Profile at High Level) is built into
`dcmnorm` on every platform: the command line, the Node, Python and Java bindings and WebAssembly.
It reads and writes MPEG-2 with its own code. `--list-transfer-syntaxes` shows
`builtin` as its engine. Every frame is decoded to 8-bit RGB, or grey when SamplesPerPixel is 1;
output is identical on every platform and for any number of threads.

- Decoding takes frames of up to 8192x8192. A stream that uses a tool that is not supported
  (MPEG-1, 4:2:2 or 4:4:4 chroma, scalable video, a change of size or chroma within the stream) is
  refused with a message naming it.
- Encoding follows PS3.5 8.2.5 and 8.2.6. `.100` takes images of up to 720x480 at up to 30 frames a
  second, or up to 720x576 at 25. `.101` takes exactly 1280x720 (up to 60 frames a second) or
  1920x1080 (up to 30). The rate is `CineRate`, else `FrameTime`, else the mean of `FrameTimeVector`
  (25 when none is recorded, and for a file of one frame, whose recorded rate is ignored).
  `.101` takes only the rates of PS3.5 table 8-2 (25, 29.97, 30, 50, 59.94 and 60), because
  `CineRate` and `FrameTime` are to agree with the stream, and it judges each one by how it is
  written. A `CineRate` is a table rate rounded to its digits (30 for 29.97, 60 for 59.94; 49, 51,
  59 and 61 are not 50 and 60). A `FrameTime` is the frame time of a table rate rounded or cut off
  at its last digit: 33, 33.3 and 33.33 ms are 30 fps, 17 and 16 ms are 60, and 33.8, 20.4, 19, 21
  and 41.67 (24 fps) are refused. `FrameTimeVector` is judged by its mean, at the digits of its
  coarsest value. Values that are 0, negative or not a number are left out of the mean: the first
  increment is always 0, so `0\40\40` has a mean of 40 ms, not 26.67. A vector of more than 65,534
  bytes, which is UN in a file of explicit VR, is read like any other.
  A value is read to its last digit after the decimal point that is not 0 (33.330000
  is as 33.33, 33.0 as 33, 0000000000000040 as 40), never finer than 0.0001, and digits after the
  ninth are cut off. Every one of the three that is recorded must fit the one rate that the stream
  signals: `CineRate` 30 with `FrameTime` 33.37 is 29.97, but `CineRate` 30 with `FrameTime` 100 is
  refused, naming both. Attributes that contradict each other are to be corrected first: an H.264
  stream would contradict one of them as well, so the message offers only that or `.201`. `.101` also
  has square pixels only, and is not offered for a `PixelAspectRatio` such as `4\3`. `.100` still writes the
  nearest rate it can into the stream, from the first recorded one only, and keeps the recorded values
  in the attributes.
  Video outside these limits is refused with a message that names a transfer syntax that does
  allow it (the other MPEG-2 syntax, else an H.264 one), or `.201` (lossless
  HTJ2K) when no video syntax does. Only 8-bit MONOCHROME2 (for H.264 MONOCHROME1 too), RGB, YBR_FULL and YBR_FULL_422 (even
  columns) data is encoded. PixelData must hold as many frames as NumberOfFrames says; bytes after
  the last one that make no whole frame are ignored, because real files have them. The fragmentable
  variants (`.100.1`, `.101.1`) are read but not written.
- NumberOfFrames that disagrees with the stream: the stream's count wins, the attribute is
  corrected, and `dcmnorm` prints a `warning:` line on stderr with both numbers (and names
  FrameTimeVector or PerFrameFunctionalGroupsSequence when they describe another number).
- An encoded video is marked as lossy, H.264 included: `LossyImageCompression` is `01`, and the
  ratio and method (`ISO_13818_2` or `ISO_14496_10`) are added after those of
  earlier steps. Decoding leaves the three attributes alone, so a video that came without them
  decodes to a file without them.
- A frame that is known to be damaged is never passed off as good. Damage that still reads as valid
  video can't be noticed. Converting a file stops at the first damaged frame and names it;
  rendering a frame that is intact still works, also when a later frame is damaged (a truncated
  upload still renders frame 0).
- The files are larger and better than those of earlier releases: `us2.dcm` converted to
  MPEG-2 was 266 KB and is 2.8 MB, and its worst frame was 28.3 dB (PSNR) and is 37.9 dB.

**Writing MPEG-4 AVC/H.264** is done by `dcmnorm` itself, on every platform, WebAssembly included, with
identical output for any number of threads:

| Target | What it allows | Pixel data |
|---|---|---|
| `.102` | H.264 High Profile up to level 4.1: about 1920x1080 at 30 frames a second, and more for smaller images | Colour, in an MP4 file |
| `.104` | Up to level 4.2: about 1920x1080 at 60 | Colour, in an MP4 file |
| `.103`, `.105`, `.106`, and the fragmentable variants (`.102.1`, ...) | Read only: Blu-ray and 3D ask for more of a stream than a level | |

- Any image size and frame rate within the level is accepted, with the same rules for the rate as
  above. The stream has the true rate, and a second of video that would exceed the level's bit rate is
  encoded more coarsely.
- **Grey images become colour.** The standard allows only three-sample colour in H.264, so
  MONOCHROME1 and MONOCHROME2 images are stored the way they are to be shown, with the file's
  rescaling, window or VOI LUT and inversion applied. The result can't be windowed any more.
- **A window that hides the picture is ignored**, and the whole range of grey is shown instead. The
  rule goes by what stands out from the ground of a frame, which is its most common value:
  - A frame has a picture if at least 16 pixels, and at least 0.02% of them, are more than 8 of 255
    brighter or darker than the ground. So a small spot on black is a picture, and noise is not.
  - A window *blanks* a frame that has a picture if, with the window, fewer than 1% of those pixels
    (or fewer than the numbers above) still stand out.
  - It also blanks the frame if the picture had shades and only its outline is left, such as tissue
    that is all white on black: next to none of the shades can be told apart any more, or fewer than
    1% of the picture is inside the window.
  - One window (or VOI LUT) for the whole video is used for all frames or for none, so that the video
    keeps its look. It is ignored if it blanks more than half of the frames that have a picture.
  - If frames have different windows of their own, only the frames that are blanked show the whole
    range.
  - If no frame has a picture, windows are ignored if fewer than 1% of all pixels are inside them, as
    there may be something very faint.
  - Faint content beside a very bright spot, as in 8-bit nuclear medicine, can lose its window: what is
    within 8 of 255 of the ground does not count as picture, so a window that shows it, and turns the
    spot all white, may be ignored. A lossless syntax (`.201`) or a rendered image keeps it.
  - Redaction (`--redact-box`) does not change this: the pixels before it decide.
- What speaks of the stored grey values is removed with them, as it would be applied twice or give
  wrong measurements: rescaling, windows, LUTs and palettes, real world value mapping, mask
  subtraction, pixel padding, smallest and largest values, histograms, pixel intensity relationship,
  ICC profile and the pixel components of ultrasound regions, in the functional groups and the optical
  paths of whole slide images too. Where the image is and how large its pixels are stays.
- **Some SOP Classes allow grey images only**, such as Multi-frame Grayscale Byte Secondary Capture,
  X-Ray Angiographic and CT. They are converted too, but strict readers may refuse the file. To keep
  the grey, use MPEG-2 (`.100`, `.101`) or lossless HTJ2K (`.201`).
- All of this is for good, so `dcmnorm` says on standard error what it has done, as `warning: ...`:
  that grey became colour, whether the window is fixed in or was ignored, for how many frames it
  shows next to nothing, which syntaxes keep the grey, whether the SOP Class is for grey only, and
  whether `Rows` or `Columns` grew. The libraries have the same text in `video_conversion_note`
  (`videoConversionNote`).
- An odd number of rows or columns can't be expressed in H.264 with 4:2:0 colour. The last one is
  repeated, and Rows and Columns are one higher.
- PhotometricInterpretation is `YBR_PARTIAL_420`, as in encoded MPEG-2; decoding to a native syntax
  gives RGB.

**Reading MPEG-4 AVC/H.264** (`.102`-`.106` and their fragmentable `.1` forms) is built in as well,
on every platform and in WebAssembly, and what is said above of frames, counts and damage holds for
it too. One frame is rendered by decoding only the part of the video it depends on.

- It reads 8 and 10-bit video, grey, 4:2:0 and 4:2:2, progressive and interlaced, in frames of up to
  8192x8192. Every frame comes out as 8 bits a sample.
- Refused with a message naming it: 4:4:4 chroma, other bit depths (also one for luma and another
  for chroma), lossless transform bypass, SP and SI slices, slice groups, arbitrary slice order,
  data partitioning, and a change of frame size, bit depth or chroma format within a stream.
  Earlier releases read some of these. Convert such a video to 8-bit 4:2:0 H.264 with another tool first.
- Of stereo video (`.106`) it reads the base view, which is one eye's picture, and a note says so.
  Converted, it is no longer stereo: StereoPairsPresent becomes `NO` and NumberOfFrames the number
  of frames of that view. The logic check takes a `.106` file's NumberOfFrames as right if it is the
  number of frames of one view or of both. If the stream has no second view, twice its frames is a
  warning, because half of the video may be missing.
- 3D video (`.105`) has both views in each frame, such as side by side, and is read as it is, with a
  note. Converted, its StereoPairsPresent becomes `NO`, because `YES` would mean that left and right
  frames take turns. It stays `YES` if the stream says that they do. If the stream says that its
  pictures are 2D, the note says that there is only one view.

A colour video, MPEG-2, H.264 or HEVC, is converted with the matrix its stream names: BT.601 (also when it
names none, or has a reserved value there), BT.709, FCC, SMPTE 240M or BT.2020. Others, such as
YCgCo, are refused by name and not shown in wrong colours.

The colour samples of 4:2:0 and 4:2:2 video are taken as placed at the left of the pixels they belong to, and
for 4:2:0 halfway between the two rows. That is the default of H.264 and HEVC. If a stream signals another
placement (`chroma_sample_loc_type`), that is not honoured and no note says so: its colours are then off by half
a pixel in one direction or both.

Uncompressed, a video is limited to 4 GiB by DICOM, about 690 frames of 1920x1080 in colour. A longer
one can be converted to a compressed transfer syntax such as `.201`, if the machine has the memory
for all frames at once (6.2 MB for each of those), or split first with another tool. Rendering single
frames has no such limit.

**Reading HEVC/H.265** (`.107`, and `.108` for 10 bits) is built in as well. What is said above of frames,
counts, damage and matrices holds for it too, and one frame is rendered by decoding only the part of the
video it depends on.

- It reads progressive video with 8 to 12 bits and 4:2:0 or 4:4:4 chroma, in frames of up to 8192x8192. Every
  frame comes out as 8 bits a sample, and `BitsAllocated`, `BitsStored` and `HighBit` say so.
- Refused with a message naming it: 4:2:2 and grey-only streams, more than 12 bits, luma and chroma
  of different bit depths, fields coded as pictures, screen content coding, and a change of frame
  size, bit depth, chroma format or colours within a stream.
- A video that was cut out of a longer recording can begin with pictures that need what came before. No
  decoder can show them, so they are no frames. If NumberOfFrames is higher by just as many, it may count
  them, or as many frames are missing. The note about the number of frames says both, and the logic check
  gives a warning, or an error if the end of the stream can't be read.
- The number of frames is compared with the file in any case, because a last picture with a damaged
  header can be gone without another sign. If the numbers differ and the end of the stream can't be read,
  the note says that, too.

**HEVC is not written.** A conversion to `.107` or `.108` fails with a message that names `.104` (H.264) and
`.201` (lossless HTJ2K) instead. Earlier releases wrote it. A file that is HEVC already
can be copied, edited and sent as it is. `--redact-box` encodes the pixels again, so for such a file it needs
`--transfer-syntax` with one of those.

When a video stream is taken out of an MP4 file, the container's rotation and edit lists are ignored.

`--list-transfer-syntaxes` names `builtin` as the engine for every video transfer syntax. A library built
without one of the Cargo features `video-codec` (MPEG-2, writing H.264, movies), `video-h264` (reading
H.264) and `video-hevc` (reading HEVC) refuses what that feature covers, with a message that names it.
Up to 0.30 H.264, HEVC and movies needed FFmpeg. `ffmpeg-codec` and `ffmpeg-codec-linked` now only turn on
these three features.

### JPEG 2000 codec selection

| Transfer syntaxes | Decode | Encode |
|---|---|---|
| Classic JPEG 2000 (`.90`-`.93`) | Pure-Rust `j2k` (or Kakadu, see below) | Pure-Rust `j2k` (`.90` lossless, `.91` lossy 10:1) |
| HTJ2K (`.201`-`.203`) | Pure-Rust `j2k` | Pure-Rust `j2k`, lossless (`.201`, `.203`); `.202` is decode-only |

Both classic Part 1 and HTJ2K Part 15 run through the pure-Rust `crates/dcmnorm-jpeg2000` crate
(backed by [`j2k`](https://github.com/frames-sg/j2k)) on both native and WebAssembly targets — no
C/C++ codec libraries are required. `--verbose` prints the variant in use:
`classic=j2k htj2k=j2k-rust threads=8`.

A single large image is decoded and encoded across several threads.
`DCMNORM_JPEG2000_THREADS` sets the per-call thread count; the default is min(CPUs, 8). Frames
of a multi-frame object that are already decoded in parallel use one thread each.

Kakadu is an optional override for **classic** JPEG 2000 only.
- It requires the `kakadu-ffi` build feature (see [Kakadu FFI](building.md#kakadu-ffi-jpeg-2000)).
  Kakadu use is FFI-only (Rust → C++ interop), not CLI-based.
- At runtime `dcmnorm` looks for its libraries (`libkdu*.so`) on `LD_LIBRARY_PATH`.
- `--jpeg2000-codec` / `DCMNORM_JPEG2000_CODEC` select between `auto`, `openjpeg` (pure-Rust `j2k`),
  and `kakadu` for classic codestreams.
- HTJ2K never goes to Kakadu: the licensed Kakadu 7.8 predates HTJ2K and can hang on it.

The evaluation behind these choices covers OpenJPEG, OpenHTJ2K, OpenJPH, Grok, Kakadu and several
Rust decoders, with correctness checks and benchmarks on full-field mammograms. See
[docs/jpeg2000-codec-evaluation.md](jpeg2000-codec-evaluation.md).

### Write a DICOMDIR

`dcmnorm dicomdir ROOT` writes the DICOMDIR of a File-set (DICOM media: CD, DVD, USB): a Basic
Directory (Media Storage Directory Storage, `1.2.840.10008.1.3.10`, Explicit VR Little Endian)
with PATIENT, STUDY and SERIES records and one record per file below them, like dcmtk's
`dcmmkdir`.

```bash
dcmnorm dicomdir /media/disc --file-set-id DISC_0001           # writes /media/disc/DICOMDIR
dcmnorm dicomdir /media/disc -o /tmp/DICOMDIR --json           # elsewhere; the report as JSON
dcmnorm dicomdir --assign-ids ./incoming > manifest.json       # File IDs for files named anyhow
dcmnorm dicomdir --from-json manifest.json -o DICOMDIR         # the DICOMDIR from a manifest
```

- Every file under `ROOT` that starts with the `DICM` prefix is a member of the File-set; other
  files (a `README.TXT`, say) are skipped. Only headers are read, never pixel data.
- A file's path below `ROOT` is its File ID, so it must follow PS3.10 8.2: at most 8 levels, each
  name 1-8 characters of `A-Z`, `0-9` and `_`, no lower case and no extension (for example
  `DICOM/ST000001/SE000001/IM000001`). A DICOM file with any other name is an error.
- The record type of each file comes from its SOP Class (PS3.3 F.5): IMAGE, SR DOCUMENT, KEY
  OBJECT DOC, PRESENTATION, ENCAP DOC, WAVEFORM, RT DOSE/STRUCTURE SET/PLAN/TREAT RECORD,
  SPECTROSCOPY, REGISTRATION, MEASUREMENT, RADIOTHERAPY and the rest; a SOP Class with no record
  type that isn't an image is an error. Hanging protocols, color palettes, implant templates and
  inventories go in the root, beside the patients.
- Records carry the PS3.3 F.5 keys plus the STD-GEN-CD and STD-GEN-DVD additional keys (PS3.11
  Tables D.3-2 and H.3-2) when the instances have them. Records with non-ASCII text are written
  in UTF-8 (`ISO_IR 192`).
- Type 1 keys the instances lack (Patient ID, Study ID, Study Date/Time, Modality, Series
  Number, Instance Number, as IHE PDI's Table 4.47.4-1 lists) are synthesized, distinct per
  patient/study/series, and listed in the output. A Patient ID shared by two differently named
  patients, a study under two patients, a series in two studies, or a SOP Instance in two files
  is an error.
- Offsets (Offset of the First/Last Directory Record of the Root Directory Entity, of the Next
  Directory Record, of the Referenced Lower-Level Directory Entity) are the byte position of the
  record's item tag counted from the start of the file, preamble included (PS3.3 F.3.2.2). Records
  are written depth first, each a defined-length item.
- `--sop-instance-uid` and `--creation-date` (the date written for a Type 1 date no instance can
  supply; default today) make the output byte-identical from run to run.

**Laying out media.** `--assign-ids SOURCE...` reads the header of every DICOM file in the
SOURCE files and folders (sorted by path) and prints a File ID for each, as a manifest:

```json
{ "entries": [ { "fileId": ["DICOM", "ST000001", "SE000001", "IM000001"], "path": "incoming/ct-1.dcm" }, ... ] }
```

File IDs are `<root>/[PAnnnnnn/]STnnnnnn/SEnnnnnn/IMnnnnnn` (`--id-root`, default `DICOM`), numbered
from 1 in the order each patient, study, series and instance is first met: deterministic,
collision-free and valid ISO 9660 level 1 names. Studies are numbered per patient folder; the
patient level (`PAnnnnnn`) is there only when the files belong to more than one patient
(`--patient-folders auto`, the default; or `always` / `never`, where studies are numbered across
the File-set). Patients are told apart as the DICOMDIR is: by Patient ID, else name and birth date.
A SOP Instance in two files, a study under two patients or a series in two studies is an error.
Copy each file to its File ID under a root, then run `dcmnorm dicomdir ROOT`.

**From a manifest.** `--from-json MANIFEST` takes the entries from a JSON file instead of scanning
ROOT: an object `{ "fileSetId": "...", "entries": [...] }` or just the entries array. Each entry has
a `fileId` (an array, or a string with `/` or `\` separators) and its header from one of:
`"path"` (a DICOM file, relative to the manifest's folder), `"json"` (its DICOM JSON as an object
or a string, `"format": "flat"` (default) or `"standard"`), or neither, to read `ROOT/<fileId>`.
`"transferSyntaxUid"` overrides the file's transfer syntax (say, for files that will be transcoded
when they are copied). The DICOMDIR goes to `-o`, or `ROOT/DICOMDIR`; `--file-set-id` wins over the
manifest's `fileSetId`. The manifest `--assign-ids` prints is a valid input.

The bindings do the same in-process from a list of entries, each a File ID plus the file's header
as DICOM JSON or a path to read it from: Node's `writeDicomdir(entries, outputPath, options)`
(`{ fileId, json }` / `{ fileId, path }`, see `bindings/node/README.md`), with `buildDicomdir`
(the DICOMDIR as a Buffer) and `assignFileIds` (the `--assign-ids` layout); the wasm build's
`buildDicomdir` / `assignFileIds` (entries carry the file's bytes or its JSON, see
`bindings/wasm/README.md`); Python's
`write_dicomdir(entries, output_path, file_set_id=..., sop_instance_uid=...)`
(`DicomdirEntry(file_id, json=...)` / `path=...`, or dicts; see `bindings/python/README.md`) and
Java's `Dcmnorm.writeDicomdir(entries, outputPath, options)` (`DicomdirEntry.fromJson` /
`fromFile`, see `bindings/java/README.md`).

### Register two volumes

`dcmnorm --register FIXED MOVING [OUTPUT]` aligns the MOVING series to the FIXED one with a rigid
(6 degrees of freedom) registration. Each of FIXED and MOVING is a directory holding one series'
files, a single Enhanced CT/MR/PET file, or a comma-separated list of files. Without OUTPUT the
result is printed as JSON. An OUTPUT ending in `.json` receives that JSON; any other OUTPUT is
written as a DICOM Spatial Registration object and the JSON still goes to stdout
(`--output-type json|dicom` overrides the extension).

```bash
dcmnorm --register current/ prior/                                 # the result as JSON
dcmnorm --register current/ prior/ result.json                     # the result in a file
dcmnorm --register ct/ pet/ pet-to-ct.dcm                          # also write a DICOM REG
dcmnorm --register current/ prior/ --register-translation-only     # the fast estimate only
dcmnorm --register current/ prior/ --register-multi                # several starts, the best kept
```

Before 0.18 this was `dcmnorm register FIXED MOVING [--reg PATH]` with the options unprefixed
(`--metric`, `--multi`, ...). That form still works and prints a deprecation note.

- `matrix` is a row-major 4x4 that maps a point in the MOVING patient coordinates (LPS mm) to the
  FIXED ones. This is the direction a DICOM Spatial Registration item stores, with the item's
  Frame of Reference the moving one and the REG's own the fixed one.
- Any pairing of CT, MR and PT works. The metric is NCC when both series have the same modality
  and Mattes mutual information otherwise (`--register-metric` overrides it). An MR-MR pair that NCC can't
  align (a T1 against a T2) is retried with mutual information.
- Both volumes are resampled onto an 8, 4 and 2 mm pyramid, so anisotropic voxels, different
  voxel sizes and different fields of view are fine. Body masks depend on the modality: a CT mask
  drops the table, and MR and PT masks need no HU or SUV values. Intensities are normalized by
  percentile, so MR scaling and PET counts versus SUV don't matter.
- The result carries `metric`, `metricValue`, `normalizedMetric` (the NCC correlation, or MI's
  entropy correlation coefficient), `overlapFraction`, `quality` and `qualityLabel`
  (`good`/`fair`/`poor`), the per-level iterations, `initialization`, `stopReason` and `timingMs`.
- `quality` comes from `bodyMetric`: the metric over only the fixed samples that land inside the
  moving body, so anatomy one scan never saw (a smaller reconstruction field of view, a cropped
  end) does not count against a correct result, while a misalignment still compares anatomy that
  doesn't match. It is scaled down when the moving body covers under 30% of the fixed one
  (`bodyOverlapFraction`) or a transform 2 voxels away scores better (not converged). The scale
  is calibrated per modality on public CT, PT and MR pairs (`benchmarks/registration`): correct
  results score `good`, divergent ones `poor`. A rotation above 30 degrees (`rotationAngleDeg`)
  is always `poor` with `plausible: false`; a current and a prior on a table are not rotated that
  much.
- `--register-multi` tries several starts, the translation estimate, the body-mask centroids and the
  scanner coordinates (plus the initial matrix and extra `starts` in the bindings), each through
  the coarse levels, refines the best plausible one, and reports `consistent` and every start
  under `starts`. The working images are built once for all of them, so it costs about twice as much
  as one start, and up to about 4 times as much when `consistent` takes the extra starts below. It
  recovers from seeds 120-180 mm off in S-I, 60 mm off in-plane or upside down, where a single start
  ends in a wrong minimum.
- `consistent` is true when a start that began 40 mm or more from the best one converged to within 3
  mm of it, and false when other starts ran and none of them agrees with it, however much worse they
  score. When only starts nearer than that agree, or no other start gave a result, and no start
  ended elsewhere with a metric within a fifth of the best one's, a result that isn't `poor` is
  started again from a little way off along x, y and z, as far as what the two bodies have in common
  allows (12 to 25 mm, up to 45 mm along z), and has to be found again each time. So true can also
  mean no more than that. False doesn't mean wrong: scans with less than about 60 mm in common are
  too short for that test, so they are only confirmed by a start from far off, and thin slabs and
  small parts often fail it when right. It is also false when the time limit ended the test, while
  `stopReason` says how the result itself ended, so it can depend on the machine's speed. True is no
  proof: two scans with no anatomy in common can pass, above all two PET scans.
- The result is deterministic: the same inputs give the same matrix bit for bit, whatever the
  thread count. `--register-time-limit-ms` (default 30000) returns the best result so far when it runs out.
- `--register-translation-only` runs just the fast estimate, which also seeds the rigid
  registration. The S-I shift comes from cross-correlating per-height profiles (body area, plus lung
  and bone area for CT and integrated intensity for MR/PT) over the in-plane region both scans
  cover, so a smaller reconstruction field of view doesn't skew them. A shift with a short overlap
  is down-weighted, so a chance fit at the ends can't beat a long overlap, and the smallest overlap
  allowed is 40% of the shorter scan (20 to 60 mm), so short MR slabs still match. The in-plane
  shift comes from a masked correlation of the two scans' axial projections over the matched
  overlap, which truncation doesn't bias the way body centroids are biased. `confidence` combines
  the peak, its margin over every shift more than 20 mm away, whether each profile on its own
  agrees, and the in-plane fit. Most wrong answers score under 0.3. **Not so for short scans taken
  at different heights**, about 50 to 110 mm long and sharing little or nothing: there more than
  half of the answers with 0.3 or more can be wrong, some with 1.0. Don't use the estimate alone
  there: check the result, or align by hand. A wrong answer can also score higher when the search
  left out the right one (a small `maxShiftMm` in the bindings). It always stays under 0.3 when the
  search was too narrow to tell: no shift more than 20 mm from the answer was tried, or the answer
  is within 10 mm of the last one tried. Across modalities only the body's outline can be compared,
  which may not tell one height from another: the confidence is then low even when the answer is
  right.
- A DICOM OUTPUT is written as a Spatial Registration object
  (`1.2.840.10008.5.1.4.1.1.66.1`) in the fixed study. The fixed and moving series and instances
  are referenced, and the patient and study modules are copied from the first fixed file.
  `dcmnorm PATH` prints any REG object as JSON.

#### Write a Spatial Registration from a spec

`dcmnorm --write-registration SPEC OUTPUT` writes a Spatial Registration object from a known
matrix instead of registering: a manual alignment, or a matrix from another tool. `SPEC` is the
JSON spec of the bindings' `writeSpatialRegistration` / `write_spatial_registration`; the written
object's JSON form (what `dcmnorm OUTPUT` would print for it) goes to stdout.

```bash
dcmnorm --write-registration spec.json prior-to-current.dcm
```

```json
{
  "matrix": [1, 0, 0, 12.5, 0, 1, 0, -3.25, 0, 0, 1, 7, 0, 0, 0, 1],
  "registrationType": "manual",
  "fixed": {
    "frameOfReferenceUid": "1.2.3.1", "studyInstanceUid": "1.2.3.2", "seriesInstanceUid": "1.2.3.3",
    "instances": [{ "sopClassUid": "1.2.840.10008.5.1.4.1.1.2", "sopInstanceUid": "1.2.3.3.1" }]
  },
  "moving": {
    "frameOfReferenceUid": "1.2.3.4", "studyInstanceUid": "1.2.3.5", "seriesInstanceUid": "1.2.3.6",
    "instances": [{ "sopClassUid": "1.2.840.10008.5.1.4.1.1.2", "sopInstanceUid": "1.2.3.6.1" }]
  },
  "copyPatientStudyFrom": "current/IM0001.dcm"
}
```

- `matrix` maps moving patient coordinates to fixed ones (row-major 4x4, the `--register`
  result's `matrix`); `matrixType` is `RIGID` (default, checked to be rigid), `RIGID_SCALE` or
  `AFFINE`; `registrationType` is `auto`, `manual` or `identity`.
- The REG goes in the fixed study and Frame of Reference. `copyPatientStudyFrom` (relative to the
  spec's folder) is one file of the fixed study, for the patient and study modules; `patient` (
  `patientName`, `patientId`, `patientBirthDate`, `patientSex`) and `study` (`studyDate`,
  `studyTime`, `accessionNumber`, `referringPhysicianName`, `studyId`, `studyDescription`)
  override or replace it.
- Optional: `sopInstanceUid` and `seriesInstanceUid` (new 2.25 UIDs otherwise), `seriesNumber`,
  `seriesDescription`, `instanceNumber`, `contentLabel`, `contentDescription`,
  `contentCreatorName`, `manufacturer`, `comment`.
- A spec that would not make a conformant object is refused: missing UIDs, a `RIGID` matrix that
  isn't rigid, fixed and moving in one Frame of Reference, a `copyPatientStudyFrom` of another
  study, ...

The bindings expose the same functions: Node's `registerVolumes`, `estimateTranslation`,
`readSpatialRegistration` and `writeSpatialRegistration` (see `bindings/node/README.md`), the wasm
package's `registerVolumes`, `estimateTranslation` and `writeSpatialRegistration` (see
`bindings/wasm/README.md`), Python's
`write_spatial_registration` and `read_spatial_registration`, Java's `Dcmnorm.writeSpatialRegistration`
and `Dcmnorm.readSpatialRegistration`, and
`dcmnorm::dicom_io::{register_rigid, estimate_translation, read_spatial_registration,
build_spatial_registration, validate_spatial_registration}` in Rust.
