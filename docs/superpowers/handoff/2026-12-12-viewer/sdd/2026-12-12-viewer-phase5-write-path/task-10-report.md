# Task 10 report: Spatial Registration builder on wasm32 + `writeSpatialRegistration`

Status: DONE
Commit: c73c45b `feat(wasm): writeSpatialRegistration (Spatial Registration builder on wasm32)` (on viewer/phase5, not pushed; following the coordinator's later instruction, it has no Claude attribution trailer)

## What was done
- `src/dicom_io/spatial_registration.rs`
  - Added `RegistrationBuildEnv<'a> { date, time, new_uid: Option<&'a dyn Fn() -> String> }`.
  - Added `RegistrationBuildEnv::system()`, native-only, which uses SystemTime (UTC) and `generate_uid`.
  - `build_spatial_registration_in(spec, copy_from, env)` holds the former body. Date and time come from the env, and UIDs come from `env.new_uid`.
  - With no generator and no UID in the spec it returns exactly `InvalidSpec("sopInstanceUid is required here (no UID generator)")`, and the same for `seriesInstanceUid`.
  - It checks the date against `^\d{8}$` and the time against `^\d{6}$` before anything else, otherwise it returns `InvalidSpec`.
  - `build_spatial_registration` keeps its signature and stays gated to non-wasm32. It calls `_in` with `system()`. The `SystemTime`/`UNIX_EPOCH` imports, the `generate_uid` import and `now_date_time` now sit under `cfg(not(wasm32))`.
- `src/dicom_io/mod.rs`
  - `mod spatial_registration` and the `pub use` (now also exporting `build_spatial_registration_in` and `RegistrationBuildEnv`) compile on every target.
  - Only `build_spatial_registration` stays gated, and the tests module stays non-wasm.
- `bindings/wasm/src/registration.rs` (new):
  - `write_spatial_registration_impl(spec_json, copy_from, date, time) -> Result<WrittenRegistration, String>`, where `WrittenRegistration` is `{dataset, sop_instance_uid, series_instance_uid}`. `dataset` is standard JSON with hex keys. `new_uid` is None and no marker is added.
  - The `#[wasm_bindgen(js_name = writeSpatialRegistration)]` export takes `(specJson: string, copyFrom?: Uint8Array)`. It gets the UTC date and time from `js_sys::Date` and throws a `JsError` carrying the error Display, e.g. "invalid spatial registration: ...".
  - The TS `WrittenSpatialRegistration` interface is declared in this module's own `typescript_custom_section`, the way `dicomdir.rs` does it.
- `bindings/wasm/src/lib.rs`: the only change is two lines, `mod registration;` and `pub use registration::{write_spatial_registration_impl, WrittenRegistration};`.
- `bindings/wasm/Cargo.toml`: added `serde_json = "1.0"`. `Cargo.lock` gains only that dependency line.
- `bindings/wasm/README.md`: added the export entry with the F19 note.
- `bindings/wasm/test/smoke.mjs` checks that:
  - a two-FoR spec goes through `writeJson(standard)` and `readJson`, giving SOP Class `1.2.840.10008.5.1.4.1.1.66.1` and Modality REG;
  - ContentDate is today (UTC);
  - there are no odd-group elements;
  - the same FoR throws "already registered";
  - a missing sopInstanceUid throws the exact InvalidSpec text;
  - bad copyFrom bytes throw `copyFrom: ...`;
  - copyFrom from `us.dcm` copies StudyDate and PatientSex.

## Tests (RED then GREEN)
- F20 check: `cargo test -p dcmnorm-wasm --no-run` links natively, so the impl tests are in `registration.rs` `#[cfg(test)]`.
- RED:
  - `cargo test -p dcmnorm --lib spatial_registration` failed with E0432 (unresolved `build_spatial_registration_in`, `RegistrationBuildEnv`).
  - `cargo test -p dcmnorm-wasm registration` failed with E0432 (unresolved `write_spatial_registration_impl`).
- GREEN:
  - dcmnorm spatial_registration: 14/14 pass. The new tests are:
    - `build_in_uses_given_clock_and_uids` (20261212/101500, plus 19991231/235959 to show the clock is not the system's);
    - `build_in_without_uid_generator_requires_uids` (exact messages, plus generator fill-in);
    - `build_in_rejects_bad_clock`;
    - `build_matches_build_in`.
  - dcmnorm-wasm registration: 4/4 pass: `impl_round_trips`, `impl_rejects_same_frame`, `impl_requires_uids_without_a_generator`, `impl_rejects_bad_json_and_bad_copy_from`.
  - `cargo clippy -p dcmnorm -p dcmnorm-wasm --all-targets -- -D warnings` is clean, and `cargo fmt --all --check` passes.
  - `cargo build -p dcmnorm-wasm --target wasm32-unknown-unknown --profile wasm-release` builds.
  - `bindings/wasm/build.sh` (wasm-opt skipped) and `npm test` in bindings/wasm: smoke passes.
  - `cd viewer && npm run sync-wasm && npm test`: 201 pass, 0 fail. `npm run test:ui`: 35 pass.

## Decisions and concerns
- The TS interface sits in `registration.rs`'s own custom section, not in lib.rs's `TS_TYPES`, which keeps lib.rs to two lines for an easier merge with phase 3.
- `cargo clippy -p dcmnorm-wasm --target wasm32-unknown-unknown -D warnings` fails on dead code in `dcmnorm-jpeg` (`WorkerMsg`, `MpscWorker`, ...), which was already there. This change does not touch it, and the brief's clippy command does not cover it.
- `read_dicom_bytes` is lenient: very short garbage such as `[1,2,3]` parses as an empty dataset without meta, so `copyFrom` of those bytes does not throw. The builder then copies nothing. The smoke test uses "not dicom" bytes, which do throw. The behaviour is unchanged core leniency, but worth knowing.
