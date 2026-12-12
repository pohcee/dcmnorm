# dcmnorm Viewer

A browser-side DICOM viewer built on [dcmnorm-wasm](../bindings/wasm). Work in progress: this
directory currently holds the package scaffold, the wasm sync and the benchmark harness.

## Develop

```sh
bindings/wasm/build.sh          # from the repo root; writes bindings/wasm/pkg/
cd viewer
npm ci
npm run sync-wasm               # copies pkg/ into app/vendor/dcmnorm-wasm/ (gitignored)
npm test                        # node --test test/*.test.js
npm run test:ui                 # playwright test
```

`sync-wasm` fails if `bindings/wasm/pkg/` is missing or the version reported by the built wasm (`version()`) differs from the workspace
version in `../Cargo.toml`. The package version must also match the workspace version.

## Layout

`app/index.html` is the page; it loads `../src/...`, so serve `viewer/` and open `app/index.html`. `src/core/` holds the
DOM-free ES modules (read-seam providers, the index pass, the decode pool and worker, the import engine, viewer-core);
`src/viewer/` the viewer UI (classic scripts); `src/start.js` `DcmnormViewer.start`. Vendored packages live in
`app/vendor/`. `scripts/closure.mjs` (`collectAppFiles()`) lists every file the page loads.

## Starting the viewer

The page starts `DcmnormViewer.start()` on its own (the open screen). A host page that wants to start it itself sets
`data-dv-autostart="false"` on `<html>` or `<body>` (or `window.DV_AUTOSTART = false`) and calls
`DcmnormViewer.start({ provider | source, sink, plugins, branding })`: with a provider (spec section 5.1, e.g.
`new DVProviders.FileListProvider(files)`) or a host's own StudySource the study opens without the pick screen. The
returned session's `close()` tears it down. The full host API, error codes and current limits are in
[docs/viewer.md](../docs/viewer.md).

See [bench/README.md](bench/README.md) for the benchmark harness (`npm run bench`).

## License

Apache-2.0, same as the rest of the repository. See [NOTICE](NOTICE).
