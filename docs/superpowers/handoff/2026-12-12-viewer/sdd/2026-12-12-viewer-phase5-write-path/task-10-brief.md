### Task 10: Rust: Spatial Registration builder on wasm32, and the `writeSpatialRegistration` wasm export

**Files:**
- Modify: `src/dicom_io/spatial_registration.rs`.
  - Add `pub struct RegistrationBuildEnv<'a> { pub date: String, pub time: String, pub new_uid: Option<&'a dyn Fn() ->
    String> }`.
  - Add `pub fn build_spatial_registration_in(spec: &Json, copy_from: Option<&DefaultDicomObject>, env:
    &RegistrationBuildEnv) -> Result<DefaultDicomObject, SpatialRegistrationError>`. It is the current body, with
    `now_date_time()` (its only use, about line 1082) replaced by `env.date` / `env.time`, and `generate_uid()` (about lines
    1056 and 1060) replaced by `env.new_uid`. With `None` and no `sopInstanceUid` / `seriesInstanceUid` in the spec, it
    returns `InvalidSpec("sopInstanceUid is required here (no UID generator)")`, and the same for the series.
  - It validates `date` against `^\d{8}$` and `time` against `^\d{6}$`, else returns `InvalidSpec`.
  - `build_spatial_registration` (signature unchanged) stays `#[cfg(not(target_arch = "wasm32"))]` and calls `_in` with
    `RegistrationBuildEnv::system()` (`SystemTime` + `generate_uid`). The `SystemTime` and `volume_export` imports move
    under that cfg.
- Modify: `src/dicom_io/mod.rs`. `mod spatial_registration` and its `pub use` (`read_spatial_registration`,
  `validate_spatial_registration`, `build_spatial_registration_in`, `RegistrationBuildEnv`, `format_ds`,
  `is_spatial_registration_sop_class`, `SpatialRegistrationError`) compile on every target. `build_spatial_registration`
  keeps its gate, and the tests module stays non-wasm.
- Create: `bindings/wasm/src/registration.rs`, with `mod registration;` and `pub use` in `bindings/wasm/src/lib.rs`. This
  is a shared hot spot with phase 3's exports, so keep the `lib.rs` edit to those two lines plus the TS custom section
  entry.
- Modify: `bindings/wasm/test/smoke.mjs`.
- Modify: `bindings/wasm/README.md`. Add the export to the list, with the note "signature differs from the design sketch
  `(spec, sourceJson)`: it takes the spec JSON and optional DICOM bytes of a fixed-study instance" (F19).
- Modify: `src/dicom_io/spatial_registration_tests.rs`.

**Interfaces:**
- Produces (Rust, natively testable): `pub fn write_spatial_registration_impl(spec_json: &str, copy_from: Option<&[u8]>,
  date: &str, time: &str) -> Result<WrittenRegistration, String>`.
  - `WrittenRegistration { dataset: String /* standard DICOM JSON, hex keys */, sop_instance_uid: String,
    series_instance_uid: String }`. There are no `json` or `data` fields (F16): the viewer re-encodes `dataset` after
    adding its marker.
  - `new_uid: None`: the browser caller supplies the UIDs.
- Produces (JS): `writeSpatialRegistration(specJson: string, copyFrom?: Uint8Array) -> { dataset: string, sopInstanceUid:
  string, seriesInstanceUid: string }`.
  - The date and time are UTC, from `js_sys::Date`.
  - The TypeScript type `WrittenSpatialRegistration` is declared in the custom section, the way `RenderedFrame` is.
  - A bad spec throws a `JsError` carrying the `InvalidSpec` message.

- [ ] **Step 1: Check, then write the failing Rust tests:**
  - First run `cargo test -p dcmnorm-wasm --no-run` (F20).
    - If it links natively, the `impl` tests below go in `bindings/wasm/src/registration.rs` `#[cfg(test)]`.
    - If not, they go in `src/dicom_io/spatial_registration_tests.rs`, calling `build_spatial_registration_in` + the
      JSON writer the impl uses, and `registration.rs` stays a thin wrapper.
    - Record which in the commit message.
  - In `spatial_registration_tests.rs`:
    - `build_in_uses_given_clock_and_uids`: env date `20261212`, time `101500`, `new_uid: None`, spec with both UIDs →
      InstanceCreationDate `20261212`, ContentTime `101500`, the SOP UID is the spec's.
    - `build_in_without_uid_generator_requires_uids`: no `sopInstanceUid` → `InvalidSpec` naming `sopInstanceUid`.
    - `build_in_rejects_bad_clock`: date `2026-12-12` → `InvalidSpec`.
    - `build_matches_build_in`: the existing `spec()` through both functions gives the same `read_spatial_registration`
      JSON, ignoring UIDs and dates.
  - Impl tests:
    - `impl_round_trips`: `write_spatial_registration_impl` → `dataset` parsed with `read_dicom_json_with_options`
      (standard) → `read_spatial_registration` has 2 registrations; the moving item's matrix equals the spec's;
      `"00080016"` is the REG SOP class.
    - `impl_rejects_same_frame`: one FoR for both → Err containing "already registered".
- [ ] **Step 2:** `cargo test -p dcmnorm spatial_registration` (and `cargo test -p dcmnorm-wasm registration` if used).
  Expected: FAIL (does not compile).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Verify:
  - `cargo test -p dcmnorm spatial_registration` (and `-p dcmnorm-wasm registration`): PASS.
  - `cargo clippy -p dcmnorm -p dcmnorm-wasm --all-targets -- -D warnings`: clean.
  - `cargo build -p dcmnorm-wasm --target wasm32-unknown-unknown --profile wasm-release`: builds.
  - `bindings/wasm/build.sh && (cd bindings/wasm && npm test)`, with `smoke.mjs` extended: `writeSpatialRegistration` of a
    two-FoR spec → `writeJson(dataset, {format: "standard"})` → `readJson` has SOPClassUID `1.2.840.10008.5.1.4.1.1.66.1`;
    the same FoR throws.
  - `cd viewer && npm run sync-wasm && npm test && npm run test:ui`: PASS.
- [ ] **Step 5: Commit** `feat(wasm): writeSpatialRegistration (Spatial Registration builder on wasm32)`.

