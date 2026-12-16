# Building and testing

## Workspace Layout

```text
.
├── Cargo.toml
├── src/               # dcmnorm library crate
├── exec/
│   ├── dcmnorm/       # dcmnorm-cli package (the `dcmnorm` binary)
│   └── dcmtalk/       # dcmtalk package (the `dcmtalk` binary)
├── crates/            # in-house library crates (DICOM core/object/encoding/transcode/...,
│                      # dcmnorm-jpeg2000: pure-Rust j2k, dcmnorm-jpegls: pure-Rust JPEG-LS)
├── docs/              # design notes and evaluations
├── bindings/
│   ├── node/          # napi-rs bindings (npm: dcmnorm, @dcmnorm/<platform>)
│   ├── python/        # PyO3 bindings (PyPI: dcmnorm, with the CLIs)
│   ├── java/          # jni bindings (Maven: com.pohcee:dcmnorm + -natives)
│   └── wasm/          # wasm-bindgen bindings (npm: dcmnorm-wasm) + GitHub Pages demo site
├── scripts/           # install / release helper scripts
└── test/
    └── files/         # sample DICOM fixtures used by docs and tests
```

## Build

### Prerequisites

The default build (the library and both CLIs) uses pure-Rust codecs (including JPEG-LS via
`dcmnorm-jpegls`, JPEG 2000 / HTJ2K via `j2k`, JPEG XL via `jxl-oxide`/`zune-jpegxl`, and ICC
color management via `moxcms`), so only Rust and a standard linker toolchain are needed (`build-essential`
on Debian/Ubuntu).

MPEG-2 and H.264 video and MP4 movies are built in (the `dcmnorm-video` crate, pure Rust, default
features `video-codec` and `video-h264`; without `video-h264` FFmpeg reads H.264).
FFmpeg is not built or linked by default; only HEVC needs it, see
[Video transfer syntaxes](cli.md#video-transfer-syntaxes).
The native bindings (`bindings/node`, `bindings/python`, `bindings/java`) and any build with
`--features ffmpeg-codec` compile FFmpeg from source and link it in, which also needs `clang`,
`libclang-dev`, `nasm`, `pkg-config`, and `git`, and takes much longer. The WebAssembly binding
(`bindings/wasm`) excludes FFmpeg and builds cleanly to `wasm32-unknown-unknown` with pure Rust;
it includes `dcmnorm-video`, so MPEG-2 and H.264 video and movies work there too (HEVC does not yet).

Example install command:

```bash
sudo apt-get update
sudo apt-get install -y build-essential pkg-config
# only for the native bindings or --features ffmpeg-codec:
sudo apt-get install -y clang libclang-dev nasm git
```

### Building the workspace

```bash
# whole workspace, debug
cargo build --workspace

# whole workspace, release
cargo build --workspace --release

# the library without its default JPEG-LS / JPEG XL / JPEG 2000 encode codecs and without
# video-codec and video-h264 (MPEG-2, H.264, .mp4/.mov movies); the CLIs always turn them on, so this
# does not work for the whole workspace. It does for the native bindings (dcmnorm-node,
# dcmnorm-python and dcmnorm-java), which then have no renderMovie
cargo build -p dcmnorm --no-default-features

# with FFmpeg linked in (built from source) instead of the `ffmpeg` command
cargo build -p dcmnorm-cli --release --features dcmnorm/ffmpeg-codec
```

Release binaries are written to `target/release/`.

### Building a single crate

```bash
# just dcmnorm
cargo build -p dcmnorm-cli

# just dcmtalk
cargo build -p dcmtalk

# both, release mode
cargo build -p dcmnorm-cli -p dcmtalk --release
```

### Kakadu FFI (JPEG 2000)

By default, both classic JPEG 2000 and HTJ2K use pure-Rust `j2k` (`crates/dcmnorm-jpeg2000`). To
enable the optional Kakadu FFI bridge for classic JPEG 2000 instead:

```bash
cargo build --workspace --features kakadu-ffi
```

This requires Kakadu headers in a normal include location (`~/.local/include/kakadu`,
`/usr/local/include/kakadu`, or `/usr/include/kakadu`) so the C++ bridge can compile
automatically. If your headers live elsewhere, point the build at them explicitly:

```bash
KAKADU_INCLUDE_DIR=$HOME/.local/include/kakadu \
KAKADU_LIB_DIR=$HOME/.local/lib \
cargo build --workspace --features kakadu-ffi
```

Build-time environment variables for this feature:

- `KAKADU_INCLUDE_DIR` — explicit include directory containing Kakadu headers
- `KAKADU_LIB_DIR` — explicit library directory containing `libkdu*.so`
- `KAKADU_LIB_NAME` — optional Kakadu library base name override for linker configuration

See [JPEG 2000 codec selection](cli.md#jpeg-2000-codec-selection) for the corresponding runtime behavior.

## Test

```bash
cargo test --workspace
```
