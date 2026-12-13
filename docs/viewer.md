# dcmnorm Viewer

The dcmnorm Viewer is a DICOM viewer that runs entirely in the browser on
[dcmnorm-wasm](../bindings/wasm). You open a folder, some files or a `.zip`/`.tgz` of a study. The files are read and
decoded in the page's own workers. Nothing is uploaded, and nothing about the study is stored.

It shows:
- 2D stacks and multi-frame images, MPR and 3D;
- fusion, hanging protocols and measurements;
- key images, SR, KOS and PDF documents;
- the patient's prior studies from the same files.

It is **not for diagnostic use**.

The code is in [`viewer/`](../viewer). Each release publishes it to the project's GitHub Pages site under `/viewer/`, as
an installable app.

## Run it locally

```sh
bindings/wasm/build.sh          # from the repo root; writes bindings/wasm/pkg/
cd viewer
npm ci
npm run sync-wasm               # copies pkg/ into app/vendor/dcmnorm-wasm/
python3 -m http.server 8000     # any static server whose root is viewer/
```

Then open <http://localhost:8000/app/index.html>. The page loads `../src/...`, so the server's root must be `viewer/`,
not `viewer/app/`.

`node scripts/build-site.mjs --out dist/site` builds the static site as it is published: the page, the manifest, a
service worker and a content-hashed copy of every file the page loads. Serve `dist/site/` and open `index.html`.

Tests:
- `npm test`: the node tests.
- `npm run test:ui`: the Playwright tests, in Chromium.
- `DV_UITEST_SITE=dist/site npm run test:ui`: the Playwright tests against a built site.

## Browser requirements

The viewer needs WebGL 2, module workers (`new Worker(url, {type: "module"})`) and WebAssembly. It checks for each one
by feature detection, not by user agent. A browser without one gets a "this browser can't run the viewer" screen
instead of the viewer.

Opening a folder through the folder picker, and drag-and-drop of folders, work best in Chromium. Other browsers fall
back to `<input webkitdirectory>`.

## Embedding: the host API

A host page has the same markup and scripts as `viewer/app/index.html`. By default that page starts the viewer on its
own, showing the open screen. To start it yourself, turn autostart off before the DOM is ready, in either of two ways:
- set `data-dv-autostart="false"` on `<html>` or `<body>`;
- set `window.DV_AUTOSTART = false`.

Then call:

```js
const session = await DcmnormViewer.start({
  provider,      // a StudyFileProvider: the host's files, opened without the pick screen
  // or
  source,        // a StudySource instance, or { kind, options } for a kind registered with DVStudySource.register
  studyUid,      // with a source: the study to open (default: the newest of source.studies())
  sink,          // the write seam's StudySink (DcmnormViewer.sink()): an object is yours, null is none; left out, an opened provider gets DVSinks.defaultSinkFor(provider) (folder writes, else downloads) and a host source gets none
  // identity: the viewer keeps the name the user gives (asked once, in #dv-identity-modal) in localStorage under
  // "dv-identity-name". plugins.identity ({ current(): {name, id?} | null | Promise }) replaces it: the host's identity is used
  // as is (nothing is read from that key; the modal appears only if current() gives no name).
  plugins,       // { protocolStore?, registrationStore?, reporting?, identity? }
  branding,      // { name?, logoUrl?, helpUrl?, notice? }
});
await session.opened;   // { studyUid } once a study is open
await session.close();  // closes the open screen and the viewer (decode workers terminated, listeners removed)
```

**What to open.** Pass at most one of these:
- `provider`: built-in providers are `DVProviders.FileListProvider(files)`, `DirectoryProvider(handle)` and
  `ZipProvider(file)`, or `DVProviders.providerFor(...)`. A host can write its own, with `list()` and `readable(id)`;
  see `viewer/src/core/providers/`.
- `source`: replaces the built-in local-files source with the host's own, for example a remote one. Its optional
  `ready` promise is awaited. Once passed to `start()` the source belongs to the session: `close()` (or a failed open) calls
  the source's own `close()`, so pass a fresh source to each `start()` rather than reusing one across sessions.
- Neither: the open screen is shown, with the pickers, drag and drop, and files launched with the installed app.

**Plugins.**
- `DcmnormViewer.can(name)` is true for each plugin the host gave. A feature whose plugin is missing hides its UI.
- `protocolStore` replaces the localStorage hanging-protocol store. It implements the methods of
  `DVHangingProtocols.createStore()`.
- `registrationStore` replaces the in-memory registration store. It also turns on "Save registration to study".
  Without it, a sink with `reg` turns that on too: the registration is written as a DICOM Spatial Registration (REG)
  through the sink. After the save the pane shows the saved REG; a later edit of the pair enables Save again, and the next
  REG supersedes the previous one.

**Sinks.** A host's own `sink` implements `store(objects, {signal?, supersedes?}) -> Promise<{stored: [sop], failed:
[{sopInstanceUid, error}]}>` (it never rejects), and optionally `saveDraft(studyUid, draft | null)` / `loadDraft(studyUid)`,
`kind` (`"directory"`, `"download"` or the host's own) and `capabilities` (a set such as `gsps`, `kos`, `sc`, `reg`, `draft`).
- `supersedes` is the union of the supersede lists in the markers of every object in that one call. A sink that acts on it
  (hides or retires the old objects) must apply it only for the objects it actually stored: a failed object supersedes
  nothing.
- A `kind` of `"download"` tells the viewer the objects are not next to the study: it keeps the draft until a later session
  finds them part of the study.

**Save button.** With a sink, the top bar shows Save with a count of unsaved changes. Its menu shows who is saving ("Saving as
Ana · Change…", asked in the name dialog; hidden for a host `identity` plugin without `set()`) and, after a refused save to a
folder, "Download instead". Changing the name makes the previous user's saved records read-only, so they are never saved
again under the new name. After a download the bar says to add the files to the study folder. With `sink: null`, or a host
`source` without a `sink`, the button is not shown.

**Other calls.**
- `DcmnormViewer.session` is the running session, or `null`.
- Only one session runs at a time. `start()` while one is running rejects, so `close()` it first.

### Errors

| What happens | How it is reported |
| --- | --- |
| Both `provider` and `source`, a `source` of neither shape, or an unregistered kind | `start()` rejects with a `TypeError`. |
| `start()` while a session runs | `start()` rejects with an `Error` ("already started"). |
| No study in the provider or source could be opened | `opened` rejects with `code: "DV_NO_STUDIES"`. |
| The provider's `list()`/`readable()` threw, reading failed, the source's factory threw, or its `ready` rejected | `opened` rejects with `code: "DV_PROVIDER_FAILED"`; `cause` is the original error. |
| `close()` before a study opened | `opened` rejects with an `AbortError`. |
| The browser lacks a required feature | `session.supported` is `false`, and `opened` rejects. |

On a coded failure the page also shows the message, and the pickers stay hidden. The session stays current until
`close()`.

## SafeBridge compatibility

The viewer was ported from SafeBridge's local viewer. [`viewer/PORTED_FROM.md`](../viewer/PORTED_FROM.md) records the
commit it came from and the layout map.

**What the viewer reads from SafeBridge:**
- Measurements (GSPS) SafeBridge saved: private creator `SAFEBRIDGE`, ContentLabel `SB_MEASURE`.
- SafeBridge's key-image objects (KOS).

**What it writes:** measurements use creator `DCMNORM VIEWER` and ContentLabel `DV_MEASURE`, in the same private element
slots. Today's SafeBridge reads only `SB_MEASURE`, so it does not show these objects yet. Phase 5 adds that.

**Settings carried over:** on first load, the viewer copies SafeBridge's `sb-*` localStorage keys to `dv-*` (same origin
only). It never overwrites a `dv-*` key.

**Host StudySource:** SafeBridge's remote source plugs in through `DVStudySource.register("remote", factory)` and
`DcmnormViewer.start({ source: { kind: "remote", options } })`. The viewer keeps the capability-gated remote paths:
- lossy render first;
- `mprReformat`;
- movie.

**Not carried over:** SafeBridge's patient-disc pages (`SB_DISC_*`).

## Current limits

- **View only.** The write path (DirectorySink, DownloadSink, saving GSPS/KOS/REG/SR to disk) comes in a later phase.
  Until then, measurements and registrations last only for the page.
- **Multi-window.** There is no multi-window reading station. See `viewer/PORTED_FROM.md`.
- **No WSI view yet.**
- **One study per page.** "Open..." and `close()` do not make the page reusable for another study: "Open..." reloads the
  page, even under a host's provider.
- **Archives.** A compressed `.zip` or `.tgz` entry is held in memory, with no size cap yet. A multi-GB deflated
  archive can exhaust the tab. Stored (uncompressed) zips are read in place.
- **Host readables.**
  - A `{kind: "bytes"}` readable is copied into every decode job, so it suits small files only.
  - `{kind: "opfs"}` needs Chromium 121 or later (read-only sync access handles).
