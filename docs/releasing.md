# Releasing

## Releasing

One GitHub Actions workflow, [`.github/workflows/release.yml`](../.github/workflows/release.yml)
("Build and release"), builds, tests and publishes everything:

- **On every pull request and push to `main`**, it runs the test suite, checks the binding
  packages' metadata (`npm pack` contents, the Maven POMs, the wheel metadata, every version pin)
  and builds every CLI artifact for every platform (archives, `.deb` packages, CLI wheels, each
  smoke-tested), but publishes nothing. The bindings' packages are
  built only for a tag or a manual run; the WebAssembly bundle and a Node addon
  are built on every run too, to check that the wasm texture exports, video decoders (MPEG-2, H.264
  and HEVC) and DICOMDIR writer return the Node binding's bytes (`bindings/wasm/test/texture-parity.mjs`,
  `bindings/wasm/test/video-parity.mjs`, `bindings/wasm/test/dicomdir-parity.mjs`), and that
  pydicom and dcmtk read the DICOMDIR it writes as intended (`bindings/node/test/dicomdir.js` with
  `test/dicomdir/oracle.py`). When the video crate, the test clips or `scripts/video-reference.py`
  change, the `video-reference` job also decodes every clip with FFmpeg in Docker and checks that
  dcmnorm's pixels match (and that FFmpeg decodes what dcmnorm encodes). It is not part of a
  release: no publishing job waits for it, and it does not run on tags. The viewer's npm
  package is checked by the Lint workflow on the same events (its `viewer` job: the package's tests,
  and that it has the licence of every crate in the WebAssembly bundle).
- **On a pushed `v*.*.*` tag**, it also builds the native bindings for the same five platforms plus
  the WebAssembly bundle (`dcmnorm-wasm`), and after the tests and every build pass, publishes:
    - a GitHub release with, for each of `dcmnorm` and `dcmtalk` and each platform
      (`linux-x86_64`, `linux-aarch64`, `macos-x86_64`, `macos-aarch64`, `windows-x86_64`):
      `<name>-<tag>-<platform>.tar.gz` (`.zip` on Windows) plus a rolling `<name>-<platform>.tar.gz`
      "latest" alias, each with a `.sha256`. On both Linux platforms there's also
      `<name>-<tag>-<platform>.deb` (+ alias), built with [`cargo-deb`](https://github.com/kornelski/cargo-deb)
      from each exec crate's `[package.metadata.deb]` and installed for real by the workflow
      before upload, plus `dcmnorm-wasm-<tag>.tar.gz` (and rolling `dcmnorm-wasm.tar.gz`).
    - [`dcmnorm`](https://pypi.org/project/dcmnorm/) on PyPI: per platform, a `cp39-abi3` wheel
      with the `import dcmnorm` module and both CLIs, and a `py3-none` wheel with the CLIs only
      (for Pythons the first doesn't fit). Only when the repository variable `PYPI_PUBLISH` is `true`.
    - [`dcmnorm`](https://www.npmjs.com/package/dcmnorm), its five `@dcmnorm/<platform>` addon
      packages, [`dcmnorm-wasm`](https://www.npmjs.com/package/dcmnorm-wasm) and `dcmnorm-viewer`
      (the [viewer](viewer.md) for a page of your own; also needs `VIEWER_PUBLISH`) on npm
      (`NPM_PUBLISH`), and `com.pohcee:dcmnorm` with
      `com.pohcee:dcmnorm-natives` (one jar per platform classifier) on Maven Central
      (`MAVEN_PUBLISH`), plus relocation POMs from their pre-0.14 names `dcmnorm-java` and
      `dcmnorm-java-natives`. The GitHub release carries the addons, wheels and natives jars too.
      Setup for each registry: [packaging/README.md](../packaging/README.md).
    - the static WebAssembly demo site (`bindings/wasm/demo/`) deployed to GitHub Pages
      (`https://pohcee.github.io/dcmnorm/`), with the dcmnorm Viewer (`viewer/`) built into it at
      `https://pohcee.github.io/dcmnorm/viewer/` and its labeling demo (`viewer/examples/labeling/`) at
      `https://pohcee.github.io/dcmnorm/labeling/`. The samples of the viewer's page (`viewer/app/samples/`) and the labeling demo's
      images are made in the browser: there are no files of them to publish.
    - the `claude-plugin` branch, rebuilt from this release's `plugin/` folder
      (`scripts/update-plugin-branch.sh`): the Claude plugin directory tracks that branch, since it
      downloads a whole ref and this repository is over its size limit. The directory reviews every
      new commit there, so a release that only changes the version numbers in `plugin/` leaves the
      branch, and so the listing's version, as it is (`--force` updates it by hand).
      It waits for the PyPI upload, as the skill installs its version from there. PyPI holds 10 GB for
      a project; when an upload is refused for that ("Project size too large"), delete old releases on
      PyPI or ask for a higher limit, then re-run the failed jobs: both steps carry on.

The Linux CLIs are built in a manylinux_2_28 container and run on any glibc 2.28+ distribution;
the same binaries go into the archives, the `.deb` packages and the wheels.

A crate that is new in the workspace needs one more step: trusted publishing works only for a crate
that exists, so the crates.io job can't publish its first version. After pushing the tag, and before
that job starts (it waits for every build), publish that crate from a clean checkout of the tag with
your own `cargo login`: `cargo publish --locked -p <crate>`. The job skips a version that is already on
crates.io. A new crate that others depend on goes first, one that depends on others of the same release
can't go this way: use the `CARGO_REGISTRY_TOKEN` secret instead
([packaging/README.md](../packaging/README.md), "crates.io"). Then add the crate's trusted publisher on
crates.io, before the next release. `dcmnorm-video` was the last such crate (0.31.0).

To cut a release, run the local helper script:

```bash
./scripts/release-tag.sh patch          # bump types: patch, minor, major
./scripts/release-tag.sh minor --prerelease rc
./scripts/release-tag.sh patch --dry-run  # preview the computed next tag only
```

The version is counted from the latest **stable** tag; pre-releases only count for the next pre-release. With
`v0.31.0` and `v0.32.0-rc.1` there:

| Command | Next tag |
|---|---|
| `minor --prerelease rc` | `v0.32.0-rc.2` |
| `minor` | `v0.32.0`, the release itself |
| `patch` | `v0.31.1`, a fix of the last release |

That fix must be cut from a branch that holds 0.31.0's line only (`git switch -c <branch> v0.31.0`, then the fixes).
Where HEAD holds the pre-release, the script says so: a dry run shows the tag all the same, a real run stops before it
changes anything. A pre-release that would come before one that is there (`beta` after `rc`) is refused.

The script first fast-forwards onto `origin`. It then updates versions in `Cargo.toml`,
`exec/dcmnorm/Cargo.toml` and `exec/dcmtalk/Cargo.toml`, plus the Claude plugin's version, the
version its skill installs and every binding package version (`bindings/node/package.json` and
its loader, `bindings/wasm/package.json`, `viewer/package.json`, `bindings/python/pyproject.toml`, `bindings/java/pom.xml` and
`bindings/java/natives/pom.xml`; `scripts/check-versions.py --set`, and CI fails if any drifts), and refreshes only the workspace's
own entries in `Cargo.lock` (`cargo update --workspace`, so a release never silently upgrades
dependencies). Finally it creates a release commit and pushes both the commit and the version tag
to `origin`, which starts the workflow. The script is non-interactive, so release automation can
call it as its "release" step. If no `v*` tags exist yet, it uses the root `Cargo.toml`
`package.version` as the baseline. Prereleases must use `alpha`, `beta` or `rc` identifiers, the
ones PyPI versions allow (`v0.8.0-rc.1` is `0.8.0rc1` on PyPI).
A pre-release tag (one with `-`) is a GitHub pre-release, never marked "Latest"; npm gets it under
the `next` dist-tag, and the GitHub release's notes say how to install it from there. It isn't published to Maven
Central, which has no pre-releases (it would be the newest version there), doesn't deploy the demo site and doesn't
move the `claude-plugin` branch: all three keep the last release. In DICOM files and associations it has its
release's implementation version name (`DCMNORM_0.32.0`), as the suffix wouldn't fit.

The tag must be pushed with your own git credentials: GitHub doesn't start workflows for a tag
pushed with a workflow run's own token. If a tag ever ends up without a run, start **Build and
release** by hand from the Actions tab with the tag as the ref. A run started by hand publishes no
packages, unless its ref is a tag, but one started from `main` deploys the demo site and the viewer.
