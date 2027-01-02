---
name: dcmnorm
description: Read, inspect, edit, anonymize, convert, transcode, and render DICOM medical imaging files using the dcmnorm CLI, and send/receive/query them over a DICOM network using the dcmtalk CLI. Use this skill whenever the user mentions DICOM, .dcm files, medical images (CT/MR/US/DX/SR), DICOM tags/metadata (PatientName, StudyInstanceUID, transfer syntax, SOP class), DICOM JSON, de-identifying/redacting medical images, wants to view/export DICOM pixel data as PNG/JPEG/MP4, or wants to talk to a PACS/DICOM node — connectivity checks (C-ECHO), sending files (C-STORE), querying (C-FIND), retrieving (C-MOVE), or receiving files (a storage SCP) — even if they don't name the dcmnorm or dcmtalk tools. Also use it to check whether files are valid DICOM or to batch-process directories of medical images.
---

# dcmnorm — DICOM read / edit / write / render CLI

`dcmnorm` is a CLI that converts between DICOM and JSON, edits DICOM elements, transcodes transfer syntaxes, validates files, and renders pixel data to PNG/JPEG/raw/MPEG4. Check that it's available first (see [Setup](#setup)); run `dcmnorm --help` for the full option list.

## Setup

This skill is written for **dcmnorm 0.63.0**. Before the first `dcmnorm` or `dcmtalk` command in a session, run `dcmnorm --version` (it prints e.g. `dcmnorm 0.7.2-<build id>`).

- **Found, version 0.63.0 or newer:** go ahead.
- **Not found, or older:** stop and tell the user this skill needs the dcmnorm command-line tools (`dcmnorm` and `dcmtalk`, version 0.63.0 or newer), and that the dcmnorm project's README lists the ways to get them (a Python package of prebuilt binaries, release archives, a Debian package and a container image). Don't install anything yourself, and don't substitute another DICOM tool without asking. If the user says the tools are installed but the command isn't found, ask for the full path to the `dcmnorm` binary and use that.

MPEG-2, H.264 and HEVC video and `.mp4`/`.mov` output are built in, so no video needs another program. HEVC is only read: to store a video, use H.264 or MPEG-2. `dcmnorm --list-transfer-syntaxes` shows what the installed build can decode and encode.

For talking to a DICOM network peer (PACS, modality, another node) instead of local files, use the companion `dcmtalk` CLI — see [Network operations with `dcmtalk`](#network-operations-with-dcmtalk) below.

The core invocation is:

```
dcmnorm [OPTIONS] [INPUT] [OUTPUT]
```

The operation is **inferred from the file extensions** of INPUT and OUTPUT:

| INPUT | OUTPUT | Operation |
|-------|--------|-----------|
| `.dcm` | *(none)* | Print DICOM as JSON to stdout |
| `.dcm` | `.json` | DICOM → JSON file |
| `.json` | `.dcm` | JSON → DICOM file |
| `.dcm` | `.dcm` | DICOM → DICOM (edit / transcode) |
| `.dcm` | `.png` / `.jpg` / `.raw` | Render a frame to an image |
| `.dcm` | `.mp4` / `.mov` | Render frames to MPEG4 video |
| `.dcm` (+ `--mpr`) | `.png` / `.dcm` / `.nii(.gz)` / `.nrrd` | Multiplanar reformation — see [MPR](#multiplanar-reformation-mpr) below |
| `.dcm` (+ `--vr`) | `.png` / `.jpg` / `.mp4` | 3D volume rendering (MIP/MinIP/average/color DVR) — see [Volume rendering](#volume-rendering-3d) below |
| `.dcm` | `.gputex` | Lossless GPU texture export — see [GPU texture export](#gpu-texture-export-gputex) below |

When extensions are missing or misleading, override detection with `--input-type dicom|json` and `--output-type dicom|json|raw|png|jpeg|mpeg4|texture`.

## Patient data

dcmnorm is a file and network toolkit, not a medical device: don't present its output as a basis for diagnosis or treatment. DICOM files usually carry protected health information (names, IDs, birth dates, accession numbers). Prefer synthetic or de-identified files, keep files on the user's machine, and don't repeat patient identifiers back in the conversation unless the user asks for them. De-identification with `--set` removes only what the edits name, so check the result (print it with `dcmnorm out.dcm` and look for names, IDs and birth dates) before anyone shares it. `dcmtalk` sends data to whatever DICOM node the user names, so confirm the destination with the user before C-STORE, C-MOVE, N-CREATE or N-SET. Start a receiver (`dcmtalk storescp`) only when the user asks for one, and stop it when they are done.

## Reading / inspecting DICOM

Print the whole dataset as flat JSON to stdout (bulk data like PixelData becomes a `BulkDataURI` reference, so output stays small):

```bash
dcmnorm file.dcm
```

Read only specific elements — much faster on big files since only filtered elements are parsed. Keys are DICOM keywords or `GGGG,EEEE` tags, repeated or comma-separated:

```bash
dcmnorm --filter PatientName,Modality,StudyInstanceUID file.dcm
# → {"Modality":"CT","PatientName":"Anonymized","StudyInstanceUID":"1.2..."}
```

JSON shape options (defaults: `--format flat --keys name`):
- `--format standard` — PS3.18 DICOM JSON (`{"00080060":{"vr":"CS","Value":["CT"]}}`)
- `--keys hex` — hex tags instead of keywords
- `--bulk-data inline` — base64-embed binary values instead of URI references (large output; avoid unless a full self-contained JSON is required)
- `--omit-keyword-vm` — with `--format standard`, leave out the non-standard `Keyword` and `VM` members (PS3.18 Annex F output)

### Validating files

`--check-dicom` prints the path if the file is valid DICOM and exits non-zero otherwise:

```bash
dcmnorm --check-dicom file.dcm
```

Batch mode — `-I` / `--stdin-paths` reads one path per line from standard input and prints only the valid DICOM paths (great for finding DICOM files without relying on extensions): give it a list of every file under a directory and it prints the DICOM ones.

`-I` also works for batch conversion/edit operations on many files.

`--check-dicom-logic` goes further: the file parses fine, but does its metadata actually make
sense (bits/samples/photometric relationships, pixel data length, transfer-syntax-vs-actual-bytes,
UID sanity, geometry)? Useful for catching a file that will fail or produce garbage output only
once you try to decompress/render/route it:

```bash
dcmnorm --check-dicom-logic --verbose file.dcm     # OK/WARN/FAIL + per-finding detail
dcmnorm --check-dicom-logic --output-type json file.dcm   # structured report (with -I: NDJSON, one line per file)
```

Errors (will plausibly break downstream decompress/render/routing) fail the exit code by default;
warnings (suspicious but usually survivable) only fail it with `--strict`.

## Editing / updating DICOM

Set or remove elements (keywords or `GGGG,EEEE` tags, repeatable):

```bash
dcmnorm --set "PatientName=DOE^JOHN" --set "PatientID=12345" in.dcm out.dcm
dcmnorm --remove PatientBirthDate --remove "0010,1000" in.dcm out.dcm
dcmnorm --remove-private-tags in.dcm out.dcm   # strip all private tags
```

Edit in place with `--overwrite` (no OUTPUT argument):

```bash
dcmnorm --overwrite --set PatientName=ANON file.dcm
```

Values are read by VR: numbers for numeric elements (`--set Rows=512`), several separated by backslashes, and an empty value (`--set "Manufacturer="`) makes an empty element. `--set "RequestAttributesSequence[0].ScheduledProcedureStepID=A1"` reaches into a sequence that exists. Without the index it is set in every item, and a file with none gets only a warning. A value that does not fit its VR, or an indexed item that is not there, is an error and nothing is written; in a batch the other files still are.

Editing flags combine freely with each other and with conversion/transcoding in one pass. A typical de-identification:

```bash
dcmnorm --set PatientName=ANON --set PatientID=ANON \
        --remove PatientBirthDate --remove-private-tags in.dcm out.dcm
```

## Writing DICOM from JSON

JSON (flat or standard format, auto-detected) converts back to DICOM:

```bash
dcmnorm dataset.json out.dcm
```

For a lossless DICOM → JSON → DICOM round trip, export with a bulk-data source so binary values (PixelData etc.) can be resolved on the way back:

```bash
dcmnorm in.dcm dataset.json --bulk-data-source   # embeds file:// URIs pointing at in.dcm
# ...edit dataset.json...
dcmnorm dataset.json out.dcm                     # URIs resolved automatically
```

**Gotcha:** `--bulk-data-source` takes an *optional* value. If a positional path follows it, the flag swallows that path as its value. When using the no-value form, put the flag **after** INPUT/OUTPUT (as above). With a value (`--bulk-data-source /path/to/source.dcm`, used on JSON→DICOM to resolve relative URIs), position doesn't matter.

## Transcoding transfer syntaxes

```bash
dcmnorm --list-transfer-syntaxes                 # table of supported UIDs + decode/encode capability
dcmnorm --transfer-syntax 1.2.840.10008.1.2.1 in.dcm out.dcm
```

Common targets: `1.2.840.10008.1.2.1` Explicit VR Little Endian (uncompressed, maximally compatible), `1.2.840.10008.1.2.4.90` JPEG 2000 lossless, `1.2.840.10008.1.2.4.201` HTJ2K lossless (faster to encode/decode, ~3.5% larger), `1.2.840.10008.1.2.4.50` JPEG baseline. Check the PIXEL_ENCODE column in the list before targeting a compressed syntax. `--jpeg2000-codec openjpeg|kakadu` forces a specific *classic* JPEG 2000 decoder if needed; HTJ2K always decodes with OpenHTJ2K.

## Visualizing / rendering

Render to PNG or JPEG (modality LUT, VOI windowing, and ICC profile applied automatically):

```bash
dcmnorm file.dcm out.png
dcmnorm --jpeg-quality 95 file.dcm out.jpg
```

Frame selection and video:

```bash
dcmnorm --render-frame 5 multi.dcm frame5.png    # zero-based index
dcmnorm --render-all-frames multi.dcm frame.png  # writes frame_000001.png, frame_000002.png, ...
dcmnorm --render-fps 30 cine.dcm loop.mp4        # fps defaults to DICOM metadata, else 24
```

Windowing and sizing:

```bash
dcmnorm --window-center 40 --window-width 400 ct.dcm soft-tissue.png
dcmnorm --scale-max-size 512 file.dcm thumb.png            # longer side = 512, aspect preserved
dcmnorm --output-width 256 file.dcm out.png                # height auto from aspect ratio
dcmnorm --pad --pad-color 0,0,0 file.dcm square.png    # pad to square canvas
```

`--region X,Y,W,H` renders only that rectangle (source pixels), cropped before scaling/padding; it
works with `--render-frame`, `--render-all-frames`, `.mp4` output and `--mpr` (a sub-rectangle of
the plane grid). Partly-outside regions are clamped; fully-outside ones are an error:

```bash
dcmnorm --region 100,200,200,100 --scale-max-size 512 mr.dcm roi.png   # ROI scaled to fit 512px
```

Whole slide images (VL Whole Slide Microscopy, `.77.1.6`) are stitched from their tiles
automatically when rendered (`TILED_FULL` and `TILED_SPARSE`; missing tiles filled with
`--wsi-background`, default white). `--region` is in total pixel matrix (base level) coordinates
and only the intersecting tiles are decoded. Give every pyramid level of one slide with `--wsi`
(last path = OUTPUT) to render from the level matching the output size; `--wsi-level N`,
`--wsi-focal-plane N`, `--wsi-optical-path N` select explicitly; `--no-wsi-stitch` renders tiles
instead. Outputs over 100 megapixels are refused - downsample with `--scale-max-size`:

```bash
dcmnorm slide.dcm thumb.jpg --scale-max-size 1024                    # one level, whole slide
dcmnorm --wsi slide/*.dcm roi.png --region 30000,12000,4096,4096 --output-width 1024
```

Vendor slide files (Aperio `.svs`, tiled pyramidal `.tif`, OME-TIFF, Philips TIFF, Leica `.scn`,
Ventana `.bif`, Hamamatsu `.ndpi`; not MRXS/CZI/Trestle) convert to DICOM WSI without recompressing JPEG/JPEG 2000
tiles (NDPI levels are cut into tiles at their JPEG restart markers);
`--wsi-layout` also describes one directly:

```bash
dcmnorm --wsi-layout slide.svs                                       # levels, extras, vendor metadata
dcmnorm wsi convert slide.svs -o slide/ --attrs '{"PatientID": "123"}'   # level-N.dcm, label.dcm, ...
dcmnorm wsi convert slide.svs -o slide/ --no-extras                  # leave out label/overview/thumbnail
```

`--no-voi-lut` / `--no-modality-lut` / `--no-icc-profile` disable those pipeline stages when raw-er values are wanted.

Burn redaction boxes over the pixels (e.g. to mask burned-in PHI). Coordinates are in output pixels; negative X/Y anchor from right/bottom; W/H accept pixels or `%`; repeatable:

```bash
dcmnorm --redact-box 10,10,200,40 --redact-box -110,-60,100,50 \
        --redact-color 0,0,0 us.dcm redacted.png
```

With a DICOM output the boxes are painted into every frame, and the embedded thumbnails (Icon Image Sequence) are removed, since they still show the covered pixels. Overlays are cleared inside the boxes. Other private elements and images in other sequences stay, as does identifying text in the header: look for them, and remove what should not be there. A warning on stderr names an overlay that could not be cleared, or an element that was removed as a whole. For a whole slide image, the boxes of a DICOM output are in pixels of the total pixel matrix; the slide's other files (other resolutions, label, overview) are not redacted with it.

To redact or clean a whole slide, use `wsi edit` with all its files. Boxes are in base level pixels and are painted on every magnification level; only the touched tiles are encoded again (all of a file's if it is deflated, big endian or of a format that needs it: `allTilesEncoded` in the output). Give an output directory without files of the same names. It decides nothing by itself: name the regions, the images to leave out (`label`, `overview`, `thumbnail`) and the attributes. A label or overview that isn't dropped keeps its pixels, and file names are kept, so check both. The JSON it prints says what was done to each file:

```bash
dcmnorm wsi edit slide/*.dcm -o edited/ --redact-box 52000,1200,8000,3000 --drop label,overview \
        --set PatientID=ANON-1 --set SpecimenDescriptionSequence.SpecimenIdentifier=ANON-1-A \
        --remove BarcodeValue --remove LabelText --remove-private-tags
```

## Multiplanar Reformation (MPR)

`--mpr` combines multiple slice files from one parallel stack (e.g. a CT/MR/PT series) into a 3D volume — honoring real `ImagePositionPatient`/`ImageOrientationPatient`/spacing, not just stacking images — and reformats a plane or a whole stack of planes out of it. Give it every slice file as INPUT with the last path as OUTPUT (shell globs work as usual):

```bash
dcmnorm --mpr axial series_dir/*.dcm axial.png
dcmnorm --mpr coronal series_dir/*.dcm coronal.png
dcmnorm --mpr 15,30,0 series_dir/*.dcm oblique.png   # YAW,PITCH,ROLL degrees, oblique camera
```

Useful modifiers (all require `--mpr`): `--mpr-origin X,Y,Z` (mm, defaults to volume center), `--mpr-depth MM` (offset along the plane's own normal), `--mpr-spacing MM` (output pixel size), `--mpr-thickness MM` + `--mpr-projection mip|minip|average` (thick-slab projection instead of an infinitely-thin plane).

`--mpr-depth` also accepts a range (`START:END`, `START:END:STEP`, or `all`/`all:STEP`) to reformat a whole stack of slices instead of one plane — output extension decides the result shape: numbered PNGs, a proper multi-instance DICOM series (`.dcm`), or one whole-volume file (`.nii`/`.nii.gz`/`.nrrd`, float32 physical values, never 8-bit/windowed):

```bash
dcmnorm --mpr coronal --mpr-depth -40:40:2 series_dir/*.dcm coronal.dcm       # multi-instance DICOM series
dcmnorm --mpr coronal --mpr-depth all --mpr-spacing 1 series_dir/*.dcm coronal.nii.gz
```

MPR mode is incompatible with `--filter`/`--transfer-syntax`/`--set`/`--remove`/`--render-all-frames`/`--render-fps`/`--scale-max-size`, and errors clearly (rather than silently mis-rendering) on an inconsistent/gantry-tilted stack.

## Volume rendering (3D)

`--vr` builds the same volume as `--mpr` (same INPUT.../OUTPUT convention, `-I` works, one Enhanced multi-frame file is a whole volume) and ray-casts all of it into one image:

```bash
dcmnorm --vr mip series_dir/*.dcm mip.png                       # maximum intensity projection
dcmnorm --vr minip series_dir/*.dcm minip.png                   # minimum intensity (airways)
dcmnorm --vr average series_dir/*.dcm drr.png                   # ray average, DRR-like
dcmnorm --vr composite series_dir/*.dcm bone.png                # color DVR (ct-bone preset for CT)
dcmnorm --vr composite --vr-preset ct-angio --vr-view left --vr-rotate 0,0,15 series_dir/*.dcm angio.png
dcmnorm --vr composite --vr-turntable 72 series_dir/*.dcm spin.mp4   # or spin.png -> spin_000001.png...; --vr-turntable-axis horizontal tumbles it
```

- `--vr-view anterior|posterior|left|right|superior|inferior` — where the viewer stands (default `anterior`: patient's right on the image left, head up); `--vr-rotate YAW,PITCH,ROLL` rotates from there (same convention as `--mpr`); `--vr-perspective DEG` for a perspective camera.
- Framing: `--vr-center X,Y,Z`, `--vr-spacing MM`, `--vr-zoom F`, `--output-width/--output-height` (default size frames the whole volume); `--vr-step MM` (default half the smallest voxel spacing).
- Clip with `--vr-crop C0:C1,R0:R1,S0:S1` (voxel indices) or `--vr-crop-mm X0:X1,Y0:Y1,Z0:Z1` (patient mm).
- `mip`/`minip`/`average` honor `--window-center/--window-width` (use `--window-center=-600` form for negative values).
- `composite` only: `--vr-preset ct-bone|ct-soft-tissue|ct-lung|ct-angio|mr-default`, or a custom `--vr-tf 'VALUE:R,G,B,A;...'` (VALUE in HU or `NN%` of the value range, RGB 0-255, A = opacity per mm 0-1; quote it), `--vr-shading on|off`, `--vr-background R,G,B`.

`--vr` with `--mpr`, `--vr-*` without `--vr`, or a preset/transfer function with a non-composite mode are errors.

## GPU texture export (`.gputex`)

`--output-type texture` (or a `.gputex` output extension) packs a frame or volume as a lossless, GPU-upload-ready payload — the raw `int16`/`uint16` sample lattice plus a `rescaleSlope`/`rescaleIntercept` pair for recovering physical values — instead of an 8-bit windowed render. Every export writes `OUTPUT` (payload bytes) plus `OUTPUT.json` (a metadata sidecar: dimensions, physical geometry, rescale slope/intercept, default window/level, compression):

```bash
dcmnorm frame.dcm frame.gputex                                       # single frame, depth-1 texture
dcmnorm --mpr axial series_dir/*.dcm volume.gputex                   # whole series as one volume texture
dcmnorm --mpr axial series_dir/*.dcm volume.gputex --texture-compression none  # skip gzip
```

`--texture-max-dim <N>` caps the longest axis (proportional downsample), for both a single-frame export and a `--mpr` volume export. A frame-stack variant (independent frames packed as a texture array, e.g. a cine loop's frames or one file per series instance, no resampling/physical geometry) exists only via each binding's own `exportFrameStackTexture`/`export_frame_stack_texture` (Node, Python, Java) — no CLI flag for it yet.

## Frame layout (`--index-frames`)

`--index-frames` prints where every frame of a file is, without reading the pixel data (fast even on multi-gigabyte multi-frame files): the transfer syntax and pixel layout, each frame's byte `offset`/`length`, how they were found (`native`, offset table `eot`/`bot`, or fragment `scan`) and per-frame rescale/window values:

```bash
dcmnorm --index-frames cine.dcm                 # JSON to stdout ("frames": [{"offset", "length"}, ...])
dcmnorm --index-frames cine.dcm index.json
```

Useful to count frames, check a truncated file (`"complete": false`) or find why a file's frames can't be split (`"unsupported"`). The bindings' `indexFrames`/`index_frames` plus their frame decoders decode a single frame from it.

## Segmentations (`--seg-info`, `--seg-export`, `--seg-create`, `--seg-convert`)

`--seg-info` describes a DICOM SEG or label map (its segments with label, codes, colour and algorithm, the images it was made from, and where each frame lies) from the header alone. `--seg-export` writes a segmentation of slices as one volume, whose voxels are the segments' numbers:

```bash
dcmnorm --seg-info organs.dcm                              # JSON to stdout
dcmnorm --seg-export organs.dcm organs.nii.gz              # or .nii, .nrrd
dcmnorm --seg-export organs.dcm liver.nii.gz --segment 1   # by the numbers that --seg-info lists
```

Segments that overlap, and fractional ones, are exported one at a time. Segmentations of X-rays, cines and slides have no volume; `--seg-info` describes them too.

`--seg-create` makes a DICOM segmentation of a NIfTI or NRRD mask and the DICOM series that it was made on (same grid: it is never resampled). `--seg-convert` writes a segmentation as another kind:

```bash
dcmnorm --seg-create mask.nii.gz ct-series/ organs.dcm                        # --seg-type binary (default), fractional, labelmap
dcmnorm --seg-create mask.nii.gz ct-series/ organs.dcm --seg-description about.json
dcmnorm --seg-convert labels.dcm organs.dcm --seg-type binary
```

`about.json` holds what the object says of itself, in the words of `--seg-info`: `{"segments": [{"number": 1, "label": "Liver", "algorithmType": "MANUAL"}], "seriesDescription": "Organs"}`. The numbers are those in the mask.

RT Structure Sets (contours) work the same way: `--seg-info` lists their regions and contours, `--seg-type rtstruct` writes one, and `--seg-create` makes pixels of one on its images:

```bash
dcmnorm --seg-info structures.dcm
dcmnorm --seg-convert organs.dcm structures.dcm --seg-type rtstruct
dcmnorm --seg-create structures.dcm ct-series/ organs.dcm
```

`--seg-type surface` makes closed surfaces of triangles (a Surface Segmentation) of a mask or a segmentation, and `--seg-info` describes them.

`--seg-info` also describes slide annotations (Microscopy Bulk Simple Annotations): the groups of points, polygons and other shapes on a slide, how many each has, and their measurements.

## Parametric maps (`--pm-info`, `--pm-export`, `--pm-create`)

A DICOM Parametric Map holds measured or computed values (ADC, Ktrans, T1, fat fraction), each map with its quantity and its unit. `--pm-info` describes one from its header; `--pm-export` writes one map as a volume of values in its unit; `--pm-create` makes a DICOM parametric map of a NIfTI or NRRD volume and the DICOM series that it was made on (same grid: it is never resampled):

```bash
dcmnorm --pm-info adc.dcm                                  # JSON to stdout: maps, units, images, frames
dcmnorm --pm-export adc.dcm adc.nii.gz                     # or .nii, .nrrd
dcmnorm --pm-export perfusion.dcm ktrans.nii.gz --pm-map 0 # which of several, by its place in --pm-info
dcmnorm --pm-create fat.nii.gz dixon-series/ fat.dcm --pm-description fat.json
```

`fat.json` says what the values are, in the words of `--pm-info`: `{"maps": [{"name": "Fat fraction", "unit": {"codeValue": "%", "codingSchemeDesignator": "UCUM", "codeMeaning": "percent"}, "range": [0, 50]}]}`. Always give the unit when it is known, and ask when it isn't: a map without one is written as having none. NaN is no value.

## CAD reports (`--cad-info`, `--cad-create`)

A Mammography CAD SR says what an algorithm marked on mammograms and what it looked for. `--cad-info` describes one as JSON; `--cad-create` writes one from JSON in the same words and the images that it is of:

```bash
dcmnorm --cad-info cad.dcm                              # findings, images, what was looked for
dcmnorm --cad-create result.json left.dcm right.dcm cad.dcm
```

`detections` has to say what was looked for, also when nothing was found. Don't make up a certainty, an algorithm version or a finding: ask when the source doesn't have it.

## DICOM media (DICOMDIR)

To put studies on a CD/DVD/USB stick that other viewers can open, files need PS3.10 File IDs (folders and names of 1-8 characters `A-Z 0-9 _`, no extension) and a `DICOMDIR` at the root:

```bash
dcmnorm dicomdir --assign-ids ./incoming > manifest.json      # a File ID per file: DICOM/ST000001/SE000001/IM000001, ...
# copy each "path" to <root>/<fileId joined by "/">, then:
dcmnorm dicomdir ./disc --file-set-id DISC1                    # scans ./disc, writes ./disc/DICOMDIR
dcmnorm dicomdir --from-json manifest.json -o DICOMDIR         # or straight from the manifest
```

Records are PATIENT > STUDY > SERIES > IMAGE (SR DOCUMENT, KEY OBJECT DOC, PRESENTATION, ENCAP DOC, ... by SOP Class). Type 1 keys the files lack (Study ID, Series Number, ...) are synthesized and listed; a Patient ID shared by two patients or a study under two patients is refused. Add `--json` for a machine-readable report.

## Tips

- After creating or editing a file, verify with `dcmnorm --check-dicom out.dcm` and spot-check tags with `--filter`.
- To view a DICOM image yourself (e.g. to answer "what does this scan show?" or verify a redaction), render it to PNG and read the image file.
- CT images often need explicit windowing to be readable: brain ≈ C40/W80, soft tissue ≈ C40/W400, lung ≈ C-600/W1500, bone ≈ C300/W1500.
- `--verbose` prints conversion/rendering diagnostics when a command fails or produces unexpected output.
- Detection handles files missing the standard preamble/meta group; for files with wrong or missing extensions, force it with `--input-type dicom`.

## Network operations with `dcmtalk`

`dcmtalk` is a CLI for DICOM network (DIMSE) operations — the same ground as dcmtk's `echoscu`/`storescu`/`findscu`/`movescu`/`storescp`. It comes with `dcmnorm` (see [Setup](#setup)); run `dcmtalk --help` or `dcmtalk <subcommand> --help` for the full option list. Every subcommand takes a peer address as `HOST:PORT` and accepts `-v`/`--verbose` to log association negotiation, presentation contexts, and each DIMSE command/response to stderr — reach for `--verbose` first whenever a connection to a real PACS behaves unexpectedly.

Check connectivity to a peer (C-ECHO):

```bash
dcmtalk echoscu pacs:11112
```

Send DICOM file(s) or a whole directory (recursive) to a peer (C-STORE):

```bash
dcmtalk storescu pacs:11112 study.dcm
dcmtalk storescu pacs:11112 ./study_dir/
```

Query a peer's studies (C-FIND) — keys are DICOM keywords, `KEY=VALUE` to match or bare `KEY` as a return key; matches print as one DICOM JSON line per study:

```bash
dcmtalk findscu pacs:11112 -k PatientID=12345 -k StudyDate
```

A value can have wildcards (`-k "PatientName=SMI*"`), be a date or time range (`-k StudyDate=20261201-20261203`, `20261201-`, `-20261203`) or a list (`-k 'ModalitiesInStudy=CT\PT'`). `--model patient` queries Patient Root; `-k QueryRetrieveLevel=PATIENT` (or `SERIES`, `IMAGE`) another level. A warning on stderr that the peer did not support every key means the matches may be more than was asked for: check them.

Ask a peer to push a study to another AE title it already knows (C-MOVE):

```bash
dcmtalk movescu pacs:11112 MY_STORE_AE 1.2.840.113619.2.55.3.604688119.971.1600000000.123
```

Retrieve one series (`--level SERIES --series-uid <UID>`) or specific instances (`--level IMAGE --series-uid <UID> --sop-uid <UID> [--sop-uid <UID> ...]`) of that study instead of the whole thing.

Report a Modality Performed Procedure Step to a RIS (N-CREATE with the step `IN PROGRESS`, then N-SET with it `COMPLETED`) — `--dataset` is a standard DICOM JSON file, the response prints as one JSON line (`status`, `sopInstanceUid`, `dataset`, `errorComment`):

```bash
dcmtalk ncreatescu ris:11112 --dataset in_progress.json
dcmtalk nsetscu ris:11112 --sop-instance <UID from the N-CREATE> --dataset completed.json
```

Run a temporary receiver to capture what a peer sends (a storescp), e.g. to inspect what a modality/PACS is actually transmitting — instances land under `--cache-path` as `S_<StudyInstanceUID>/<Modality>_<SOPInstanceUID>.dcm` (unsafe characters in those values become `_`, a changed UID gets a short hash suffix; the file itself is stored as received), ready for `dcmnorm` to inspect:

```bash
dcmtalk storescp 11112 --ae-title MY_STORE_AE --cache-path ./received --verbose
```

It refuses an instance without a Study, Series or SOP Instance UID (status 0xC000, reported on stderr); `--required-attributes none` keeps those too.

`dcmtalk storescp` is receive-only: it answers C-FIND/C-MOVE requests with "unable to process" rather than serving a real query index or retrieve queue.

Most `dcmtalk` peers require the calling/called AE titles to match what they've been configured to accept — set them with `-a`/`--calling-aet` and `-c`/`--called-aet` if the default calling AE title (`DCMTALK`) or an unset called AE title gets an association rejected.
