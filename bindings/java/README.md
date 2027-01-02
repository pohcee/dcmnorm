# dcmnorm (Java binding)

Native Java bindings for dcmnorm, built with the [jni](https://docs.rs/jni) crate. Calls
straight into the `dcmnorm` lib crate in-process (no CLI subprocess, no stdio/JSON round trip).
This is the Java counterpart of `bindings/node` (napi-rs) and `bindings/python` (PyO3) - same
underlying crate, same feature set, adapted to Java/JNI conventions.

## Install

Two artifacts on Maven Central: `com.pohcee:dcmnorm`, the Java API (no native code), and
`com.pohcee:dcmnorm-natives`, the native library, one jar per platform classifier. Depend on
the API plus the one natives jar for the platform you run on:

| Classifier | Platform |
| --- | --- |
| `linux-x86_64` | Linux x86_64, glibc 2.28+ |
| `linux-aarch_64` | Linux aarch64, glibc 2.28+ |
| `osx-aarch_64` | macOS arm64, 11+ |
| `osx-x86_64` | macOS x86_64, 10.15+ |
| `windows-x86_64` | Windows x64 |

Maven:

```xml
<dependency>
  <groupId>com.pohcee</groupId>
  <artifactId>dcmnorm</artifactId>
  <version>${dcmnorm.version}</version>
</dependency>
<dependency>
  <groupId>com.pohcee</groupId>
  <artifactId>dcmnorm-natives</artifactId>
  <version>${dcmnorm.version}</version>
  <classifier>linux-x86_64</classifier>
  <scope>runtime</scope>
</dependency>
```

Gradle (Kotlin DSL):

```kotlin
dependencies {
    implementation("com.pohcee:dcmnorm:$dcmnormVersion")
    runtimeOnly("com.pohcee:dcmnorm-natives:$dcmnormVersion:linux-x86_64")
}
```

The classifiers follow the [os-maven-plugin](https://github.com/trustin/os-maven-plugin)
convention, so a Maven build can pick the one for the machine it builds on:

```xml
<build>
  <extensions>
    <extension>
      <groupId>kr.motd.maven</groupId>
      <artifactId>os-maven-plugin</artifactId>
      <version>1.7.1</version>
    </extension>
  </extensions>
</build>
<!-- ... -->
<dependency>
  <groupId>com.pohcee</groupId>
  <artifactId>dcmnorm-natives</artifactId>
  <version>${dcmnorm.version}</version>
  <classifier>${os.detected.classifier}</classifier>
  <scope>runtime</scope>
</dependency>
```

(Gradle: the `com.google.osdetector` plugin gives the same value as `osdetector.classifier`.)
For an application that ships to several platforms, add one `dcmnorm-natives` dependency per
classifier: each jar holds only its own platform's library, under a different path, and
`NativeLoader` picks the one for the running JVM. The version is the dcmnorm release version
(`0.11.2` for `v0.11.2`). Java 11+.

**Renamed in 0.14.0.** Versions 0.12.0 to 0.13.x were published as `com.pohcee:dcmnorm-java` and
`com.pohcee:dcmnorm-java-natives`; they stay on Maven Central. From 0.14.0 on, the artifacts are
`com.pohcee:dcmnorm` and `com.pohcee:dcmnorm-natives` (same group, classifiers and Java package
`com.pohcee.dcmnorm`), and every release also publishes a relocation POM under each old name, so
Maven resolves `com.pohcee:dcmnorm-java:<v>` to `com.pohcee:dcmnorm:<v>` (and
`dcmnorm-java-natives:<v>:<classifier>` to `dcmnorm-natives:<v>:<classifier>`) with a warning.
Switch to the new coordinates anyway: a build tool that does not follow Maven relocations would
resolve the old name to a POM with no jar.

## Build

```sh
./build.sh              # debug build -> target/debug/libdcmnorm_java.so + target/dcmnorm-<v>.jar
./build.sh --release     # release build, slower to compile but faster to run
./build.sh test           # also builds exec/dcmtalk and runs the smoke test against it
./build.sh --release test # release build + smoke test
./build-in-docker.sh      # Linux release library in manylinux_2_28 - see Packaging below
```

Unlike `bindings/node` (napi-rs's own build tool) and `bindings/python` (maturin), there is no
single Java-ecosystem tool that drives Cargo for you, so `build.sh`/`build-in-docker.sh` just run
Cargo (for `src/lib.rs`, the native library) and Maven (for `src/main/java`, the Java API)
side by side - see the comment at the top of `pom.xml`.

## Typed datasets (start here)

[GUIDE.md](GUIDE.md) walks through ingest metadata, DICOMweb JSON, rendering into a
`BufferedImage`, transcoding, mutation/rewrite and DIMSE retrieve, each next to its dcm4che
idiom. In short:

```java
DicomDataset ds = Dcmnorm.read(input, ReadOptions.untilPixelData());   // Path, byte[] or InputStream
String studyUid = ds.getString(Tag.StudyInstanceUID);
int frames = ds.getInt(Tag.NumberOfFrames, 1);
List<DicomDataset> items = ds.getSequence(Tag.ReferencedSeriesSequence);

String json = Dcmnorm.toDicomJson(input, new JsonOptions().bulkDataUriBuilder(ref -> url + ref.getOffset()));
BufferedImage image = Dcmnorm.renderImage(input, 0, new RenderParams().window(40, 400));
Dcmnorm.write(ds.toBuilder().set(Tag.PatientName, VR.PN, "Doe^Jane").build(), out,
    WriteOptions.transferSyntax(TransferSyntax.ExplicitVRLittleEndian));
```

`Tag`, `VR`, `TransferSyntax` and `SOPClassUID` are generated from the native library's own
dictionary (`crates/dcmnorm-codegen`). Failures are typed `DcmnormException` subclasses
(`InvalidDicomException`, `UnsupportedTransferSyntaxException`, `DecodeException`,
`EncodeException`, `RenderException`, `DimseException`). The path/JSON-string calls below remain.

## API

Every method on `Dcmnorm` blocks the calling thread until it completes - there is no JS event
loop or Python GIL to avoid blocking here, so (unlike the Node bindings' `Promise`-returning
calls) there is no separate async API; run a call on your own background thread/
`ExecutorService` if you want one. Every method that can fail declares `throws
DcmnormException`; a panic inside the native library (e.g. a severely malformed DICOM file
hitting an edge case the parser does not expect) is also surfaced as `DcmnormException` rather
than crashing the JVM - every entry point runs the actual dcmnorm call through Rust's
`catch_unwind` first, mirroring `guarded()` in the Node/Python bindings. At most 64 sequences can
be inside each other; more are a `DcmnormException` too.

- `Dcmnorm.readTags(filePath, List<String> tags) -> String` - JSON (flat, hex-keyed, bulk data as
  a URI reference) containing only the requested tags. Stops parsing right after the highest
  requested tag, same fast path as `dcmnorm --filter`. Filtering for a bulk-data-eligible tag
  (e.g. `PixelData`) falls back to inlining it rather than a URI reference, unlike `readJson`
  below - see the comment on `nativeReadTags` in `src/lib.rs`.
- `Dcmnorm.readJson(filePath[, ReadJsonOptions]) -> String` - full-file JSON dump.
  `ReadJsonOptions.bulkData` defaults to `"uri"`, matching the CLI's own default
  (`--bulk-data uri`) - not the Rust library's own default, which is `"inline"`. Getting this
  wrong makes a huge difference: `"inline"` base64-embeds elements like `PixelData` directly,
  ~1000x larger output for a typical image, instead of a small `"?offset=..&length=.."`
  reference. `ReadJsonOptions.omitKeywordVm(true)` drops the non-standard `Keyword` and `VM`
  members from `format("standard")` output, leaving only what PS3.18 Annex F defines.
- `Dcmnorm.writeJson(json, outputPath[, WriteJsonOptions])` - writes a DICOM file from JSON.
  `WriteJsonOptions.bulkDataSourcePath` resolves `BulkDataURI` references against that file's
  bytes.
- `Dcmnorm.editTags(filePath[, EditTagsOptions])` - set/remove attributes; writes back in place
  unless `EditTagsOptions.outputPath` is given. A value is read by
  the VR of its attribute (`"512"` for `Rows`, several separated by backslashes); one that does not
  fit, or a nested path (`"Seq[0].Attribute"`) to an item that does not exist, is an error and nothing is
  written. A path without an index (`"Seq.Attribute"`) sets every item; when there is none, nothing is
  set for it and nothing reports that (the CLI warns).
  `remove` takes the same paths. An empty value empties the attribute, a sequence too.
- `Dcmnorm.transcode(filePath, outputPath, transferSyntaxUid)`.
  JPEG 2000 frames that lack image data are converted, and the new file says so in `LossyImageCompression` and
  `DerivationDescription` (see `--check-dicom-logic` in `docs/cli.md`); `Dcmnorm.frameWarnings(path)` of the source
  tells beforehand which they are.
  Converting a video corrects NumberOfFrames to the frames that are there, without a warning;
  ask `videoFrameCountNote` about the file first if you need to know about missing frames.
- `Dcmnorm.frameWarnings(Path | byte[] | InputStream) -> List<FrameWarning>` - the frames whose stored bytes have something
  wrong with them: `getFrameIndex()` and `getWarning()`, as that of `FrameDecoder`. A JPEG 2000 frame that isn't
  listed has everything. Of JPEG and JPEG-LS frames only the bit depth is checked, and others aren't. A frame is
  decoded only if its codestream is deeper than BitsStored. `RenderedFrame` and `RenderedPixels` have the
  `getWarning()` of their frame.
- `Dcmnorm.videoFrameCountNote(filePath) -> String` - what to know before relying on the frames of
  a video: that NumberOfFrames is not the number the video stream holds (the one that counts when
  converting or rendering), that per-frame attributes are for another number, that only one view of
  a stereo video is read or each frame holds both, or that the video is incomplete. `null` if there
  is nothing to say, the file is no video, or its stream can't be read; an unreadable file throws
  `DcmnormException`. The frames are counted without
  decoding them.
- `Dcmnorm.videoConversionNote(filePath, transferSyntaxUid) -> String` - what converting to that transfer syntax changes
  for good: H.264 (`.102`, `.104`) makes colour of grey video, with the file's window fixed in or, if
  it shows next to nothing, ignored, and an odd Rows or Columns grows by one. Also says if the SOP
  Class allows grey only, so that strict readers may refuse the result. `null` if there is nothing
  of the kind to say; an unreadable file throws `DcmnormException`.
- `Dcmnorm.checkDicom(filePath) -> boolean`.
- `Dcmnorm.writeDicomdir(List<DicomdirEntry> entries, outputPath[, WriteDicomdirOptions]) -> WriteDicomdirResult`
  - writes a DICOMDIR (Media Storage Directory, Explicit VR Little Endian) for a File-set, the
  in-process form of `dcmnorm dicomdir ROOT` (same as the Node binding's `writeDicomdir`). Each
  entry is `DicomdirEntry.fromFile(List<String> fileId, path)` (the header is read from the file;
  pixel data isn't loaded) or `DicomdirEntry.fromJson(fileId, json)` (the DICOM JSON `readJson`
  returns; BulkDataURI elements are ignored, so the default `"uri"` output is fine), with fluent
  `.format("flat"|"standard")` (for `fromJson`, default `"flat"`) and `.transferSyntaxUid(uid)`.
  The File ID is 1-8 components of 1-8 characters from `A-Z 0-9 _` (PS3.10 8.2). For `fromJson`
  the referenced file's transfer syntax is `transferSyntaxUid`, else the JSON's
  TransferSyntaxUID, else Explicit VR Little Endian. `WriteDicomdirOptions` has `fileSetId` and
  `sopInstanceUid` (the DICOMDIR's own, generated when not given). `WriteDicomdirResult` has
  `getRecords()` (total), `getRecordTypes()` (`DicomdirRecordCount`: `getRecordType()`,
  `getCount()`, in first-seen order; `getRecordCounts()` gives them as an ordered map),
  `getSynthesized()` (`DicomdirSynthesized`: `getRecordType()`, `getEntity()`, `getAttribute()`,
  `getValue()`, `getSource()`) and `getWarnings()`.
  Records are PATIENT > STUDY > SERIES > one per entry, typed by SOP Class (IMAGE, SR DOCUMENT,
  KEY OBJECT DOC, PRESENTATION, ENCAP DOC, ...; PS3.3 F.5), written depth-first.
  `synthesized` lists the Type 1 keys the instances lacked and the values written (IHE PDI Table
  4.47.4-1: Patient ID, Study ID, Study Date/Time, Modality, Series Number, Instance Number), with
  `source` naming the attribute a value was copied from, if any. Raises `DcmnormException` for a bad File ID
  or File-set ID (at most 16 of `A-Z 0-9 _`), a Patient ID shared by two patients, a study under
  two patients, a series in two studies, and duplicate files or SOP Instance UIDs.

  ```java
  WriteDicomdirResult result = Dcmnorm.writeDicomdir(
      List.of(
          DicomdirEntry.fromFile(List.of("DICOM", "ST000001", "SE000001", "IM000001"), "/media/disc/DICOM/ST000001/SE000001/IM000001"),
          DicomdirEntry.fromJson(List.of("DICOM", "ST000001", "SE000001", "IM000002"), Dcmnorm.readJson(otherPath))),
      "/media/disc/DICOMDIR",
      new WriteDicomdirOptions().fileSetId("DISC_0001"));
  result.getRecordCounts(); // {PATIENT=1, STUDY=1, SERIES=1, IMAGE=2}
  ```

All return values that carry structured data are plain JSON strings (`readTags`/`readJson`/
`findScu`) - parse them with whatever JSON library your application already uses. Every other
structured result (`RenderedFrame`, `TextureExportResult`, `StoreScuResult`, `MoveScuResult`,
`WriteDicomdirResult`, `DicomVolumeHandle`'s getters, ...) is a real typed Java object/getter - see "Why JSON for
options, not results" below for why only the options side of this binding leans on JSON text.

### Rendering

- `Dcmnorm.renderFrame(filePath[, RenderFrameOptions]) -> RenderedFrame` - renders a single frame
  to JPEG or PNG. If the instance has one or more DICOM overlay planes (group `60xx`), the first
  available overlay composites onto the image by default; `overlayIndex` selects a different one
  (0-based, by `OverlaySummary.index`, matching the CLI's `--overlay-index`), `showOverlays(false)`
  disables overlay rendering, and `overlayColor` (`"R,G,B"` or `"#RRGGBB"`, default green) sets
  the fill color. `RenderedFrame.getOverlays()` always lists every overlay present on the
  instance (even when none was rendered), so a caller can offer overlay selection without a
  separate metadata call; `getSelectedOverlayIndex()` says which one (if any) is actually in
  `getData()`.
- `Dcmnorm.renderMovie(filePath[, RenderMovieOptions]) -> RenderedMovie` - renders every frame of
  a multiframe instance to an H.264 MP4. Does not currently support the
  overlay options `renderFrame` does.
- **Region of interest**: `RenderFrameOptions`, `RenderMovieOptions`, `RenderParams` (for
  `renderImage`/`renderPixels`) and `ReformatParams` all take `region(x, y, width, height)` (or
  `region(Region)`): render only that rectangle, in source pixels, cropped after rendering and
  BEFORE output scaling - so `.region(100, 200, 200, 100).outputWidth(400)` scales just the ROI to
  400px. A region partly outside the image is clamped to it; an empty one, or one entirely
  outside, raises. Matches the CLI's `--region`.

### Whole slide images (WSI)

- `Dcmnorm.describeWsiLayout(List<String> filePaths) -> WsiLayout` - the slide's tile layout from
  any of its files (levels, LABEL, OVERVIEW; headers only): the JSON of the wasm and Node
  `describeWsiLayout` and the CLI's `--wsi-layout` ([docs/cli.md](../../docs/cli.md)), parsed.
  `raw()` is the whole tree; `levels()`, `extras()`, `skipped()` and `opticalPaths()` its lists
  (numbers are `Double`s). `raw()` has `channels` too for a slide with a file per channel.
- `Dcmnorm.describeWsi(List<String> filePaths) -> List<WsiLevel>` - describes the pyramid formed
  by VL Whole Slide Microscopy files (one per level, one series), reading only each file's
  header; base (largest) level first. `WsiLevel` has `getIndex()`, `getInputIndex()`,
  `getTotalColumns()`/`getTotalRows()` (the total pixel matrix), `getTileColumns()`/
  `getTileRows()`, `getNumberOfFrames()`, `getDimensionOrganization()` (`"TILED_FULL"` or
  `"TILED_SPARSE"`), `getFocalPlanes()`, `getOpticalPaths()`, `getSamplesPerPixel()`,
  `getPhotometricInterpretation()`, `getTransferSyntaxUid()`, `getImageType()`,
  `getSopInstanceUid()`, `getSeriesInstanceUid()`, `getPixelSpacingMm()` and `getDownsample()`.
- `Dcmnorm.renderWsi(List<String> filePaths[, RenderWsiOptions]) -> RenderedWsi` - stitches a
  region (default: the whole slide) of the total pixel matrix into one JPEG/PNG, decoding only
  the tiles that intersect it. Given several pyramid levels, the coarsest level that still covers
  the requested output size renders, and only that file is read in full. `RenderWsiOptions`:
  `format`, `jpegQuality`, `region` (in BASE level pixels, whichever level renders), `outputWidth`/
  `outputHeight`/`scaleMaxSize`, `backgroundColor` (fill for TILED_SPARSE positions with no tile,
  default white), `level` (force a level), `focalPlane`, `opticalPath`, `maxOutputPixels` (default
  100,000,000 - larger outputs raise) and, for monochrome slides, `windowCenter`/`windowWidth`.
  `RenderedWsi` adds `getLevel()`, `getRegion()` (clamped, base level pixels), `getLevelRegion()`
  and `getTilesDecoded()` to the usual `getMimeType()`/`getWidth()`/`getHeight()`/`getData()`.
  Mirrors `dcmnorm --wsi level*.dcm --region X,Y,W,H --scale-max-size N out.png`.
- `Dcmnorm.editWsi(List<String> filePaths, String outputDir, EditWsiOptions) -> List<EditedWsiFile>` -
  writes the DICOM files of one slide to `outputDir` under the same names, with the changes you ask
  for, as `dcmnorm wsi edit` does ([docs/cli.md](../../docs/cli.md#edit-a-slide-with-wsi-edit)).
  `EditWsiOptions`: `redact(x, y, width, height)` and `redactPercent(...)` (repeatable, in BASE level
  pixels, painted on every magnification level; only the tiles touched are encoded again),
  `redactColor`, `drop` (`LABEL`, `OVERVIEW`, `THUMBNAIL`), `set`, `remove`, `removePrivateTags`. Pass
  all the levels when you redact. Inputs are never changed.

### MPR (Multiplanar Reformation)

- `Dcmnorm.buildVolume(List<String> filePaths) -> DicomVolumeHandle` - reads and decodes every
  slice of a parallel stack (e.g. one CT/MR/PT series), spatially re-sorted by
  `ImagePositionPatient` regardless of input order. Raises for fewer than 2 files, mismatched
  Rows/Columns, or a non-parallel stack (one Enhanced multi-frame file is a whole volume; a
  gantry-tilted stack is desheared onto an orthogonal grid). This is the expensive step -
  build once per series and keep the returned handle resident (e.g. in a volume cache) so every
  subsequent `reformat()` call is cheap.
- `DicomVolumeHandle` - an opaque, read-only handle around the built volume. **Must be closed**
  (`close()`, ideally via try-with-resources) exactly once to free its native memory - see "Why
  `DicomVolumeHandle` needs `close()`" below.
  - getters: `getRows()`, `getCols()`, `getNumSlices()`, `getNativeBasis()` (`double[6]`,
    `[rowDir(3), colDir(3)]` - the volume's own acquisition-native orientation, a reasonable seed
    for an "axial" reformat), `getCenter()` (`double[3]`, `[x,y,z]` LPS mm, the volume's physical
    center), `getMinSpacingMm()` (its smallest voxel dimension, a reasonable default output
    spacing)
  - `reformat(ReformatParams) -> RenderedFrame` - resamples one plane through the volume and
    encodes it exactly like `renderFrame`'s output shape, so callers reuse their existing
    image-display code path. `ReformatParams`'s constructor takes `origin`/`rowDir`/`colDir`
    (each `double[3]`, mm/unit-vector components), `outputWidth`, `outputHeight`, `spacingMm`;
    its fluent setters cover the rest. `interpolation` defaults to `"trilinear"`; use `"nearest"`
    (faster) for a live-drag preview frame. `slabThicknessMm` (default 0, an infinitely-thin
    plane) turns on a thick-slab reformat centered on `origin`, combined per `slabProjection`
    (default `"mip"`). `region(x, y, width, height)` reformats only that sub-rectangle of the
    `outputWidth x outputHeight` grid (same spacing and orientation; only those pixels are
    sampled).
  - `exportTexture([TextureExportOptions]) -> TextureExportResult` - see
    [Texture export](#texture-export) below.
  - `renderVolume([VolumeRenderOptions]) -> RenderedFrame` - 3D volume rendering (CPU ray
    casting, all cores) of the whole volume, the same options as the CLI's `--vr` flags and every
    other binding, as `VolumeRenderOptions` fluent setters (all optional): `mode` (`"composite"`
    default, `"mip"`, `"minip"`, `"average"`), `view` (`"anterior"` default, `"posterior"`,
    `"left"`, `"right"`, `"superior"`, `"inferior"`), `rotationDeg(yaw, pitch, roll)`, `orbitDeg`,
    `center(x, y, z)`, `spacingMm`, `zoom`, `outputSize(w, h)`, `maxDim`, `stepMm`, `preset`
    (`"ct-bone"`, `"ct-soft-tissue"`, `"ct-lung"`, `"ct-angio"`, `"mr-default"`),
    `transferFunction("VALUE:R,G,B,A;...")` (VALUE in modality units or `"40%"` of the value range,
    A an opacity per mm), `shading`, `perspectiveFovDeg`, `cropVoxels(double[6])`,
    `cropMm(double[6])`, `windowCenter`/`windowWidth` (projections only), `background("#RRGGBB")`
    (composite only), `interpolation`, `format` (`"jpeg"`/`"png"`/`"raw"`), `jpegQuality`. See the
    [CLI docs](../../docs/cli.md#render-a-3d-volume-rendering---vr).
  - `renderVolumePixels(VolumeRenderOptions) -> RenderedVolumePixels` - the same rendering
    unencoded: `getWidth()`, `getHeight()`, `getSamplesPerPixel()` (1 gray, or 4 for composite's
    straight-alpha RGBA), `getPixels()`, and `toBufferedImage()`.

### Texture export

Packs a volume, a single frame, or several independent frames as a lossless, GPU-upload-ready
payload (16-bit samples, row-major, optionally gzip-compressed) instead of an 8-bit windowed
render - the client does its own window/level and oblique reslicing in a GPU shader instead of
round-tripping to the server per interaction. Mirrors the CLI's `--output-type texture`/`.gputex`
- see the [CLI docs](../../docs/cli.md#export-a-gpu-texture-gputex) and
`dcmnorm::dicom_io::texture_export`'s own module doc for the full format contract.

- `DicomVolumeHandle.exportTexture([TextureExportOptions]) -> TextureExportResult` - packs the
  volume's own NATIVE voxel lattice (not a resampled oblique plane - that's `reformat()`).
  `targetMaxDim` caps the longest of width/height/depth, proportionally downsampling (trilinear)
  if the native volume exceeds it; omitted means full native resolution. `compression` defaults
  to `"gzip"`. `windowCenter`/`windowWidth` are purely informational, carried through to the
  result for the client's initial render - the exported samples are never windowed.
- `Dcmnorm.exportFrameTexture(filePath[, TextureExportOptions]) -> TextureExportResult` - packs
  one decoded 2D frame as a depth-1 "1-slice volume" texture, so a large diagnostic 2D image
  (DX/CR/mammography) can reuse the same client GPU texture/shader pipeline as an MPR volume.
  `frameIndex` defaults to 0.
- `Dcmnorm.exportFrameStackTexture(List<FrameStackSource>[, TextureExportOptions]) ->
  TextureExportResult` - packs several independent original frames (no resampling, no
  cross-layer interpolation, no physical geometry) as one texture-array upload: a
  cine/multiframe instance supplies one `FrameStackSource` with several frame indices (its file
  is parsed once), a multi-image series supplies one source per instance file (frame indices
  defaulting to `[0]`). The result's layer order is the flattened source order followed by each
  source's own frame-index order - callers must supply sources in the exact order the client's
  own frame/instance index expects. `getLayerWindowCenters()`/`getLayerWindowWidths()` are each
  frame's own window, as `exportFrameTexture` gives it: the file's, else that frame's range (so the
  brightness can vary between the frames of a file without a window). `getLayerWindowFromRange()`
  says which are a range (`isDefaultWindowFromRange()`: the default window): narrower than 1, such a
  window is `LINEAR_EXACT`. This has no CLI equivalent - like the Node bindings' own copy
  of this call, it's binding-only.
- `TextureExportResult` getters: `getContentKind()` (`"volume"`/`"image2d"`/`"framestack"`),
  `getSampleFormat()` (`"int16"`/`"uint16"`), `getCompression()` (`"none"`/`"gzip"`),
  `isLossless()`, `getWidth()`/`getHeight()`/`getDepth()`, `getRescaleSlope()`/
  `getRescaleIntercept()`, spacing/origin/direction getters, `getDefaultWindowCenter()`/
  `getDefaultWindowWidth()`, `isDefaultWindowFromRange()`, `getNativeWidth()`/`getNativeHeight()`/`getNativeDepth()`,
  `isDownsampled()`, `getPayloadBytesRaw()`/`getPayloadBytesStored()`, `getData()`. `texel *
  getRescaleSlope() + getRescaleIntercept()` recovers the physical value (e.g. HU). Geometry
  getters carry no meaning for `contentKind: "framestack"` - only `"volume"` makes a real
  spatial claim.

### Frames: index and decode single frames

Where every frame of a file is, and one frame decoded without reading the rest of the file: the
index and decoder of the Node, Python and WebAssembly bindings (same spans, same decoded bytes,
same error codes; `FramesTest` checks them against `test/frames/expected.json`, the wasm build's
result).

```java
FrameIndex index = Dcmnorm.indexFrames(Path.of("cine.dcm"));
DecodedFrame frame = Dcmnorm.decodeFrame(Path.of("cine.dcm"), 100, index);
ShortBuffer samples = ByteBuffer.wrap(frame.getData()).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer(); // "uint16"
```

- `indexFrames(Path | String | byte[] [, IndexFramesOptions]) -> FrameIndex` - reads the header
  and, for encapsulated Pixel Data, the Extended / Basic Offset Table when it validates, else
  windows (`IndexFramesOptions.window`, default 4 MiB) of the fragment item headers: a file's
  pixel data is never read. `useOffsetTables(false)` always scans (the recovery path when a span
  from an offset table turned out wrong). `FrameIndex`: `getPixel()` (`PixelFacts`, or null
  without Pixel Data), `getPixelDataOffset()` (-1 without), `getValueOffset()`,
  `getValueLength()`, `isComplete()`, `getMethod()` (`"native"`, `"eot"`, `"bot"`, `"scan"` or
  null), `getSpans()` (`[offset0, length0, ...]`, absolute file offsets, or null), with
  `getFrameCount()`, `getSpanOffset(i)` and `getSpanLength(i)`, `getFragments()`,
  `getUnsupported()` (why there are no spans: `"bitpacked"`, `"byteswapped"`,
  `"fragments_ambiguous"`, `"no_pixel_data"`), `getValues()` (grey only: per-frame slope,
  intercept, window center and width, NaN = absent, and invert) and `getHeader()` (the bytes
  before Pixel Data; empty without it).
- `decodeFrame(Path | String | byte[], int frame[, FrameIndex]) -> DecodedFrame` - the frame
  (0-based) as stored samples (`"uint16"` / `"int16"` grey, little-endian, masked to BitsStored and
  sign-extended (JPEG 2000: to the depth of the codestream if that is greater); no rescale or window applied) or `"rgba8"`: `getWidth()`, `getHeight()`,
  `getSampleFormat()`, `getData()`. Reads only that frame's span of a file. Pass the index to
  decode many frames without re-indexing; without it, a `bad_span` from offset-table spans
  re-indexes by scanning once.
- `new FrameDecoder(PixelFacts)` - `getWidth()`, `getHeight()`, `getSampleFormat()`,
  `getFrameBytes()`, `decode(span)` and
  `decodeInto(span, out)`, `span` being the bytes of one index span. Keeps its scratch buffer
  between frames; holds native memory, so close it (try-with-resources), like
  `DicomVolumeHandle`. `getWarning()` says what was wrong with the last frame, which was decoded
  nevertheless, and is null if nothing was: `"end_marker_missing"` (a JPEG 2000 codestream that lacks only its end marker; the samples are right),
  `"bit_depth_uncertain"` (samples deeper than BitsStored, given as the JPEG 2000, JPEG or JPEG-LS codestream has them; the header's window may be about other values),
  `"color_order_uncertain"` (RGB packed into one 24-bit JPEG 2000 component; red and blue may be swapped),
  `"completeness_unknown"` (it can't be told whether image data is missing) or `"image_data_missing"` (part of the JPEG 2000 image data isn't there: less detail than there should be, or blank
  parts, so say so wherever it is shown). A frame that is cut off gives this too, if a tile-part of it is there in
  full; transcoding such a frame is an error.
  A `DecodedFrame` has it too, and so has the texture exports' JSON (`warning`, and `layerWarnings`
  for each layer).
- `frameDecoderSupport(PixelFacts) -> String` - null when `FrameDecoder` handles the layout, else
  why not (`"bits_allocated"`, `"samples_per_pixel"`, `"photometric"`, `"transfer_syntax"`).
- `singleFrameObject(header, frameIndex, span, PixelFacts) -> byte[]` - one frame as its own
  1-frame Part 10 object (the header with only that frame's per-frame item, NumberOfFrames 1),
  for `renderFrame` and the other whole-object calls.
- `PixelFacts.toJson()` / `PixelFacts.fromJson(json)` - the facts in the other bindings' JSON
  shape (`transferSyntaxUid`, `rows`, `columns`, ...).

Failures throw `FrameException` (a `DcmnormException`) whose `getCode()` is one of
`DV_FRAMES_IMPOSSIBLE` (a NumberOfFrames the Pixel Data can't hold), `DV_FRAMES_IO` (reading the
file failed), `DV_FRAMES_INVALID` (not a readable Part 10 file, or a deflated one),
`DV_FRAME_ARGUMENT` (a bad option or frame number), `unsupported:<reason>` (a layout the decoder
leaves to `renderFrame`, e.g. 32-bit RT Dose, or `unsupported:codestream_mismatch`), `bad_span`
(not one frame's bytes), `output_size` (`decodeInto`'s `out` has the wrong length) and `codec`
(the codec failed, or "frame too large": a frame decodes to at most `Integer.MAX_VALUE - 8`
bytes, the longest `byte[]`, so a header claiming e.g. 65535 x 65535 RGB is refused before
anything is allocated; a span over 2 GiB is `codec`, "frame span too large", not `bad_span`, since
re-indexing can't help).

### Segmentations and parametric maps

- `readSegmentation(String filePath | Path) -> String` - a segmentation (SEG, or label map) described
  from its header, as JSON: its segments with their codes and colours, the images it was made from,
  and the segment and place of every frame. The form is that of
  [`dcmnorm --seg-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#describe-a-segmentation-with---seg-info).
- `readSegmentationFrames(String filePath | Path, int... frames) -> byte[]` - the pixels of these
  frames (from 0), one frame after the other, each row by row: 0 or 1 (binary), 0 to
  `maxFractionalValue` (fractional) or segment numbers (label map), in `bytesPerPixel` bytes each.
  Only the bytes of these frames are read.
- `writeSegmentation(String specJson, List<String> sourcePaths, byte[] data[, String outputPath]) -> WrittenObject` -
  writes a segmentation of a description ([its members](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#write-a-segmentation-with---seg-create)),
  the images that it is of (only their headers are read) and the pixels, one frame after the other as
  `readSegmentationFrames` gives them. The JSON of `readSegmentation` is such a description. Without
  `outputPath`, `getData()` has the file's bytes; `getSopInstanceUid()` and `getSeriesInstanceUid()`
  are always there.

- `readParametricMap(String filePath | Path) -> String` - a parametric map described from its header, as JSON:
  its maps with their quantity and unit, the images it was made from, and the place of every frame. The form is
  that of [`dcmnorm --pm-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#describe-a-parametric-map-with---pm-info).
- `readParametricMapFrames(String filePath | Path, int map, int... frames) -> float[]` - the values of these
  frames in map `map` (both from 0) in the map's unit, one frame after the other and each row by row. NaN where
  there is no value. Only the bytes of these frames are read.
- `writeParametricMap(String specJson, List<String> sourcePaths, float[] | double[] values, String outputPath) -> WrittenObject` -
  writes a parametric map of a description ([its members](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#write-a-parametric-map-with---pm-create)), the
  images that it is of and the values in the map's unit, one frame after the other. The JSON of
  `readParametricMap` is such a description. `outputPath` may be `null`.
- `readCadReport(String filePath | Path) -> String` - a Mammography CAD report as JSON: what an algorithm marked, on which
  image and where, and what it looked for. The form is that of [`dcmnorm --cad-info`](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#cad-reports).
- `writeCadReport(String specJson, List<String> sourcePaths, String outputPath) -> WrittenObject` - writes one of such a
  description and of the mammograms that it is of. `outputPath` may be `null`.
- `readStructureSet(String filePath | Path) -> PointObject` - an RT Structure Set: `getJson()` is
  [its description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#structure-sets)
  (the regions, and the type and the image of every contour), `getPoints()` x, y and z of all points (mm in the
  patient), `getOffsets()` where each contour begins, counted in points, and where the last one ends.
- `writeStructureSet(String specJson, List<String> sourcePaths, double[] points, int[] offsets, String outputPath) -> WrittenObject` -
  writes a structure set of what `readStructureSet` gives, or of a new description, and of the images that it
  is about. `outputPath` may be `null`.
- `readSurfaceSegmentation(String filePath | Path) -> SurfaceObject` - a surface segmentation: `getJson()` is
  [its description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#surface-segmentations) (the
  segments and their surfaces), `getPoints()` x, y and z of all points (`float[]`, mm in the patient),
  `getTriangles()` three points for each triangle, counted from 0.
- `writeSurfaceSegmentation(String specJson, List<String> sourcePaths, float[] points, int[] triangles, String outputPath) -> WrittenObject` -
  writes what `readSurfaceSegmentation` gives, or a new description and its surfaces.
- `readAnnotations(String filePath | Path) -> PointObject` - slide annotations (Microscopy Bulk Simple
  Annotations): `getJson()` is [their description](https://github.com/pohcee/dcmnorm/blob/main/docs/cli.md#slide-annotations)
  (the groups, with how many shapes of which type each has), `getPoints()` the column and row of all points (x,
  y and z in mm when `dimensions` is 3), `getOffsets()` where each shape begins.
- `writeAnnotations(String specJson, List<String> sourcePaths, double[] points, int[] offsets, String outputPath) -> WrittenObject` -
  writes what `readAnnotations` gives, or a new description and its shapes. `sourcePaths` is the one image that
  they are on, the base level of the slide.

All throw `DcmnormException`: the readers for any other object, the writers for a description, pixels or
points that make none.

### Spatial Registration

- `writeSpatialRegistration(String specJson[, String outputPath]) -> WrittenSpatialRegistration`
  - builds a DICOM Spatial Registration instance (PS3.3 A.39) from the Node binding's
  `writeSpatialRegistration` spec (`matrix` moving -> fixed, row-major; `fixed` / `moving` with
  `frameOfReferenceUid`, `studyInstanceUid`, `seriesInstanceUid`, `instances`; optional
  `copyPatientStudyFrom`, `patient`, `study`, UIDs and descriptive attributes - see the method's
  Javadoc). The REG goes in the fixed study. Writes `outputPath`, or returns the Part 10 bytes
  as `getData()`. The result also has `getJson()` (`readSpatialRegistration`'s form),
  `getDataset()` (standard DICOM JSON, hex keys), `getSopInstanceUid()` and
  `getSeriesInstanceUid()`. A spec that would not make a conformant object throws.
- `readSpatialRegistration(String filePath | Path) -> String` - a Spatial Registration object's JSON
  form: its Frame of Reference, one entry per Registration Sequence item with the composed
  matrix, type and referenced images, and `warnings`.

### DIMSE (network)

Every `*Scu` method accepts an `Options` object with `callingAeTitle` (default `"DCMNORM"`),
`calledAeTitle`, and `onLog` (a `DimseLogger` - a plain `void log(String message)` functional
interface, invoked synchronously, on the calling thread, for each notable DIMSE event -
association open/close, each request/response, release/abort). `destination` is always
`"host:port"`.

- `Dcmnorm.echoScu(destination[, EchoScuOptions]) -> int` - performs a C-ECHO, blocking until it
  completes. Returns the response Status code (0 = success); raises `DcmnormException` only if
  the association itself couldn't be established.
- `Dcmnorm.storeScu(destination, List<String> files[, StoreScuOptions]) -> List<StoreScuResult>`
  - sends each file via C-STORE, blocking until every file has been sent. Returns one
  `StoreScuResult` (`sopInstanceUid`, `status`, `error`) per file that could be read and sent - a non-zero
  status is just data in the result (the peer rejected that instance), not a raised error.
  `error` says why a file was not sent at all (status 0x0110), and is null otherwise: a video is
  never compressed again with loss, so one that the receiver takes in no suitable form fails, and
  the other files still go out. A file whose beginning does not read as DICOM is left out and gets
  no result, so fewer results than files means there were some. A file that turns out to be
  unreadable only later (cut off, say) raises `DcmnormException`, and the files after it are not
  sent; only a video then gets a result with an `error`, and the others still go out.
  `neverTranscode(true)` means that a file is only sent in
  its own transfer syntax: one that the receiver doesn't accept in it gets a result with an `error`,
  and the others still go out. If the receiver accepts none of them, the call fails. The option is
  no promise of the same bytes: a deflated file, and one that is no proper Part 10 file (no header,
  or one that names the wrong encoding), is read and written again in the same transfer syntax.
- `Dcmnorm.findScu(destination, Map<String,String> query[, FindScuOptions]) -> List<String>` -
  performs a C-FIND (Study Root Query/Retrieve), blocking until it completes. `query` values: an
  empty string is a universal-match "return key" (mirrors findscu's bare `-k TAG`), non-empty
  constrains the match (mirrors `-k TAG=value`); `QueryRetrieveLevel` defaults to `"STUDY"` if
  not given. Returns one flat/hex-keyed DICOM JSON string per match (parse each with your own
  JSON library), same shape as `readJson(path, new
  ReadJsonOptions().format("flat").keyStyle("hex"))`. `timeoutMs` bounds the whole exchange,
  association release included. `new FindScuOptions().informationModel("worklist")
  .identifierJson(json)` (or `"patient"`/`"study"`) sends the whole Identifier as standard DICOM
  JSON (hex keys, sequences included) instead: `query` is ignored and each match comes back as
  standard DICOM JSON. Anything but `"study"` needs `identifierJson`. A value can be a wildcard
  (`SMI*`), a list (`CT\PT`) or a date or time range (`20261201-20261203`, `20261201-`).
  `negotiation("combinedDateTime", ...)` proposes options to the peer (PS3.4 C.5.1.1); `onLog` says
  which ones it refused, and when it did not support every key (status `0xFF01`).
- `Dcmnorm.findMatches(identifierJson, List<String> candidates[, caseInsensitivePersonNames,
  caseInsensitiveText]) -> List<String>` - C-FIND matching (PS3.4 C.2.2.2) over records kept as
  standard DICOM JSON: returns each candidate that matches, pruned to the keys the Identifier
  asked for. PN keys match case-insensitively by default, other text keys only when asked.
  Throws `DcmnormException` on an invalid key (the message names it). With a `FindMatchesOptions`
  also `combinedDateTime` (a study's date and time ranges as one range), `emptyValue`,
  `multipleValue` and `matchMissingValues`.
- `Dcmnorm.moveScu(destination, moveDestinationAe, studyInstanceUid[, MoveScuOptions]) ->
  MoveScuResult` - asks `destination` to push `studyInstanceUid` to `moveDestinationAe` (an AE
  title `destination` already knows how to reach, not a socket address), blocking until the
  retrieve reaches a terminal status. Returns `completed`/`failed`/`warning`/`remaining`
  sub-operation counts regardless of success/warning/failure. `watchPath` + `staleDataTimeoutMs`
  watch a directory (typically this retrieve's own cache destination) for write activity and
  abort if it goes stale, independent of the overall `timeoutMs` ceiling.
  `queryRetrieveLevel("SERIES"|"IMAGE")` + `seriesInstanceUid` (+ `sopInstanceUids` for IMAGE)
  retrieve one series or a list of its instances instead of the whole study.

**Scope note - what's intentionally not here yet:** the Python bindings additionally expose
handle-based `start_echo_scu`/`start_store_scu`/`start_find_scu` (returning a handle a caller can
`abort()`/`release()` early instead of just blocking) and `move_scu` itself is handle-based
there; `Dcmnorm.moveScu` here always blocks to the terminal result instead. Neither binding's
`start_dicom_server`/DICOM SCP equivalent (a server with `onFind`/`onMove`/
`onAssociationComplete` Java callback interfaces) is implemented here either. All of this is
addable later with the same JNI patterns already in `src/lib.rs` (`JavaDimseLogger` is already a
working example of calling back into Java from a blocking native call) - it was left out of this
first pass to keep the amount of new JNI surface area reviewable and heavily testable in one
change, not because of any technical blocker. `exec/dcmtalk`'s own `storescu`/`findscu`/`movescu`
CLI subcommands, or the Node/Python bindings, remain the options for an early-cancel SCU call or
an in-process DICOM SCP today.

## Design notes

### Why JSON for options, not results

Every optional/structured *argument* (an `Options` object, a `List<String>` of tags/files, a
`Map<String,String>` query, ...) crosses the JNI boundary as a single JSON string, built by a
small internal encoder (`com.pohcee.dcmnorm.internal.Json`) and parsed Rust-side with
`serde_json`. This is not how the Node or Python bindings do it (they pass structured options as
native JS objects/Python keyword arguments, via napi-rs's/PyO3's own codegen) - but Java/JNI has
no such codegen: every field of every options shape would otherwise need its own hand-written
`GetFieldID`/`GetObjectField` call pair, with the method/field signature encoded as a string
(`"(Ljava/lang/String;)Ljava/lang/Object;"` and friends) that the compiler cannot check. A typo
there doesn't fail to compile - it returns a null id, and calling through a null id crashes the
JVM rather than raising a catchable exception. A single, small, well-tested JSON codec bounds
that failure mode to one reviewable place instead of spreading it across a dozen options
structs - and this project already "talks JSON everywhere" (see the main README and both other
bindings' own docs), so this is not a foreign idiom here, just an unusually direct application
of it.

*Results* don't need this: a result without a binary payload (`StoreScuResult`, `MoveScuResult`,
the plain `readTags`/`readJson`/`findScu` JSON-text returns) is either trivial to hand-construct
from native code or is already meant to be JSON text for the caller to parse themselves; a result
*with* a binary payload (`RenderedFrame`, `RenderedMovie`, `TextureExportResult`) still crosses as
one real `NewObject` JNI call each, with exactly one constructor signature
(`(String metadataJson, byte[] data)`) to get right - the metadata half happens to be JSON-encoded
too (reusing `TextureMeta::to_json()` outright for `TextureExportResult`, the single source of
truth that payload shape already has), but the *mechanism* for getting the result back into Java
is a plain, ordinary JNI object construction, not this binding's JSON convenience.

### Why `DicomVolumeHandle` needs `close()`

`Dcmnorm.buildVolume` returns a handle wrapping a native `Arc<Volume>` (a Rust-heap-allocated
value, leaked into a raw pointer boxed as a Java `long`) rather than a Java object whose lifetime
the JVM manages for you. napi-rs ties a Node-side class instance's native data to V8's own GC;
PyO3 ties a `#[pyclass]` instance to Python's own refcounting - both runtimes call back into the
native library's destructor logic as part of collecting the host-language object. The JVM has no
equivalent hook a native library can rely on running *promptly* (a plain `finalize()`/
`Cleaner`-based approach would eventually free it, but "eventually, if ever, under GC pressure
nobody controls" is not an acceptable way to bound how much decoded volume data - potentially
hundreds of MB per series - stays resident), so `DicomVolumeHandle` is a plain `AutoCloseable`
instead: call `close()` (ideally via try-with-resources) exactly once when done with a volume.
Every method after `close()` throws `IllegalStateException` rather than silently reading freed
native memory.

## Packaging

Published to Maven Central (through the Sonatype Central Portal) by the
[`Build and release`](../../.github/workflows/release.yml) workflow on every `v*.*.*` release tag:

| Artifact | Contents |
| --- | --- |
| `com.pohcee:dcmnorm:<v>` (`pom.xml`) | the API classes; `-sources` and `-javadoc` jars; no native code |
| `com.pohcee:dcmnorm-natives:<v>` (`natives/pom.xml`, packaging `pom`) | one attached jar per classifier, `native/<classifier>/<library>` + `<library>.sha256` |
| `com.pohcee:dcmnorm-java:<v>` (`relocation/dcmnorm-java/pom.xml`, packaging `pom`) | only a POM, relocating to `com.pohcee:dcmnorm:<v>` (the API's name up to 0.13.x) |
| `com.pohcee:dcmnorm-java-natives:<v>` (`relocation/dcmnorm-java-natives/pom.xml`, packaging `pom`) | only a POM, relocating to `com.pohcee:dcmnorm-natives:<v>` |

All four go to Central as one deployment (`natives/pom.xml -Prelease` builds the others in the
same reactor). The Cargo crate (`dcmnorm-java`, this directory) and the library name
(`dcmnorm_java`) did not change with the Maven names.

`<library>` is `libdcmnorm_java.so` (Linux), `libdcmnorm_java.dylib` (macOS) or
`dcmnorm_java.dll` (Windows). Every file is GPG-signed. `NativeLoader`
(`com.pohcee.dcmnorm.internal`) maps `os.name`/`os.arch` to the classifier (`linux`/`osx`/`windows`
+ `x86_64`/`aarch_64`, the os-maven-plugin names) and finds the library on the classpath at `/native/<classifier>/<library>`.
It is extracted once per build to a per-user cache, `~/.cache/dcmnorm/<sha256>/<library>`
(`$XDG_CACHE_HOME`, `~/Library/Caches` on macOS, `%LOCALAPPDATA%` on Windows), keyed by the
`.sha256` sidecar so a JVM start reads 64 bytes instead of hashing the ~20 MB library, and every
later JVM loads that copy. The copy is written to a temporary name and atomically renamed, so
concurrent JVMs never load a partial file; if the cache isn't writable, the library goes to a temp
file. Then, for local development, a plain `System.loadLibrary("dcmnorm_java")` lookup on
`java.library.path`, where the library was just built straight into a directory already on that
path (see `build.sh`).

| System property | Effect |
| --- | --- |
| `-Ddcmnorm.library.path=/opt/app/libdcmnorm_java.so` | Load this file as is (containers that ship the library on disk: no extraction, no natives jar needed) |
| `-Ddcmnorm.cache.dir=/var/cache/dcmnorm` | Cache directory for the extracted library |

`Dcmnorm.init()` loads the library up front, so a service pays the load cost at startup instead of
on its first request.

How each library is built (the codecs are the same everywhere; nothing native is committed):

- **Linux**: `build-in-docker.sh` (`packaging/build-binding-linux.sh java`) builds in
  `quay.io/pypa/manylinux_2_28_<arch>` (glibc 2.28) on a runner of the same architecture, fails if
  the library needs a newer glibc or links anything outside the manylinux policy,
  and stages it in `natives/target/natives/<classifier>/`.
- **macOS** (`macos-15` / `macos-15-intel`, deployment targets 11.0 / 10.15) and **Windows**
  (`windows-latest`, MSVC): `cargo build --release --locked -p dcmnorm-java`, staged by
  `stage-native.py`.

`check-natives.sh <classifier> [<dcmtalk>]` then packages the API jar and that classifier's natives
jar and runs, with nothing on `java.library.path`, `NativeLoaderTest`, `LoadCheck` (a parse, an
MPEG-2 round trip and the decoding of H.264 and HEVC with the jar's library) and, on Linux, the full
`Smoke` test against `dcmtalk`.
Locally, for Linux x86_64 (Docker, a JDK 11+ and Maven):

```sh
bindings/java/build-in-docker.sh
cargo build --release -p dcmtalk
bindings/java/check-natives.sh linux-x86_64 "$PWD/target/release/dcmtalk"
```

The release's `maven` job downloads every platform's staged library and runs
`mvn -Prelease deploy` for `natives/pom.xml`, whose release profile requires all five and also
builds `pom.xml`, so both artifacts reach Central as one deployment (checked first by
`check-bundle.py`).
Publishing setup (namespace verification, the Central Portal token, the GPG key, the
`MAVEN_PUBLISH` variable): [`packaging/README.md`](../../packaging/README.md).
