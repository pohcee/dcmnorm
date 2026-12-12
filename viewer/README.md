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

See [bench/README.md](bench/README.md) for the benchmark harness (`npm run bench`).

## License

Apache-2.0, same as the rest of the repository. See [NOTICE](NOTICE).
