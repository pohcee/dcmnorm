## Global Constraints

- Everything under `viewer/` is Apache-2.0. No new third-party code is vendored: the zip writer and the PDF writer are our
  own.
- No request may leave the page's origin. The Playwright fixture's off-origin and console-error checks stay on for every new
  test.
- No `SafeBridge` / `SB_` / `sb-` names under `viewer/`, except lines marked `// compat: SafeBridge`. `branding.test.js`
  enforces part of this. The SafeBridge hand-off note therefore lives in `docs/`, not `viewer/`.
- **Writer identity:**
  - private creator `DCMNORM VIEWER`, written at `(0099,0020)`;
  - so records go to `(0099,2010)` (UT JSON) and the supersede marker to `(0099,2011)` (UT JSON);
  - GSPS ContentLabel `DV_MEASURE`.
  - Readers find the block through the creator (`src/viewer/private-tags.js`, global `DVPrivateTags`), never by slot.
- **Record schema:** the GSPS record JSON keeps SafeBridge's: `{v: 1, saveId, savedAt, by, series, measurements[]}`. The
  marker is `{v: 1, user, set, supersedes: [SOP UIDs], savedAt, empty?: true}`.
- **UIDs:** new UIDs are `2.25.<decimal of a random 128-bit value>`, from `crypto.getRandomValues`. No derived/SHA-1 UIDs.
- **Writes:** DirectorySink writes only `<opened folder>/dcmnorm-viewer/<SeriesInstanceUID>/<SOPInstanceUID>.dcm`.
  - Each UID segment must match `^[0-9.]{1,64}$` and must not be `.` or `..` (exactly the spec rule; no stricter rule,
    F26). Anything else fails that object; it is never rewritten.
  - An existing file is never overwritten, and nothing is ever deleted.
- **Dates and text:** objects carry UTC DA/TM with TimezoneOffsetFromUTC `+0000`.
  - SpecificCharacterSet `ISO_IR 192` is always set: `writeJson` throws on non-ASCII text without it.
  - Bulk values (SC PixelData, EncapsulatedDocument) are VR `OB`: `writeJson` rejects odd-length `OW` bulk.
- **Builder outputs** are `{kind, dataset, sopInstanceUid, seriesInstanceUid, bulk?}`. Only `StoredObject` (spec §5.3,
  made by `encodeObject`) has `seriesUid` (F17).
- **Sink capabilities** are a `ReadonlySet` (spec §5.3), tested with `sink.capabilities.has("kos")` (F11).
- **Plugins:** a plugin the host didn't give hides its UI.
  - `sink: null`, or a host `source` without a `sink`, hides every save action (F4).
- **Browsers:** Chromium is the tested browser. Firefox/Safari must still load and save through DownloadSink. Use feature
  detection (`showDirectoryPicker`, `FileSystemFileHandle.prototype.createWritable`), never UA checks.
- **Every task ends green:** `cd viewer && npm run sync-wasm && npm test && npm run test:ui`.
  - Tasks 10 and 11 first rebuild the wasm (`bindings/wasm/build.sh`; the vendored copy is gitignored).
  - Task 10 also runs `cargo test -p dcmnorm spatial_registration`.

