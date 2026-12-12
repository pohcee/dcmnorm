### Task 3: wasm exports `indexFrames`, `FrameDecoder`, `singleFrameObject`

**Files:**
- Create: `bindings/wasm/src/frames.rs` (+ `mod frames;` in `lib.rs`). Its TypeScript custom section holds exactly the
  `PixelFacts`, `FrameValues` and `FrameIndex` types and `indexFrames`, `frameDecoderSupport`, `FrameDecoder` and
  `singleFrameObject`. The volume and stack exports are Task 8's.
- Create: `viewer/test/wasm-frames.test.js`
- Modify: `viewer/test/fixtures.mjs`, adding:
  - `export function transcodedMultiframe(wasm, ts)`: the 3-frame MR fixture transcoded with `wasm.transcode` to `ts`;
  - `export function repoFile(name)`: the bytes of `../../test/files/<name>`, resolved from `fixtures.mjs`'s own URL;
  - `export function virtualEncapsulated({fragments, fragmentBytes, frames})`: a `{size, read}` source that synthesizes,
    on demand, a Part 10 header plus encapsulated Pixel Data with an empty BOT and SOI-led fragments, without
    allocating the whole file. Task 5 reuses it.

**Interfaces:**
- Consumes: Task 1 and Task 2 Rust APIs; `SourceInput` / `JsRandomAccess` from `dataset.rs` (large reads pass through
  up to 16 MiB).
- Produces: the wasm surface in "Interfaces for later phases". `spans` and the `FrameValues` arrays are `Float64Array`.
  `header` is a `Uint8Array` copy. `decodeInto` takes `&[u8]` and `&mut [u8]`: wasm-bindgen copies `out` back.

- [ ] **Step 1: Failing tests** `wasm-frames.test.js` (vendored wasm, `F.loadWasm()`):
  - `indexFrames reads the header and windows only`:
    - a counting source over `virtualEncapsulated({fragments: 20000, fragmentBytes: 2000, frames: 20000})` (about
      40 MB, never allocated);
    - `method "scan"`, 20,000 spans, `complete`;
    - after the header, reads ≤ `ceil(valueLength / 4 MiB) + 4`, and bytes read ≤ `valueLength + 4 MiB`;
    - for the HTJ2K transcode, `header` equals the source prefix.
  - `FrameDecoder equals exportFrameTexture`, for ts in `1.2.840.10008.1.2.1, .1.2.5, .4.80, .4.90, .4.201` and frames
    0..2:
    - `decodeInto` stored values × `values.slope[k]` + `values.intercept[k]`
    - equal `exportFrameTexture(source, {frameIndex: k, compression: "none"})` payload × rescaleSlope + rescaleIntercept,
      within 1e-9.
  - `colour equals exportFrameTextureRgb`: `F.repoFile("sc_jpeg_baseline.dcm")` and `F.repoFile("wsi.dcm")` frame 0 →
    RGB of the RGBA == `exportFrameTextureRgb` payload.
  - `constructor and decodeInto errors`: PALETTE facts → throws `/^unsupported: photometric/`; a span offset by 2 →
    `/^bad frame span/`; a short `out` → `/^output size/`.
  - `singleFrameObject renders frame k`: `renderFrame(singleFrameObject(header, 1, span, pixel), {frameIndex: 0})` bytes
    == `renderFrame(whole, {frameIndex: 1})`.
- [ ] **Step 2:** `bindings/wasm/build.sh && cd viewer && npm run sync-wasm && node --test test/wasm-frames.test.js`.
  Expected: FAIL (no export).
- [ ] **Step 3:** Implement `frames.rs`, mapping errors to `JsError` with the Rust Display message.
- [ ] **Step 4:** Rebuild, sync, then `npm test`. Expected: PASS (the 76 existing tests plus these).
- [ ] **Step 5: Commit** `feat(wasm): indexFrames, FrameDecoder, singleFrameObject`.

