## Global Constraints

- Every crate and the viewer stay at the workspace version (`0.26.0`). The viewer's vendored wasm is `bindings/wasm/build.sh`
  output, copied by `npm run sync-wasm`. Rust changes must pass `cargo fmt --all --check` and
  `cargo clippy --release --locked --workspace --all-targets --exclude dcmnorm-node --exclude dcmnorm-python --exclude dcmnorm-java -- -D warnings`.
- **Privacy:**
  - No request leaves the page's origin (the Playwright fixtures enforce this).
  - "Nothing about the study is stored" (docs/viewer.md) becomes: only frame indexes are stored. A frame index is byte
    offsets, pixel layout and per-frame rescale/window numbers. It holds no UIDs, names, dates, paths, or any header
    text or bytes, and it is keyed by a SHA-256 hash.
- **Anti-goal (§2):** no copying of whole multi-GB files into memory. After this phase, the only whole-file reads left
  are:
  - files with no File Meta, deflated files, and files with no Pixel Data (`readFileHeader`, `render`);
  - files whose frames `indexFrames` cannot locate (`unsupported: "bitpacked" | "fragments_ambiguous"`).

  Each is bounded by `WHOLE_READ_MAX_BYTES = 1024 ** 3` and fails with a coded error past it. Volumes (MPR/VR) and frame
  stacks are assembled frame by frame through the `frame` op. This holds whatever the file size and whether or not the
  frames' rescale values differ (Task 8). The worker reports every whole-file read, and `stats.wholeReads` counts them.
- Worker count is `min(hardwareConcurrency - 2, 8)`, at least 1 (§5.2).
- Grey output holds **stored values** (u16, or i16 sign-extended from BitsStored, masked exactly as
  `render.rs decode_grayscale_values` masks them). Colour output is **RGBA8**, alpha 255. Slope, intercept, VOI and
  invert travel in `TextureMeta` and are applied in shaders, as today.
- Textures from local files are never gzipped (§5.1). `WasmStudySource` defaults to `compression: "none"`.
- Chromium is the supported test browser. Without `ImageDecoder` (Firefox, Safari), the route falls back to
  `createImageBitmap`, then to wasm, by feature detection.
- Performance gates are checked on the reference laptop with `viewer/bench/` (§13). CI runs only `bench/run.mjs --smoke`.

