
- Licence: everything under `viewer/` is Apache-2.0. Third-party licences (Bootstrap, jQuery, Font Awesome, pdf.js) stay
  beside their packages and are listed in `viewer/NOTICE`.
- No request may leave the page's origin. The ported Playwright check stays on for every test.
- No `SafeBridge` / `safebridge` / `sb-logo` / `SB_MEASURE`-as-writer anywhere under `viewer/` except lines marked
  `// compat: SafeBridge` (read-compatibility). Enforced by a test from Task 4 on.
- `viewer/package.json` version equals the workspace version (`Cargo.toml` `[workspace.package] version`, today `0.26.0`).
  The vendored wasm is the one built from `bindings/wasm`, with the same version.
- Keep the `StudySource` action contract and its capability-gated remote paths (lossy-first, `mprReformat`, `movie`,
  `warm`, `textureFirst` false). Do not port `render-socket.js` / `render-bulk-http.js`.
- "Not for diagnostic use" stays visible on the page.
- Chromium is the supported test browser. Firefox/Safari must not break page load (feature detection, not UA checks).

