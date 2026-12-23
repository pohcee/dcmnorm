# dcmnorm Viewer

A browser-side DICOM viewer built on [dcmnorm-wasm](../bindings/wasm): an app of its own, and the npm package
`dcmnorm-viewer` for a page of your own ([docs/viewer.md](../docs/viewer.md)).

## Develop

```sh
bindings/wasm/build.sh          # from the repo root; writes bindings/wasm/pkg/
cd viewer
npm ci
npm run sync-wasm               # copies pkg/ into app/vendor/dcmnorm-wasm/ (gitignored)
npm test                        # node --test test/*.test.js
npm run test:ui                 # playwright test
npm run build:package           # the npm package, in dist/package/
npm run build:licenses          # licenses/dcmnorm-wasm.txt, after a change of ../Cargo.lock (needs cargo)
```

`sync-wasm` fails if `bindings/wasm/pkg/` is missing or the version reported by the built wasm (`version()`) differs from the workspace
version in `../Cargo.toml`. The package version must also match the workspace version.

## Layout

`src/index.js` is the package's entry: `mount(element, options)` builds the viewer in an element of any page.
`app/index.html` is the viewer's own page, whose `page.js` calls it; it loads `../src/...`, so serve `viewer/` and open
`app/index.html`.

- `src/shell/`: what `mount` puts on the page. `markup.js` is all of the viewer's markup. `load.js` lists its classic
  scripts, in order. `viewer.css`, its styles, and `jquery.js`, its private jQuery and Bootstrap, are made from their
  sources.
- `src/core/`: the DOM-free ES modules (read-seam providers, the index pass, the decode pool and worker, the import
  engine, viewer-core).
- `src/viewer/`: the viewer UI, classic scripts; `src/start.js`: `DcmnormViewer.start`, which `mount` calls.
- `src/config/`: the host's config and stores. `src/extensions/`: its extensions; `registry.js` is what they added and what
  happens when one fails, `page.js` draws it. `examples/extension/` is one, and the fixture of their UI tests.
- `src/prepare/`, `src/hanging/`: the package's entry points without a viewer. `src/errors.js`: every error code of the
  host contract.
- `src/classic/`: what the build for a page opened from disk has instead of ES modules and `fetch`.
- `app/css/`: the sources of the styles; `app/vendor/`: the vendored packages. `licenses/`: the licence texts that aren't
  beside what they are of (`rust-std.txt` is kept by hand).
- `types/`: the types of the package, one file for each entry point and `contract.d.ts` for what a host implements.
  `test/types/host.ts` is a host written against them, which a test compiles.

`scripts/closure.mjs` (`collectAppFiles()`) lists every file the page loads.

`scripts/build-package.mjs` builds the package. A new entry point is a line of its `ENTRIES` and a file in `types/`. The
build for `file://` replaces the few expressions that don't work there (`CLASSIC_EDITS`) and fails when one is gone.
`README.package.md` is the package's README.

## Changing the UI

- **Markup** goes in `src/shell/markup.js`. A dropdown or dialog uses `data-dv-toggle`, not `data-toggle`, so that a
  page's own Bootstrap leaves it alone.
- **Styles**: edit `app/css/*.css`, then `npm run build:css`, which confines every rule to the viewer's element in
  `src/shell/viewer.css`. A test fails if that file is out of date; the same goes for `npm run build:jquery`. `position:
  fixed`, `vh`, `vw` and `@media (max-width: ...)` are about that element there, not about the window.
- **Places**: `DV.placeAt(menu, x, y)` puts a menu at a point of the window, seen whole; `DV.reveal(el)` scrolls the
  viewer's own list, where `scrollIntoView` would scroll the host's page.
- **Keys and drops** on `document` may be the host's: `DV.eventElement(event)` is null for those.
- **Scripts**: a new file goes in the list in `src/shell/load.js`. Files share names through the `DV` object
  (`Object.assign(DV, {...})` at a file's end, `DV.name` elsewhere) and put nothing else but `DV*` names on `window`.
  `DV.$` is the viewer's jQuery: it finds and builds only in the viewer's element (`DV.root`); `DV.byId(id)` is
  `getElementById` there.
- HTML text written by a script has no `style=` attribute: a page's policy may refuse it. Use a class, or the element's
  `style` object. In `markup.js` it is fine: `mount` parses it in a `<template>` and sets each one through the `style`
  object. (WebKit still reports a refused inline style for each `<select>` a script makes: its own, none of the viewer's;
  test/ui/fixtures.js allows that there.)
- What is added to `document.body` or `document.head` is on the host's page: add it to `DV.root`. A listener on
  `window` or `document` is removed when the viewer is closed.

## Starting the viewer

```js
import { mount } from "./viewer/src/index.js";
const session = await mount(document.querySelector("#viewer"), { provider /* or source, sink, plugins, branding */ });
```

The returned session's `close()` takes the viewer off the page again. The host API, what the page needs, the error codes
and the current limits are in [docs/viewer.md](../docs/viewer.md).

See [bench/README.md](bench/README.md) for the benchmark harness (`npm run bench`).

## License

Apache-2.0, same as the rest of the repository. See [NOTICE](NOTICE).
