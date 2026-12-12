### Task 4: Rebrand to dcmnorm Viewer

**Files:**
- Modify:
  - `app/local/index.html`: title `dcmnorm Viewer`, logo, help link → `https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md`.
  - `app/local/manifest.webmanifest`: name `dcmnorm Viewer`, short_name `dcmnorm`, icons.
  - `app/css/brand.css` → `app/css/dv-brand.css`.
  - Strings: `viewport-controller.js` ("can't play"), `local-shell.js` (disc label), `viewer-main.js` (support tooltip).
- Create: `app/img/dv-logo.svg`, plus icons derived from `bindings/wasm/demo/favicon.png` (192 and 512 PNG).
- Create: `viewer/src/branding.js`, defaults `{ name: "dcmnorm Viewer", logoUrl, helpUrl, notice: "Not for diagnostic use" }`,
  applied at startup to `[data-dv-brand=name|logo|help|notice]` elements.
- Test: `viewer/test/branding.test.js`.

**Interfaces:**
- Produces: `applyBranding(doc: Document, branding: Partial<Branding>): void`, the default `Branding` object.

- [ ] **Step 1: Failing test** `no SafeBridge names`: walk `viewer/app` and `viewer/src` text files
  (`.js .html .css .json .webmanifest`, excluding `vendor/`). Every line matching `/safebridge|sb-logo|view\.safebridge/i`
  must contain `compat: SafeBridge`. Also `applyBranding sets name/notice`, on a JSDOM-free minimal fake document
  (objects with `textContent`/`setAttribute`).
- [ ] **Step 2:** Run; FAIL (many hits).
- [ ] **Step 3:** Rebrand. Comments that only described SafeBridge history are rewritten or removed; ticket numbers
  (`#1513`) are removed.
- [ ] **Step 4:** `npm test && npm run test:ui`. PASS. The spec also checks that `document.title` is `dcmnorm Viewer` and
  that "Not for diagnostic use" is visible.
- [ ] **Step 5: Commit** `feat(viewer): dcmnorm Viewer branding`.

