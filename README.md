<p align="center"><img src="docs/images/dcmnorm-icon.png" alt="dcmnorm icon: a scanner ring around a stack of image slices" width="128"></p>

# dcmnorm

Fast, open-source DICOM toolkit in Rust: parse, render, transcode, reformat, and network.
Ships as a CLI, a Rust library, and Node.js/Python/Java/WebAssembly bindings.

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/pohcee/dcmnorm)](https://github.com/pohcee/dcmnorm/releases/latest)
[![PyPI](https://img.shields.io/pypi/v/dcmnorm?label=pypi)](https://pypi.org/project/dcmnorm/)
[![npm](https://img.shields.io/npm/v/dcmnorm?label=npm)](https://www.npmjs.com/package/dcmnorm)
[![npm wasm](https://img.shields.io/npm/v/dcmnorm-wasm?label=wasm)](https://www.npmjs.com/package/dcmnorm-wasm)
[![crates.io](https://img.shields.io/crates/v/dcmnorm?label=crates.io)](https://crates.io/crates/dcmnorm)
[![Maven Central](https://img.shields.io/maven-central/v/com.pohcee/dcmnorm?label=maven%20central)](https://central.sonatype.com/artifact/com.pohcee/dcmnorm)
[![Live demo](https://img.shields.io/badge/live%20demo-in--browser%20WASM-brightgreen)](https://pohcee.github.io/dcmnorm/)
[![Viewer](https://img.shields.io/badge/viewer-open%20a%20study-blue)](https://pohcee.github.io/dcmnorm/viewer/)
[![Labeling](https://img.shields.io/badge/labeling-try%20the%20demo-blue)](https://pohcee.github.io/dcmnorm/labeling/)

<p align="center">
  <a href="https://pohcee.github.io/dcmnorm/viewer/"><img src="docs/images/viewer-demo.gif" alt="The dcmnorm Viewer in a browser: a CT rotating in 3D, PET fused over the CT and scrolled to a lung hot spot, and the same patient's tumor slide zoomed in to the cells" width="760"></a><br>
  <sub>The <a href="docs/viewer.md">dcmnorm Viewer</a>, recorded in real time and trimmed. Not for diagnostic use. Images: CPTAC-LSCC (<a href="https://doi.org/10.7937/k9/tcia.2018.6emub5l2">radiology</a>, <a href="https://doi.org/10.5281/zenodo.12666807">pathology</a>), NCI Imaging Data Commons, <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>.</sub>
</p>

**🔗 Live demo:** try `dcmnorm-wasm` directly in your [browser](https://pohcee.github.io/dcmnorm/) — parse, render, edit/anonymize, and transcode DICOM files 100% client-side with pure-Rust codecs and zero uploads.

**🩻 dcmnorm Viewer:** to look deeper at a whole study, open a folder, patient disc or `.zip` in the
[dcmnorm Viewer](https://pohcee.github.io/dcmnorm/viewer/): every series and the patient's prior studies side by side, MPR
and 3D, fusion, measurements, key images and reports, saved back as DICOM. Segmentations, radiotherapy structure sets,
surfaces and slide annotations are drawn over the images, in every plane and in 3D, and you can paint, correct and save
your own. No study at hand? The page has made-up samples: a
[CT with organs](https://pohcee.github.io/dcmnorm/viewer/?sample=organs), a
[radiotherapy plan](https://pohcee.github.io/dcmnorm/viewer/?sample=plan) and a
[tissue slide](https://pohcee.github.io/dcmnorm/viewer/?sample=slide). It runs on the same WebAssembly build,
locally in your browser, with nothing uploaded. Whole slide images open in a deep-zoom viewport, as DICOM or straight
from the scanners' own files (Aperio SVS, Hamamatsu NDPI, tiled TIFF, OME-TIFF, Philips TIFF, Leica SCN, Ventana BIF), reading only the
tiles in view; a study's slides are a tray of thumbnails named by specimen and stain, the next one loaded ahead;
two slides side by side can move in step, matched in micrometres, and lengths, areas, polygons and cell counts by class
are saved as a DICOM SR (TID 1500). Not for diagnostic use. See [docs/viewer.md](docs/viewer.md).

**🏷️ Labeling:** the same viewer, embedded in your own page as a labeler's tool. Try the
[labeling demo](https://pohcee.github.io/dcmnorm/labeling/), which has made-up images, areas to paint and a stand-in for a model that suggests them. You describe
the task (instructions, steps, labels, questions), and people mark shapes or paint masks; the viewer shows only what the task needs and hands your page the
result as JSON. A model of yours can suggest labels: it gets small copies of many images, or a part of a slide, with your instructions, and a
person accepts, changes or rejects each suggestion. What several people labeled can be compared side by side. The same interface can ask a model about a study, for a finding or the
text of a draft report. See [Labeling](docs/viewer.md#labeling) and [Asking a model](docs/viewer.md#asking-a-model).

## Install

| | |
|---|---|
| CLIs (`dcmnorm`, `dcmtalk`) | `uv tool install dcmnorm` or `pipx install dcmnorm`; [`.deb` for Debian/Ubuntu](docs/install.md#debian--ubuntu-deb); [install script](docs/install.md#pre-built-release-binaries) (Linux, macOS); [release archives](https://github.com/pohcee/dcmnorm/releases/latest); `cargo install dcmnorm-cli dcmtalk` (builds from source) |
| Python | `pip install dcmnorm` (CPython 3.9+ for `import dcmnorm`; the wheel also carries the CLIs) |
| Node.js | `npm install dcmnorm` (Node 18+) |
| WebAssembly | `npm install dcmnorm-wasm` (browsers, Vite/Webpack/esbuild, Node 18+; pure-Rust codecs including MPEG-2, H.264 and HEVC video and MP4 movies) |
| Java | `com.pohcee:dcmnorm` plus `com.pohcee:dcmnorm-natives` for your platform (Java 11+), below |
| Rust | `cargo add dcmnorm` ([crates.io](https://crates.io/crates/dcmnorm)) |

Java, Maven (`linux-x86_64` shown; also `linux-aarch_64`, `osx-aarch_64`, `osx-x86_64`,
`windows-x86_64`, or `${os.detected.classifier}` with the os-maven-plugin):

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

Rust (`Cargo.toml`):

```toml
[dependencies]
dcmnorm = { git = "https://github.com/pohcee/dcmnorm", tag = "v0.15.0" }
```

More options (the agent plugin, Docker, building from source): [docs/install.md](docs/install.md).

## Quick start

CLI:

```bash
dcmnorm scan.dcm                                                   # DICOM → JSON
dcmnorm scan.dcm frame.png                                         # render a frame
dcmnorm scan.dcm out.dcm --transfer-syntax 1.2.840.10008.1.2.1     # transcode to Explicit VR LE
dcmnorm cine.dcm cine.mp4                                          # multi-frame → MP4
dcmnorm --mpr coronal series/*.dcm coronal.png                     # multiplanar reformat
dcmnorm --register current/ prior/ prior-to-current.dcm           # rigid registration → DICOM REG
dcmnorm wsi convert slide.svs -o slide/                           # vendor slide → DICOM WSI
dcmnorm wsi edit slide/*.dcm -o edited/ --drop label --redact-box 0,0,4000,900  # redact every level
dcmtalk echoscu somepacs.example.com:11112                         # verify a PACS connection
```

Python:

```python
import dcmnorm
from dcmnorm import Tag, TransferSyntax

ds = dcmnorm.read("scan.dcm", until_pixel_data=True)   # metadata only, PixelData not read
print(ds.get_string(Tag.StudyInstanceUID), ds.number_of_frames)
frame = dcmnorm.render_pixels("scan.dcm", 0)          # 8-bit pixels: frame.data, frame.shape
dcmnorm.transcode_to("scan.dcm", TransferSyntax.ExplicitVRLittleEndian, "out.dcm")
```

Node.js:

```js
const { read, renderPixels, transcodeTo, Tag, TransferSyntax } = require("dcmnorm");

const ds = await read("scan.dcm", { untilPixelData: true });
console.log(ds.getString(Tag.StudyInstanceUID), ds.numberOfFrames);
const { width, height, channels, pixels } = await renderPixels("scan.dcm", 0);
await transcodeTo("scan.dcm", TransferSyntax.ExplicitVRLittleEndian, "out.dcm");
```

WebAssembly (browser / bundler / Node ESM):

```js
import init, { readTags, renderFrame, transcode } from "dcmnorm-wasm";

await init();
const tags = JSON.parse(readTags(bytes, ["StudyInstanceUID", "Modality"]));
const png = renderFrame(bytes, { format: "png", scaleMaxSize: 512 });
const explicitLe = transcode(bytes, "1.2.840.10008.1.2.1");
```

Java:

```java
DicomDataset ds = Dcmnorm.read(Path.of("scan.dcm"), ReadOptions.untilPixelData());
System.out.println(ds.getString(Tag.StudyInstanceUID) + " " + ds.numberOfFrames());
BufferedImage image = Dcmnorm.renderImage(Path.of("scan.dcm"), 0, new RenderParams());
ImageIO.write(image, "png", new File("frame.png"));
Dcmnorm.transcode(Path.of("scan.dcm"), Path.of("out.dcm"), TransferSyntax.ExplicitVRLittleEndian.uid());
```

Rust:

```rust
use dcmnorm::dicom_io::{read_dataset_document, render_source_frame, transcode_source, write_dicom_file};
use dcmnorm::dicom_io::{DatasetReadOptions, DicomSource, RenderPipelineOptions, TreeValue};

let scan = std::path::Path::new("scan.dcm");
let options = DatasetReadOptions { until_pixel_data: true, ..Default::default() };
let ds = read_dataset_document(DicomSource::Path(scan), options)?;
if let Some(TreeValue::Strings(uid)) = ds.dataset.get(0x0020_000D).map(|e| &e.value) {
    println!("StudyInstanceUID {}", uid[0]);
}
let frame = render_source_frame(DicomSource::Path(scan), &RenderPipelineOptions::default())?;
let mut out = transcode_source(DicomSource::Path(scan), "1.2.840.10008.1.2.1")?;
write_dicom_file(&mut out, "out.dcm")?;
```

To edit the header of a file of any size without touching its pixel data, read it with
`until_pixel_data` (from a path, or any `Read + Seek` source with `DicomSource::Seekable`), edit
the document, and write `write_header(&document, ...)` followed by the source's bytes from
`document.pixel_data_element_offset` (Node `writeHeader`, WebAssembly `datasetWriteHeader`,
which also reads a browser `File` through a synchronous callback source; see
[its README](bindings/wasm/README.md#large-files-read-and-edit-the-header-only)).

Each binding's README has its full API; for Java, [the guide](bindings/java/GUIDE.md) maps each
common workflow to its dcm4che idiom.

## Why dcmnorm

- **Fast:** faster than dcmtk and dcm4che in every parse, render, and transcode benchmark; DICOM → JSON takes ~3 ms whether the file is 90 KB or 29 MB ([benchmarks](docs/benchmarks.md#benchmarks))
- **Broad:** renders most DICOM imaging SOP classes, including WSI, with modality/VOI LUTs, windowing, and overlays; reads vendor whole slide files (Aperio SVS, tiled pyramidal TIFF, OME-TIFF, Philips TIFF, Leica SCN, Ventana BIF, Hamamatsu NDPI) and converts them to DICOM WSI without recompressing tiles ([`dcmnorm wsi convert`](docs/cli.md#vendor-slide-files-svs-tiff-ome-tiff-scn-bif-ndpi)); redacts regions on every magnification level of a slide ([`dcmnorm wsi edit`](docs/cli.md#edit-a-slide-with-wsi-edit)); cine → MP4; MPR reformats (gantry tilt, Enhanced multi-frame); NIfTI/NRRD volume export; rigid CT/MR/PT registration and DICOM Spatial Registration objects
- **Networked:** `dcmtalk` covers C-ECHO/C-STORE/C-FIND/C-MOVE plus a storage SCP, with no dcmtk dependency
- **Embeddable:** in-process Node.js, Python, Java, and WebAssembly bindings, plus a Rust library crate
- **Agent-ready:** ships with a skill for popular AI coding assistants
- **Powers [dcm2bq](https://github.com/GoogleCloudPlatform/dcm2bq):** an open-source DICOM-to-BigQuery project under GoogleCloudPlatform

## What's in this repository

- [`dcmnorm`](src/): a library crate with DICOM file, memory, JSON conversion, and DIMSE network helpers
- [`exec/dcmnorm`](exec/dcmnorm/): a CLI for converting between DICOM, transcoded DICOM, JSON, and rendered images/raw frames, and for writing a DICOMDIR
- [`exec/dcmtalk`](exec/dcmtalk/): a DIMSE network CLI (C-ECHO/C-STORE/C-FIND/C-MOVE and N-CREATE/N-SET SCU plus a storage SCP), covering the same ground as [dcmtk](https://dcmtk.org/)'s `echoscu`/`storescu`/`findscu`/`movescu`/`storescp`
- [`bindings/node`](bindings/node/): Node.js bindings (`npm i dcmnorm`) that call the library in-process via napi-rs — see that package's own README for its API
- [`bindings/python`](bindings/python/): Python bindings (`import dcmnorm`, in the `dcmnorm` PyPI package) that call the library in-process via PyO3 — see that package's own README for its API
- [`bindings/java`](bindings/java/): Java bindings (`com.pohcee:dcmnorm` + `com.pohcee:dcmnorm-natives` on Maven Central; `dcmnorm-java` / `dcmnorm-java-natives` up to 0.13.x, now relocated) that call the library in-process via the [jni](https://docs.rs/jni) crate — see that package's own README for its API
- [`bindings/wasm`](bindings/wasm/): WebAssembly bindings (`npm i dcmnorm-wasm`) compiled with `wasm-bindgen --target web` using pure-Rust transfer syntax codecs (Uncompressed, Deflated, JPEG, JPEG-LS, RLE, JPEG 2000/HTJ2K via `j2k`, JPEG-XL, MPEG-2, H.264 and HEVC video, and MP4 movies) and pure-Rust ICC profiles (`moxcms`)
  - [`bindings/wasm/demo`](bindings/wasm/demo/): zero-build static interactive demo site deployed automatically to [GitHub Pages](https://pohcee.github.io/dcmnorm/) on release tags
- [`viewer`](viewer/): the dcmnorm Viewer, a browser DICOM viewer for whole studies built on `dcmnorm-wasm`, deployed with the demo site to [pohcee.github.io/dcmnorm/viewer](https://pohcee.github.io/dcmnorm/viewer/) on release tags, and the npm package `dcmnorm-viewer` to embed it ([docs](docs/viewer.md))
  - [`viewer/examples/labeling`](viewer/examples/labeling/): a page that has images labeled in the viewer, deployed to [pohcee.github.io/dcmnorm/labeling](https://pohcee.github.io/dcmnorm/labeling/)

## Documentation

- [Installing](docs/install.md): PyPI, the agent plugin, Cargo, release
  binaries and `.deb` packages, Docker
- [dcmnorm CLI](docs/cli.md): every option - JSON conversion, filtering, bulk data, validation,
  histograms, editing, rendering, texture export, MPR and volume export, overlays, batch mode,
  transcoding, video, JPEG 2000 codec selection, DICOMDIR, registration
- [dcmtalk CLI](docs/dcmtalk.md): C-ECHO, C-STORE, C-FIND, C-MOVE and a storage SCP
- [dcmnorm Viewer](docs/viewer.md): the browser viewer - opening studies, saving, embedding it in a host page,
  [labeling](docs/viewer.md#labeling) and [asking a model](docs/viewer.md#asking-a-model)
- Bindings: [Node.js](bindings/node/README.md), [WebAssembly](bindings/wasm/README.md),
  [Python](bindings/python/README.md), [Java](bindings/java/README.md) and the
  [Java guide for dcm4che users](bindings/java/GUIDE.md)
- [Benchmarks](docs/benchmarks.md): dcmnorm vs dcmtk and dcm4che
- [Building and testing](docs/building.md): workspace layout, prerequisites, Kakadu FFI
- [Releasing](docs/releasing.md) and [packaging](packaging/README.md)
- Design notes: [JPEG 2000 codec evaluation](docs/jpeg2000-codec-evaluation.md),
  [agent plugin distribution](docs/claude-plugin-distribution-plan.md)

## Contributing

Issues and pull requests are welcome! Bug reports with a sample file (de-identified, please) are
especially helpful. If dcmnorm is useful to you, a ⭐ helps others find it.

Before pushing, run `scripts/lint.sh` (rustfmt + clippy, as CI does; `--fix` applies the fixes).
`git config core.hooksPath .githooks` runs it for you on commit (rustfmt) and push (clippy).

## Thanks

This workspace is built on the [DICOM-rs](https://github.com/Enet4/dicom-rs) project's Rust
DICOM crates (`dicom-core`, `dicom-object`, `dicom-ul`, and others) for DICOM parsing, encoding,
and the Upper Layer/association protocol.

`exec/dcmtalk`'s subcommands (`echoscu`/`storescu`/`findscu`/`movescu`/`storescp`) follow the
naming and behavior established by [DCMTK](https://dcmtk.org/), the long-standing reference
DICOM toolkit.

Thanks to both projects and their maintainers.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
