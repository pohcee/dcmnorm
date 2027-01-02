# dcmnorm (Python binding)

Native Python bindings for dcmnorm, built with [PyO3](https://pyo3.rs) +
[maturin](https://www.maturin.rs). Calls straight into the `dcmnorm` lib crate in-process (no CLI
subprocess, no stdio/JSON round trip); blocking work releases the GIL (`py.allow_threads`) so it
doesn't stall other Python threads. This is the Python counterpart of `bindings/node` - same
underlying crate, same feature set, adapted to Python conventions (synchronous/blocking calls
instead of Promises, snake_case keyword arguments instead of camelCase options objects).

## Install

```sh
pip install dcmnorm        # or: uv add dcmnorm / uv tool install dcmnorm / pipx install dcmnorm
```

```python
import dcmnorm
print(dcmnorm.read_json("image.dcm"))
```

The `dcmnorm` package on PyPI is both this binding and the `dcmnorm`/`dcmtalk` command-line tools:
one wheel per platform (Linux x86_64 and aarch64 with glibc 2.28+, macOS arm64 11+ and x86_64
10.15+, Windows x64) holds the `import dcmnorm` extension module for CPython 3.9+ (stable ABI) and
both CLIs, which installers put on `PATH`. Every codec is built in, MPEG-2, H.264 and
HEVC video and MP4 movies included (HEVC is only read), and nothing else has to be installed. See
Packaging below.

## Build

```sh
python -m venv .venv && source .venv/bin/activate
pip install maturin
maturin develop           # debug build, installed into the active venv - fast iteration
maturin develop --release # release build, installed into the active venv
./build-in-docker.sh      # Linux release wheel (module + CLIs) in manylinux_2_28 - see Packaging below
python test/smoke.py         # core / render / MPR / texture-export / frames smoke test
python test/smoke_dimse.py   # DIMSE SCU + SCP smoke test (echo/store/find/move, callbacks)
python test/smoke_worklist.py  # Modality Worklist C-FIND (on_find_dataset + find_scu)
python test/smoke_mpps.py      # MPPS N-CREATE / N-SET (on_normalized_request + normalized_scu)
python test/smoke_find_keys.py  # the keys of a study C-FIND, by type of matching
python test/smoke_find_pages.py  # study C-FIND a page at a time, and one response per patient (on_find_page)
python test/smoke_storage_commitment.py  # storage commitment N-ACTION / N-EVENT-REPORT, both roles
python test/smoke_association.py  # on_find/on_move/on_association_complete told the association (with_association)
python test/smoke_store_refused.py  # a C-STORE without its UIDs is refused (on_store_refused, required_store_attributes)
```

## Typed datasets

A typed dataset API (#6) alongside the calls below. A source is a path, bytes-like, or a binary
file object read front to back with `read(n)` (e.g. an object-storage download).

```python
import dcmnorm
from dcmnorm import Tag, VR, TransferSyntax

ds = dcmnorm.read("in.dcm", until_pixel_data=True)          # DicomDataset, plain Python values
ds.get_string(Tag.StudyInstanceUID)
ds.get_int(Tag.NumberOfFrames, 1)
ds.get_sequence(Tag.ReferencedSeriesSequence)                # [DicomDataset]
ds.get_person_name(Tag.PatientName).family_name
ds.get_bulk_data_ref(Tag.PixelData)                          # BulkDataRef(tag, vr, offset, length)

json_text = dcmnorm.to_dicom_json("in.dcm", bulk_data_uri_builder=lambda ref: f"{base}/{ref.offset}")

edited = dcmnorm.read("in.dcm").to_builder().set(Tag.PatientName, VR.PN, "Doe^Jane").build()
dcmnorm.write(edited, "out.dcm", transfer_syntax=TransferSyntax.ExplicitVRLittleEndian)

frame = dcmnorm.render_pixels("in.dcm", 0, window_center=40, window_width=400)
frame.width, frame.height, frame.channels, frame.shape     # frame.data: bytes, no image encoding
frame.memoryview()                                         # shaped view; frame.to_numpy() if numpy is installed
```

- `read(source, until_pixel_data=False, load_bulk_data=False)`: `until_pixel_data` stops at the
  PixelData header (a file object isn't read past it); bulk values stay in the source as
  `BulkDataRef`s unless `load_bulk_data`. Accessors: `get_string`, `get_strings`, `get_int`,
  `get_float`, `get_numbers`, `get_bytes`, `get_sequence`, `get_nested_dataset`,
  `get_person_name`, `get_bulk_data_ref`, `vr`, `tags`, `file_meta`, `transfer_syntax_uid`,
  `number_of_frames`, `frame_time_ms`, `pixel_aspect_ratio`; `tag in ds`, `ds[tag]`, iteration.
  At most 64 sequences can be inside each other, in DICOM, JSON and a `DicomDataset`; more are an
  error.
- `to_dicom_json(source | dataset, include_tags=, exclude_tags=, bulk_data="uri" | "inline",
  bulk_data_uri_base=, bulk_data_uri_builder=, include_file_meta=, keyword_and_vm=)`: PS3.18
  Annex F JSON without reading PixelData.
- `to_builder()` → `set(tag, vr, *values)` / `set(tag, [values])`, `set_int`, `set_float`,
  `set_tags`, `set_bytes`, `set_sequence`, `add_sequence_item`, `edit_sequence_item`, `remove`,
  `remove_private_tags`, `build()`. `write(dataset, path | file | None, transfer_syntax=,
  bulk_data_source=)` creates the File Meta Information and reads references natively from the
  source.
- `render_pixels(source, frame_index, **params)`: `window_center`/`window_width`, `voi_lut`,
  `modality_lut`, `icc_profile`, `output_width`, `output_height`, `show_overlays`,
  `overlay_index`, `overlay_color`; pipeline as in [the Java guide](../java/GUIDE.md#3-frame-rendering).
  `RenderedPixels.data` is the one copy of the pixels; `memoryview()` / `to_numpy()` view it.
- `frame_warnings(source)`: the frames whose stored bytes have something wrong with them, a list of
  `FrameWarning(frame_index, warning)`, `warning` as `FrameDecoder.warning` (see "Frames"). A JPEG 2000 frame that
  isn't listed has everything. Of JPEG and JPEG-LS frames only the bit depth is checked, and others aren't. A frame is
  decoded only if its codestream is deeper than BitsStored. `render_frame` and `render_pixels` give the `warning` of
  their frame.
- `transcode_to(source, uid, output=None)`, `transfer_syntax_support()`, `keyword_of` /
  `vr_of` / `tag_for_keyword`.
- Generated constants: `Tag` (int constants), `VR`, `TransferSyntax` (`.lossy`,
  `.encapsulated`, `.explicit_vr`, `.from_uid()`), `SOPClassUID` (`.description`).
- Errors: `DcmnormError` subclasses `InvalidDicomError`, `UnsupportedTransferSyntaxError`,
  `DecodeError`, `EncodeError`, `RenderError`, `DimseError`, with `kind`,
  `source_transfer_syntax_uid`, `target_transfer_syntax_uid`, `frame_index`. numpy is optional;
  there are no type stubs yet.

## API

Every function is synchronous and releases the GIL while it runs; every entry point runs through
`catch_unwind` (see `guarded()` in `src/lib.rs`) and raises `dcmnorm.DcmnormError` instead of
crashing the process - DICOM files come from arbitrary, sometimes-malformed vendor equipment, and
unlike a subprocess call, a panic in an in-process extension takes the whole host process down
unless it's caught at the FFI boundary.

- `read_tags(file_path, tags: list[str]) -> str` - JSON (flat, hex-keyed, bulk data as a URI
  reference) containing only the requested tags. Stops parsing right after the highest requested
  tag, same fast path as `dcmnorm --filter`. Filtering for a bulk-data-eligible tag (e.g.
  `PixelData`) falls back to inlining it rather than a URI reference, unlike `read_json` below.
- `read_json(file_path, format="flat"|"standard"=None, key_style="name"|"hex"=None, bulk_data="uri"|"inline"=None, omit_keyword_vm=False) -> str`
  - full-file JSON dump. `bulk_data` defaults to `"uri"`, matching the CLI's own default
  (`--bulk-data uri`) - not the Rust library's own default, which is `"inline"`. Getting this
  wrong makes a huge difference: `"inline"` base64-embeds elements like `PixelData` directly,
  ~1000x larger output for a typical image, instead of a small `"?offset=..&length=.."` reference.
  `omit_keyword_vm=True` drops the non-standard `Keyword` and `VM` members from `format="standard"`
  output, leaving only what PS3.18 Annex F defines.
- `write_json(json, output_path, format=None, bulk_data_source_path=None) -> None` - writes a
  DICOM file from JSON. `bulk_data_source_path` resolves `BulkDataURI` references against that
  file's bytes.
- `edit_tags(file_path, output_path=None, set: dict[str,str]=None, remove: list[str]=None, remove_private_tags: bool=None) -> None`
  - set/remove attributes; writes back in place unless `output_path` is given. A value is read by
  the VR of its attribute (`"512"` for `Rows`, several separated by backslashes); one that does not
  fit, or a nested path (`"Seq[0].Attribute"`) to an item that does not exist, is an error and nothing is
  written. A path without an index (`"Seq.Attribute"`) sets every item; when there is none, nothing is
  set for it and nothing reports that (the CLI warns).
  `remove` takes the same paths. An empty value empties the attribute, a sequence too.
- `transcode(file_path, output_path, transfer_syntax_uid) -> None`.
  JPEG 2000 frames that lack image data are converted, and the new file says so in `LossyImageCompression` and
  `DerivationDescription` (see `--check-dicom-logic` in `docs/cli.md`); `frame_warnings(file_path)` of the source
  tells beforehand which they are.
  Converting a video corrects NumberOfFrames to the frames that are there, without a warning;
  ask `video_frame_count_note` about the file first if you need to know about missing frames.
- `video_frame_count_note(file_path) -> str | None` - what to know before relying on the frames of
  a video: that NumberOfFrames is not the number the video stream holds (the one that counts when
  converting or rendering), that per-frame attributes are for another number, that only one view of
  a stereo video is read or each frame holds both, or that the video is incomplete. `None` if there
  is nothing to say, the file is no video, or its stream can't be read; an unreadable file raises
  `DcmnormError`. The frames are counted without
  decoding them.
- `video_conversion_note(file_path, transfer_syntax_uid) -> str | None` - what converting to that transfer syntax changes
  for good: H.264 (`.102`, `.104`) makes colour of grey video, with the file's window fixed in or, if
  it shows next to nothing, ignored, and an odd Rows or Columns grows by one. Also says if the SOP
  Class allows grey only, so that strict readers may refuse the result. `None` if there is nothing
  of the kind to say; an unreadable file raises `DcmnormError`.
- `check_dicom(file_path) -> bool`.
- `write_dicomdir(entries: list[DicomdirEntry | dict], output_path, file_set_id=None, sop_instance_uid=None) -> WriteDicomdirResult`
  - writes a DICOMDIR (Media Storage Directory, Explicit VR Little Endian) for a File-set, the
  in-process form of `dcmnorm dicomdir ROOT` (same as the Node binding's `writeDicomdir`). Each
  entry is `DicomdirEntry(file_id, json=None, format=None, path=None, transfer_syntax_uid=None)`,
  or a dict with those keys (an unknown key raises): the File ID components (1-8 of 1-8
  characters from `A-Z 0-9 _`, PS3.10 8.2) and the file's header, either as the DICOM JSON
  `read_json` returns (`json`, `format` `"flat"` by default or `"standard"`; BulkDataURI elements
  are ignored, so the default `"uri"` output is fine) or a file to read it from (`path`; pixel
  data isn't loaded). Give exactly one of `json` and `path`. With `json`, the referenced file's
  transfer syntax is `transfer_syntax_uid`, else the JSON's TransferSyntaxUID, else Explicit VR
  Little Endian. `sop_instance_uid` is the DICOMDIR's own (generated when not given). The result
  has `records` (total), `record_types: list[DicomdirRecordCount]` (`record_type`, `count`, in
  first-seen order; `record_counts()` gives them as a dict),
  `synthesized: list[DicomdirSynthesized]` (`record_type`, `entity`, `attribute`, `value`,
  `source`) and `warnings: list[str]`.
  Records are PATIENT > STUDY > SERIES > one per entry, typed by SOP Class (IMAGE, SR DOCUMENT,
  KEY OBJECT DOC, PRESENTATION, ENCAP DOC, ...; PS3.3 F.5), written depth-first.
  `synthesized` lists the Type 1 keys the instances lacked and the values written (IHE PDI Table
  4.47.4-1: Patient ID, Study ID, Study Date/Time, Modality, Series Number, Instance Number), with
  `source` naming the attribute a value was copied from, if any. Raises `DcmnormError` for a bad File ID
  or File-set ID (at most 16 of `A-Z 0-9 _`), a Patient ID shared by two patients, a study under
  two patients, a series in two studies, and duplicate files or SOP Instance UIDs.

  ```python
  result = dcmnorm.write_dicomdir(
      [
          dcmnorm.DicomdirEntry(["DICOM", "ST000001", "SE000001", "IM000001"], path="/media/disc/DICOM/ST000001/SE000001/IM000001"),
          {"file_id": ["DICOM", "ST000001", "SE000001", "IM000002"], "json": dcmnorm.read_json(other_path)},
      ],
      "/media/disc/DICOMDIR",
      file_set_id="DISC_0001",
  )
  result.record_counts()  # {'PATIENT': 1, 'STUDY': 1, 'SERIES': 1, 'IMAGE': 2}
  ```

All return values that carry structured data are JSON strings - `json.loads()` them Python-side.
This matches how the CLI and the Node bindings both already talk JSON everywhere else in this
project, rather than inventing a third Python-specific dataset representation.

### Rendering

- `render_frame(file_path, format="jpeg"|"png"=None, output_width=None, output_height=None, window_center=None, window_width=None, frame_index=None, jpeg_quality=None, show_overlays: bool=None, overlay_index=None, overlay_color=None, region=None) -> RenderedFrame`
  - renders a single frame to JPEG or PNG. If the instance has one or more DICOM overlay planes
  (group `60xx`), the first available overlay composites onto the image by default;
  `overlay_index` selects a different one (0-based, by `OverlaySummary.index`, matching the CLI's
  `--overlay-index`), `show_overlays=False` disables overlay rendering, and `overlay_color`
  (`"R,G,B"` or `"#RRGGBB"`, default green) sets the fill color. `RenderedFrame.overlays` always
  lists every overlay present on the instance (even when none was rendered), so a caller can offer
  overlay selection without a separate metadata call; `selected_overlay_index` says which one (if
  any) is actually in `data`. `RenderedFrame` is `{mime_type, width, height, data: bytes,
  overlays: list[OverlaySummary], selected_overlay_index}`; `OverlaySummary` is `{index, group,
  rows, columns, overlay_type, label}`.
  - `region=(x, y, width, height)` renders only that rectangle of the frame, in source pixels
  (`x`/`y` may be negative). It is cropped after rendering and before `output_width`/
  `output_height` scaling, so `region=(...)` plus `output_width=512` is "this ROI at 512px wide".
  A region partly outside the frame is clamped to it; an empty one or one entirely outside raises
  `DcmnormError`. Same as the CLI's `--region X,Y,W,H`.
- `render_movie(file_path, output_width=None, output_height=None, window_center=None, window_width=None, fps=None, region=None) -> RenderedMovie`
  - renders every frame of a multiframe instance to an H.264 MP4. Returns
  `{mime_type, data: bytes}`. Does not currently support the overlay options `render_frame` does.
  `region` crops every frame, as for `render_frame`.

### Whole slide images (WSI)

VL Whole Slide Microscopy images (SOP class `1.2.840.10008.5.1.4.1.1.77.1.6`) store a slide as
tiles (frames) of a `TotalPixelMatrixColumns` x `TotalPixelMatrixRows` image, usually as a pyramid
of instances at decreasing resolution in one series. These stitch the tiles back together.

- `describe_wsi_layout(file_paths: list[str]) -> dict` - the slide's tile layout from any of its
  files (levels, LABEL, OVERVIEW; headers only), as a dict with the camelCase keys of the wasm
  and Node `describeWsiLayout` and the CLI's `--wsi-layout` ([docs/cli.md](../../docs/cli.md)):
  `{"levels": [{"level", "tiles"}], "extras", "skipped", "opticalPaths"}`, and `"channels"` for a
  slide with a file per channel.
- `describe_slide_file(path: str) -> dict` - the same layout for a vendor slide file (Aperio
  SVS, tiled pyramidal TIFF, OME-TIFF, Philips TIFF, Leica SCN, Ventana BIF, Hamamatsu NDPI), plus `"vendor"`
  (`format`, `scanner`, `mppX`/`mppY`, `objectivePower`, `properties`).
- `convert_slide_file(path: str, output_dir: str, attrs: dict | str | None = None,
  raw_encoding: str | None = None, include_extras: bool = True) -> dict` - converts a vendor slide
  file to DICOM VL Whole Slide Microscopy files (`level-0.dcm`, ..., `label.dcm`, `overview.dcm`,
  `thumbnail.dcm`) in `output_dir`, as `dcmnorm wsi convert` does. JPEG and JPEG 2000 tiles are
  copied without recompression; `raw_encoding` (`"native"`, `"jpeg2000"`, `"htj2k"`) is for
  uncompressed / LZW / deflate tiles. `attrs` sets DICOM attributes on every instance (keyword
  or tag to value). Returns `{"format", "instances": [{"path", "sopInstanceUid", "kind",
  "levelIndex", "extraIndex", "transferSyntaxUid", "numberOfFrames", "bytesWritten"}]}`.
- `edit_wsi(file_paths: list[str], output_dir: str, redact: list[dict] | None = None,
  redact_color=None, drop: list[str] | None = None, set: dict | None = None,
  remove: list[str] | None = None, remove_private_tags: bool = False) -> dict` - writes the DICOM
  files of one slide to `output_dir` under the same names, with the changes you ask for, as
  `dcmnorm wsi edit` does ([docs/cli.md](../../docs/cli.md#edit-a-slide-with-wsi-edit)). `redact`
  (`[{"x", "y", "width", "height"}]` in **base level** pixels) is painted on every magnification
  level, encoding only the tiles it touches again; `drop` (`["LABEL", "OVERVIEW", "THUMBNAIL"]`)
  leaves images out; `set`, `remove` and `remove_private_tags` change attributes of every file, by
  keyword, tag or path. Pass all the levels when you redact. Returns `{"files": [{"input", "output",
  "inputIndex", "kind", "dropped", "tiles", "tilesRedacted", "allTilesEncoded",
  "specimenLabelInImage", "notes"}]}`. Inputs are never changed.
- `describe_wsi(file_paths: list[str]) -> list[WsiLevel]` - the pyramid formed by `file_paths`
  (one file per level; only headers are read), sorted base (largest) level first. `WsiLevel` is
  `{index, input_index, total_columns, total_rows, tile_columns, tile_rows, number_of_frames,
  dimension_organization ("TILED_FULL"|"TILED_SPARSE"), focal_planes, optical_paths,
  samples_per_pixel, photometric_interpretation, transfer_syntax_uid, image_type: list[str],
  sop_instance_uid, series_instance_uid, pixel_spacing_mm: (row, column) | None, downsample}`.
  LABEL/OVERVIEW images among several inputs are skipped; the inputs must share one series.
- `render_wsi(file_paths, format="jpeg"|"png"=None, jpeg_quality=None, region=None, output_width=None, output_height=None, scale_max_size=None, background_color=None, level=None, focal_plane=None, optical_path=None, max_output_pixels=None, window_center=None, window_width=None) -> RenderedWsi`
  - stitches the whole slide, or `region=(x, y, width, height)` in BASE level pixels (clamped to
  the slide; raises when entirely outside). The coarsest level that still covers the requested
  output resolution (`output_width`/`output_height`/`scale_max_size`) is used - `level` (0 = base)
  forces one - and only that file is read in full; only the tiles intersecting the region are
  decoded. TILED_FULL (positions implied by frame order, including focal planes and optical
  paths) and TILED_SPARSE (per-frame positions) are supported; partial edge tiles are clipped and
  positions no tile covers are `background_color` (`"R,G,B"`/`"#RRGGBB"`, default white).
  `focal_plane`/`optical_path` pick among several (0-based). `max_output_pixels` (default 100
  megapixels) guards against absurd outputs - ask for a region or a downsampled size instead.
  `window_center`/`window_width` apply to monochrome slides. Returns `RenderedWsi`:
  `{mime_type, width, height, data: bytes, level: WsiLevel, region: (x, y, w, h),
  level_region: (x, y, w, h), tiles_decoded}` (`region` in base level pixels after clamping,
  `level_region` the same area in the chosen level's pixels). Same as the CLI's
  `dcmnorm --wsi level0.dcm level1.dcm ... --region X,Y,W,H --scale-max-size N out.png`.

  ```python
  levels = dcmnorm.describe_wsi(slide_files)
  thumb = dcmnorm.render_wsi(slide_files, format="png", scale_max_size=1024)
  roi = dcmnorm.render_wsi(slide_files, region=(40000, 22000, 4096, 4096), output_width=1024)
  ```

### MPR (Multiplanar Reformation)

- `build_volume(file_paths: list[str]) -> DicomVolumeHandle` - reads and decodes every slice of a
  parallel stack (e.g. one CT/MR/PT series), spatially re-sorted by `ImagePositionPatient`
  regardless of input order. Raises for fewer than 2 files, mismatched Rows/Columns, or a
  non-parallel stack (one Enhanced multi-frame file is a whole volume; a gantry-tilted stack is
  desheared onto an orthogonal grid). This is the expensive step - build once per series
  and keep the returned handle resident (e.g. in a volume cache) so every subsequent `reformat()`
  call is cheap.
- `DicomVolumeHandle` - an opaque, read-only handle around the built volume:
  - properties: `rows`, `cols`, `num_slices`, `native_basis` (`[row_dir(3), col_dir(3)]`, the
    volume's own acquisition-native orientation - a reasonable seed for an "axial" reformat),
    `center` (`[x,y,z]` LPS mm, the volume's physical center), `min_spacing_mm` (its smallest
    voxel dimension, a reasonable default output spacing)
  - `.reformat(origin, row_dir, col_dir, output_width, output_height, spacing_mm, window_center=None, window_width=None, format=None, jpeg_quality=None, interpolation="trilinear"|"nearest"=None, slab_thickness_mm=None, slab_projection="mip"|"minip"|"average"=None, region=None) -> RenderedFrame`
    - resamples one plane through the volume and encodes it exactly like `render_frame`'s output
    shape, so callers reuse their existing image-display code path. `origin`/`row_dir`/`col_dir`
    are 3-element lists of mm/unit-vector components. `interpolation` defaults to `"trilinear"`;
    use `"nearest"` (faster) for a live-drag preview frame. `slab_thickness_mm` (default 0, an
    infinitely-thin plane) turns on a thick-slab reformat centered on `origin`, combined per
    `slab_projection` (default `"mip"`). `region=(x, y, width, height)` reformats only that
    sub-rectangle of the `output_width` x `output_height` plane grid (clamped to it; same spacing
    and orientation, only the region's pixels are sampled) - the result is `width` x `height`.
  - `.export_texture(...) -> TextureExportResult` - see [Texture export](#texture-export) below.
  - `.render_volume(mode=None, view=None, rotation_deg=None, orbit_deg=None, center=None, spacing_mm=None, zoom=None, output_width=None, output_height=None, max_dim=None, step_mm=None, preset=None, transfer_function=None, shading=None, perspective_fov_deg=None, crop_voxels=None, crop_mm=None, window_center=None, window_width=None, background=None, interpolation=None, format=None, jpeg_quality=None) -> RenderedFrame`
    - 3D volume rendering (CPU ray casting, all cores, GIL released) of the whole volume - the
    same options as the CLI's `--vr` flags and every other binding. `mode` is `"composite"`
    (default: color through a transfer function - a `preset` of `"ct-bone"` (default for CT),
    `"ct-soft-tissue"`, `"ct-lung"`, `"ct-angio"` or `"mr-default"` (default otherwise), or a custom
    `transfer_function="VALUE:R,G,B,A;..."` with VALUE in modality units or `"40%"` of the value
    range and A an opacity per mm - with optional `shading`, over `background` `"#RRGGBB"`/`"R,G,B"`),
    or the grayscale `"mip"`/`"minip"`/`"average"` (which take `window_center`/`window_width`).
    `view` is where the viewer stands (`"anterior"` default, `"posterior"`, `"left"`, `"right"`,
    `"superior"`, `"inferior"`); `rotation_deg=(yaw, pitch, roll)` and `orbit_deg` turn the camera;
    `perspective_fov_deg` switches to perspective. `crop_voxels`/`crop_mm` are 6-element
    `[min0, max0, min1, max1, min2, max2]` clip boxes (voxel col/row/slice, or LPS mm). The default
    output frames the whole (cropped) volume at its smallest voxel spacing (`max_dim` caps it,
    `zoom` magnifies). See the [CLI docs](../../docs/cli.md#render-a-3d-volume-rendering---vr).
  - `.render_volume_pixels(...same, without background/format/jpeg_quality) -> RenderedVolumePixels`
    - the same rendering unencoded: `width`, `height`, `samples_per_pixel` (1 gray, or 4 for
    composite's straight-alpha RGBA, transparent where rays miss) and `data` (bytes).

### Texture export

Packs a volume, a single frame, or several independent frames as a lossless, GPU-upload-ready
payload (16-bit samples, row-major, optionally gzip-compressed) instead of an 8-bit windowed
render - the client does its own window/level and oblique reslicing in a GPU shader instead of
round-tripping to the server per interaction. Mirrors the CLI's `--output-type texture`/`.gputex`
- see the [CLI docs](../../docs/cli.md#export-a-gpu-texture-gputex) and
`dcmnorm::dicom_io::texture_export`'s own module doc for the full format contract.

- `DicomVolumeHandle.export_texture(target_max_dim=None, compression="gzip"|"none"=None, window_center=None, window_width=None) -> TextureExportResult`
  - packs the volume's own NATIVE voxel lattice (not a resampled oblique plane - that's
  `reformat()`). `target_max_dim` caps the longest of width/height/depth, proportionally
  downsampling (trilinear) if the native volume exceeds it; omitted means full native resolution.
  `compression` defaults to `"gzip"`. `window_center`/`window_width` are purely informational,
  carried through to the result for the client's initial render - the exported samples are never
  windowed.
- `export_frame_texture(file_path, frame_index=None, target_max_dim=None, compression=None, window_center=None, window_width=None) -> TextureExportResult`
  - packs one decoded 2D frame as a depth-1 "1-slice volume" texture, so a large diagnostic 2D
  image (DX/CR/mammography) can reuse the same client GPU texture/shader pipeline as an MPR
  volume. `frame_index` defaults to 0.
- `export_frame_stack_texture(sources: list[FrameStackSource], compression=None, window_center=None, window_width=None) -> TextureExportResult`
  - packs several independent original frames (no resampling, no cross-layer interpolation, no
  physical geometry) as one texture-array upload: a cine/multiframe instance supplies one source
  with several `frame_indices` (its file is parsed once), a multi-image series supplies one source
  per instance file (`frame_indices` defaulting to `[0]`). `FrameStackSource(file_path,
  frame_indices=None)` is a small class - construct one per source. The result's layer order is
  the flattened source order followed by each source's own `frame_indices` order - callers must
  supply sources in the exact order the client's own frame/instance index expects.
  `layer_window_centers`/`layer_window_widths` are each frame's own window, as `export_frame_texture`
  gives it: the file's, else that frame's range (so the brightness can vary between the frames of a
  file without a window). `layer_window_from_range` says which are a range
  (`default_window_from_range`: the default window): narrower than 1, such a window is `LINEAR_EXACT`.
- `TextureExportResult`: `content_kind` (`"volume"|"image2d"|"framestack"`), `sample_format`
  (`"int16"|"uint16"`), `compression` (`"none"|"gzip"`), `lossless`, `width`, `height`, `depth`,
  `rescale_slope`, `rescale_intercept`, `row_spacing_mm`, `col_spacing_mm`, `slice_spacing_mm`,
  `origin` (3-element list), `row_dir`, `col_dir`, `normal_dir`, `default_window_center`,
  `default_window_width`, `default_window_from_range`, `native_width`, `native_height`, `native_depth`, `downsampled`,
  `payload_bytes_raw`, `payload_bytes_stored`, `data: bytes`. `texel * rescale_slope +
  rescale_intercept` recovers the physical value (e.g. HU). Geometry fields
  (`row_spacing_mm`/`origin`/`row_dir`/etc.) carry no meaning for `content_kind: "framestack"` -
  only `"volume"` makes a real spatial claim.

### Frames: index and decode single frames

Where every frame of a file is, and one frame decoded without reading the rest of the file: the
index and decoder of the Node and WebAssembly bindings' `indexFrames` / `FrameDecoder` (same
spans, same decoded bytes, same error codes; `test/test_frames.py` checks them against
`test/frames/expected.json`, the wasm build's result). A source is a path or bytes-like.

```python
index = dcmnorm.index_frames("cine.dcm")                    # FrameIndex
frame = dcmnorm.decode_frame("cine.dcm", 100, index=index)  # DecodedFrame
samples = memoryview(frame.data).cast("H")                  # sample_format 'uint16'
```

- `index_frames(source, *, window=None, use_offset_tables=True) -> FrameIndex` - reads the header
  and, for encapsulated Pixel Data, the Extended / Basic Offset Table when it validates, else
  windows of `window` bytes (default 4 MiB) of the fragment item headers: a path's pixel data is
  never read. `use_offset_tables=False` always scans (the recovery path when a span from an
  offset table turned out wrong). `FrameIndex`: `version` (1), `pixel` (`PixelFacts` or None
  without Pixel Data), `pixel_data_offset` (-1 without), `value_offset`, `value_length`,
  `complete`, `method` (`'native'`, `'eot'`, `'bot'`, `'scan'` or None), `spans` (a tuple of
  `(offset, length)` per frame, absolute file offsets, or None), `frame_count` (0 without
  spans), `span(i)` (one `(offset, length)`; IndexError out of range), `fragments`,
  `unsupported` (why `spans` is None: `'bitpacked'`, `'byteswapped'`, `'fragments_ambiguous'`,
  `'no_pixel_data'`), `values` (grey only: `FrameValues` with per-frame `slope`, `intercept`,
  `window_center`, `window_width` tuples, NaN = absent, and `invert`) and `header` (the bytes
  before Pixel Data; empty without it). The index is immutable and built once: `spans` and `values` are the same
  objects on every read, so `index.spans[i]` in a loop over 100k frames costs nothing extra.
- `decode_frame(source, frame=0, *, index=None) -> DecodedFrame` - frame `frame` (0-based) as
  stored samples (`'uint16'` / `'int16'` grey, little-endian, masked to BitsStored and
  sign-extended (JPEG 2000: to the depth of the codestream if that is greater); no rescale or window applied) or `'rgba8'`: `width`, `height`, `sample_format`,
  `data` (bytes). Reads only that frame's span of a file, with the GIL released. Pass `index` to
  decode many frames without re-indexing; without it, a `bad_span` from offset-table spans
  re-indexes by scanning once.
- `FrameDecoder(pixel)` - `width`, `height`, `sample_format`, `frame_bytes`, `warning` and
  `decode(span) -> bytes`, `span` being the bytes of one `spans` entry; keeps its scratch buffer
  between frames. `warning` says what was wrong with the last frame, which was decoded nevertheless,
  and is None if nothing was: `'end_marker_missing'` (a JPEG 2000 codestream that lacks only its end marker; the samples are right),
  `'bit_depth_uncertain'` (samples deeper than BitsStored, given as the JPEG 2000, JPEG or JPEG-LS codestream has them; the header's window may be about other values),
  `'color_order_uncertain'` (RGB packed into one 24-bit JPEG 2000 component; red and blue may be swapped),
  `'completeness_unknown'` (it can't be told whether image data is missing) or `'image_data_missing'` (part of the JPEG 2000 image data isn't there: less detail than there should be, or blank
  parts, so say so wherever it is shown). A frame that is cut off gives this too, if a tile-part of it is there in
  full; transcoding such a frame is an error.
  A `DecodedFrame` has it too, and so have the texture exports (`layer_warnings` for each layer).
- `frame_decoder_support(pixel) -> str | None` - None when `FrameDecoder` handles the layout, else
  why not (`'bits_allocated'`, `'samples_per_pixel'`, `'photometric'`, `'transfer_syntax'`).
- `single_frame_object(header, frame_index, span, pixel) -> bytes` - one frame as its own 1-frame
  Part 10 object (the header with only that frame's per-frame item, NumberOfFrames 1), for
  `render_frame` and the other whole-object functions.
- `PixelFacts(*, transfer_syntax_uid, rows, columns, samples_per_pixel, bits_allocated,
  bits_stored, high_bit, pixel_representation, photometric_interpretation,
  planar_configuration=0, number_of_frames=1, encapsulated=False, has_icc_profile=False,
  has_modality_lut_sequence=False, byte_swapped=False,
  overlay_in_pixels=False)` - the layout a decoder needs, normally `index.pixel`.

Failures raise `FrameError` (a `DcmnormError`) whose `code` is one of `DV_FRAMES_IMPOSSIBLE` (a
NumberOfFrames the Pixel Data can't hold), `DV_FRAMES_IO` (reading the file failed),
`DV_FRAMES_INVALID` (not a readable Part 10 file, or a deflated one), `DV_FRAME_ARGUMENT` (a bad
option or frame number), `unsupported:<reason>` (a layout the decoder leaves to `render_frame`,
e.g. 32-bit RT Dose, or `unsupported:codestream_mismatch`), `bad_span` (not one frame's bytes)
and `codec` (the codec failed, or "frame too large": a frame decodes to at most 2 GiB - 1
bytes, so a header claiming e.g. 65535 x 65535 RGB is refused before anything is allocated).

### Segmentations and parametric maps

- `read_segmentation(path) -> str` - a segmentation (SEG, or label map) described from its header, as
  JSON: its segments with their codes and colours, the images it was made from, and the segment and
  place of every frame. The form is that of [`dcmnorm --seg-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#describe-a-segmentation-with---seg-info).
- `read_segmentation_frames(path, frames) -> bytes` - the pixels of these frames (from 0), one frame
  after the other, each row by row: 0 or 1 (binary), 0 to `maxFractionalValue` (fractional) or segment
  numbers (label map), in `bytesPerPixel` bytes each. Only the bytes of these frames are read.
- `write_segmentation(spec, source_paths, data, output_path=None) -> WrittenObject` - writes a
  segmentation of a description (a dict or JSON, [its members](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#write-a-segmentation-with---seg-create)),
  the images that it is of (only their headers are read) and the pixels as bytes, one frame after the
  other as `read_segmentation_frames` gives them. What `read_segmentation` returns is such a
  description. The result has `sop_instance_uid`, `series_instance_uid` and, without `output_path`, the
  file's bytes as `data`.

- `read_parametric_map(path) -> str` - a parametric map described from its header, as JSON: its maps with their
  quantity and unit, the images it was made from, and the place of every frame. The form is that of
  [`dcmnorm --pm-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#describe-a-parametric-map-with---pm-info).
- `read_parametric_map_frames(path, map, frames) -> array.array` - the values of these frames in map `map` (both
  from 0) as 32-bit floats in the map's unit, one frame after the other and each row by row. NaN where there is
  no value. Only the bytes of these frames are read.
- `write_parametric_map(spec, source_paths, values, output_path=None) -> WrittenObject` - writes a parametric map
  of a description (a dict or JSON, [its members](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#write-a-parametric-map-with---pm-create)), the images
  that it is of and the values in the map's unit, one frame after the other: a numpy array (`float32` or
  `float64`), an array or a list. What `read_parametric_map` returns is such a description.
- `read_cad_report(path) -> str` - a Mammography CAD report as JSON: what an algorithm marked, on which image and where,
  and what it looked for. The form is that of [`dcmnorm --cad-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#cad-reports).
- `write_cad_report(spec, source_paths, output_path=None) -> WrittenObject` - writes one of such a description (a dict or
  JSON) and of the mammograms that it is of.
- `read_structure_set(path) -> PointObject` - an RT Structure Set: `json` is [its description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#structure-sets)
  (the regions, and the type and the image of every contour), `points` an `array.array` of x, y and z of all
  points (mm in the patient), `offsets` one of where each contour begins, counted in points, and where the
  last one ends. `numpy.frombuffer(found.points).reshape(-1, 3)` needs no copy.
- `write_structure_set(spec, source_paths, points, offsets, output_path=None) -> WrittenObject` - writes a
  structure set of what `read_structure_set` gives, or of a new description, and of the images that it is
  about. The numbers may be arrays, numpy arrays (`float64` and `uint32` are the fastest) or lists.
- `read_surface_segmentation(path) -> SurfaceObject` - a surface segmentation: `json` is [its description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#surface-segmentations)
  (the segments and their surfaces), `points` an `array.array` of x, y and z of all points (floats, mm in the
  patient), `triangles` one of three points for each triangle, counted from 0.
- `write_surface_segmentation(spec, source_paths, points, triangles, output_path=None) -> WrittenObject` - writes
  what `read_surface_segmentation` gives, or a new description and its surfaces.
- `read_annotations(path) -> PointObject` - slide annotations (Microscopy Bulk Simple Annotations): `json` is
  [their description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#slide-annotations) (the groups,
  with how many shapes of which type each has), `points` the column and row of all points (x, y and z in mm
  when `dimensions` is 3), `offsets` where each shape begins.
- `write_annotations(spec, source_paths, points, offsets, output_path=None) -> WrittenObject` - writes what
  `read_annotations` gives, or a new description and its shapes. `source_paths` is the one image that they are
  on, the base level of the slide.

All raise `DcmnormError`: the readers for any other object, the writers for a description, pixels or points
that make none.

### Spatial Registration

- `write_spatial_registration(spec, output_path=None) -> WrittenSpatialRegistration` - builds a
  DICOM Spatial Registration instance (PS3.3 A.39) from `spec`, a JSON string or a dict of the
  Node binding's `writeSpatialRegistration` spec (`matrix` moving -> fixed, row-major; `fixed` /
  `moving` with `frameOfReferenceUid`, `studyInstanceUid`, `seriesInstanceUid`, `instances`;
  optional `copyPatientStudyFrom`, `patient`, `study`, UIDs and descriptive attributes - see the
  function's docstring). The REG goes in the fixed study. Writes `output_path`, or returns the
  Part 10 bytes as `data`. The result also has `json` (`read_spatial_registration`'s form),
  `dataset` (standard DICOM JSON, hex keys), `sop_instance_uid` and `series_instance_uid`. A spec
  that would not make a conformant object raises `DcmnormError`.
- `read_spatial_registration(path) -> str` - a Spatial Registration object's JSON form: its Frame
  of Reference, one entry per Registration Sequence item with the composed matrix, type and
  referenced images, and `warnings`.

### DIMSE (network)

Every `*_scu` function accepts `calling_ae_title` (default `"DCMNORM"`), `called_ae_title`, and
`on_log` (a plain callable taking one `str` argument, invoked synchronously for each notable DIMSE
event - association open/close, each request/response, release/abort). `destination` is always
`"host:port"`.

- `echo_scu(destination, calling_ae_title=None, called_ae_title=None, timeout_ms=None, on_log=None) -> int`
  - performs a C-ECHO, blocking until it completes. Returns the response Status code (0 =
  success); raises `DcmnormError` only if the association itself couldn't be established.
- `start_echo_scu(...) -> EchoScuHandle` - same arguments, returns immediately with a handle
  instead of blocking. `EchoScuHandle.result()` blocks for the eventual status;
  `.release()`/`.abort()` request the DICOM UL teardown verb and block until the association has
  genuinely closed (real acknowledgement, not fire-and-forget) - both idempotent.
- `store_scu(destination, files: list[str], calling_ae_title=None, called_ae_title=None, max_pdu_length=None, never_transcode: bool=None, timeout_ms=None, on_log=None) -> list[StoreScuResult]`
  - sends each of `files` via C-STORE, blocking until every file has been sent. Returns one
  `StoreScuResult` (`{sop_instance_uid, status, error}`) per file that could be read and sent - a
  non-zero status is just data in the result (the peer rejected that instance), not a raised
  error. `error` says why a file was not sent at all (status 0x0110), and is `None` otherwise: a
  video is never compressed again with loss, so one that the receiver takes in no suitable form
  fails, and the other files still go out. A file whose beginning does not read as DICOM is left
  out and gets no result, so fewer results than files means there were some. A file that turns out
  to be unreadable only later (cut off, say) raises `DcmnormError`, and the files after it are not
  sent; only a video then gets a result with an `error`, and the others still go out.
  `never_transcode=True` means that a file is only sent in
  its own transfer syntax: one that the receiver doesn't accept in it gets a result with an `error`,
  and the others still go out. If the receiver accepts none of them, the call fails. The option is
  no promise of the same bytes: a deflated file, and one that is no proper Part 10 file (no header,
  or one that names the wrong encoding), is read and written again in the same transfer syntax.
- `start_store_scu(...) -> StoreScuHandle` - same shape as `start_echo_scu`, for `store_scu`.
- `find_scu(destination, query: dict[str,str], calling_ae_title=None, called_ae_title=None, max_pdu_length=None, timeout_ms=None, on_log=None, information_model=None, identifier_json=None, negotiation=None) -> list[str]`
  - performs a C-FIND (Study Root Query/Retrieve), blocking until it completes. `query` values: an
  empty string is a universal-match "return key" (mirrors findscu's bare `-k TAG`), non-empty
  constrains the match (mirrors `-k TAG=value`): one value, a wildcard (`SMI*`), a list (`CT\\PT`) or a
  date or time range (`20261201-20261203`, `20261201-`); `QueryRetrieveLevel` defaults to `"STUDY"` if not
  given. Returns one flat/hex-keyed DICOM JSON string per match (`json.loads()` it, same shape as
  `read_json(format="flat", key_style="hex")`). `timeout_ms` bounds the whole exchange,
  association release included.
  - `information_model="worklist"` (or `"patient"`, or `"study"`) with `identifier_json`, the
  whole Identifier as standard DICOM JSON (hex keys, sequences included), sends a dataset C-FIND
  instead: `query` is ignored and each match comes back as standard DICOM JSON, sequences
  included. Anything but `"study"` needs `identifier_json`.
  - `negotiation`: options to propose to the peer (PS3.4 C.5.1.1), any of `"relational"`,
  `"combined_date_time"`, `"fuzzy_names"`, `"timezone"`, `"enhanced_multi_frame"`, `"empty_value"`
  and `"multiple_value"`. `on_log` says which ones it refused, and when the peer did not support
  every key (status `0xFF01`), so that the matches may be more than was asked for.
- `start_find_scu(...) -> FindScuHandle` - same shape as `start_echo_scu`, for `find_scu`.
- `find_matches(identifier_json, candidates: list[str], case_insensitive_person_names=None, case_insensitive_text=None, combined_date_time=None, empty_value=None, multiple_value=None, match_missing_values=None) -> list[str]`
  - C-FIND matching for an SCP that keeps its own records (PS3.4 C.2.2.2): returns each candidate
  that matches the Identifier, pruned to the keys it asked for, as standard DICOM JSON. Handles
  single values, UID lists, `*`/`?` wildcards, date/time ranges and sequence matching. PN keys
  match case-insensitively by default; other text keys only with `case_insensitive_text=True`.
  Raises `DcmnormError` on an invalid key (the message names it) - answer that `0xA900`.
  A worklist's date and time ranges are one range of date-times; those of a study only with
  `combined_date_time=True`. `empty_value` and `multiple_value` are for where those were negotiated;
  with `match_missing_values=True` a candidate without a value for a key matches it.
- `find_keys(identifier_json, negotiated=None)` - the keys of an Identifier, by type of matching, as
  `on_find_page` gets them.
- `move_scu(destination, move_destination_ae, study_instance_uid, calling_ae_title=None, called_ae_title=None, max_pdu_length=None, timeout_ms=None, watch_path=None, stale_data_timeout_ms=None, on_log=None, query_retrieve_level=None, series_instance_uid=None, sop_instance_uids=None) -> MoveScuHandle`
  - asks `destination` to push `study_instance_uid` to `move_destination_ae` (an AE title
  `destination` already knows how to reach, not a socket address). Unlike the other three, this
  **always** returns a handle immediately (the retrieve runs on its own background thread) rather
  than optionally blocking - call `.result()` to wait for the terminal `MoveScuResult`
  (`{status, completed, failed, warning, remaining, cancelled, cancelled_via}`, regardless of
  success/warning/failure), or `.release()`/`.abort()` to close it early once some other signal
  (e.g. the study already being confirmed fully received via a separate channel) makes further
  waiting pointless. `watch_path` + `stale_data_timeout_ms` watch a directory (typically this
  retrieve's own cache destination) for write activity and abort if it goes stale, independent of
  the overall `timeout_ms` ceiling. `query_retrieve_level="SERIES"`/`"IMAGE"` with
  `series_instance_uid` (+ `sop_instance_uids` for IMAGE) retrieves one series or a list of its
  instances instead of the whole study.
- `normalized_scu(destination, request: dict | str, calling_ae_title=None, called_ae_title=None, max_pdu_length=None, timeout_ms=None, on_log=None, transfer_syntaxes=None) -> dict`
  - one DIMSE-N request on an association of its own: N-CREATE or N-SET, e.g. a Modality Performed
  Procedure Step created `IN PROGRESS` and later set `COMPLETED` (PS3.4 F.7), or N-ACTION or
  N-EVENT-REPORT, e.g. a storage commitment request or result (PS3.4 J.3). `request` is
  `{"command": "N-CREATE" | "N-SET" | "N-ACTION" | "N-EVENT-REPORT", "sop_class_uid":
  "1.2.840.10008.3.1.2.3.3", "sop_instance_uid"?: ..., "action_type_id"?: 1, "event_type_id"?: 1,
  "dataset"?: {...}}` (`dataset` standard DICOM JSON; absent or `None` sends no data set; an
  N-CREATE without `sop_instance_uid` lets the SCP assign one, the others need it; an N-ACTION
  needs `action_type_id`, an N-EVENT-REPORT `event_type_id`). An N-EVENT-REPORT proposes the SCP
  role for this side and raises if the peer refuses it. Returns `{"status", "sop_instance_uid", "dataset", "error_comment"}` - every status
  the SCP answers is a result, so check `status`; `dataset` is `{}` when the response had none.
  Raises `DcmnormError` for a bad request, a failed exchange (no association, the SOP class not
  accepted, a timeout) or a response about another SOP class or instance (or a successful N-CREATE
  that doesn't name the instance it created); a late or failed release after the response is only
  logged. `supports_normalized_services()` is `True` in a build that has it, and
  `supports_storage_commitment()` in one that has N-ACTION and N-EVENT-REPORT.

Every `*ScuHandle`'s background call runs on its own OS thread (not a shared pool) so a
long-running `move` can't starve an unrelated concurrent `abort()`/`release()`; `.result()` /
`.release()` / `.abort()` release the GIL while they block, so other Python threads keep running.

### DICOM SCP (server)

- `start_dicom_server(port, cache_path, ae_title, on_find, on_move, on_association_complete, max_pdu_length=None, idle_timeout_ms=None, on_log=None, on_find_dataset=None, dataset_find_sop_classes=None, on_normalized_request=None, normalized_sop_classes=None, with_association=False, on_find_page=None, find_negotiation=None, on_store_refused=None, required_store_attributes=None) -> DicomServerHandle`
  - starts a DICOM SCP (association acceptor) on `port` (`0` picks an ephemeral port - see the
  returned handle's `local_port`), answering C-ECHO, C-STORE, C-FIND, and C-MOVE. C-ECHO and
  C-STORE are handled entirely natively (C-STORE writes each received instance under `cache_path`
  as `S_<StudyInstanceUID>/<Modality>_<SOPInstanceUID>.dcm`, characters that aren't file-name safe
  replaced by `_` and a changed UID suffixed with a short hash); C-FIND, C-MOVE, and "association
  complete" (fired once per association that stored at least one instance) are delegated to plain
  Python callables, called synchronously from whichever connection thread is handling that
  association - **must be thread-safe** if `on_find`/`on_move` share mutable state, since
  multiple associations can be in flight at once:
  - `on_find(filter: dict[str, str]) -> list[dict[str, str]]` - `filter` has every key of the
    request's Identifier that has a value, by DICOM keyword, as it was sent (`"SMI*"`,
    `"20261201-"`, `"CT\\PT"`). A key that you leave out gives the requestor too many studies;
    `on_find_page` can report that. Must return matched studies, each a dict of values by
    keyword: StudyInstanceUID, PatientName, AccessionNumber and so on, and any other attribute
    that the request asks for.
  - `on_move(study_instance_uid: str, move_destination_ae: str) -> bool` - whether the move was
    successfully queued (mirrors a "fire and forget" C-MOVE that delegates the actual transfer
    elsewhere and only reports whether it was accepted for processing).
  - `on_association_complete(stored_instances_by_study: dict[str, list[str]])` - maps each
    StudyInstanceUID to the on-disk paths of every instance C-STORE'd for it during that
    association. Return value is ignored.
  - With `with_association=True`, `on_find`, `on_move` and `on_association_complete` each also get
    a last argument, `association`: a dict with `calling_ae_title`, `called_ae_title` and `peer`
    (the requestor's `"ip:port"`) for the association the request came on, so an application can
    log which association a request came from (`on_find(filter, association)`, and so on). Off by
    default, so callables written for the shorter signatures keep working unchanged.
    `called_ae_title` is the title that the requestor called, here and in the requests below. The
    server accepts any title, so it can differ from the server's own; it is the server's own if the
    requestor left it blank.
  - `on_find_dataset(request: dict) -> dict` (optional) - answers C-FIND for the SOP classes in
    `dataset_find_sop_classes` (default: Modality Worklist only) with whole datasets, sequences
    included. `request` has `sop_class_uid`, `calling_ae_title`, `called_ae_title`, `peer` and
    `identifier` (standard DICOM JSON). Return `{"status": 0, "matches": [...]}` (each match a
    standard DICOM JSON dict, already matched and pruned - `find_matches` does both) or
    `{"status": 0xC000, "error_comment": "..."}`. An exception or any other shape answers 0xC000.
    Other C-FINDs still go to `on_find`.

    ```python
    def on_find_dataset(request):
        items = load_worklist_items_for(request["calling_ae_title"])  # standard DICOM JSON strings
        matches = dcmnorm.find_matches(json.dumps(request["identifier"]), items)
        return {"status": 0, "matches": [json.loads(m) for m in matches]}
    ```

  - `on_find_page(request: dict) -> dict` (optional) - answers study-level C-FINDs instead of
    `on_find`, a page at a time, each sent as soon as it is there, so a search with a great many
    matches doesn't keep the requestor waiting for the last one. `request` has `filter` (as
    `on_find` gets it), `level` (the Query/Retrieve Level), `cursor` (`None` for the first page),
    `sop_class_uid`, `calling_ae_title`, `called_ae_title` and `peer`. Return `{"matches": [...],
    "next": ...}`: `matches` as `on_find`'s, `next` any string to be called again with as `cursor`,
    or `None` on the last page. It isn't called again once the requestor has cancelled or gone.
    An exception or any other shape answers 0xC000. `supports_find_pages()` is `True` in a build
    that has it.

    ```python
    def on_find_page(request):
        studies, last, more = search_studies(request["filter"], after=request["cursor"], limit=500)
        return {"matches": studies, "next": last if more else None}
    ```

    `on_find` and `on_find_page` may always give studies: a Patient Root search at `PATIENT` level
    is answered with one response per patient (PS3.4 C.4.1.3.1), known by Patient ID, within
    `IssuerOfPatientID` if the matches have one. To decide that yourself, add `"as_given": True` to
    the page and its matches are sent as they are; give each a `QueryRetrieveLevel` of `"PATIENT"`
    then.

    `request` also has `keys`, the search's keys taken apart by type of matching (PS3.4 C.2.2.2).
    Each is a dict with `keyword`, `tag`, `vr`, `value` and `match`: `"universal"` (no value: only
    asks for the attribute back), `"single"`, `"wildcard"`, `"range"` (of dates or times: `from` and
    `to`, inclusive, an open end has none), `"list"` (`values`, any of them), `"sequence"` (`keys`)
    or `"invalid"` (`problem`). Name the ones you don't match on in the page's `unsupported_keys`:
    its matches then go out with status `0xFF01`, which tells the requestor that they may be more
    than it asked for. `{"status": 0xA900, "error_comment": "..."}` instead of a page refuses the
    search.

    ```python
    def on_find_page(request):
        wanted = [key for key in request["keys"] if key["match"] != "universal"]
        known = [key for key in wanted if key["keyword"] in COLUMNS]
        return {
            "matches": search_studies(known),
            "unsupported_keys": [key["keyword"] for key in wanted if key not in known],
        }
    ```

    `find_negotiation` lists the options (as `find_scu`'s `negotiation`) that your handler can do;
    `request["negotiated"]` says which ones were agreed on. Unless `combined_date_time` was, match a
    StudyDate and a StudyTime range separately. `supports_find_keys()` is `True` in a build that has
    all this.

  - `on_normalized_request(request: dict) -> dict` (optional) - answers N-CREATE, N-SET, N-ACTION
    and N-EVENT-REPORT for the SOP classes in `normalized_sop_classes` (default: Modality Performed
    Procedure Step, `1.2.840.10008.3.1.2.3.3`; Storage Commitment Push Model,
    `1.2.840.10008.1.20.1`, has to be listed), which are then accepted at association negotiation
    (the MPPS and storage commitment SOP classes are refused there unless listed). `request` has
    `command`, `action_type_id` (an N-ACTION) or `event_type_id` (an N-EVENT-REPORT),
    `sop_class_uid`, `sop_instance_uid` (for an N-CREATE without one, a generated
    `2.25.<decimal>` UID that the response returns), `calling_ae_title`, `called_ae_title`, `peer`
    and `dataset` (standard DICOM JSON, `{}` if none). Return `{"status": 0, "dataset"?: {...},
    "error_comment"?: ..., "sop_instance_uid"?: ...}` (`sop_instance_uid` only replaces a generated
    UID; `dataset` goes back in the response). An exception or any other shape answers 0x0110. The
    SCP keeps no state: an N-SET may come on another association than its N-CREATE, so the callback
    keeps the steps, and decides who may change one: knowing a step's UID is no authority. Remember
    who created it (`calling_ae_title`, `peer`) and check it at each N-SET; the calling AE title is
    only what the sender says, so where that matters, restrict who can reach the SCP. An
    N-CREATE/N-SET for an unlisted SOP class, or on a presentation context not accepted for its SOP
    class, is answered 0x0122, one with a data set over 4 MiB 0x0213, and N-GET, N-DELETE, an
    N-ACTION/N-EVENT-REPORT for an unlisted SOP class and an operation the SOP class doesn't have
    0x0211; a data set the callback won't get is dropped as it arrives. For how storage commitment
    works with this, see the [Node README](../node/README.md#storage-commitment-n-action--n-event-report).

  - `on_store_refused(refusal: dict)` (optional) - told of every C-STORE that was answered with a
    failure: `status`, `error`, `missing_attributes`, `sop_class_uid`, `sop_instance_uid`,
    `study_instance_uid` and `series_instance_uid` (`None` if not known), `calling_ae_title`,
    `called_ae_title` and `peer`. `error` never has a value of the data set. It is called after the
    answer has gone out, so it can't delay or change it, and an exception is ignored. The
    association's next message waits for it. It always comes before the `on_log` line for the end of
    the association and before `on_association_complete`.

    `required_store_attributes` is a list of the DICOM keywords that a data set must have. One that
    lacks any is not stored but answered 0xC000, and the Error Comment (`missing attribute:
    StudyInstanceUID`) and Offending Element name what is missing. Default: StudyInstanceUID,
    SeriesInstanceUID and SOPInstanceUID, but only SOPInstanceUID for objects that belong to no
    patient (Non-Patient Object Storage, PS3.4 GG.3: hanging protocols, color palettes, implant
    templates and so on), which have no study by design. A list goes for every SOP class, `[]`
    stores whatever comes. `supports_store_refusals()` is `True` in a build that has this.

  Unlike the Node bindings (whose JS callbacks are inherently async and need a
  `ThreadsafeFunction`/Promise/oneshot-channel bridge - see that crate's own comment on
  `NapiScpHandlers`), dcmnorm's underlying `ScpHandlers` trait is itself synchronous, so a Python
  callable's return value is used directly - no bridging needed.

  Accepts every proposed presentation context regardless of abstract syntax - this is a
  permissive "accept anything a real sender proposes" SCP, not a curated allow-list.
- `DicomServerHandle.local_port` (property) - the actual bound port (useful when `port=0`).
- `DicomServerHandle.close()` - stops accepting new associations and waits for the listener to
  shut down. Associations already in progress finish independently (or hit their own idle
  timeout) - this does not interrupt them. Safe to call more than once.

## Packaging

Published to PyPI as `dcmnorm` by the [`Build and release`](../../.github/workflows/release.yml)
workflow on every `v*.*.*` release tag, with the release version (PEP 440 form: `v0.12.0-rc.1` is
`0.12.0rc1`). Each platform gets two wheels of the same name and version:

| Wheel | Contents | Picked by |
| --- | --- | --- |
| `dcmnorm-<v>-cp39-abi3-<plat>.whl` (this directory, maturin) | `dcmnorm/` (the extension module), `dcmnorm-<v>.data/scripts/{dcmnorm,dcmtalk}` | CPython 3.9+ (non-free-threaded) |
| `dcmnorm-<v>-py3-none-<plat>.whl` (`packaging/package.py`) | `dcmnorm-<v>.data/scripts/{dcmnorm,dcmtalk}` only | everything else: CPython 3.8, free-threaded 3.13t/3.14t, other implementations |

`<plat>` is `manylinux_2_28_x86_64`, `manylinux_2_28_aarch64`, `macosx_11_0_arm64`,
`macosx_10_15_x86_64` or `win_amd64`. Installers prefer the abi3 wheel wherever it fits, so
`pip install dcmnorm`, `uv tool install dcmnorm` and `pipx install dcmnorm` put both CLIs on `PATH`
on every Python, and `import dcmnorm` works on CPython 3.9+. The CLI binaries in both wheels are
the same files, byte for byte: the release builds them once (the CLI matrix, `packaging/build-linux.sh`
on Linux), and `packaging/stage_cli.py` copies them out of the CLI-only wheel into `data/scripts/`
(`[tool.maturin] data = "data"`) before maturin builds this one; `packaging/smoke_test.py
--same-cli-as` checks it. `data/`, `dist/` and the copied `LICENSE` are build outputs
(`.gitignore`); no wheel is committed. No sdist is published: building from source needs Rust.

Built with `abi3-py39` (PyO3's stable ABI): one extension per platform works unmodified on every
CPython >= 3.9.

How each wheel is built (the codecs are the same everywhere):

- **Linux**: `build-in-docker.sh` (`packaging/build-binding-linux.sh python`) builds in
  `quay.io/pypa/manylinux_2_28_<arch>` on a runner of the same architecture with
  `maturin build --compatibility manylinux_2_28`, and fails if the module needs a glibc newer than
  2.28 or links anything outside the manylinux policy.
- **macOS** (`macos-15` / `macos-15-intel`, deployment targets 11.0 / 10.15) and **Windows**
  (`windows-latest`, MSVC): `maturin build --release --locked`.

Every wheel then goes through `packaging/smoke_test.py` in a fresh venv: both CLIs on `PATH` and
working, `import dcmnorm`, a parse, an in-process MPEG-2 round trip and the decoding of H.264 and HEVC.
The local equivalent, for Linux x86_64:

```sh
packaging/build-linux.sh
python3 packaging/package.py --platform linux-x86_64 --bin-dir target/manylinux_2_28-x86_64/release --out-dir dist
python3 packaging/stage_cli.py dist/dcmnorm-*-py3-none-manylinux_2_28_x86_64.whl
bindings/python/build-in-docker.sh
python3 packaging/smoke_test.py bindings/python/dist/*.whl --same-cli-as dist/dcmnorm-*-py3-none-manylinux_2_28_x86_64.whl
```

`maturin develop` (a host build installed into the active venv, without the CLIs) is for local
iteration only. `python test/smoke.py` checks the glibc floor of whatever wheel is in `dist/`.

Publishing setup (trusted publisher, the `PYPI_PUBLISH` variable):
[`packaging/README.md`](../../packaging/README.md).
