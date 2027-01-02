# dcmnorm Viewer

The dcmnorm Viewer is a DICOM viewer that runs entirely in the browser on
[dcmnorm-wasm](../bindings/wasm). You open a folder, some files or a `.zip`/`.tgz` of a study, or whole slide files of
the scanners' own formats (Aperio SVS, Hamamatsu NDPI, TIFF, OME-TIFF, Philips TIFF, Leica SCN, Ventana BIF: see
[Vendor slide files](#vendor-slide-files)). The files are read and
decoded in the page's own workers. Nothing is uploaded. (In a page of someone else's that has the viewer built in, the
studies may come from that page's own storage, and what you save may go to it: see [Embedding](#embedding-the-host-api).)
What you save (measurements, key images, a snapshot, a
registration, a report) is written as DICOM files next to the study, or downloaded (see [Saving](#saving)). Apart from
that, the browser keeps a draft of work you have not saved yet, the protocols and the
[saved states](#hanging-protocols-and-saved-states) you make, and, in IndexedDB, a frame index for each file opened: byte
offsets, pixel layout and per-frame rescale/window numbers. A frame index holds no UIDs, names, dates, paths, or any header
text or bytes, and it is keyed by a SHA-256 hash (see [Frame indexes and large files](#frame-indexes-and-large-files)).

It shows:
- 2D stacks, multi-frame images and videos, MPR and 3D;
- fusion, [hanging protocols](#hanging-protocols-and-saved-states) and measurements;
- key images, SR, KOS and PDF documents;
- segmentations over the images they were made from, and tools to draw and change them;
- parametric maps (ADC, Ktrans, T1, a model's attention) in colors over their images, with their values and units;
- whole slide images, DICOM or in the scanners' own file formats, in a deep-zoom viewport;
- the patient's prior studies from the same files.

In a page of your own it can also be a [labeler's tool](#labeling), and [ask a model](#asking-a-model) about the images.

It is **not for diagnostic use**.

The code is in [`viewer/`](../viewer). Each release publishes it to the project's GitHub Pages site under `/viewer/`, as
an installable app, and as the npm package `dcmnorm-viewer` for a page of your own (see
[The package](#the-package)).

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
service worker, its `version.json` and a content-hashed copy of every file the page loads. Serve `dist/site/` and open `index.html`.
With `--idc` the page also opens studies of the [Imaging Data Commons, public buckets and open DICOMweb servers](#the-start-screens-sources).
`--page examples/labeling/index.html` builds the [labeling](#labeling) demo that way, into `dist/labeling/`.

Tests:
- `npm test`: the node tests.
- `npm run test:ui`: the Playwright tests, in Chromium.
- `DV_UITEST_SITE=dist/site npm run test:ui`: the Playwright tests against a built site.
- `DV_UITEST_CPU_THROTTLE=4 npm run test:ui -- ...`: the pages run with their CPU slowed down 4 times (Chromium's CPU
  throttling), to bring out what depends on timing.
- `DV_CONFORMANCE=all npm run test:ui -- test/ui/conformance.spec.js`: the conformance suite over every right and every
  faulty storage there is, each with every case (6 to 9 minutes). Without the variable a run has the right storages, each
  with the cases that its habit can touch, and each fault that the viewer is needed to find, with its own case. No workflow
  sets it: run it after a change to `src/testing` or to the storage source.

## Browser requirements

The viewer needs WebGL 2, module workers (`new Worker(url, {type: "module"})`) and WebAssembly. It checks for each one
by feature detection, not by user agent. A browser without one gets a "this browser can't run the viewer" screen
instead of the viewer.

Opening a folder through the folder picker, and drag-and-drop of folders, work best in Chromium. Other browsers fall
back to `<input webkitdirectory>`.

Storage (localStorage) is optional. Where it is blocked (cookies turned off, a sandboxed iframe), the viewer still opens
and saves; the name you give lasts for the page, and unsaved work is not kept as a draft (the status line says so).

## Embedding: the host API

A host has a page with one element, which the viewer fills, and calls `mount` of `viewer/src/index.js`:

```html
<div id="viewer"></div>
```

```js
import { mount } from "./viewer/src/index.js";

const session = await mount(document.querySelector("#viewer"), {
  provider,      // a StudyFileProvider: the host's files, opened without the pick screen
  // or
  storage,       // a StudyStorage of the host contract: studies that may still be arriving (see below); needs studyUid
  // or
  source,        // a StudySource instance, or { kind, options } for a kind registered with DVStudySource.register
  studyUid,      // with a storage or a source: the study to open (a source's default: the newest of source.studies())
  onOpen,        // what the viewer's "Open..." button does; left out, a storage has no such button, and else it loads the page again
  station,       // a HostStation: the other screens, and a window for each (see "More than one screen")
  sink,          // the write seam's StudySink (DcmnormViewer.sink()): an object is yours, null is none; left out, an opened provider gets DVSinks.defaultSinkFor(provider) (folder writes, else downloads) and a host source gets none
  // identity: the viewer keeps the name the user gives (asked once, in #dv-identity-modal) in localStorage under
  // "dv-identity-name". plugins.identity ({ current(): {name, id?} | null | Promise }) replaces it: the host's identity is used
  // as is (nothing is read from that key; the modal appears only if current() gives no name).
  plugins,       // { protocolStore?, registrationStore?, reporting?, identity? }
  config,        // what the viewer shows and how it behaves (see "Configuration" below)
  stores,        // where the host keeps protocols, registrations, preferences, and who reads (see "Stores" below)
  extensions,    // what the host adds to the viewer: [{ id, activate(ctx) }] (see "Extensions" below)
  branding,      // { name?, logoUrl?, helpUrl?, homeUrl?, notice?, subtitle?, links?, start? } (see "The top bar" below)
  disc,          // { label?, script? }: of a page on a patient disc (see "A page on a disc" below)
  frameIndexCache,    // the built-in local source's frame-index cache: a FrameIndexCache, or false for none (default: IndexedDB)
  wholeReadMaxBytes,  // the largest file the built-in local source reads whole (default 1 GiB; see below)
  persistence,        // "browser" (default) or "none": nothing of a study in the browser's storage (docs/viewer-host-contract.md section 2)
  chrome,             // "full" (default) or "compact": no top bar, its controls at the end of the toolbar's row (section 2 of the contract)
});
await session.opened;   // { studyUid } once a study is open (of a storage: once it is laid out, images may still be missing)
session.on("closed", ({ reason }) => {});  // the element is empty: "closed" (by close()), or why the storage took the study back
session.on("layout-ready", ({ study, ms }) => {});  // how far the study has come: see "Events"; on() gives what takes the listener off
session.contract        // "1.2": the host contract (major.minor) this viewer implements
session.features        // FEATURES, which the package exports: which optional parts of it there are
session.on("layout-changed", (state) => {});   // -> a function that takes the listener off (see "Layout")
session.on("playback", ({ playing, panes }) => {});  // a pane's cine started or stopped (see "Cine")
session.layout, session.windows                // see "Layout" and "More than one screen"
session.configure({ dateFormat: "MM/DD/YYYY" });   // changes the config while the viewer runs
session.statusSlot().append(myControls);           // the host's controls in the viewer's status bar row (section 2 of the contract)
await session.openStudy(uid);   // with a storage: goes on with another study of it (see "The next study"); -> true, or false when the reader stays
await session.close();  // closes the viewer (decode workers ended, listeners removed) and leaves the element empty; -> true, or false when work would be lost or an extension objected, and the reader stays (close({ ask: false }) asks nobody)
```

`mount` builds the markup and loads the styles, the scripts, the workers, the wasm module, the fonts and the images, all
from addresses relative to `src/index.js`. No bundler is needed: serve `viewer/src/` and `viewer/app/` side by side, as
they are here, or the folder of [the package](#the-package), where that module is `index.js`.

**What the page needs.**
- A size for the element, its height above all: the viewer is as large as it, and without a height nothing is seen. The
  whole window is `html, body, #viewer { height: 100%; margin: 0 }`; under a bar of the host's own, for example,
  `body { display: flex; flex-direction: column }` and `#viewer { flex: 1; min-height: 0 }`.
- A content security policy, if it has one, with `script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self' blob:`,
  `img-src 'self' blob: data:`, `font-src 'self' data:`, `media-src blob:`, `style-src 'self'` and
  `connect-src 'self'`. Neither `unsafe-inline` nor `unsafe-eval` is needed, for scripts or for styles.

**The top bar.** On its own page, and wherever `mount` gets none of `storage`, `provider`, `source`, `sink`, `stores`,
`plugins` and `extensions`, the viewer says that the studies come from the person's computer and that nothing is uploaded.
With any of these it can't know that, and says nothing of it, in the top bar, on the start screen or in the status bar.
`branding` has the host's own:
- **`name`**, **`logoUrl`** and **`homeUrl`**, where the two lead. Without a `homeUrl` they lead nowhere, unless `links` is
  true: then to the project. On the viewer's own page `links: false` without a `homeUrl` is nowhere too. `mount` puts
  the name and the logo in its markup before the markup is anywhere: the viewer's own logo is never loaded, so it is
  never seen before the host's.
- **`subtitle`**, the line under the name. Left out or `""`: none.
- **`links`**: true for the viewer's version and the links to the project ("GitHub", "dcmnorm toolkit"), which always lead
  there. Left out, a viewer with a host has none of them. (On the viewer's own page `false` hides them.)
- **`helpUrl`**, where Help leads: else to this page. `null`: no Help.
- **`notice`**: else "Not for diagnostic use".
- **`start`**, the texts of the start screen, where the reader chooses files: `title`, `lead` (the line under it), `folder` and
  `files` (the two buttons), `drop` (the field to drop files on) and `footer` (the last line). One that is left out is the
  viewer's own; `""` is none, but a button always has a text. With a host the viewer has no `lead` and `footer` of its own.

```js
branding: { name: "Host View", links: false, helpUrl: null,
  start: { title: "Your images", lead: "From your visit.", footer: "Questions? Ask the clinic." } }
```

Where the viewer names itself in a sentence ("This series is a video, which Host View can't play"), it is by `name`.

**Info > Diagnostics** always has the viewer's version and a link to its licences, for a study that is open. The licence
texts themselves are in the package's `NOTICE`, `LICENSE` and `licenses/`, which belong with the copy you serve.

**The size.** The viewer follows its element, also when only that changes size, and lays itself out for its width (under
900 px the series are above the images). Its bars, panels, menus and dialogs, and what dims the rest behind a dialog,
stay inside. Over the edge go only what the browser draws itself: the list of a `<select>`, tooltips, and the file and
folder pickers. A reading room wants all of the screen. Tools that don't fit beside the patient's details go into the "More
tools" menu, which scrolls in a low viewer. The patient's name and ID stay at every width: a long name is cut at its end, to 20
characters at least while the viewer has room for that many, and an ID only when it is longer than a whole line. A cut value ends in
"..." and has all of it in its tooltip. The end is that of the direction it is written in: of a right-to-left value that
ends in a long run of Latin letters or digits, the beginning of that run is what is cut.

The page may draw the element larger or smaller, with CSS `zoom` or `transform: scale()` on it or on an element around
it: pointing, measuring, menus and drags stay right, and "True size" is that of the screen. Images are drawn at the
element's own size and scaled by the browser, so a scaled element is less sharp than a larger one, and 1:1 is one image
pixel per pixel of the element's own. An element that is turned, skewed, mirrored or tilted in perspective is refused:
`mount` rejects. One that gets so while the viewer is open takes no press on an image, and says why.

A pane's menu is for what the pane shows when it is opened. It closes when another study, series or overlay comes into the
pane, however that happens. At another image of the same series it stays, but "Mark key image", "Metadata", "Save image",
"Save as DICOM", a registration and an extension's entry then do nothing, and the status line says so.

**What the page keeps.** Everything the viewer draws, its dialogs and menus included, is inside the element, and its
styles apply only there. The page's own rules for elements, svg, pseudo-elements and class names such as `.btn` change
nothing in the viewer; one with `!important`, or with more than one `#id` in its selector, can. Its jQuery and Bootstrap
are its own: the page's `$`, `jQuery` and Bootstrap are neither used nor changed. On `window` it adds only names that
start with `DV` (and `__dv`, for debugging). The page's title and icon are the page's. The viewer's shortcuts work while
the focus is in the viewer or nowhere: a key typed in any other element of the page is the page's, and so are drops on
one. A press anywhere in the viewer moves the focus into it, and a dialog of the viewer takes it when it opens; whoever
goes to an element of the page after that keeps it there. Two things a browser keeps per document, not per element:
the names of the viewer's fonts (all start with "DV "), and the fonts of a PDF that is shown.

**One at a time.** A page has one viewer: `mount` rejects while one is there. After `session.close()` a second `mount`,
on the same element or another, works. From the call of `close()` on, nothing of the closed session is drawn, in the
page or in the next session, also when the source answers late: its requests are left without an answer, and the
source's events are not heard any more.

### Opening a study

What a reader sees when a study is opened is the viewer, at once with its bars, and black panes that get their first
images together (host contract §8.1, feature `quiet-open`): never the start screen, a grey grid or text that comes and
goes. A pane that waits longer than 400 ms has a thin moving line at its foot until its image comes, which once there
stays 400 ms at least; the status row says "Opening the study..." only when that takes more than a second. Files of two
patients bring up the patient chooser at once. The panes wait for each other 300 ms at most after the first could show
its image, and 2.5 s in all; one that waits for a prior isn't waited for. A pane that is still waiting then stays black
with its line, and says nothing, until its image comes or it can't be shown; only once it has waited 10 s does it say what
it waits for, in one message that stays. The same holds for the rest of the session: a pane kept for a prior, or for a
series that its protocol names, and one whose prior's image is still to come, is black with its line, not "Looking for
prior..." or "This image has not arrived yet"; what truly failed (an image, a prior that the host refuses) is said at once.
Until the first images are there nothing else says how far the study has come either: no
count in the status bar or the series list, no "0" studies, no "(No description)" or "Unknown date" for a study whose
header hasn't come. A pane that the hanging protocol leaves empty is plain black; "Drag a series here" is shown only
while the pointer is over it or a series is dragged onto it. The windows on other screens do the same, in the same
frame. The page of the host is best dark from its first byte (`color-scheme: dark` and a dark background in the page
itself).

### The start screen's sources

Without a `storage`, `provider` or `source`, `mount` shows the start screen. `startScreen.sources` says what it offers, and in which order; the first button
is the prominent one:

```js
import { mount } from "dcmnorm-viewer";
import { idc } from "dcmnorm-viewer/sources";

await mount(element, {
  startScreen: { sources: ["files", worklist, idc({ collections: ["nlst"] }), "drop"] },
  branding: { name: "My viewer", start: { title: "Choose a study", files: "From this computer..." } },
});
```

- `"folder"`, `"files"` and `"drop"` are the viewer's own, and what there is without the option. What isn't listed isn't there: without `"drop"` files
  that are dropped on it do nothing. `branding.start` has their texts.
- Anything else is an object of the page's: `{ id, label, about?, title?, icon?, render(panel, ctx) }`. Its button opens a panel, which `render` fills. Several of them
  beside a button of the viewer's own are in one menu, "Open from the web" (`branding.start.others`), at the place of the first; `label` is the name there and
  `about` a few words under it. `title` is
  the panel's (default: the label), `icon` the name of a Glyphicon. What `render` returns is called when the panel goes.
- `ctx.open({ storage, studyUid })` opens a study of a [`StudyStorage`](viewer-host-contract.md), `ctx.open({ provider })` one of files. It resolves with
  the session once the study is open. When it can't be opened the reader is told, the panel is there again as it was, and the promise rejects with the
  storage's error. With `credit`, an element, the status bar says where the study is from. The viewer then says nothing of files of this computer, and work is
  saved as a download, unless `mount` was given a `sink`.
- `ctx.language` is the viewer's language, `ctx.signal` aborts when the panel goes, and `ctx.close()` goes back to the buttons.
- A list that can't be used (a name that there isn't, the same one twice, a source without `label` or `render`) rejects `mount` with a `TypeError`.

The feature is `start-sources`; a viewer without it ignores the option.

**The Imaging Data Commons** (IDC) is a public archive of cancer images. `idc()` searches it, by words, collection, modality and body part, or takes a Study
Instance UID or a link to a study in one of IDC's viewers. No account is needed. Options: `collections` and `modalities` keep it to those, `label` is the
button's text, `api` another address of IDC's API, `dicomweb` one of its DICOMweb service (`null`: it is not asked), and `onOpened({ studyUid, series, read })`
is called when a study of the panel is open, for a page that gives it an address. With `reads: true` a few studies are listed over the search on which a
[reading protocol](#reading-protocols) plays by itself (`read` is its id). The page's policy needs its servers in `connect-src`: `idc.connect` lists them.

- What is searched for is sent to [IDC's API](https://api.imaging.datacommons.cancer.gov/v3/docs), which is a beta. The files come from IDC's public buckets in
  Google Cloud Storage, which have no limit on how much is read.
- The tiles of a slide come from IDC's DICOMweb service by their numbers, up to ten in a request, because its slides' files have no offset table to find a tile with. A file that has one is read from its
  bucket. The service gives a user 15 GB a day. After that, or on a page whose policy doesn't have its address, a tile is looked for in the file, which can take
  minutes for the finest level; the status bar says when the limit is reached.
- A study opens with the first bytes of its files, those of the series on the screen before the others. What the reader looks at comes first, then the rest. Slides are read by the
  [byte ranges](viewer-host-contract.md#35-byte-ranges-on-demand-12) of what is on the screen; the browser keeps those in its private storage until the study is
  closed.
- A segmentation or another derived object over 50 MB (or past 100 MB of them together), and an image over 300 MB, wait for a "Load" button in the status
  bar.
- The status bar also says where the study is from: a link to the study in IDC's viewer, or to the page of its collection for a slide, then the licenses and the
  publication. A study with images of one source and annotations of others has a list of them: title, DOI, license and the series of each.
- The browser keeps the files while the study is open. A private window has less room for them (Chromium's about 2 GB): images past that are marked as failed,
  with that reason and "Try again".
- `idcStudy({ studyUid, series })` gives one study without the start screen: `mount(element, { storage, studyUid })` with its `storage`, and
  `session.statusSlot().append(credit)`.

**An open DICOMweb server**, and **public buckets** of Google Cloud Storage:

```js
import { dicomweb, gcs } from "dcmnorm-viewer/sources";

const sources = [dicomweb({ url: "https://pacs.example/dicom-web", name: "Our archive" }), gcs({ bucket: "our-public-bucket" }), "files"];
```

Neither has a sign-in: a server or bucket that asks for one can't be read. A page that has a sign-in of its own gives the viewer a `StudyStorage` from a source
of its own.

- `dicomweb({ url })`: the address up to `/studies`. Without `url` the reader types one, and the page's policy has to allow it (`connect-src https:`). The
  search takes a patient's name (by its beginning), a patient ID, an accession number and dates. The server has to answer pages of other sites (CORS), with
  `Accept` among the headers it allows.
- A study is listed from the server's metadata, and its objects come whole, as they are stored. That goes for slides too: DICOMweb has no byte ranges. How large
  an object is, is estimated from its pixels, and the large ones wait for "Load" as those of IDC do, unless there is nothing else in the study.
- Nothing is written to the server. Work is saved as a download, or by the page's `sink`.
- `dicomwebStudy({ url, studyUid })` gives `{ storage, studyUid, credit }` for one study without the start screen.
- `gcs({ bucket?, prefix? })` shows a bucket's folders and opens the studies in one, or a file; the two options keep it to one place. Files say which study
  they are of only in their first bytes, so each is read that far, up to 5000 at a time. Slides are read by byte ranges. It opens DICOM files, not archives
  (.zip) or other slide formats. `gcs.connect` has the server for `connect-src`.

### The next study

With a `storage` the session can go on with another study, without a new `mount` and without loading the page again:

```js
try {
  if (!(await session.openStudy(studyUid))) return; // the reader was asked, and stays with the study there is
} catch (error) {
  if (error.name === "AbortError") return; // another study was asked for since, or the viewer was closed
  // error.code: DV_ACCESS_DENIED, DV_STUDY_NOT_FOUND, ... The page says it; the next call of openStudy works
}
```

- **What stays:** the session with its listeners, config, stores, sink, identity and extensions, the windows on other
  screens, the sizes of the panels, and what the reader's preferences keep. The tool goes back to the default one, as it
  does with every series that is opened. The decode workers, with dcmnorm-wasm loaded, and the page's WebGL context stay
  too, with nothing of the study before in them: a worker that was still at work for it is ended and started anew, and
  every texture is deleted. So the next study's first picture comes sooner than after `close()` and `mount`.
- **What goes**, at once and whole: every pane and picture, the patient's details, the series list, measurements, key
  images, findings and the report (as a draft, if it isn't saved), priors, fusion and registrations, a playing movie,
  open dialogs and menus, the documents window, and everything that was being read or decoded. Nothing that answers later
  changes anything.
- **In between nothing is shown.** The next study is drawn only after every window, the page's own included, was seen to
  be blank (it has drawn a frame without the study before); one on another screen that can't show that within a second is
  closed, and the page's own is waited for a second at most (a page that draws no frames is on no screen). The host's listeners of `"study-opening"` have been called before, too.
  **What a host shows of the study beside the viewer, its page's title and an extension's dialog included, is the
  host's to take away in that event.**
- **Then it opens as a first study does:** the hanging protocol and the priors, and the events from `"study-opening"` on,
  with `ms` from this call. A listener that is added later hears of this study only.
- **Work that isn't saved:** as with `close()`, the reader is asked for measurements, key images or a report that no
  draft can keep (the sink keeps none, or writing the draft failed), a save that is under way, and what extensions
  object to with `before("change-study", ...)`. Where a draft keeps the work, it is written and the next study opens
  without a question. `openStudy(uid, { ask: false })` asks nobody. Who leaves keeps the work as the draft of that
  study, where the sink keeps drafts, and finds it when the study is opened again. It never gets into another study. A
  save that had begun goes on and is stored for its own study.
- **Calls that overlap:** the last one wins. The promises of the others reject with an `AbortError`, also one whose
  question the reader answered with "Stay" after the later call came.
- **The study that is open already,** or being opened: nothing changes, no picture goes, and the promise is that
  opening's. One that could not be opened is opened again.
- **A study that can't be opened:** the promise (and `session.opened`, which is always that of the latest study) rejects,
  and the page says why. The one before is gone.

Without a `storage`, `openStudy` rejects with a `TypeError`: close the session and `mount` again.

**"Open..."** in the top bar loads the page again for files and for a `source` of the host's own. With a `storage` the page
is the host's and is never loaded again: the button is there only with the option `onOpen`, a function that is called
for a press on it, for example to show the host's list of studies.

### More than one screen

One page is the viewer's, the owner. It draws into windows that the host opens on other screens, the surfaces: the study
is hung over all of them, each has the toolbar (whose Layout menu is for that screen), and shortcuts work in each. The
host gives `mount` a `station`:

```js
const station = {
  // Every screen that has a part in it. role "primary": the one this page is on; "viewer": gets a surface. Any other
  // role is the host's own window. mmPerPx (millimetres per CSS pixel) is for true size; left out, 96 dpi is assumed.
  screens: async () => [
    { id: "left", role: "primary", bounds, mmPerPx: 0.23 },
    { id: "right", role: "viewer", bounds, mmPerPx: 0.23 },
  ],
  // The window of that screen, or null when the browser blocked it.
  openSurface: async (screenId) => {
    const win = window.open("", `viewer-${screenId}`, "popup,left=1920,top=0,width=1920,height=1080");
    if (win && win.location.href === "about:blank") win.location.replace("/viewer/src/surface/index.html");
    return win;
  },
  focus() {},                          // brings the set to the front; called once after the windows were opened
  onScreensChanged: (fn) => () => {},  // calls fn when screens came or went
};
await mount(element, { provider, station });
session.windows.list();      // [{ screenId, state: "open" | "blank" | "closed" }], the "viewer" screens
session.windows.closeAll();  // closes them; after session.close(), those that no later viewer has
session.windows.focusAll();  // brings them up, the viewer's own window last
// mount(element, { ..., windows: { linked: true } }): one set. Closing one closes all, bringing one up from behind
// another application brings all (moving between them brings none up);
// session.on("windows-closed", ({ reason, screen }) => {}) tells the host (docs/viewer-host-contract.md section 7)
```

- **The page in the windows** is `viewer/src/surface/index.html` (in the package `dcmnorm-viewer/surface/index.html`, the
  file `src/surface/index.html`), from the same origin as the viewer's page. It needs
  `script-src 'self'`, `style-src 'self'`, `font-src 'self'` and `img-src 'self' blob: data:`, loads
  `../shell/viewer.css` beside it, and asks for nothing else. A page of the host's own will do too, if all it has is
  `<script type="module" src=".../src/surface/index.js">`: everything in its body is replaced. Open it without
  `noopener`, and give neither page a Cross-Origin-Opener-Policy that parts them: the viewer reaches into the window.
- **The next study.** `session.close()` leaves the windows open and blank. The next `mount`, on the same page or on the
  page loaded again, takes them over when `openSurface` returns them, which is what opening by name does (above); so no
  window is opened anew, and nothing can be blocked. `session.openStudy` keeps them: `openSurface` isn't called for a
  window that is there, nor `focus()` when nothing was opened. A screen whose window the reader closed stays without one,
  with the bar that says so (linked windows: the whole set is closed, without the bar, and the next study opens them
  again); one that `screens()` doesn't name any more loses its window.
- **Two viewers and one window.** A viewer on another page of the host (a second tab) finds the same windows by their
  names, and takes them: they go blank, the first viewer stops drawing there at once and says in its bar that another
  viewer uses the screen. Only its "Open screen" takes the window back, never a change of the screens: until then a
  viewer that another one took windows from doesn't open any either, also not on a screen that is new. A window that is
  taken back gets what the hanging protocol has for it, not the layout that the reader had made there. A viewer only
  ever closes windows that are its own.
- **Screens that don't show.** Without a window (blocked, failed, closed by the reader) the study is on the others, and
  a bar in the viewer says which screen is missing, with a button that opens it. A window that the reader closes doesn't
  lay the others out again until the next hanging. A screen that the hanging has nothing for gets the current study's
  series that no screen shows; with none left its panes say "Nothing to show here. Drag a series here.", under the
  patient's details. Screens are named by their place ("Screen 2"), never by the host's ids or the windows' names. `screens()` and `openSurface()` are waited for 2 s each; what comes later is used when it comes, and
  of several answers the one to the latest question. For support the console has one line of it, with counts and no
  names: `[screens] 2 other screens: 1 in use, 1 blocked by the browser`.
- **A window that could not be loaded.** When its script or its stylesheet is refused, it is asked for once more; that
  takes 5 s for a window that was there before the viewer asked for it. What hasn't come after 10 s is given up: the
  bar says "did not load", and the window says what it is and what to do, without the patient. Reloading the window
  brings it back, and so does "Open screen": when `openSurface` returns the same window as it was, the viewer loads
  the page in it again. A page that comes after the 10 s is used too. This return without "Open screen" is only for a
  window that the viewer's own page was the last to open (its `opener`): one that another viewer has opened since is
  that one's, and one that the host opens from another page, or whose `opener` it clears, comes back with "Open
  screen" alone. When another viewer uses the window, the bar says so. A window that `openSurface` sends to an
  address, the same or another, is left to that, if that page answers within the 5 s when the window was there
  already. Only the surface page is ever loaded again, and only while its script or its styles are missing: not a
  window with another page in it, nor one that another viewer uses. A page of the host's own in the windows is known
  by its script, `src/surface/index.js` or the package's `surface.js` from the same place as the viewer's. It is empty
  until that runs; it can have such a text in its body.
- **The host's own code may throw.** When a viewer closes, the windows are blank before any function of the host is
  called (what `onScreensChanged` gave, `close()` of a source), and one that throws keeps nothing else from closing. An
  element that is taken out of the page without `session.close()` blanks the windows too; still, call it.
- **The open study stays on the page's own window.** When the viewer picks the hanging protocol by itself, the screens
  change, a window closes or the Layout menu is used, at least one pane of that window shows the study that was opened. A
  pane that the reader filled stays: if there is no other, the window gets one pane more than was asked for. Only what
  somebody asks for takes it away: a protocol that the reader picks or `applyProtocol` names, and `layout.set`.

**Patient safety.** The viewer keeps to these, whatever the host does:

1. Every window shows one patient: the open study, and studies with the same Patient ID and birth date. Both must be
   there in both studies, and no two different issuers of the ID (Issuer of Patient ID), or the other study is refused;
   with surfaces, also in the page's own window. This is checked whenever a study goes in a pane or over one, and four
   times a second for what is on screen, so a header that is corrected counts. A pane that such a study was for says
   so: "Not shown: this may be a different patient (no birth date to compare)". The list of studies says it too, and
   has no pictures of that study. When the header is corrected, the message goes, and a series that the reader had put
   in the pane is there again. A `source` with `samePatient(openStudyUid, studyUid)` decides this instead of the headers
   (see "Host StudySource"), and so does what a `storage` names as related: then only the open study and those are shown,
   and a pane that shows one whose Patient ID, birth date or name is another than the open study's, or isn't there in the
   open study, has that study's own in its top left corner, as has a pane with an overlay of one. Where only that study
   lacks one, the corner says which.
2. A surface blanks itself within a second when its owner is gone, or has another study open than the surface shows. It
   looks five times a second, by itself; it doesn't depend on the owner telling it.
3. All surfaces, and the page's own window, are blank before anything of the next study is drawn in any window. A window
   on another screen that can't show within a second that it is blank is closed.
4. Every window says who the patient is: name, ID and date of birth, as far as the study has them, in the toolbar, or in
   a line of their own where the toolbar doesn't show all of them in full. No image is there before that is. No setting
   takes it away. A study without a name and an ID says that.
5. When the owner is closed, the surfaces close.

**What these can't promise.** The surfaces and the owner are one program: windows of one origin that opened each other run
in one process, on one thread.

- While that thread is busy or hangs, nothing runs in any of them: a surface keeps its last picture for as long as it
  lasts, longer than a second if need be, also when the owner's window is gone. Nothing new can be drawn meanwhile
  either, so no second patient can come beside the first. If the process crashes, all of them go.
- A browser may slow down or freeze a window that can't be seen (hidden, minimised). The rules then hold when it is seen
  again: it covers itself before it is frozen, if the browser says so first (the `freeze` event), and looks at its owner
  before it uncovers. A browser that freezes a window without saying so, and shows it again, shows its last picture
  until the first check has run. No page can prevent that.
- The values are compared as they are. Two patients whose files have the same stand-ins (an ID of "0" or "UNKNOWN", a
  birth date of 19000101) are one patient to the viewer: a source that has such files must not offer one as the other's
  prior.
- A picture that the operating system keeps of a window (a preview in the task bar, a remote session that stands still)
  is out of the page's reach.
- When the host takes longer than 3 s to give back windows that are open already, the next study is drawn without
  waiting for them: rule 2 has blanked them by then, unless the window was frozen.

### Layout

```js
session.layout.get();               // a LayoutState
await session.layout.set(state);    // lays out, and resolves with what was applied
await session.layout.applyProtocol("builtin:mpr-quad");   // a hanging protocol by its id, as the Protocol menu does
const off = session.on("layout-changed", (state) => {});

// LayoutState
{
  screens: [{ screenId: "left", rows: 1, cols: 2, panes: [
    { study, series, sop, frame, view: "stack", state: "ready" },
    { view: "stack", state: "empty" },
  ] }],
  active: { screenId: "left", pane: 0 },
  protocol: { id, name },           // the hanging protocol in force, if one is
}
```

- `screens` has the page's own window first, whose `screenId` is the primary screen's ("main" without a `station`), then
  each surface that shows the study. It is empty until the study is laid out, and after `close()`. Panes go row by row.
- `view` is `"stack"`, `"tiles"`, `"slide"`, `"document"`, `"axial"`, `"coronal"`, `"sagittal"`, `"oblique"` or `"3d"`.
  `frame` is there for a file with several frames, and counts from 0. A plane or a volume has no `sop`.
- `state` is `"empty"`, `"waiting"` (nothing to see yet, also of an image that was withdrawn or removed, or a pane kept for
  a prior), `"ready"` (a picture is shown, of whatever quality) or `"failed"` (the pane says what can't be shown). Of
  tiles it is of the whole page: `"failed"` with one that failed, else `"waiting"` with one that isn't here. A plane or
  a volume is `"waiting"` until it is drawn, with the `view` that was chosen last.
  A pane that fails to follow a change of its images is blank and `"failed"` until the study has been read again.
  While a plane waits, nothing is read from the volume it had: no value under the pointer, no ROI statistics.
  A region on a slice that is drawn from the volume, or on a layer of a stack held with loss or made smaller, has the numbers of
  that image's own stored values, which are loaded for it (meanwhile it has none, and loaded again when they left the GPU): never
  those of the volume or of such a stack. When they can't be loaded it says "No pixel statistics" until the image is shown again.
  An image is drawn from its series' volume only where the volume's slices are the series' images, one for one and as they are
  stored. Where several images are at one position (time points, b-values, echoes), the slices are unevenly spaced or the gantry is
  tilted, each is drawn from its own pixels, and fusion and colour maps show in MPR only. MPR and 3D take, of the images at one
  position, the one with the lowest Instance Number.
  `"partial"` is not given yet.
- `set(state)` lays out the screens it names and leaves the others, which go on waiting for what they wait for. What fills a
  pane last counts, whichever is done first: another `set`, a protocol that is chosen, or a series that the reader puts there
  while the first still loads. The panes it lays out count as the reader's choice. No protocol is in force after it, and `get()`
  names none. What a protocol had begun on the screens that aren't named is finished: a prior that is still looked up or
  still to come is shown in its pane when it is there, and a plane that is being made stays. That ends for a pane that the
  reader fills, and for all of them when a protocol is chosen. Layouts are 1x1, 1x2, 1x3, 1x4, 2x2, 2x3, 2x4, 3x2, 3x3, 3x4 and 4x4 (rows x columns): anything else gets the smallest
  that holds it, or 4x4. `view` can ask for a stack, `"axial"`, `"coronal"`, `"sagittal"` and `"3d"`. Without a `study`
  a series is of the open one. A pane that can't show what was asked (a series that isn't there, another patient's
  study) is `"failed"`. A series that the storage hasn't listed yet, while it is still listing the study, or one that the
  listing names whose headers are still to come, is waited for: the pane is `"waiting"` and shows it when it comes, also
  when `set` was called before any series was there. An image (`sop`) whose header is still to come is waited for too, while
  the pane shows another of the series. Once the reader has done anything with that pane (a press, the wheel, a key, a tool),
  or is in a drag that began before `set`, it stays as it is. An image or a plane that can be shown at once isn't shown
  either when the reader begins before the first picture of the series is drawn. Alt, Shift, Control and Meta alone don't
  count. No protocol hangs the study after `set`. `set` resolves when every pane has its series, or waits for one; the pictures come after it.
- `set` for a screen without a window, as one that another viewer has, resolves without an error and the state that it
  gives doesn't have that screen. No protocol is in force after it, so when the window comes (back) it is empty, with the
  patient's details.
- `set` and `applyProtocol` wait for a study that is being opened, and reject with an `AbortError` once the session is
  closed. `applyProtocol` rejects for an id that there isn't.
- `layout-changed` comes after the layout, what a pane shows (scrolling too) or the active pane has changed, at most ten
  times a second, and never twice with the same state. It carries UIDs and the protocol's name, nothing of the patient.

**Names before the first mount.** `DVStudySource.register`, `DVProviders`, `DVHooks` and the other `DV*` names below are
there once the scripts are loaded. `mount` loads them; to use one earlier, `await load(element)` first (`load` is
exported beside `mount`; it draws nothing).

`DcmnormViewer` below is the running viewer's own API: `DV.DcmnormViewer` on a host's page.

**The viewer's own page**, `viewer/app/index.html`, is such a host: its `page.js` mounts the viewer with the open
screen. There `window.DcmnormViewer` has the same API, with `start(options)`, which is `mount` on that page's element.
To have that page wait for your `DcmnormViewer.start(options)`, set `data-dv-autostart="false"` on `<html>` or `<body>`,
or `window.DV_AUTOSTART = false` before `page.js` runs.

**The samples** of that page are four made-up studies, linked on its start screen: `?sample=organs` (a CT with six segments,
shown on a slice, in two planes and in 3D; on a computer without a graphics card on the slice alone), `?sample=flow` (the CT with blood flow and transit time as a [parametric map](#parametric-maps)), `?sample=plan` (a CT with a radiotherapy [structure set](#contours-rt-structure-sets)) and `?sample=slide` (a small
[slide](#segmentations-on-slides) with a tiled segmentation and its nuclei as [annotations](#shapes-on-slides-annotations)). A bar above the viewer says what to try. Drawing works as on
any study, and Save downloads what was drawn. The studies are made in the browser by `viewer/app/samples/`, so nothing but that code is loaded for them. They aren't offered with a `DV_BRANDING`, on a patient disc, or
when the page is started by `DcmnormViewer.start(options)`, and aren't a part of the npm package.

**The Imaging Data Commons**, public buckets and open DICOMweb servers are on that page's start screen in a build with `node scripts/build-site.mjs --idc`,
which adds `https:` to the page's `connect-src`, as the reader types a server's address; any other page asks no server but its own.
`?idc=<StudyInstanceUID>` opens a study of IDC by its address, with `&series=<SeriesInstanceUID>` for one series on the whole screen. A
study of IDC that is opened from the start screen gets that address, so that it can be passed on. They are the
[sources](#the-start-screens-sources) that any page can have.

**What to open.** Pass at most one of these:
- `storage`: the host's studies by the [host contract](viewer-host-contract.md), also while they are still arriving; see
  [A study from the host's storage](#a-study-from-the-hosts-storage).
- `provider`: built-in providers are `DVProviders.FileListProvider(files)`, `DirectoryProvider(handle)` and
  `ZipProvider(file)`, or `DVProviders.providerFor(...)`. A host can write its own, with `list()` and `readable(id)`;
  see `viewer/src/core/providers/`.
- `source`: replaces the built-in local-files source with the host's own, for example a remote one. Its optional
  `ready` promise is awaited. Once passed to `mount()` the source belongs to the session: `close()` (or a failed open)
  calls the source's own `close()`, so pass a fresh source to each `mount()` rather than reusing one across sessions.
- Neither: the open screen is shown, with the pickers, drag and drop, and files launched with the installed app.

**Plugins.**
- `DcmnormViewer.can(name)` is true for each plugin the host gave. A feature whose plugin is missing hides its UI.
- `protocolStore` replaces the localStorage hanging-protocol store. It implements the methods of
  `DVHangingProtocols.createStore()`. A protocol without panes, or with a pane that isn't an object, is
  damaged; so is one whose `modalities`, `bodyParts` or `descriptions` isn't a list. A damaged protocol is never chosen
  and isn't in the Protocol menu. "Manage my protocols" shows those the store lists, so that they can be deleted.
- `reporting` is the host's own reporting. It replaces the built-in Report tab: with it, the Report tab is not shown and
  the viewer saves no report SR or PDF, and no [measurement report](#measurement-report) of its own. A window of the host's own on another screen is the host's to open and fill: the
  `station` names it with a role other than "viewer" ([More than one screen](#more-than-one-screen)).
- `registrationStore` replaces the in-memory registration store. It also turns on "Save registration to study".
  Without it, a sink with `reg` turns that on too: the registration is written as a DICOM Spatial Registration (REG)
  through the sink. After the save the pane shows the saved REG; a later edit of the pair enables Save again, and the next
  REG supersedes the previous one.

<a id="sinks"></a>**Sinks.** Which sink a session gets:
- `sink` left out: an opened provider gets `DVSinks.defaultSinkFor(provider)`, a DirectorySink when the provider has a
  folder handle and the browser can write files (`FileSystemFileHandle.prototype.createWritable`), else a DownloadSink. A
  host `source` without a `sink` gets none.
- `sink: null`: none. Every save action is hidden.
- `sink: yourSink`: the host's own, for example one that posts the bytes to its server.

`DcmnormViewer.sink()` is the session's sink, or `null`. A sink implements the `StudySink` contract (spec section 5.3):

```ts
interface StoredObject {
  kind: "gsps" | "kos" | "reg" | "sr" | "sc" | "pdf" | "seg" | "rtstruct" | "ann" | "surface" | "pm";
  sopInstanceUid: string; studyUid: string; seriesUid: string;
  bytes: Uint8Array;        // a DICOM Part 10 file, built in the browser
  suggestedPath: string;    // "dcmnorm-viewer/<SeriesInstanceUID>/<SOPInstanceUID>.dcm"; "" for an unsafe UID
}
interface StudySink {
  kind: string;             // "directory" | "download" | the host's own
  capabilities: ReadonlySet<StoredObject["kind"] | "draft">;
  readonly otherStudies?: boolean;   // true: it takes objects of the patient's other studies (studyUid)
  store(objects: StoredObject[], opts?: { supersedes?: string[]; signal?: AbortSignal; sameSave?: boolean })
    : Promise<{ stored: string[]; queued?: string[]; failed: { sopInstanceUid: string; error: string }[] }>;
  onStatus?(listener: (s: { sopInstanceUid: string; state: "stored" | "failed"; error?: string }) => void): () => void;
  saveDraft?(studyUid: string, draft: unknown | null,   // null removes it
    hint?: { base: unknown | null | undefined; last?: true }): Promise<void>;
  loadDraft?(studyUid: string): Promise<unknown | null>;
  saveDraftData?(studyUid: string, key: string, bytes: Uint8Array | null): Promise<void>;   // null removes them
  loadDraftData?(studyUid: string, key: string): Promise<Uint8Array | null>;
  readonly lastDraftMaxBytes?: number;   // it takes a `last` draft of that size as the page goes
}
```

- The viewer writes the draft with the objects in it before it calls `store()`, and gives `store()` copies of the bytes: the sink may
  transfer them. A study closed while `store()` runs takes the answer into its draft.
- `store()` never rejects. Each object is in `stored` (its SOP Instance UID), in `queued`, or in `failed`, with a reason the
  status line shows. One that is in none of them counts as failed.
- `queued`: safe on this computer, not at the server yet. Any kind of object can be. It counts as saved and is in the study at
  once; the bar says "Saving..." until it is settled, and closing the viewer doesn't ask about it.
  - With `onStatus`, only what that says settles it in the session in which it was sent, so a storage may list an object before
    the server has it. Without it, the object is settled when the host's `storage` lists the same SOP Instance UID. A host with
    neither (a `source` that doesn't say what its storage has) leaves the bar at "Saving..." until the study is opened again and
    has it.
  - **A host with `onStatus` tells each new listener, at once, the state of every object it still knows for the open study, the stored
    ones too.** The viewer can't know otherwise what happened while none was open.
  - When the study is opened again, a queued object that the storage lists is shown as stored, without "Saving...". With `onStatus`
    that isn't the last word: its bytes stay in the draft, and a later `"failed"` makes it unsaved again. They go on `"stored"`, when
    a later save supersedes the object, or after 7 days (a `"failed"` in the session in which the 7 days ended still counts). One that
    the storage doesn't list is still "Saving...".
  - An object that failed is never settled by a list. If the host has no `onStatus` and its storage lists the object all the
    same, the bar says so, and the reader saves it again or discards it.
  - `"failed"`: the bar says "Not saved:" and the `error`, which the reader reads, and the object is unsaved work again. Save
    gives `store()` **the same object with the same SOP Instance UID**, so that it isn't there twice if it did arrive: a sink
    must take an object that it has had before. If the reader changed the work meanwhile, a new object goes instead, whose
    marker supersedes the failed one and what that was to supersede.
  - A status may come before `store()` has answered, more than once, and for an object of an earlier session. `"stored"` is the
    last word on an object: a `"failed"` after it is ignored. One for an object of a study that
    isn't open changes nothing on the page; if it was closed in this session, its draft.
    A failure of another user's object goes into that user's draft, who sees it when they open the study.
  - What the host says counts whatever the clock says: `"failed"` beats a draft's "queued", also one from a computer whose clock is
    ahead. Only a later `store()` of the same object is newer than its failure.
  - Until it is settled the draft has the object (see [Saving](#saving)), so `saveDraft` should be there too: with it, what
    failed while the viewer was closed is offered again the next time.
- `capabilities` is a set, tested with `sink.capabilities.has("kos")`. A kind the sink lacks hides its UI: no `kos`, no
  key images; no `sc`, no Save as DICOM; no `reg`, no "Save registration to study" (unless the host has a
  `registrationStore`); no `sr`, no Report tab; no `pdf`, no "Also save a PDF". Without `pm` a map that code made can't be saved. Without `seg` (`rtstruct` for contours, `ann` for shapes on a slide, `surface` for surfaces) segments can still be drawn: they count as
  unsaved, and the Segments tab offers them as a download.
- `otherStudies: true` says that `store()` takes an object of another study of the patient than the open one, by its `studyUid`.
  Only an image (`sc`) is ever that ([which study it goes to](#saving)). Without it every object is of the open study, and
  the Save menu has no "Save images to". The built-in sinks have it.
- `supersedes` is the union of the supersede lists in the markers of every object in that one call. A sink that acts on it
  (hides or retires the old objects) must apply it only for the objects it actually stored: a failed object supersedes
  nothing. The built-in sinks ignore it, since the markers inside the objects carry it.
- `sameSave: true` marks a later `store()` call of the same save (a deferred measurement group, below). A sink that asks
  for permission gives it the first call's answer and does not ask again: the request would be outside the user's click.
- A `kind` of `"download"` tells the viewer the objects are not next to the study: it keeps the draft until a later session
  finds them part of the study. A save gives such a sink everything in one call, so the save is one download. One call
  is not all or nothing: the built-in DownloadSink reports an object whose file path it refuses (a UID that can't make
  a path) as failed and still downloads the others, and its result lists both. The path is made from the series and SOP
  UIDs, which for the viewer's own objects are UIDs it makes (or a series UID already in the study), so in practice they
  all pass that check.
- Without `saveDraft` / `loadDraft` no draft is kept; the work lasts only for the page.
- `saveDraftData` / `loadDraftData` keep what doesn't fit in a draft: the pixels of drawn segments, which the draft names by `key`. Without
  them segments are in no draft, and leaving asks first. More in [viewer-host-contract.md](viewer-host-contract.md) section 10.2.
- `hint` says what a draft was made from, so that a sink whose store is shared can refuse a write over a newer one, and that it is the
  `last` one of a page that goes: [viewer-host-contract.md](viewer-host-contract.md) section 10.2, with an example. Both are optional.

**Identity.** Who saves is the identity plugin's `current()`: `{name, id?}`, `null`, or a Promise of either. The key the
viewer writes (a marker's `user`, a measurement record's `by`) is `(id || name).toLowerCase()`; the display name goes into
the objects (such as the GSPS's ContentCreatorName and OperatorsName, the report's author) and the "Saving as" line. When `current()` gives no
name, the viewer asks once in `#dv-identity-modal`. Give `set(name)` too and the Save menu offers "Change…". Without the
plugin the viewer keeps the name the user types in localStorage (`dv-identity-name`).

**The source after a save.** The viewer hands what it stored to the source through `source.addObjects(storedObjects)`
when `source.can("addObjects")` (the built-in local source does), then re-reads the study's metadata, so the new objects
show at once. `addObjects` resolves to `{added: [sop], skipped: [{sopInstanceUid, reason}], failed: [{sopInstanceUid,
reason}]}`; a stored object it skips as `other_study` is named on the status line. Over a host's `storage` the source asks for
the study's changes first; an object that the storage doesn't list yet is shown from the viewer's own copy until the storage
reports the same SOP Instance UID. The storage's file then takes the copy's place: the object is never there twice, and it
isn't gone in between. What the reader discards is given to the source's `dropObjects(studyUid, sops)`, which both built-in sources
have. Only the object's own study gets it, and it goes with the study when that is closed or taken back. A
host source without `addObjects` shows the
objects the next time the study is opened. Saving still works meanwhile: the viewer remembers what it stored in the
session, so the Save button settles after a save and the next save supersedes the previous one.

**Hooks.** `DVHooks` is where the viewer hands over what the user made, on every change:
`onMeasurementsChanged(records)` and `onKeyImagesChanged(list)`. Add a listener with `DVHooks.add(name, fn)`, which
returns an `off()`; run them with `DVHooks.call(name, ...args)`. A host may still assign `DVHooks.onMeasurementsChanged =
fn`: that replaces the one assigned listener and keeps the added ones. Don't read an assigned hook back and call it
directly, though: the function you read is the assigned one alone, so a direct call skips every listener added with
`add()`. Use `DVHooks.call`.

**Save button.** With a sink, the top bar shows Save with a count of unsaved changes (see [Saving](#saving)). Its menu
shows who is saving ("Saving as Ana · Change…", asked in the name dialog; no "Change…" for a host `identity` plugin
without `set()`), after a refused save to a folder "Download instead", and "Discard 1 object that could not be stored…" (asked
again first, with what is known: that it is nowhere else, that it may have arrived, or that the storage lists it) for an image, a
registration or a host's own object that failed on its way to the server; it leaves the study at once. While a save runs, the button and the menu's
items are `aria-disabled`. Changing the name makes the previous user's saved records read-only, so they are never saved
again under the new name. After a download the bar says to add the files to the study folder. With `sink: null`, or a host
`source` without a `sink`, the button is not shown. Beside it the bar says "Saving..." while something is on its way to the
server, and "Not saved:" with the reason when it didn't get there. The bar is on the viewer's own page: the windows on other
screens have neither the button nor this.

**Other calls.**
- `DcmnormViewer.session` is the running session, or `null`.
- `DcmnormViewer.clearFrameIndexCache()` forgets every stored frame index. It gives `true` when they are gone, and `false`
  when they may still be there: the browser refused its storage, or did not answer within 5 s. It never rejects, so a
  host that clears at sign-out has to look at the value, and to call it again after a `false`. While a study is open it
  is not immediate: that session may still write a few entries under the old salt, which is harmless, since no later key
  can reach them.

### The package

`dcmnorm-viewer` on npm, or `npm run build:package` in `viewer/` (into `viewer/dist/package/`), is the viewer ready to
serve: copy the folder to your own origin, under any path. It has no dependencies, and nothing in it asks for a file
outside it. Keep it out of a bundle: a bundler moves the modules away from the files they ask for, so import `index.js`,
`prepare.js` and `labeling.js` from where the folder is served, by an import map or as `external` (`hanging.js` can be bundled). It has
the version of dcmnorm and dcmnorm-wasm; pin one exact version, since anything that its types don't
name may change in any release.

| Entry point | File | |
| --- | --- | --- |
| `dcmnorm-viewer` | `index.js` | `mount`, `load`, `CONTRACT`, `FEATURES` (this section) |
| `dcmnorm-viewer/prepare` | `prepare.js` | [Preparing without a viewer](#preparing-without-a-viewer); `FEATURES` too |
| `dcmnorm-viewer/hanging` | `hanging.js` | [What to fetch first, without a viewer](#what-to-fetch-first-without-a-viewer); `dcmnorm-viewer/hanging/vectors.json` are its test vectors; `FEATURES` too |
| `dcmnorm-viewer/testing` | `testing.js` | [Testing a host's storage](#testing-a-hosts-storage) |
| `dcmnorm-viewer/labeling` | `labeling.js` | [Labeling](#labeling); `FEATURES` too |
| `dcmnorm-viewer/sources` | `sources.js` | [The start screen's sources](#the-start-screens-sources): `idc`, `dicomweb`, `gcs`; `FEATURES` too |
| `dcmnorm-viewer/overlay-rules` | `overlay-rules.js` | [Text on the images](#text-on-the-images) without a viewer: `validate`, `resolve`, `studyRole`, the viewer's own rules; `FEATURES` too |
| `dcmnorm-viewer/reading` | `reading.js` | [Reading protocols](#the-file) without a viewer: `validate`, `read`, `toSkill`, `BUILTIN`; `FEATURES` too |
| `dcmnorm-viewer/model` | `model.js` | [Asking a model](#asking-a-model); `FEATURES` too |
| `dcmnorm-viewer/surface` | `surface.js` | the page for a second screen ([More than one screen](#more-than-one-screen)), as a module; `dcmnorm-viewer/surface/index.html` is the page |
| none | `classic/dcmnorm-viewer.js` | the viewer for a page opened from disk, below |

The types (`*.d.ts`) are those of the entry points, and of what a host writes by the
[host contract](viewer-host-contract.md): `StudyStorage`, `PreparedStore`, `HostStation` and the others. What this
version of the viewer doesn't use yet is marked so. The codes of `ErrorCode` are in `src/errors.js`.

`LICENSE`, `NOTICE` and `licenses/` have the licence of everything in the package, the crates and the Rust standard
library compiled into the WebAssembly included: keep them with the copy you serve.

**A page opened from disk** (`file://`) can't load ES modules, start a worker from a file or `fetch`. For such a page
`classic/` is the same viewer as plain scripts. Copy that folder and load its one script:

```html
<div id="viewer"></div>
<script src="classic/dcmnorm-viewer.js"></script>
<script>
  DcmnormViewer.mount(document.querySelector("#viewer"), { /* as above */ });
</script>
```

`window.DcmnormViewer` has what `index.js` exports. The script loads `dcmnorm-viewer.css`, `dcmnorm-wasm.js`, for the
first PDF `pdf.js`, and for a `config.language` other than English that language's catalog in `messages/`, from beside it,
with elements, and starts its workers from `blob:` addresses. What differs:
- It needs `DecompressionStream` with `"deflate-raw"`, and no module workers.
- A policy needs `blob:` in `worker-src` and `data:` in `font-src` and `img-src`, as above.
- A PDF is drawn as on a web server, its JPEG 2000 and JBIG2 pictures and the standard symbol fonts included, but a colour
  with an ICC profile is drawn as the device's.
- `prepare`, `hanging` and `surface` are not in it: such a page has one window.

The files may have other names, as a disc with names of 8.3 characters needs. The script can be called anything; its element
names the others, from where the script is (or with a whole address):

```html
<script src="V.JS" data-styles="V.CSS" data-wasm="W.JS" data-pdf="P.JS" data-messages="LANG/"></script>
```

`data-messages` is the folder of the catalogs (each keeps its name, `es-419.js`); without it they are in `messages/`.

The workers, the fonts and the logo are inside these files.

**A page on a disc.** A page that sets `window.DV_DISC_CONTENT` before `mount`, from a script on the disc, has the start
screen say what the disc holds and which drive or folder to choose. A chosen folder that has another disc's DICOMDIR or script is
refused. The script is one line, as the viewer reads it from the chosen folder too:

```js
window.DV_DISC_CONTENT = {"v":1,"discId":"...","fileSetId":"...","volumeId":"...","studies":[{"key":"...","date":"20261101","description":"CT CHEST","modalities":["CT"]}]};
```

`fileSetId` is the File-set ID of the disc's DICOMDIR, and a study's `key` the first 16 hex digits of the SHA-256 of its
Study Instance UID. `mount`'s `disc` has the host's own names:
- **`label`**, what the disc's drive is called: "Choose drive D: (Clinic images)". Default "dcmnorm images".
- **`script`**, where that script is, from the top of the disc; the page is in the same folder. Default "VIEWER/DISC.JS".

```js
DcmnormViewer.mount(element, { disc: { label: "Clinic images", script: "APP/D.JS" } });
```

On a web server use the modules: a browser loads only what it needs of them, and can stream the WebAssembly.

### Newer versions

A page that stays open for days, an installed viewer and a browser's cache can all go on running an older version than the one the site
serves. The viewer looks for that soon after the start and then at most once an hour, while the page is visible. When the site has a newer
version an icon is shown in the top bar (`chrome: "compact"`: in the toolbar's row), never over the images. Its menu says both versions and
has **Reload with the new version**. Nothing is blocked, and the page is never loaded again without the reader or the host asking.

"Newer" is about what **your** site serves, not what is on npm: the viewer reads `version.json`, which the package and the built site have
beside its files (`classic/version.json` for the build without modules), past every cache. Serve it with them. No other site is asked.
Under a bundler, or where each version has a folder of its own, that file says nothing new, so say it with `updates.latest`:

```js
const session = await mount(element, {
  updates: {
    latest: async () => (await (await fetch("/app/version", { cache: "no-store" })).json()).viewer, // "0.62.0", or null
    reload: ({ running, latest }) => location.assign("/app/"), // instead of location.reload()
  },
});
session.on("update-available", ({ running, latest }) => { /* a notice of your own, say */ });
```

The reload asks the reader about work that would be lost, as `close()` does, and closes the session with the reason `"reload"`: don't leave
the page on that one. Then it fetches the viewer's files past the browser's cache (scripts, workers, WebAssembly and styles, as `version.json`
lists them) and loads the page again, or calls `updates.reload`. With `updates.latest` they are fetched only if that `version.json` is of a
newer version: a host with a folder for each version waits for nothing. The installed viewer's new files are stored completely before the study is
closed. If the new version can't be reached the study stays open and the menu says so. If the page still runs the older version afterwards,
the menu says that too, and nothing is repeated.

The windows on other screens stay open. A viewer that finds one with the page of another version loads that page again, once, before it
uses it. In a folder of the old version it stays the old page: let `station.openSurface` give the window the new address.

- `session.updates` has `running`, `latest` (`null` before the first answer), `check()` and `reload()`, which gives `false` when the reader stays.
- `config.updates: false` turns the look-out and the notice off; `session.updates` and `update-available` still work with `check()`.
- **Info > Tell me about newer versions** is the reader's own switch. It is the member `updates` (`shown`) of their
  [settings](#settings-that-travel).
- `VERSION`, exported beside `mount`, is the version of the files.

### A study from the host's storage

With `storage` the host keeps the files, in the browser's private file system, and says which are there. The viewer lays
the study out from what the host knows of it (the headers are enough) and shows each image as it comes. The interface is
section 3 of the [host contract](viewer-host-contract.md#3-storage), `StudyStorage` in the types. It needs Chromium 121 or
later, for read-only access to files that are still in use. The viewer opens no connection for the study and keeps
nothing of it: no frame indexes, and drafts only if the host's `sink` does.

What a reader sees while a study is arriving:
- Before the first images of an open are on the screen none of this is shown ("Opening a study" above). From then on,
  until the host has listed everything and everything is there, the status row says "Loading the study": one line that
  doesn't change with every image (the count, "Loading 212 of 400", is its tooltip, and a thin line under it fills as the
  images come). The panes say nothing of it: a pane whose series is still coming has a thin line at its foot, like the
  one while it waited for its image, until the whole series is there ("Series incomplete: 212 of 400 images" is its
  tooltip); a pane that the hanging protocol left empty is plain dark. In the series panel the study says "Loading 212 of
  400", and each series that is arriving has a thin line that fills. All of it is gone once all is here, the lines also
  once nothing more is on its way. Only a study that is whole says nothing. A corrected header of an image that is here
  takes nothing back and says nothing: the new details are shown where they stand once they are read.
- With failures the status row says so ("Loading the study. Some images failed.", then "3 of 400 images failed"). Its
  label is a button: it lists the images that failed, and why.
- When nothing of the study has come for 20 seconds and not all of it is here, the status row no longer says that it is loading, but in the
  color of a warning what is missing: "1 of 2 images can't be shown. Nothing more has come for a while." So an image of which the host never
  says what became of it isn't missed. It is taken back as soon as something comes. Images that failed are among those counted. A host SHOULD
  say so itself as soon as it knows that it can't read or get an image (`bytes: "failed"` with an `error`, [host
  contract](viewer-host-contract.md#3-storage)): the reader is then told at once, with the reason.
- While the browser says that it is offline: "Offline. 3 series not loaded.", as long as something is missing. A lost
  connection that the browser doesn't know of shows in the reasons the host gives. A source that isn't a storage, and
  says that its connection is gone, has "No connection to the images". A connection that works is never mentioned.
- These are read aloud in a few words, politely and only once a state has lasted a second: that the study is loading,
  that images failed, that nothing more comes, that the viewer is offline, that the study is loaded. The counts aren't, but for the images
  that can't be shown.
- An image that isn't there is named in its pane ("Image 3 of 40 has not arrived yet"); no other image is shown instead,
  nor the measurements of the one that is missing; a tile says it in its place, and the other tiles stay as they are. The
  frames of a multi-frame object are shown as soon as they are there. MPR, 3D and fusion wait for the whole series; a pane
  that was fused says what fusion waits for.
- An image that failed is said on its pane, with the host's message, and counted on its series and study, until it comes. One whose bytes
  are all here and that doesn't decode is failed as well, until the host replaces it: "Image 2 of 40 could not be shown:
  its pixel data can't be decoded". What the decoder said is in the tooltip and in the console,
  never in the status bar.
- Pane and series say why ("the server did not answer"), with **Try again** where that can change something: a header or
  a file of the host's that the viewer couldn't read is read again, and what the host failed for good is asked of it
  once more ([contract](viewer-host-contract.md#4-demand-what-the-viewer-is-waiting-for) 1.1, not of a storage that says
  "1.0"), until it answers or for 30 s, after which it is failed again with the host's last reason; the series panel's
  button does that for all of the series'. Nothing asks again by itself. There is no button for what the host refuses
  (`DV_ACCESS_DENIED`, `DV_STUDY_NOT_FOUND`), for data that is damaged, nor for what the host is already `retrying`
  ("Trying again." after its reason).
- A pane lower than 220 px has no room for its note, the reasons and the button without covering its own lines and
  controls: it shows a small button in its top right corner instead, whose name and tooltip say all of it and which
  tries again where that can help. The series panel has the whole text.
- An image that the host withdraws or replaces goes from the screen at once, with all that was made of it (volumes,
  thumbnails, measured values, an open histogram, the dialog of Save Movie), and is drawn again from its new bytes. A fused
  series has to be fused again.
- An image that the host removes leaves its series: counts, MPR and fusion are of the others. A pane that shows it says
  that it was removed, and goes on from between its neighbours.
- A report, a key object selection, a presentation state or a PDF is shown only as what it is now: a report's words come
  from its header, and where the host gives no header, or gives one that changed, the old words are gone in the event
  itself and the pane says "This report has not arrived yet". If it fails or is removed the pane says that ("Report 2 of 3
  was removed from the study"), and the series' other reports are a step away.
- A corrected header changes the patient's details wherever they are shown, also in an open metadata dialog.
- The documents window says the same of the study and of a document that isn't there.
- Images and series that are added take their places; the image on screen, its window, its zoom and the measurements stay.
  Panes that the hanging protocol left empty are filled when their series comes.
- A pane whose hanging protocol names its series (a modality, side, view, plane, body part or description) shows that series
  and nothing else: while it isn't there it stays dark, and only once all of the study's series are known (listed, and each
  with a header) does it take the protocol's fallback. Panes whose series is there show it at once. After 15 seconds of
  waiting the study counts as complete; a series that comes within 5 seconds of a fallback showing still takes its pane,
  unless the reader has clicked, scrolled or pressed a key anywhere in the viewer, in any window, since the fallback began
  to load. After that a fallback stays. A pane that waits is `"waiting"` in `session.layout`. A pane that waits, or is
  kept for a prior, says nothing of how much of the open study has come: it is black with its line ("Opening a study").
- Under a protocol that names no series ("Single series") the first pane waits in the same way while only documents of the
  study are known (a report whose header came before the slide's): what opens doesn't depend on which came first. A document
  that is shown after the 15 seconds, because no image had come, gives way to the first image however late it comes, until
  the reader has done anything in the viewer.
- A protocol that names no series hangs the stacks with the most images first, by how many they will have where the source says that
  ([`expected.series`](viewer-host-contract.md#31-snapshot)), so that the same ones are hung whatever is listed first. A pane keeps the series it has when
  another turns out to be larger, and no series is hung twice. Series of single images saved as Secondary Capture (a workstation's color maps and reformats) come
  after those that were acquired. Of a PET/CT it hangs both scans: while the panes so far show only one of them, the largest stack of the other comes before a second PET (one without
  attenuation correction) or a second CT. A radiotherapy dose is hung only when the study has nothing else.
- A series that is opened while its images are still being listed is shown from its first image, and nothing of it before, where the source says how many images the
  series has (`expected.series`): the pane is black with its line until that image is known (one numbered 1, or the whole series is listed) and here. After 5 seconds,
  or when the reader clicks or scrolls in the pane, it shows what there is. So does a pane of a source that gives no counts, at once.
  A pane that shows another image goes to the first one when that is here, within two minutes, and only while the reader has done nothing in the pane and gone to no
  other image. An image that was asked for (a link in a report, a saved view, a layout that names it) stays, also while the pane still waits for it.
  An image that is on the screen is not drawn again because more of its series came.
- Of a study in a public bucket or the Imaging Data Commons the headers come first: one of each series, those of the series that are shown, then the others with the
  images on the screen beside them. The other images are fetched once all headers are here.
- A slide opens once the study's list is complete and all of its files are here. Until then its pane waits, and what it says
  after 10 seconds is "Images of this slide are still arriving"; "No slide image in this series" is only said once nothing
  more of it is to come.
- All of it holds for the windows on [other screens](#more-than-one-screen) too, at the same moment.

Nothing on an image, in a menu or in the status bar says that a picture is reduced or not yet in full quality, also for files from
disk. Nor are there settings for the viewer's caches.

**Compressed with loss.** An image that lost something to compression before the viewer got it has the word **Lossy** under its zoom,
on a slide beside the magnification: its header says so (Lossy Image Compression, (0028,2110), is `01`, which stays when the file
is decompressed later), or its file has a transfer syntax whose process loses something (JPEG Baseline and Extended, JPEG-LS
near-lossless, MPEG-2, MPEG-4 AVC and HEVC in either form, JPEG XL recompression of a JPEG). A syntax that may be lossless or lossy (JPEG 2000 `.91`/`.93`,
JPEG XL `.112`, High-Throughput JPEG 2000 `.203`) gives the word only with that `01`; a lossless one (JPEG Lossless, JPEG-LS lossless,
the lossless-only JPEG 2000, JPEG XL and HTJ2K syntaxes, RLE, deflate, uncompressed) never does by itself. A plane and a 3D view have it when any image of
their series has, tiles when any that is shown has. Another image has no such word. A fused series isn't looked at: the word is about
the pane's own.

<a id="two-values"></a>**Two values.** A mask that a program saved as CT or MR images (a lesion, a vessel tree) often keeps the window of the scan it was drawn
on. Its two values, 0 and 7, say, are then the same gray, and the series looks empty. A series of which every image that was decoded holds no more than two values
in all (at least 16 images, or all of a shorter series) is shown with a window of those two instead, black and white, when its files' own window leaves less than a
tenth of the grays between them. The pane says **Two values** near its top; the tooltip, and a click, say which and why, with a button to the image that holds most
of the mask. When the pane opened on an image that holds nothing of it and the reader has done nothing there since, it goes to that image by itself once all images
are decoded. A window that the reader, a protocol, a saved view or a presentation state gives counts before it, and nothing is said then. One picture with a third value ends it,
so a scan never has it. The files, their values and what is measured on them stay as they are. MPR, 3D and thumbnails keep the files' window.
`source.seriesValues(studyUid, seriesUid)` gives `{ low, high, seen, marked }` for such a series, or null.

<a id="image-data-missing"></a>**Image data missing.** A JPEG 2000 or HTJ2K image whose file lacks part of its data (tile-parts that were lost before it was
stored) is shown, as what is left may be needed, with **Image data missing** near the top of the pane. The words' tooltip, and a
click on them, say more: areas may be blurred or blank, and detail may be lost. A frame has them when that frame lacks data, a
plane and a 3D view when any image of their series does, tiles and a slide when any that is shown does. Nothing turns them off. An
image that lacks only its end marker is whole and has no such words. An image that is cut off before its first tile-part ends
has nothing to show, and is an error. A fused series isn't looked at.
<a id="uncertain-images"></a>In the same place the pane says **Colors uncertain** for an RGB image whose JPEG 2000 codestream has one component of 24 bits: the three
colors are packed into one number, which DICOM doesn't have, and red and blue may be swapped. Red is taken from the high byte. An image that is gray
everywhere looks the same either way and has no such words. And **Values uncertain** for an image with samples that need more bits than its header
has (BitsStored): they are shown as they are stored, but the window and what is measured may be off. When all samples fit, nothing is said.
Of several faults, missing data is named first, then the colors.
`source.frameWarnings(studyUid, sopUid)` gives `[{frameIndex, warning}]` for the frames decoded so far, or null: `warning` is
`"image_data_missing"`, `"completeness_unknown"`, `"color_order_uncertain"`, `"bit_depth_uncertain"` or `"end_marker_missing"`, as dcmnorm's `FrameDecoder.warning`. A source of a host's own that has this
method (it is optional) gets the words too. The textures of the source say the same: `texture.warning`, a stack's
`texture.layerWarnings`, and a volume's `texture.sliceWarnings` in the order of its slices. Assets that were
[prepared](viewer-host-contract.md) with an earlier version say nothing of it: prepare those of JPEG 2000 images again.

**Diagnostics.** For whoever looks into a slow study, **Info > Diagnostics** opens a row above the status bar: how long
the start, the headers and the last image took, how many frames came out of prepared assets and how many out of files,
and how much of each series can be shown at once. In a viewer narrower than 900 px or lower than 560 px (the element's
size, not the window's) it takes the place of the series panel instead, and the panes keep their room; with no series
panel it is a low row that scrolls. It is off until the reader turns it on, and off again in the next
session. There is no option for a host to open it: a host has the [events](#events), with their `ms`. Where `tools.hide`
has both `metadata` and `histogram` there is no Info menu, and so no Diagnostics and no settings to export or import.

The prior studies are those that `related()` names, whenever it answers. A call that failed is made again, and so is
opening a prior that failed (not one that the host refuses): until then the pane that waits for the prior says what
failed, never that there is none. When the host refuses a prior (`DV_ACCESS_DENIED`, `DV_STUDY_NOT_FOUND`), the next one
that fits is hung in its place, and its pane says so beside the date: "PRIOR 2023-03-05 (a newer one can't be shown)",
with the host's words in the tooltip; with no other to hang, the pane says them itself. A prior that has nothing stored yet keeps its pane, black with its line, until its
first series comes, and says so once it has waited 10 s; one that has no images says so at once. The host decides who is the same patient: only the open study and what `related()` named for it
are shown. Where a prior's Patient ID, its issuer, the birth date or the name isn't the open study's, the prior's own
stand in its pane (also where it is overlaid, and on another screen) and in the documents window, with what differs
("Not as in the open study: Patient ID, name"). The list of studies has a short warning in the same cases, "Patient
details differ", or "Check patient details" while no header of the open study is here. A mouse on it, the keyboard or a
tap opens a box with each of these details as the open study and this one have it; a click or tap keeps the box until the
next one, one elsewhere or Escape. A name that differs only in case, spaces or
carets at its end is the same. A Patient ID, birth date or name that the prior has and the open study lacks stands there
too, at once, as nothing else on the screen would say it: it is called different once a header of the open study is
here, and before that (or where its headers can't be had) the prior's own details are there without those words. One
that the prior lacks and the open study has is said in other words and in no warning colour, in the same places: "Not
said in this study: birth date", once a header of the prior is here. It never has the open study's value, and is the
only line where nothing else differs. In the list of studies it is a line only then, and else a row of the box. An issuer that only one of them has is neither. In a pane too low for every line
these come first: a row for the patient, whole in its tooltip, one for what differs and one for what isn't said, which
wrap where the pane is narrow.

What the viewer doesn't take from a host:
- `open()` that hasn't answered in 30 seconds: `opened` is rejected with a code; for a prior its pane says so and it is
  asked for again. Other calls that fail are made again. One that stays silent is given up after 30 seconds. A file that
  is being read holds up no other image meanwhile, but headers are asked for by one call at a time: one that became ready,
  or was corrected, waits until a silent `headers()` is given up, up to 30 seconds, and as long again each time that call
  is made again and stays silent.
- A header or a file of another object or study, or of another patient ID than the summary's: the image is failed and says
  why. A file is compared where the host gives no header for it. While a correction is under way (one of header and
  summary has the new ID already) the other is waited for; meanwhile the study isn't whole, and nothing says the old
  patient once the summary names the new one.
- A `headers()` call that fails: the rest of its headers is asked for by smaller calls, so one that the host can't give
  keeps no other away. That one's image is failed and is asked for again.

When a study is `revoked`, the one opened or a prior, the session ends: in the event itself the element is emptied, the
windows on other screens are blank, the documents window is empty and closes, the workers are ended (with them every
open file) and the textures dropped; then `closed` is told, with the reason. Nothing of the study can be seen any more
when a panel's `unmount()` is called. Nobody is asked whether the reader may leave, no extension and not the reader. What
wasn't saved is in the draft: the last change of it may reach the sink's `saveDraft` just after `closed`, and nothing else of
the study is written. Whether drafts outlive a study that was taken back is the host's to decide; one that is deleted stays
deleted, as a later `onStatus` only changes a draft that is there. The viewer itself says nothing of it, so what a reader is
told after `storage-cleared` (nobody was denied anything) is the host's to say. If the study is opened again, `open()` decides:

- `DV_ACCESS_DENIED` or `DV_STUDY_NOT_FOUND`: `opened` is rejected with it and the page has the host's message and
  nothing of the study, nor "Try again". A prior's pane says "The prior study can't be shown: ..." with the host's
  message. Neither is asked for again by itself.
- `changes()` that throws one of the two ends the session as `revoked` with the reason `access` does: the event may have
  been lost.

`demand()` gets what the viewer is waiting for, as one list that replaces the one before: the first
image of every pane (`interactive`), the series panel's pictures (`thumbnail`), then (`visible`) the images the reader will
scroll to, in the direction of the scrolling, and the rest of the shown series, and last the series that is shown next (`next`).
A pane that shows a plane, 3D or a slide needs its whole series, one that fuses two series needs both: they come right after
the pictures. Only what the host has yet to bring is in it: no object whose bytes are
`complete`, and none that failed for good. It comes at most every 100 ms, not at all when nothing changed, and empty
when the viewer closes.

**Slides by byte ranges** (contract 1.2, [§3.5](viewer-host-contract.md#35-byte-ranges-on-demand-12), feature `ranged-reads`).
A host that can bring any byte range of an object sets `onDemand: { bytes: true }` on the handle that `open` gives. The
viewer then never asks for a whole slide image: it asks for the first 64 KiB of each level (its header), then for the offset
table or the item headers it needs to find a frame, then for the frames of the tiles a pane draws (`interactive`) and of the
tiles it loads ahead, around the view and of the next slide in the tray (`next`). A demand item is `{ sop, ranges:
[[offset, length], ...], priority }`; a tile that leaves the view, or a request that was cancelled, is left out of the next
list. The host writes what it brings as parts of the object with holes between them, sends `changed`, and may raise the
instance's `received` so that the viewer sees the new bytes. In the viewer's tests a 16384 x 12288 px slide in 256 px JPEG
tiles (4 levels, 5.5 MB) drew its first view after 155 KB, 2.8 % of it. With `rest: false` beside `bytes: true` the host says
that it brings no more of a slide than is asked for, so the study counts as loaded once the slides' headers are there (feature `start-sources`). With `frames: true` and `frames()` (contract 1.5, feature `frame-reads`) it also brings
single frames by their number, which the viewer asks for where a file has no offset table: such a file would have to be walked from its beginning. Other objects, and every object of a host without
`onDemand`, are demanded as before. `createFakeStorage({ onDemand: { bytes: true } })` (`dcmnorm-viewer/testing`) is such a
host, with the bytes it brought in `study.fetched`.

`prepared` is asked for what `dcmnorm-viewer/prepare` makes: the index of a series before its files are read, the
pictures of the series panel, decoded frames and volumes. The pixels are the same with and without. Each asset is
checked against the instances as they are now; one that is of an older version, cut short, of another format or of
another size, place or kind of samples than the headers say is not used, and the viewer makes that part itself. The same
goes for one that isn't found and read within a second; the store is then left alone for five. What it made itself it
offers with `put`, when it has nothing else to do. A store that has nothing (`get` answers `null`, `put` answers
`"declined"`) is always right.

### Events

`session.on(name, listener)` tells how far the study has come:

| `name` | When | With `study` and |
| --- | --- | --- |
| `study-opening` | A study was asked for | |
| `study-laid-out` | The series and the panes are there, images may not be, nor the priors | |
| `first-image` | The first pane shows its image | `ms` since `study-opening` |
| `layout-ready` | Every visible pane shows its image, in all windows | `ms` likewise; `priors`: the UIDs of the other studies that have a pane |
| `study-complete` | Every object can be read, none failed | `instances` |
| `study-incomplete` | Loading ended with failures that are not tried again | `failed`: their SOP Instance UIDs |
| `study-changed` | Objects joined a study whose list was complete, or were replaced | `added`, `replaced`: how many |

`first-image` and `layout-ready` come once, after the frame with the image was presented. The image is the stored one; a
source of the host's own that gives a rendered picture first (`render`) is told for that picture. A pane without a
series doesn't count, nor does one in a window that can't be seen (minimized, or a tab in the background); with one that
waits for a prior or can't show its image the layout isn't ready. Nor is it while a window on another screen is still
being opened, until that shows its images or is given up: it is blocked or closed, its page hasn't loaded after 10
seconds, or the host hasn't given the window after 10 seconds. The event then comes for the panes there are, and doesn't
come again for a window that is opened later. `study-complete` and `study-incomplete` are also told
of priors, and again when a study changed.

With a storage each event also has `series`, how many series of the study are known so far, and `bytes`, the size of those of its
files that are here (both but for `study-opening`, when nothing is known yet); and `prepared`, `source` and `waited`: how many
frames came from prepared assets and from their files so far, and how many of them had to be waited for. With prefetching at
work `waited` stays 0, and with everything prepared `source` does.

There are only UIDs, counts and times in these events. A listener is called by itself, later than what it tells of: what it
throws goes to the console, and nothing in the viewer waits for it. Listeners may be added after the event: `mount`
resolves when the study has been asked for already, so a new listener first hears the last event of its name for each
study, if that is still so (not `study-changed`). Listeners that are added together hear those in the order in which
they happened.

**What the reader does.** These tell of the study that is open what an [extension](#extensions) can read, with extensions or
without, and have all of it, so nothing has to be asked for:

| `name` | With |
| --- | --- |
| `annotations-changed` | `{ study, annotations }`: the list of [measurements](#measurements-as-values) |
| `key-images-changed` | `{ study, keyImages }` |
| `segmentations-changed` | `{ study, segmentations, changes }`: the list as `segmentations.list()` gives it, and what was done since the last time, `[{ segmentation, segment?, what, by }]`: `what` is `"added"`, `"removed"`, `"mask"`, `"properties"` or `"visible"`, and `by` is `"reader"` or `"code"` |
| `active-segment-changed` | `{ segmentation, segment }`, what the reader draws now, or `null` |
| `parametric-maps-changed` | `{ study, parametricMaps }`: the list as [`parametricMaps.list()`](#maps-from-code) gives it |
| `objects-changed` | `{ study, objects }`: what the study has [beside its images](#on-this-image), as `objects.list()` gives it, when one came, went, or was turned on or off |
| `tool-changed` | What the left button does in the active pane: `{ study, tool }`, as an extension's `tools.current()` |
| `reading-changed` | Where the reader is in a [reading protocol](#reading-protocols), as `session.reading.state()`; `null` when it ended. Not told to a listener that comes later |
| `view-changed` | What the active pane shows: `{ pane, study, series, sop, frame, window, layout, view }`, as `view.state()` |

```js
session.on("annotations-changed", ({ study, annotations }) => panel.show(study, annotations));
session.on("view-changed", ({ study, series }) => panel.mark(study, series));
```

A new listener is first told what there is once a study is open, and so it is of each next study. After that it is told when
something is different from what it was told last, in a turn of its own, several changes of a turn once. `view-changed` comes for
each step while the reader scrolls or drags. Nothing comes after the session is closed, nor of a study that `openStudy` has
left. Each listener gets its own copy. These do have what the reader wrote (`text`), so treat them as the study's data.

### Control from the page

What the reader does with the toolbar and the keys, the page can do too (feature `pane-control`): for dictation, a foot pedal, a button
of the host's. A pane is named by its number, as `session.view.state().pane` has it: the main window's first, then those of
the other screens; without one it is the active pane, on whichever screen. The viewer needs no focus for any of this.

```js
await session.view.open({ series }, { pane: 1 });      // in that pane, which becomes the active one
session.playback.start({ pane: 1, fps: 5 });           // through the time points of a scan, or the frames of an image; also in MPR and 3D
session.playback.state(1);                             // { playing, canPlay, of: "time", index: 3, count: 10, fps: 5 }
session.playback.stop();                               // all panes; { pane: 1 } for one
session.commands.run("measure-length", { pane: 0 });   // what its key does
```

`commands.run` takes every name that `config.shortcuts` takes, and an extension's command as `"<extension>/<command>"`, and answers whether the command was for what the pane shows. What the config switches
off does nothing here either, and a name that is no command's throws a `TypeError`. `playback.start` answers `false` when there is nothing to play.

### Testing a host's storage

A storage can be wrong in ways that the viewer can't see: one that gives an object's new bytes under the old `content`
leaves the old image on the screen. `dcmnorm-viewer/testing` has a suite that finds such faults before a reader does. It
puts synthetic studies into your storage, asks it what the viewer asks, compares the answers with what went in, and mounts
the viewer over it and looks at the page as a reader does. It belongs in the tests of every host that has a storage of its
own, run again with each release of either side.

It takes a few files. The suite needs to know how to make things happen in your storage, the `ConformanceHost` of
`testing.d.ts`. `db` stands here for whatever your download code writes to:

```js
// conformance-host.js
import { db, storage } from "./my-storage.js"; // storage: your StudyStorage

export const host = {
  storage,
  // These the suite can't do without.
  list: (studyUid, objects, { summary, listing }) => db.addObjects(studyUid, objects, { summary, listing }),
  arrive: (object, available = object.size) => db.write(object, object.bytes.subarray(0, available)),
  revoke: (studyUid, reason) => db.takeBack(studyUid, reason),
  clear: (studyUid) => db.deleteStudy(studyUid), // has to reject while one of the study's files is open
  // These it can: without one, its case is skipped.
  replace: (object) => db.replaceFile(object),
  correct: (studyUid, objects, { summary }) => db.correctHeaders(studyUid, objects, summary),
  fail: (object, error) => db.markFailed(object, error),
  remove: (object) => db.removeObject(object),
  relate: (studyUid, summaries) => db.setPriors(studyUid, summaries),
  prepare: (studyUid, assets) => db.putAssets(studyUid, assets),
};
```

An `object` has `study`, `series` and `sop` (UIDs), `sopClass`, `transferSyntax`, `frames`, `size`, `header` (DICOM JSON, as
your `headers()` gives it) and `bytes` (the whole Part 10 file). A method may return a promise, which is awaited.

| Method | What has to have happened in the storage |
| --- | --- |
| `list(studyUid, objects, { summary, listing })` | The objects are known, with their headers and none of their bytes. Called again for the same study, it adds objects; `listing` is "partial" or "complete" from then on. After `clear` it is a new study that the person may see, also where it was taken back before: the suite's UIDs are the same in every run |
| `arrive(object, available)` | The first `available` bytes are there, counted from the start of the file, not from the last call; without the number, all of them. If you don't announce parts, do so when all have come |
| `revoke(studyUid, reason)` | The person may not see the study any more: every open handle is told `revoked`, and `open` refuses it, with `DV_ACCESS_DENIED`, or with `DV_STUDY_NOT_FOUND` if you delete it |
| `clear(studyUid)` | The study is gone, with every file that was ever its own: also those of parts, of prepared assets, and of objects that were replaced or removed. Rejects while one of them is open |
| `replace(object)` | Another file came for the same object. `arrive(object)` follows |
| `correct(studyUid, objects, { summary })` | The objects' headers and the summary were corrected. The files are the old ones |
| `fail(object, error)` | The object can't be fetched. `arrive(object)` follows: a later attempt succeeded |
| `withdraw(object, available)` | The bytes from `available` on were damaged and are gone. `arrive(object)` follows |
| `remove(object)` | The object is no longer part of the study |
| `relate(studyUid, summaries)` | These are the patient's other studies, which `related(studyUid)` names |
| `prepare(studyUid, assets)` | The assets are in the study's [prepared store](viewer-host-contract.md#53-prepared-store), as your own preparing would put them, whatever they say that they are made of |

A page of your own origin, where the private file system is:

```html
<!-- conformance.html -->
<!DOCTYPE html>
<meta charset="utf-8">
<title>Storage conformance</title>
<link rel="stylesheet" href="conformance.css"><!-- html, body, #viewer { height: 100%; margin: 0 } -->
<div id="viewer"></div>
<script type="module" src="conformance.js"></script>
```

```js
// conformance.js
import { mount } from "./vendor/dcmnorm-viewer/index.js";
import { runConformance } from "./vendor/dcmnorm-viewer/testing.js";
import { host } from "./conformance-host.js";

const element = document.getElementById("viewer");
window.runCase = async (id) => (await runConformance({ mount, element, host, only: [id] }))[0];
```

And a test for each case in your own runner, here Playwright. Any that drives Chromium 121 or later will do:

```js
// conformance.spec.js
import { expect, test } from "@playwright/test";
import { CASES } from "dcmnorm-viewer/testing";

for (const { id, title } of CASES) {
  test(`storage conformance, ${id}: ${title}`, async ({ page }) => {
    test.setTimeout(60000);
    await page.goto("/conformance.html");
    const { ok, error, contract, skipped } = await page.evaluate((id) => window.runCase(id), id);
    test.skip(ok === null, skipped);
    expect(ok, `${error}\nThe contract, ${contract}`).toBe(true);
  });
}
```

`runConformance` without `only` runs all cases (about 35 s; the one that waits for the viewer to ask without an event takes
10 of them), and `conformanceReport(results)` makes a text of what it gives. A case that fails says what is wrong, in
`error`, and in `contract` the sentence of the [host contract](viewer-host-contract.md) that the storage breaks:

```text
FAILED      content: other bytes of an object have another `content`
            the bytes of image 1 of series 1 (1.2.826...) were replaced, and its state has the same `content` ("a1") as before: ...
            the contract, 3.1: "fingerprint of the file; changes if its bytes do"
NOT CHECKED withdrawal: bytes that were taken back are no longer said to be there
            the host has no withdraw(). Not checked: what the storage says of an object of which a damaged part was taken back
```

**A skipped case is not a pass.** Its `ok` is `null`, and `skipped` says what nobody has looked at. If your storage can do
what the missing method stands for (objects are sent again, names are corrected), write the method. The run is green all the
same, so let your test also compare the ids that were skipped with the list that you know of: a method that gets lost
later is noticed then.

| Case | Needs | What it checks |
| --- | --- | --- |
| 1, 2, 3, 6, 7, 9 | the viewer | The cases of the [contract's list](viewer-host-contract.md#conformance-kit) under their numbers |
| 8 | the viewer | `session.openStudy` to another patient's study, whose images come after the call: in no frame of the page are both patients named, or one's image shown under the other's name; every handle of the study before is closed and its files can be deleted within 2 s, and the next study is shown (from its first image; without headers, any image of its first series) |
| 4, 5 | the viewer, `prepare` | 4: one image in each transfer syntax looks the same with your prepared store and without one; a frame your store gives too late (after a second), or that the viewer doesn't ask for because the store was that slow a moment before, is read from its file, as the viewer does; `note` names it, and the suite asks your store for it itself: one it doesn't give at all, or not as it was prepared (`format`, `from`, `meta`, bytes), fails. 5: your store doesn't give an asset with another format, `content` or `headerContent`, and the viewer doesn't use one from a store that does |
| `revision`, `changes`, `events` | | The revision rises with every change; `changes()` tells all of it from any revision on; an event comes after its change is stored |
| `bytes`, `headers`, `summary` | | File, header and summary are the object's own, whole, and agree with each other |
| `content` | the viewer, `replace` | Other bytes have another `content` |
| `correction` | the viewer, `correct` | A corrected name and ID reach header, `headerContent`, summary and page; a removed attribute is gone |
| `withdrawal` | the viewer, `withdraw` | Bytes that were taken back are no longer said to be there |
| `failure` | the viewer, `fail` | An object that can't be fetched is `failed`, with a message, until it comes |
| `removal` | the viewer, `remove` | A removed object stays in the list, as `removed` |
| `revocation` | | Every open handle is told that a study was taken back, and `open` refuses it from then on |
| `studies` | | Two studies that are open at once each give their own instances, headers and bytes |
| `other-patient` | | `related()` doesn't name another patient's study. The viewer doesn't compare the patients: nobody else finds this. Tried are a patient with another name, ID and birth date, and one with the same name and another ID and birth date |
| `related`, `priors` | `priors`: `relate` | `related()` answers with an empty list where there is nothing, and names only what `open` opens, also a study of which nothing is stored yet |
| `demand`, `close`, `unknown` | | `demand()` takes every list; `close()` ends the handle; a study that isn't there is refused with a code |
| `clear` | | Your `clear()` deletes the study, with the files of parts and of replaced and removed objects, and rejects while a file is open. 7, 8 and 9 find a file that was left open only by that |

- The cases that don't need the viewer also run without `mount` and `element`, in a test that has no page to show.
- `note` of a case that passed is for you to read: something took more than a second, a part couldn't be checked, or no event
  told the viewer of a change. The contract allows that an event is lost. One that never comes leaves the old state on the
  screen for up to a minute.
- What the contract leaves open never fails a case. A storage that announces only whole objects, or gives no headers before
  the bytes, gets "not checked" where a case needs them. Nothing has a time limit but `timeout` (20 s) where the contract
  only says that it may be late.
- Not checked by any case: that nothing is evicted while its study is open, what happens when storage runs out, more than one
  window, that a person gets access back, transfer syntaxes other than Explicit VR Little Endian (but in case 4), and
  studies of a real size. Case 8 looks at the page alone: a window on another screen that is slow to go blank is tried
  by the viewer's own tests (`test/ui/open-study.spec.js`). 10 and 11 are parts of the contract that the viewer doesn't
  have yet.
- For 4 and 5 the suite prepares its studies itself, with `dcmnorm-viewer/prepare` over your storage, and hands the assets
  to `prepare`. 4 has every transfer syntax that dcmnorm-wasm or the suite can write (uncompressed, deflated, RLE, JPEG
  lossless, JPEG-LS, JPEG 2000, JPEG XL, HTJ2K; 8 and 12 bit JPEG are missing). Those that only differ from another in what
  they promise of the codestream (`.92`, `.112`, `.202`) are that other's codestream under their UID: the viewer decodes
  them alike, and the files are no examples of valid ones.
- `other-patient` doesn't try a `related()` that goes by birth date and sex alone, or by an ID that two institutions gave to
  two patients: test yourself how your storage decides who is the same.

The rest of the entry point is for a host's other tests. `createFakeStorage` is a `StudyStorage` that keeps to the contract
while a test makes its studies late, partial, damaged, failed or revoked, with events lost, repeated or delayed: for a host
that tests its own page around the viewer. `fakeHost()` is a `ConformanceHost` over it. `syntheticStudy`,
`syntheticImage`, `withLevels` and `corrected` make objects, `uid` and `part10` are for objects of other kinds, and
`viewerPage(element)` reads what the viewer shows. All of it is synthetic: never put a real study into a test.

### Frame indexes and large files

The built-in local source reads only the bytes of the frames it shows, whatever the file's size. When a file is opened,
its header is parsed and its frames are located (`indexFrames`); the decode workers then read one frame's bytes per job.

**`frameIndexCache`.** The frame index of each file (byte offsets, pixel layout and per-frame rescale/window numbers;
never the header, UIDs, names, dates or paths) is kept so that the next open skips the scan. The default is an IndexedDB
store (`dcmnorm-viewer` / `frame-index`), keyed by SHA-256 of `[version, wasmVersion, relative path, size,
lastModified]` with a per-browser salt; only complete indexes of files with a `lastModified` are stored, so objects the
viewer saves during the session are indexed but never cached. A host passes its own cache
(`createFrameIndexCache({backend})` from `src/core/index/frame-index-cache.js`, with `memoryBackend()` or
`idbBackend({dbName, store})`), or `false` for none. `DcmnormViewer.clearFrameIndexCache()` empties the default store and
the running session's cache (`false`: one of them could not be emptied; a host's own `clear()` may say nothing).
The header itself is parsed again on every open.

**`wholeReadMaxBytes`.** Some files have to be read whole, because their frames can't be located in place:
- files with no File Meta, deflated files, and files with no Pixel Data (header and render reads);
- files whose frames `indexFrames` can't locate (bit-packed pixels, fragments it can't assign to frames, big-endian
  8-bit frames of an odd byte count), or that it refused.

Each such read is bounded by `wholeReadMaxBytes` (default 1 GiB; `maxInMemoryBytes` is accepted as an alias). Over it:
- a file of the first kind is listed unreadable (`too_big`) when the folder is opened;
- a file of the second kind still opens and is listed, since its header is read in place; each of its frames then fails
  with `LOCAL_FILE_TOO_LARGE` when it is shown.

Every other file, of any size, opens. A host on a
small-memory device lowers it. Volumes (MPR, 3D) and frame stacks are assembled frame by frame, so a multi-GB
multi-frame file opens in MPR too.

**Multi-GB slides.** A multi-GB file (a whole slide image of several GiB) is indexed in bounded windows and never read
whole: the fragment scan reads 4 MiB at a time, so memory stays bounded and no read is larger than the window. Offsets
and lengths are 64-bit, so a frame past 4 GiB is located exactly. The cached index holds spans only. The header (the
bytes before Pixel Data) is read again when the slide layout is needed. `src/dicom_io/large_file_tests.rs` (Rust) and
`viewer/test/large-file-header.test.js` guard this with virtual 5 and 6 GiB sources, generated on demand and never stored.
A local file is read where it lies, a slice at a time, so a slide's tiles are read as they are drawn; a host's storage does the
same where it brings byte ranges ([above](#a-study-from-the-hosts-storage)).

**Counters** (`window.__dvSource.stats` for debugging, the source's `stats`):
- `stats.frameIndex`: `{cached, scanned}`, the files whose index came from the cache or from a scan. Objects added
  through `addObjects` (saved objects) count as `scanned`.
- `stats.routes`: the frame jobs by the route that decoded them (`imagedecoder`, `bitmap`, `wasm`, `legacy`).
- `stats.wholeReads`: the whole-file reads of decode jobs (frames, volume plans, renders). Whole reads in the open-time
  header pass are not counted here.

**A host that bundles the decode worker** (`src/core/decode/decode-worker.js`) into its own build must rebuild that
bundle against this version: the worker protocol changed (the `frame`, `volumePlan`, `stackPack` and `volumeFinish` ops
replace the whole-file `frameTexture`, `stackTexture` and `volumeTexture`), and so did the dcmnorm-wasm exports it calls.
The worker takes no job before it was given its decoder and has answered the pool:
- the host's `createWorker` posts `{op: "init"}` to the worker it has made, with `wasmModule` (a compiled
  `WebAssembly.Module`) or `wasmModuleUrl` (the address of `dcmnorm_wasm.js`, for the worker to load it). Where that takes a
  while, it posts `{op: "loading"}` first;
- the pool posts `{id: 0, op: "hello"}`, and the worker answers `{id: 0, ok: true}` once it has its decoder. Its own message
  loop does that. A worker with another loop has to answer it too.

A worker that never gets an `init` is silent, and is given up after a minute (`DV_WORKERS_UNAVAILABLE`).

**Interfaces added in phase 3**, beyond the spec's (additive; nothing was renamed or removed):
- `planVolume(headers, frames?)`: `frames` (`[[file, frame], ...]`) makes the volume of those frames alone, as of one time point;
- `planVolume(...)` results carry `irregularSpacing` (the slices are unevenly spaced: `finishVolume` resamples them);
- `StoredLayers` carries `signed` (the layers hold i16 rather than u16);
- the worker's `stackPack` op takes `contentKind` (`"framestack"` or `"volume"`);
- the local source has `colorTextureBytesPerPixel` (4: colour frames are RGBA8);
- the Rust `TextureExportError` gains a `Volume(VolumeError)` variant (a volume plan refused at pack time).

### Errors

| What happens | How it is reported |
| --- | --- |
| No element of the page; more than one of `storage`, `provider` and `source`, a `source` of neither shape, or an unregistered kind | `mount()` rejects with a `TypeError`. |
| `mount()` while a viewer is on the page | `mount()` rejects with an `Error` ("already started"). |
| A `storage` made for another major version of the [host contract](viewer-host-contract.md) | `mount()` rejects with `code: "DV_CONTRACT_MISMATCH"`, before anything is drawn. |
| A `storage` without a `studyUid` | `mount()` rejects with a `TypeError`. |
| A `storage` in a browser that can't read its files | `mount()` rejects with `code: "DV_UNSUPPORTED"`, `detail` names what is missing; where that shows only when a file is read, the images fail with it. |
| The storage's `open()` rejected | `opened` rejects with that error as it is, and the page says its message. |
| The element is shown turned, skewed, mirrored or in perspective | `mount()` rejects with `code: "DV_UNSUPPORTED"`. |
| A script or the styles of the viewer can't be loaded, or none of them arrives for a minute | `mount()` rejects with `code: "DV_LOAD_FAILED"`, and the element says so until the next `mount`. |
| No decode worker can be started: its script, its modules or the wasm file can't be loaded, or nothing of them arrives for a minute. Or two workers in a row fail, or are silent, at the same step of opening. Not where prepared assets lay the study out | `opened` rejects with `code: "DV_WORKERS_UNAVAILABLE"`; `cause` says which. |
| No study in the provider or source could be opened | `opened` rejects with `code: "DV_NO_STUDIES"`. |
| The provider's `list()`/`readable()` threw, reading failed, the source's factory threw, or its `ready` rejected | `opened` rejects with `code: "DV_PROVIDER_FAILED"`; `cause` is the original error. |
| `close()` before a study opened | `opened` rejects with an `AbortError`. |
| The browser lacks a required feature | `session.supported` is `false`, and `opened` rejects. |

On a coded failure of `opened` the page also shows the message, and the pickers stay hidden. The session stays current
until `close()`.

Where opening again may go well (`DV_WORKERS_UNAVAILABLE`, and a storage's `DV_STORAGE_FAILED` or an error of its
`open()` without a code) the page has **Try again** beside the message. With a storage or a provider it opens the study
anew in the same session: `session.opened` is then another promise, the new opening's (the one that was rejected stays
so), and of a storage `study-opening` is told again. Extensions start once, after the opening that went well. Files that
the reader picked are read again. A host's own `source` has no button: the host made it, and makes the next one. A host
that closes the session on a failure takes the button away with it.

`DV_LOAD_FAILED` and `DV_WORKERS_UNAVAILABLE` are the connection's fault, not the study's. What was refused has been asked
for twice by then, half a second apart. Call `mount` again (after `close()`, if there is a session): nothing remembers the
failure, and the page needs no reload. While some of the decode workers start, the study opens with those. An `import()` of
`src/index.js` itself that fails is the page's to catch and repeat. In one case the message asks for a reload: when the
browser lets go of scripts that had arrived and can't get them again while they run.

With a storage that has the prepared index of a series, the study opens without waiting for a decode worker, and what is
prepared is drawn. The workers start meanwhile. An image that needs one when none can be started says so in its pane, and
is asked for again when it is next shown. An instance that can't be read for want of one is failed with
`DV_WORKERS_UNAVAILABLE`, not the storage's code, and is tried again; a plane or 3D that can't be built for that reason goes
back to the stack and the status line says why.

Only silence has a limit. A slow line that keeps delivering opens the study however long it takes, and the page says so
meanwhile ("Loading the viewer...", with the megabytes of the wasm file). A read of the study's files has no limit either:
a provider whose `readable()` or stream never ends is the host's to end. The page loads and compiles the wasm file once and
gives it to its workers. When the last viewer that waits for the file is closed, the load ends; one that opens while it
has brought nothing for 5 s begins its own. Where the page's policy has no `connect-src` or `wasm-unsafe-eval` for that,
each worker loads it, under the policy of its own script, and the page shows the megabytes of the one that is furthest.

## Configuration

`mount(element, { config })` takes the host's settings, all optional. `session.configure(partial)` changes them while the
viewer runs and what is on the screen follows at once.

```js
config: {
  tools: { hide: ["tiles", "measure-text"], mouse: { left: "window", middle: "pan", right: "zoom", wheel: "scroll" } },
  shortcuts: { "tool-zoom": "Shift+Z", "key-image": null },           // null: the command has no key
  windowPresets: { CT: [{ name: "Lung", center: -600, width: 1500 }] },
  panels: { hide: ["report"], open: ["findings"] },
  patientBar: ["name", "id", "birthDate"],
  overlay: [{ corner: "tl", fields: ["patientName", "series", "image"] }, { corner: "br", fields: ["window"] }],
  dateFormat: "DD/MM/YYYY",
  language: "es-419",
  messages: { "Open a study": "Abra un estudio" },
  theme: { primary: "#0a7", bar: "#101418" },
  notice: "For teaching",
  allow: { save: false },
}
```

- **`tools.hide`** takes a tool from the toolbar, the pane's menu and the keyboard: `scroll`, `window`, `zoom`, `pan`,
  `rotate`, `crosshair`, `measure` (all of them) or one of `measure-length`, `measure-angle`, `measure-cobb`,
  `measure-ellipse`, `measure-rect`, `measure-freehand`, `measure-polygon`, `measure-arrow`, `measure-text`,
  `measure-count`; `segment` (all that draws segments) or one of `segment-brush`, `segment-eraser`, `segment-freehand`,
  `segment-polygon`, `segment-grow`, `segment-shape` (shapes on a slide), `segment-range` (the brush within a range of values), `segment-interpolate` (fill between slices),
  `segment-cleanup` (largest piece, holes, smooth), `segment-copy` (to the next image), `segment-undo`; `navigate`, `cine`, `time` (the bar of a [scan over time](#scans-over-time); the images then go in the series' order), `sets` ([b-values and echoes as their own series](#sets-of-one-series)),
  `transform`, `mpr`, `link`, `fusion`, `cad`, `overlay`, `tiles`, `metadata`, `histogram`,
  `settings` ([export and import](#settings-that-travel)), `save-image`, `save-image-dicom`,
  `save-movie`, `layout`, `protocol`. The keys that move through the images stay.
- **`tools.mouse`**: `left` is the tool a pane starts with and goes back to (a drag tool, `measure`, `segment`, or a tool of either);
  `middle` and `right` are a drag tool (`scroll`, `window`, `zoom`, `pan`, `rotate`, `crosshair`); `wheel` is `scroll` or
  `zoom`, whatever the tool is. With a tool on the right button, a click without a drag still opens the pane's menu. On an
  image that a tool does nothing on, the viewer's own choice applies.
- **`shortcuts`**: a key is a letter, digit or sign, or `ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight`, `PageUp`,
  `PageDown`, `Home`, `End`, `Insert`, `Delete`, `Backspace`, `Escape`, `Space`, `F1` to `F12`, with `Ctrl+`, `Alt+`,
  `Meta+`, `Shift+` before it. It replaces the command's own keys, and the viewer shows it in titles and menus. One that
  another command has is refused, unless that command is given another key too. The commands and their keys:

  | Command | Key | Command | Key |
  |---|---|---|---|
  | `previous-image`, `next-image` | ArrowUp, ArrowDown | `measure-length` | M |
  | `previous-instance`, `next-instance` | ArrowLeft, ArrowRight | `measure-angle` | G |
  | `previous-series`, `next-series` | Shift+ArrowUp, Shift+ArrowDown | `measure-cobb` | O |
  | `previous-page`, `next-page` | PageUp, PageDown | `measure-ellipse` | E |
  | `first-image`, `last-image` | Home, End | `measure-rect` | X |
  | `tool-scroll` | S | `measure-freehand` | F |
  | `tool-window` | W | `measure-polygon` | U |
  | `tool-zoom` | Z | `measure-arrow` | Q |
  | `tool-pan` | P | `measure-text` | T |
  | `tool-crosshair` | C | `measure-count` | D |
  | `window-auto`, `window-default` | A, 0 | `count-next-class` | Shift+D |
  | `window-preset-1` to `window-preset-9` | 1 to 9 | `delete-measurement` | Delete, Backspace |
  | `fusion-toggle` | H | `cancel` | Escape |
  | `fusion-less`, `fusion-more` | [, ] | `key-image` | K |
  | `volume-3d` | V | `link-group` | L |
  | `previous-slide`, `next-slide` | Comma, Period (`,`, `.`) | `segment-brush` | B |
  | `segment-undo` | Ctrl+Z, Meta+Z | `segment-eraser` | R |
  | `segment-redo` | Ctrl+Shift+Z, Meta+Shift+Z | `segment-freehand`, `segment-polygon`, `segment-grow`, `segment-shape` | none |
  | `segment-interpolate` | none | `segment-copy-previous`, `segment-copy-next` | none |
  | `segment-islands`, `segment-holes`, `segment-smooth` | none | `reading-next-step`, `reading-previous-step` | N, Shift+N while a [reading protocol](#reading-protocols) runs |

  Enter closes a polygon being drawn; it is no command and can't be given another key.

- **`windowPresets`** replaces the viewer's own windows of a modality. The windows in the image itself always come first.
- **`panels`**: `series`, `findings`, `segments`, `report`, `documents`. `open` is the tab the sidebar starts with, the first of the
  list there is; the reader's own choice is neither asked for nor overwritten. `documents` can be hidden, not opened: it is
  a window of its own, which a browser only opens on a click. `findings` is no tab but the [list above the series](#findings-documents): `open` has it open, and
  hidden it is without the measurements and key images of now; the study's own objects stay in it.
- **`patientBar`**: `name`, `id`, `sex`, `birthDate`, `accession`, in this order. The name is put first when it is left out.
  The tools make room for these fields. Where the bar is too narrow for that the fields have a row of their own, and when that
  is too short too, `accession`, `sex` and `birthDate` leave it, in this order. The name's tooltip has them all, and so has **Info > Metadata** (the
  attributes of the image on screen), which can be opened by touch and from the keyboard too.
- **`overlay`**: what the corners of the panes say, as a set of [rules](#text-on-the-images). The older list of
  `{ corner, fields }` still counts: it replaces the text of all four corners with `series`, `image`, `window`, `zoom`, `patientName`,
  `patientId`, `patientBirthDate`, `studyDate`, `studyDescription` and `accession`.
- **`dateFormat`**: `YYYYMMDD`, `YYYY-MM-DD` (the default), `MM/DD/YYYY` or `DD/MM/YYYY`.
- **`language`** is the language of the viewer's words, a BCP 47 tag; English when there is none. See [Languages](#languages).
- **`messages`**: the host's own words, English text -> its translation, before those of the language's catalog. See
  [Languages](#languages).
- **`theme`**: the colours `primary`, `background`, `backgroundDeep`, `text`, `textMuted`, `border`, `card` and `bar`, and
  `font`, each a CSS value. A `text` or `textMuted` that can't be seen on `bar`, `background` or `card` is refused.
- **`measurementReport`**: `true` writes a [measurement report](#measurement-report) with the measurements, `false` never does. Without it, one is written unless the host has its own `reporting`.
- **`cadMarks`**: `true` shows [what CAD reports marked](#cad-marks) from the start. Without it the reader turns it on.
- **`overlayPlanes`**: `false` leaves the [overlay planes](#overlay-planes) of the images off until the reader turns them on. Without it they are on from the start.
- **`updates`**: `false` turns off the look-out for a [newer version](#newer-versions) of the viewer and the notice about it.
- **`segmentation`**, how the reader [draws segments](#drawing-segments):
  - `labels`: the segments that they can make, `[{ id, name, color, type?, category?, anatomicRegion?, laterality? }]`, with colors as `"#rrggbb"`
    and codes as `{ value, scheme, meaning }`. They pick one and can't rename or recolor it. Without a list the names are free. Segments that are
    there already, or that a file has, stay as they are.
  - `overlap`: `"replace"` (the default; what is drawn takes the pixels from the other segments of that segmentation) or `"allow"`. Without it, a segmentation whose segments
    overlap when it is opened to be drawn on, as the targets and organs of a radiotherapy plan do, goes on with `"allow"`. The reader can change it.
  - `encoding` of new segmentations: `"binary"` (the default), `"labelmap"`, `"fractional"` or `"rtstruct"` (contours).
  - `shown`: `true` has the study's segmentations over the images from the start. Without it the reader [turns each on](#on-this-image).
- **`notice`** is the line in the top bar, before that of `branding`; `null` is none.
- **`allow`**, each true unless it is set to false (`editOrgOverlays` and `recordUse` the other way round). It hides the feature; it is no access control, which is the host's,
  behind its sink and stores.
  - `save`: nothing goes to the sink, drafts neither, and there is no Report tab.
  - `measure`: no measuring tools; what was drawn stays.
  - `segment`: no tools that draw segments, and nothing to change them in the Segments tab; they are shown, and code can change them.
  - `keyImages`: no star, strip, menu entry or key.
  - `registrationStore`: registrations are kept for the page only, and not offered to the study.
  - `editOrgProtocols`: the organisation's hanging protocols can be used, not made or changed.
  - `editOverlays`: no **Text on the images** in the menu, and the reader's own [rules](#text-on-the-images) don't count.
  - `editOrgOverlays`, false unless it is set to true: this reader may change the organisation's rules. It needs
    `stores.overlays`.
  - `exportImage`, `exportMovie`: no Save Image, no Save Movie.
  - `reading`: no [reading protocols](#reading-protocols).
  - `recordUse`, false unless it is set to true: [how the reader uses the viewer](#how-a-reader-uses-the-viewer) can be recorded.

**On other screens** ([More than one screen](#more-than-one-screen)) all of it holds too: in the windows' toolbars, panes,
menus, keys and mouse, also in one that opens later. Two things it doesn't change there. A window whose toolbar leaves the
patient's ID or date of birth out (`patientBar`) says them in a line of its own. And `tools.hide` with `layout` or
`protocol` takes the menu away, not `session.layout` or a layout that is there.

**What a hidden tool leaves.** Hiding a tool never hides what a pane is, or a warning: the fusion line with its colour bar
("Fused: PT", "not aligned"), the line of CAD results, the link group, the window and the zoom stay as text, without their menus.

**Switched off while it is in use.** `allow.<name>: false` counts at once, also for a dialog that is open and for work under
way, until something has been handed to the sink or the store: the name dialog, Save Movie, the organisation's part of the
protocol dialogs and (with `panels.hide`) the documents window close, and the status line says what wasn't done. Nothing the
reader made is thrown away: unsaved work stays on the page and can be saved when `save` is on again.

`language` and `messages` are read when the viewer is mounted: `configure` doesn't change them (the console says so), mount
the viewer again for another language.

`configure` changes only what it names: an object member by member, a list as a whole. `undefined` changes nothing, and
`null` puts the viewer's own back, for a key (`overlay: null`) or for a member of one (`theme: { bar: null }`). Two differ:
`notice: null` is no notice, and `shortcuts: { "<command>": null }` leaves the command without a key (`shortcuts: null` puts
every key back).

Nothing in a config keeps a study from opening. An unknown key or ID, or a value of the wrong type, is named on the console
(`[viewer] config.tools.hide: "brush" is not known`) and left out; the rest is used. Every list of IDs is in
`viewer/src/config/schema.js`, and in the package's types (`ToolId`, `CommandId`, `PanelId`, `OverlayField` and the others).

### Languages

The viewer's words (the toolbar, menus, tooltips, dialogs, messages, the labels of the panes' text, keyboard help and what
screen readers are told) are in English unless the host's `config.language` names another language:

```js
mount(element, { provider, config: { language: "es-419", dateFormat: "DD/MM/YYYY" } });
```

- The package has **Spanish (Latin America)**, `es-419`, and drafts not yet reviewed of **Brazilian Portuguese**, `pt-BR`,
  and **Canadian French**, `fr-CA`. A tag is matched as a whole (case aside), else by its language: `es`, `es-MX` and
  `es-AR` are `es-419`, `pt` and `pt-PT` are `pt-BR`, `fr` and `fr-FR` are `fr-CA`. `en`, any other unknown tag and no tag are English. The viewer never takes the
  browser's language by itself: the host decides. The viewer's own page (`app/index.html`) takes `?lang=es-419`.
- Only the catalog of that language is loaded (`src/messages/<tag>.js`, a script beside the package's modules, so a policy
  of `script-src 'self'` takes it); English loads nothing. A catalog that can't be loaded is named on the console and the
  viewer is in English: it never keeps a study from opening. The build for a page opened from disk has the catalogs in
  `classic/messages/`, loaded the same way; a page that keeps them elsewhere names that folder in the script's
  `data-messages`.
- **`messages`** is the host's own: an object of the viewer's English text and its translation, which comes before the
  catalog's, for a few words of its own or a whole language the package doesn't have (`language: "fr"` with French messages;
  its plural rules are `Intl.PluralRules`'). A text that the catalog and the host both lack, or have blank, is shown in English. A text
  with `{name}` keeps its placeholders; a text that counts something is keyed by its English singular and has its plural
  forms as the value:

  ```js
  messages: {
    "Not for diagnostic use": "No apto para uso diagnóstico",
    "Image {index} of {count}": "Imagen {index} de {count}",
    "{n} image": { one: "{n} imagen", other: "{n} imágenes" },
  }
  ```

  The English texts are the viewer's source: `node test/i18n-texts.js` (in `viewer/`) lists them by file.
- What stays as it is in every language: what the study says (names, descriptions, DICOM values), tag keywords, modality
  and orientation letters, units (HU, mm, SUV), codes and IDs, the names of keys, what the host gives (branding, `notice`,
  `windowPresets`' names, an extension's labels), the console's lines and errors' messages, and whatever is written into a
  saved object (a report, a presentation state, a key image note, a file's name). Numbers and dates are written as before:
  dates by `dateFormat`.
- The windows on other screens speak the language of the viewer that owns them.
- `language` and `messages` are read when the viewer is mounted.

## Stores

`mount(element, { stores })` says where the host keeps things. Each store is optional; one that lacks a method is named on
the console and not used.

```ts
stores: {
  protocols?:     { list(): Promise<Protocol[]>; create(p); update(id, p, version); remove(id); reorder(scope, ids); onChange?(listener) },
  states?:        { list(studyUids: string[]): Promise<SavedState[]>; save(state); remove(id) },
  registrations?: { list(studyUids: string[]); put(r); remove(id, version); storeToStudy?(id) },
  preferences?:   { load(): Promise<object>; save(partial): Promise<void>; onChange?(listener) },
  overlays?:      { load(): Promise<{ org?, personal? }>; save(scope, set, version): Promise<version>; onChange?(listener) },
  readings?:      { list(): Promise<{ id, version?, protocol }[]>; create(protocol); update(id, protocol, version); remove(id); onChange?(listener) },
  identity?:      { current(): { name: string; id?: string } | null },
}
```

- **`protocols`**: the hanging protocols of the organisation (`scope: "org"`) and the reader (`"personal"`), beside the
  built-in ones, which the viewer always has. `create` and `update` answer with the stored protocol; without an answer the
  list is read again, and the change has failed when the list doesn't show it. `update` gets the whole protocol and the version the reader changed. Reject with `status: 409` when
  the stored one is newer. Without this store the reader's protocols are kept in the browser. **Keep every member of a
  protocol, also ones you don't know:** a server that drops `studies`, `look` or a pane's `words` changes what is hung.
  `accepts: ["emptyPanes", "priors"]` says that the store takes those members too ([No blank panes](#no-blank-panes),
  [Prior studies](#prior-studies)); one that isn't named the viewer doesn't offer and never writes, so a server that refuses unknown
  members goes on working.
- **`readings`**: the reader's [reading protocols](#reading-protocols), each in a record with its `id` and `version`. Answers, `status: 409` and `onChange` are as for
  `protocols`.
- **`states`**: the screens of one patient as a reader left them ([Hanging protocols](#hanging-protocols-and-saved-states)). A
  state names its studies by their UIDs (`studies`), so it is patient data, unlike a protocol: keep it with the reader and
  the patient, not with the settings. `list` is asked for the open study and answers with the reader's states that have it in
  their `studies`, in the order that the menu shows. `save` gets a new one, which the host gives its `id`; reject with the
  code `"name_taken"` where the study has one of that name. The rest of a state is the viewer's: give it back as it was.
  Without this store they are in the browser's localStorage, with `persistence: "none"` in the page's memory.
- **`registrations`**: `put` gets a record with an `id`, the same one for the same pair of frames, and random where it is
  new. "Save registration to study" calls `storeToStudy(id)`; without that method it goes through the sink, if that takes
  `reg`, and else isn't offered. `put`, `remove` and `storeToStudy` can refuse by rejecting or with `false`.
  **Versions:** `put` and `remove` get the `version` of the record the reader saw. A host that keeps versions answers `put`
  with the stored record, and rejects with `{ status: 409, registration }`, the stored one, when that is newer: it is shown,
  and the next change carries its version. A `put` without a `version` is a new record: when there is one of that `id` or that
  pair already, reject it the same way. (A host that gives no versions never gets one.)
  **Made while `allow.registrationStore` was false:** such a registration stays on the page, and its version with it. Once the
  store is allowed, the reader's next change of it, or "Save registration to study", asks `list` again and then sends it to
  `put` as a new record. When the host has one of the pair, nothing is sent: the host's is shown, and the reader is told that
  theirs was not saved. Resetting it removes the host's of that pair too. While the store isn't allowed, the host is asked
  nothing, so a reset then only counts on the page.
- **`preferences`**: the reader's own settings, so that they are the same on every workstation: `sidebarTab`, `segmentLook`
  (how segments are drawn: `mode`, `width`, `opacity`), `brush` (`size`, `ball`, `spread`, `through`), `overlayPlanes` (`shown`: whether
  [overlay planes](#overlay-planes) are on from the start), `updates` (`shown`: whether they are told of a [newer version](#newer-versions)) and, without `identity`,
  `readerName`. Never patient data. Without this store they are in the browser's localStorage, on that computer alone. Later
  versions have more, so **keep every member, also ones you don't know**, and give all of them back.
  - `save` gets the members that changed. Each replaces the stored one **whole**, also an object: merge the top level only.
    The next call comes when this one was answered. With two windows open the last save of a member stands.
  - `screen` is for what depends on the monitors (a panel's width, say); every other member is the reader's on any
    workstation. A host may keep `screen` for each set of monitors and give the one for those of now. In it: `sidebarWidth`, in
    pixels, where the reader dragged the edge of the sidebar, and `sidebarHidden`, `true` while the reader has it hidden.
  - When `save` rejects or doesn't answer, the reader is told once, and the next save has what is missing too.
  - An answer of `load` that comes late is applied to what is on the screen. What the reader set meanwhile stands.
  - `onChange(listener)`, if there is one: call `listener` when the settings were changed elsewhere, and they are loaded again.
- **`overlays`**: the rules of the [text on the images](#text-on-the-images). `load` answers with `{ org, personal }`, each
  `{ set, version }` or nothing. `save` gets the whole set of one scope and the version it was made from, and answers with the new version. Reject with `status: 409`
  when the stored one is newer: the viewer loads it, puts the reader's change into it and saves again, and asks the reader only where both changed the same
  rule. Nothing is saved before a `load` has succeeded. Refuse `"org"` for whoever may not change it.
- **`identity`**: who reads and saves. When it gives no name, fails or doesn't answer, the viewer asks for one, and says
  that the page didn't give it. That name counts until the viewer closes. It isn't kept, and one that this browser or the
  host's `preferences` have from before is never used.

A store that rejects, throws or never answers doesn't hold the images up. The study opens without the host's protocols when
`list` takes over 2 seconds; a later answer only fills the menu, what is on the screen stays. Every other call has 10 seconds
(writing a registration through the sink has no limit: the sink may ask the reader something). Failures are named on the
console, and a change the reader made is said to have failed. After `session.close()` an answer changes nothing.

A store goes before the plugin of the same name.

**Protocols that several applications share.** One place (a bridge, a server) may keep the protocols for the viewer and other
applications. Changes go both ways while the viewer is open:

```js
stores: { protocols: { ...bridge, onChange: (listener) => bridge.subscribe(listener) } }   // changed elsewhere -> the viewer
session.on("protocols-changed", ({ source, protocols, added, updated, removed, reordered }) => {   // changed -> the others
  if (source === "viewer") tellTheOthers(protocols);
});
```

- **To the viewer:** `onChange(listener)` is called once as the session starts. Call `listener()` whenever the protocols were
  changed by anyone, the viewer's own changes too if that is easier. The viewer then calls `list` again; a burst of calls gives
  one or two reads. Return a function that ends it, which is called when the session closes. A host without such a
  subscription calls `session.hanging.refresh()`, which reads `list` again and resolves with the protocols; it rejects when they can't be read,
  and the viewer goes on with those it had.
- **From the viewer:** `"protocols-changed"` comes after a change has been stored, with every protocol there is now in `protocols`
  (the reader's and the organisation's, in their order), the ids of those `added`, `updated` and `removed`, and whether the rest
  were `reordered`. `source` is `"viewer"` for what the reader or the host's call of `session.hanging` did here, and `"store"` for
  what came from the store. It works without `stores.protocols` too. Only a difference is told, so passing a change on and
  getting it back ends there. The list at the start isn't told, unless it took over 2 seconds. A listener that comes later asks
  `session.hanging.list()`. `protocols` is the viewer's copy, with what others changed until then: when the place that keeps
  them is your own, take the ids and read it there.
- **What the reader sees:** the Protocol menu and "Manage my protocols" follow at once, the latter not over a name being typed.
  What is hung stays as it is: the new rules count from the next study, or when the reader picks the protocol. A reader who
  changes a protocol that was changed elsewhere meanwhile is told so, if the store rejects an older `version` with
  `status: 409`.
- Without `stores.protocols`, the viewer's windows in the same browser follow each other by themselves (not with
  `persistence: "none"`).
- The event has the protocols themselves, with the words their rules look for. They hold no UIDs, dates or patient's name.

**From the host's own buttons.** `session.hanging.edit(id)` shows a protocol in "Manage my protocols" and returns whether
there is one. `session.hanging.saveCurrentAs({ name, scope, auto, match, studies, emptyPanes, priors })` stores what is on the screens and resolves
with the protocol; only `name` is needed. The studies it is for come from the screens: a rule for each study there,
one to four; the latest prior alone needs none. `studies` replaces members of those rules (one object for each; `{ prior: 1 }`
or `{ prior: "oldest" }` for an earlier study like the first), and `match` makes it a protocol for one kind of
study with any one of its modalities. It rejects when there is nothing on the screen, when `scope` is neither `"personal"` nor
`"org"`, when a member of a rule (`modalities`, `bodyParts`, `descriptions`) is no list of texts, when both `match` and
`studies` are given, for `match` with more than one rule, for `emptyPanes: "keep"` or `priors` with a store that doesn't accept it, and for `"org"` without `stores.protocols` or while
`allow.editOrgProtocols` is false.

`session.hanging.exportDicom(id)` resolves with the bytes of a DICOM Hanging Protocol file, and
`session.hanging.importDicom(bytes, { scope })` stores the protocol of one and resolves with `{ protocol, notes }`
([As DICOM files](#protocols-as-dicom-files)).

### Text on the images

What the four corners of a pane say is decided by rules, as JSON. The viewer's own text is such rules too, the last ones asked. The
organisation's rules come from the host; readers make their own in **Info > Text on the images**.

```js
const overlay = {
  version: 1,
  rules: [
    {
      id: "ct",
      name: "CT: slice and dose",
      match: { modalities: ["CT"], views: ["stack"] },
      corners: {
        bl: [
          [{ tag: "KVP", after: " kV" }, { tag: "XRayTubeCurrent", after: " mA", decimals: 0 }],
          [{ tag: "SliceThickness", after: " mm", decimals: 2 }],
          [{ value: "window" }],
        ],
      },
    },
    { id: "baseline", match: { study: ["baseline"] }, corners: { tr: [[{ text: "Baseline" }], [{ value: "studyAge" }]] } },
  ],
};
await mount(element, { storage, studyUid, config: { overlay }, studyRoles: { [firstStudyUid]: "baseline" } });
```

**A corner** (`tl`, `tr`, `bl`, `br`) is a list of lines, a line is a list of values, shown with " · " between them. A value that the image
doesn't have isn't shown, nor a line without any. Where a pane is too low for all its lines, the last ones of plain text are left out, never what the viewer has to say (`study`, `notes`, `lossy`, `link`) or the study's date. "Image data missing" and the icons of what the study has about the image are no values: no rule moves or hides them. A value is one of:

- `{ value }`, what the viewer calculates: `series`, `image`, `window`, `zoom`, `link`, `study` (the study's date, or which prior it is),
  `notes` (registration, fusion, what is missing or failed), `lossy`; on slides `magnification`, `slide`, `level`, `focalPlane`, `opticalPath`
  and `count`. Each of these is in one place only, where the rule that is asked first puts it, and keeps its menu there. `link`, `study`, `notes` and `lossy` can be moved, not left out: where no
  rule names them they are where the viewer has them. As plain text: `studyDate` (with it, `study` leaves the date out), `studyRole` ("Current", "Prior 1"), `studyAge` (the time to the open study),
  `studyDescription`, `accession`, `patientName`, `patientId`, `patientBirthDate`.
- `{ tag }`, an attribute of the image: a keyword, a tag as `"(0018,0050)"`, or a path into a sequence
  (`"RadiopharmaceuticalInformationSequence.Radiopharmaceutical"`). Of a list the first that has a value is taken. A private one needs its `creator`.
  `decimals` rounds a number, `max` is the most characters. Dates are shown by `dateFormat`.
- `{ text }`, the same for every patient.

`before` and `after` put a text around the first two, only where there is a value. All of it is shown as text, never as markup.
They have up to 40 characters each. A rule with a line break or a character that can't be seen (a mark that turns the direction of text, say) in one of
its texts is left out, since it could show a patient's number the wrong way round. In values of the image such characters are taken out, and a value is shown up to 200 characters.

A set has up to 100 rules, a corner 8 lines, a line 6 values, a rule 20 `attributes` in its `match`, and all rules of a set together 200 of them.

**Which rule counts.** For each corner the first rule that fits the pane and has that corner. `[]` is a corner that is empty on purpose. The
rules are asked in this order: the organisation's with `locked: true`, the reader's, the organisation's others, the viewer's own (not with
`defaults: false` in a set). `match` has the conditions, all of which have to hold; without any the rule is for every pane:

| | Fits when |
| --- | --- |
| `modalities`, `sopClassUids` | the image has one of them |
| `views` | the pane is one of `stack`, `tiles`, `plane`, `3d`, `slide`, `document` |
| `study` | the study is one of these, beside the open one: `"current"`, `"prior"`, `{ prior: 1 }` (the latest) to `9`, `{ prior: "oldest" }`, `"sameDay"`, `"later"`, `"undated"`, or a word of the host's |
| `bodyParts` | one of them is part of the body part |
| `descriptions` | one of them is part of the series' description or protocol name |
| `imageTypes` | Image Type has all of them |
| `attributes` | each holds: `{ tag, in }`, `contains`, `exists`, `min` or `max` |

**Baseline and other words.** Which study is current, a prior, and which prior, the viewer finds by the dates. What it can't know the host
says: `studyRoles`, by Study Instance UID, a word or a list of words of up to 40 characters, such as `"baseline"` or `"nadir"`. It is an option of `mount` and of
`openStudy(uid, { studyRoles })`, and `session.setStudyRoles(roles)` changes it later. `studyRole` shows the words.

**The editor** has a picture of the active pane with its corners: values are dragged there, or clicked and moved with the arrows. It says when a line is too
long for the pane. Nothing changes on the panes before **Save**. A reader saves for themselves. **Save for the organisation** is there only
with `allow.editOrgOverlays: true` and `stores.overlays`. `allow.editOverlays: false` takes the editor away, and the readers' own rules with it.

**Where they are kept.** The reader's rules are among their settings, so they follow the reader with `stores.preferences` and are in the file of
[Export my settings](#settings-that-travel). A host that wants the two scopes apart has `stores.overlays` ([Stores](#stores)). Rules in
`config.overlay` count instead of the stored ones of their `scope` (`"org"` without one), and are read only in the editor.

**From code.** `session.overlayRules.get()` has the rules that count, in order. `explain(pane)` says which rule gave each corner, what
the study is, and which rules fit. `edit()` opens the editor. `session.on("overlay-rules-changed", ({ scope, source, set }) => ...)` tells of rules that were
saved, here (`"viewer"`) or elsewhere (`"store"`). `dcmnorm-viewer/overlay-rules` has the same rules without a viewer, for a server or a page of settings:
`validate(set)` gives `{ valid, errors }`, `resolve({ org, personal }, { headers, view, study })` what the corners say, `DEFAULT_RULES` the viewer's own, `EXAMPLES` some to
start from. A rule that is wrong is named on the console and left out; the others count. Feature `overlay-rules`.

### Settings that travel

**Info > Export my settings** downloads `viewer-settings.json`: the reader's settings (above), own hanging protocols, own [reading protocols](#reading-protocols) (`readings`) and own rules of the text on the images. **Import
my settings** takes such a file over on another computer. The settings of the file replace those there. Its protocols are added: one with the
same rules isn't added again, and one with a name that is taken gets a number. What can't be used is said, and the rest
is used. Of a file up to 200 protocols are taken. The reader is told how many rules of the text on the images changed, and when the file switches the viewer's own text off. The file never has the reader's name (a colleague's work would be signed with it), the sidebar's width (it depends on the monitors), saved states, drafts or
anything else of a patient.

Whether the sidebar is hidden is in the file as `settings.screen.sidebarHidden`, `true` or `false`, and importing it hides or shows the sidebar.
A file of an earlier version doesn't have it, and leaves the sidebar as it is. To set it from code, import a file with that alone:

```js
await session.settings.import({ type: "dcmnorm-viewer-settings", version: 1, settings: { screen: { sidebarHidden: true } }, protocols: [] });
```

`session.settings.export()` resolves with the same content (`SettingsFile` in the types), and `session.settings.import(file)`
takes it, or its text, and resolves with `{ settings, protocols, skipped, notes }`, the last two as lines to show. It rejects with the code `"not-settings"` or
`"newer-settings"`, and then nothing has changed. `tools.hide: ["settings"]` takes both lines out of the menu. Feature
`settings-file`.

A host with a login doesn't need the file: with `stores.preferences` and `stores.protocols` a reader finds everything there.

## Extensions

`mount(element, { extensions })` adds a host's own commands, panels, badges and lines to the viewer. An extension is
`{ id, activate(ctx) }`; `activate` is called once the study is open.

```js
const seen = {
  id: "host.seen",
  activate({ session, signal }) {
    const images = new Set();
    session.commands.register({
      id: "mark",
      title: "Mark as seen",
      icon: "eye-open",
      shortcut: "N",
      when: () => !!session.view.state()?.sop,
      run: () => images.add(session.view.state().sop),
    });
    session.toolbar.add({ command: "mark", group: "seen" });
    session.paneMenu.add({ command: "mark" });
    session.overlay.add({ corner: "bl", text: (pane) => (images.has(pane.sop) ? "Seen" : null) });
    session.before("close", () => (images.size ? true : "No image was marked as seen."));
    signal.addEventListener("abort", () => images.clear());
  },
};
const session = await mount(element, { provider, extensions: [seen] });
```

`viewer/examples/extension/` is a whole one, notes about images, which uses everything below. To try it, serve `viewer/`
and open `examples/extension/`.

**What `ctx.session` has.** Nothing else of the viewer is handed out, and everything given is a copy.

| | |
| --- | --- |
| `commands.register({ id, title, icon?, shortcut?, when?, run })` | A command of the extension's. `icon` is the name of a Glyphicon of Bootstrap 3 (`"pencil"`). While `when()` isn't true it is shown disabled and its key does nothing. `run({ window })` gets the window it was asked in. |
| `toolbar.add({ command, group, order? })` | A button for it, after the viewer's own; those of the same `group` are together. A title without an icon is cut at 160 px, the whole is in its tooltip. Where there is no room beside the patient's details, all of the extensions' buttons go into "More tools". |
| `paneMenu.add({ command, order? })` | An entry at the end of a pane's menu. |
| `panels.add({ id, title, side, mount(el), unmount(), resizable? })` | A place at the `"left"`, `"right"` or `"top"` of the images, which get smaller by it. |
| `badges.add({ target, text(ref) })` | A short text at a `"series"` (`{ study, series }`, with `set` for a [set of it](#sets-of-one-series)) or a `"study"` (`{ study }`) of the series list, or at a `"pane"`. `null`: none. |
| `overlay.add({ corner, text(pane) })` | Text in a corner of every pane (`"tl"`, `"tr"`, `"bl"`, `"br"`), past the viewer's own there; `\n` starts another line. |
| `view.state(pane?)` | What a pane shows, the active one or the one that is named as for `view.capture`, `null` when there is no such pane or it shows something else now: `{ pane, study, series, sop, frame, window, layout, view, region?, level? }`. `region` is the part of a slide that is in the pane, `[x, y, width, height]` in pixels of its largest level, whose instance `sop` is. `level` is the level that is drawn at this zoom, `{ sop, index, count, columns, rows }`: its `sop` has the header of what is on the screen (feature `slide-levels`). `view` is how it shows it, to keep ([below](#extensions-keep-a-view)). |
| `view.open(reference, { onMissing? })` | Shows it again in the active pane: any of `study`, `series`, `sop`, `frame`, `window`, a `view` that was kept, or a `measurement` by its id. Resolves with whether it is shown. |
| `view.capture(pane?)` | What a pane shows, as a PNG `Blob`, without the text in its corners: the active one, the one with that number, or a place as `view.state()` or `text` gave it. `null` without an image, when the pane doesn't show that image any more, and when the image or the patient's details were replaced, corrected or withdrawn before the picture was made, or may have been (the host told of a change and didn't say within 5 s what it is). The page around the viewer has `state`, `open` and `capture` too, as `session.view` (feature `page-view`). |
| `annotations.list()`, `keyImages.list()` | The measurements, with their [values](#measurements-as-values), and the key images of the opened study. |
| `segmentations` | `list()`, `setVisible({ segmentation, segment? }, visible)`, `goTo({ segmentation, segment? })`: the [segmentations](#segmentations) of the study and of the priors that are open; and `create`, `add`, `update`, `remove`, `mask`, `setActive`, `importObject` ([Segments from code](#segments-from-code)). The page around the viewer has the same as `session.segmentations`. |
| `parametricMaps` | `list()`, `setVisible`, `setStyle`, `valueAt`, `goTo`, `create`, `remove`: the [parametric maps](#parametric-maps) of the study and of the priors that are open, and [maps from code](#maps-from-code). The page has the same as `session.parametricMaps`. |
| `objects` | `list()` and `setShown(sop, shown)`: what the study has [beside its images](#on-this-image), and what of it is on. The page has the same as `session.objects`. |
| `annotations.add({ type, sop, frame?, points, label?, id?, readOnly? })` | Puts a shape of [the extension's own](#own-annotations) on an image, and gives its id; `null` when the image isn't in the study. `update(id, { points?, label? })` and `remove(id)` change and take away its own ones. |
| `tools.use(tool, { label? })` | Gives the left button a drawing tool: what the reader draws with it is the extension's, until the reader takes another tool. `use(null)` gives it back. `tools.current()` is the active pane's tool. |
| `tools.use("segment-brush", { label?, keep? })` | The same with a tool that draws [segments](#drawing-segments), by its ID in `config.tools`. What is painted goes to the extension's segment with that `label` (as in [`add`](#segments-from-code)), a new one if there is none, and the reader can go on to the eraser or another of these tools with the same label. Without a `label` it is the reader's own work. `keep: false`: as with `create`. |
| `images.list()` | The images of the opened study: `{ study, series, sop, frames, columns, rows, modality, description, number, burnedIn, here, slide?, version? }`. `burnedIn` is what the header says about text in the pixels, `null` when it says nothing. |
| `images.render({ sop, frame? }, { maxSize?, format?, window?, signal? })` | A frame as a small picture, `{ blob, width, height, columns, rows, burnedIn }`, whether a pane shows it or not, after everything that a pane waits for. Its longer side is `maxSize` (64 to 4096, default 1024) or the image's own. `null` when the image isn't here, for a slide, and while `allow.exportImage` is false. |
| `images.render({ sop, region, focalPlane?, opticalPath? }, …)` | A part of a slide. `region` is `[x, y, width, height]` in pixels of its largest level, whose instance `sop` is. It is drawn from the smallest level that has the detail, at most from 1024 tiles. The picture also has `region`, the part that was drawn (cut to the slide), and `micronsPerPixel` when the slide's spacing is known. |
| `on(event, listener)` | Calls `listener({ changes })` after `"segmentations-changed"`, `listener({ segmentation, segment } \| null)` after `"active-segment-changed"`, `listener()` after `"annotations-changed"`, `"key-images-changed"`, `"parametric-maps-changed"`, `"objects-changed"`, `"tool-changed"` or `"view-changed"` (another active pane, image or plane, or another look of it), and `listener({ studyUid })` after `"study-opened"`. Gives the function that ends it. |
| `before("close" \| "change-study", answer)` | Asked before the viewer closes, and before `session.openStudy` or "Open..." leaves the study. `answer()` gives true, or `false` or a reason (or a promise of it): then the reader is asked, and can stay. |

A pane is `{ pane, study, series, sop, frame }`: its number, and what is in it. `frame` counts from 1 and is null for an
image that has one. `sop` is null where there is no one image: a plane, a volume, a grid of tiles. A line or a badge is
taken away with the image it was about before the next one has its own. On a slide, and in the top right of a plane, the
corners have the viewer's own parts in them: the lines are in the top left there.

`text` and `when` are asked when something changes and once a second, so they have to answer at once, from what the
extension knows already. All of an extension's together, for all panes and series, have 50 ms each time they are asked:
over it three times running the extension is switched off. So it is after three answers of one `text` or `when` that took
more than 50 ms each while they are asked once, but not the first time the extension is asked. While they are asked once,
`annotations.list()` and `keyImages.list()` give the same list again, the extension's own copy: sort or change a copy of it.

Of a study that is still arriving (`storage`), what an extension says goes when images of the study are replaced,
withdrawn or removed, and its texts are asked again, as they are after a correction. What a panel shows is the host's own:
the viewer doesn't know what in it is of the study, so renew it when your storage changes.

<a id="extensions-keep-a-view"></a>**A view that is kept.** `view.state().view` is JSON that the viewer can show again, in this session or a later one:

```js
// ctx.session of an extension, or the session that mount() resolves with
const { view } = session.view.state();           // keep it with the host's own data
const shown = await session.view.open({ view }, { onMissing: (parts) => console.log("Not as it was:", parts) });
```

It has the study, series, image and frame, the window, zoom, pan, rotation, flips and inversion; a plane's position,
orientation and slab (thickness and mode); a 3D view's camera, preset, shading and crop; a slide's place, level, focal plane and
optical path; the colours (the series' colour map, the series that is fused over it with its colour map, opacity and window);
and the frame of reference that a plane or camera is in. Not in it are links between panes and the layout.

<a id="saved-view-1"></a>It is plain JSON and may be read. This is version 1 (`SavedView` in the types). Ask for `version` first: when a member
goes or gets another meaning it is 2; members may be added to version 1. Give it back whole.

| | |
| --- | --- |
| `version` | `1` |
| `study`, `series`, `sop`, `frame` | The image. Of a plane or a 3D view the one that was under it, of tiles the first one, of a slide its largest level. `sop` is `null` in an annotation's view. `frame` is from 1, `null` for an image with one frame. |
| `frameOfReference` | The Frame of Reference UID that `view.mpr` is in, or `null`. |
| `view` | How it was shown, below; `null` for a slide. Of a document nothing in it means anything. |
| `slide` | `null`, or `{ centerX, centerY, scale, level, focalPlane, opticalPath, rotation, flipH, flipV }`: the middle of the pane in pixels of the largest level, pixels of the pane for one of those, the level (`"auto"`, or from 0, the largest), plane and path from 0, degrees clockwise. |
| `tiles` | `null`, or the grid, `"2x2"` (rows x columns). |
| `fusion` | `null`, or `{ base, overlay }`: the series' colour map or `null`, and `null` or `{ study, series, sop, colormap, opacity, window: { low, width } \| null, hidden }` of the series over it. Its window is in its stored unit. Absent where it isn't known. |
| `segmentations` | The study's stored segmentations that were on, by SOP Instance UID: these are turned on again and its others off. Absent when the study has none, and in older views: then they stay as they are. |

| In `view` | |
| --- | --- |
| `window` | `{ center, width }` in the image's values (HU for a CT); `null`: none was given, the image has its own. |
| `zoom` | `1` is as large as the pane allows. In 3D `spacingMm` is the zoom. |
| `pan` | `[right, down]` from the middle of the pane, in image pixels, so that it is the same in a pane of another size. Of a plane in the pixel spacing of its images. |
| `rotation`, `flipH`, `flipV` | 0, 90, 180 or 270 degrees clockwise, after the flips. |
| `invert` | `true` or `false`. |
| `presentationState` | The SOP Instance UID of the one that was shown, or `null`. |
| `mpr` | `null` for an image, else a plane or a 3D view: `plane` (`"axial"`, `"coronal"`, `"sagittal"`, `"oblique"`, `"3d"`); `basis`, three unit vectors (right, down, and right x down); `origin`, the point in the middle of the picture; `slabMm`, 0 for none; `projection` (`"mip"`, `"minip"`, `"average"`); `seriesUid`, which may be absent; `timePoint`, `{ sop, frame? }`, of a [scan over time](#scans-over-time) an image of the time point that is shown; of `"3d"` only `vr`: `{ preset, shading, spacingMm?, crop?, clip?, segments? }`, where `spacingMm` is the zoom (mm for a pixel of the pane), `crop` is `[x0, y0, z0, x1, y1, z1]` from 0 to 1 along the volume's columns, rows and slices, `clip` is `{ flip }` when it is cut at another pane's plane, and `segments` is `"only"` when the segmentations are shown without the tissue and `"off"` when they aren't shown. |

Vectors and points are in mm in DICOM's patient coordinates: x to the patient's left, y to the back, z to the head.

- What it is of is shown exactly, or nothing is opened and the answer is `false`: when the image, series or study isn't in the
  series list, when the text doesn't name its study and series, and when `study`, `series`, `sop` or `frame` is given beside it and
  differs. So it never shows another patient's or another study's images. To show another image, leave `view` out.
- A plane or a 3D camera belongs to a place in the patient. When the series is in another frame of reference now, or nothing
  of its volume can be seen from there, nothing is opened either: the answer is `false` and `"plane"` or `"camera"` is missing.
- `true` with `"image"` missing: the image is in the study but not here yet, or it was withdrawn. The pane waits for it and
  says so.
- How it was shown is restored as far as possible. `onMissing(parts)` is called before `open` answers with the names of
  what isn't: `"version"` (of another version only the image is used), `"study"`, `"series"`, `"image"`, `"window"`, `"zoom"`,
  `"pan"`, `"rotation"`, `"invert"`, `"plane"`, `"slab"`, `"camera"`, `"preset"`, `"crop"`, `"presentation"`, `"fusion"`, `"tiles"` (a grid of tiles: its first
  image is shown), `"slide"` (it has no such level, focal plane or optical path, or isn't a slide), `"time"` (the time point of a plane or a 3D view). It isn't called when nothing is missing. A damaged text doesn't throw.
- `"fusion"` is missing when the series that was fused isn't here, is of another patient, still arrives (it is drawn over the image
  once it has come), isn't registered to the pane's series any more, or when the browser can't draw it. The image is shown without
  it. A view that was kept before fusion was in it leaves the pane's as it is; in 3D none is drawn, and none is kept.
- A `window` beside it is used instead of its own.

<a id="measurements-as-values"></a>**Measurements as values.** Each of `annotations.list()` has `id`, `type`, `study`, `series`, `sop`, `frame`, `text`
and `value`, the viewer's own text for it, and (feature `all-frame-marks`) `allFrames: true` instead of `frame` for
[a mark on all frames](#marks-on-all-frames), which has no `patient`, and as a region no statistics. Further:

| | |
| --- | --- |
| `kind` | `"measurement"` (length, angles), `"region"` (ellipse, rectangle, freehand, polygon) or `"mark"` (arrow, text, a count point on a slide: `type: "count"`, its class's name as `text`, no values). |
| `state` | `"ready"`, or why there are no numbers: `"waiting"`, `"withdrawn"`, `"replaced"`, `"failed"`. |
| `values` | `[{ name: "length" \| "angle" \| "area", value, unit, shown }]`, not rounded, with UCUM units: `mm`, `mm2`, `deg`; `um` and `um2` on a slide; `{pixels}` and `{square pixels}` without a pixel spacing. With `atDetector: true` they are known to be sizes on the detector, larger than in the patient. Without it they are by the spacing that the image states; of a projection image that isn't always a size in the patient. `shown` is the number as the label on the image has it, rounded and in the label's unit: `{ text: "3.2 cm", value: 3.2, unit: "cm" }` beside `value: 32.04, unit: "mm"`. |
| `statistics` | Of a region: `{ state: "ready", mean, sd, min, max, count, unit, shown }`. In the unit that the viewer shows: `[hnsf'U]` (HU) for a CT, `g/ml{SUVbw}` for a PET whose SUV can be worked out, else the PET's stored unit (`Bq/ml`, ...), and `null` where none is known: the numbers are the image's own. `approximate: true`: of a reduced or lossy image, or not of every pixel of the region. `clipped: true`: part of the region is outside the image, and only the rest has values; `values` has the area of all of it. `shown` has them as the label does, as texts: `{ mean: "42.0", sd: "5.1", min: "10.0", max: "80.0", unit: "HU" }`, with `""` for a unit that isn't known. Otherwise only `state`, `"unavailable"` when there will be none. |
| `points` | `[[column, row], ...]` on the image, in pixels from the outer corner of its first one (its centre is `[0.5, 0.5]`); on a slide of its largest level. A region's outline, or the points it was made of: the same ones as in `patient`, in the same order. Absent in a plane, and without numbers. |
| `patient` | `{ frameOfReference, points: [[x, y, z], ...] }` in mm: a region's outline, or the points it was made of. Absent without a frame of reference. |
| `view` | Of one in a plane: the [view](#extensions-keep-a-view) it was drawn in, or last moved in. `view.open({ view })` shows that plane again. Absent on an image, which has `sop` and `frame`, and without numbers. |
| `presentationState` | The SOP Instance UID of the presentation state it is saved in now (on a slide: of the slide measurement SR). Absent while it is unsaved: before the first save, after a change until the next one, and always in a plane, which isn't saved in one. It is there as soon as the sink took the object (`stored` or `queued`), and goes if that fails later. |

| `trackingUid` | (Feature `measurement-reports`.) The Tracking Unique Identifier that the measurement has in every report made of it. It stays when the measurement is changed and saved again. Absent of a count point. |

Write down `shown` and the report says what the reader saw; calculate with `value`.

<a id="measurements-for-a-report"></a>**Measurements for a report of your own.** An application that writes its own structured report can take the measurements into it as they
are, instead of building their content again. (Feature `measurement-reports`.)

```js
const { groups, images, codingSchemes, included, skipped } = session.annotations.toDicom();
```

- `groups` are Measurement Group containers (DCM 125007, TID 1501) in the DICOM JSON Model, one for each measurement, with its tracking identifiers, its
  numbers with UCUM units, a region's statistics and the place on the image (SCOORD). Append them to the Content Sequence of the report's Imaging
  Measurements container (DCM 126010). The report's root says who observed it: the groups don't.
- `images` are the ones they refer to, `{ study, series, sop, sopClass }`, for the report's Current Requested Procedure Evidence Sequence.
  `codingSchemes` are items for its Coding Scheme Identification Sequence, when a group has a code that isn't a standard one.
- Without `ids` they are the reader's own measurements of the open study. Another reader's, and those of an extension, only come by their ids:
  `toDicom({ ids })`.
- `skipped` says what isn't there and why, `[{ id, reason }]`: `"no-value"` (an arrow or a text), `"not-here"`, `"image-type-unknown"`, or the
  annotation's `state` when it has no numbers now.
- One drawn in a plane has no image, so only its values are there. With `coordinates3d: true` it has its points in the patient too
  (SCOORD3D), which a Comprehensive SR may not have: only for a Comprehensive 3D SR.
- **The same measurement in two reports** has the same Tracking Unique Identifier in both, so that a reader of both can tell. A host with `reporting` gets no measurement report from the viewer, unless
  its config asks for it.

The numbers are always those of the image that is here. When a storage replaces, corrects or withdraws it they are gone at
once; `value` stays, as text. An image that is replaced is `"replaced"` until the new one is here, then `"waiting"` until the
reader has seen the measurement on it, then `"ready"`. `"withdrawn"` is only said of one that was taken away. Where the new
image has another pixel spacing, the reader's own measurement is of that one from then on, which is a change to be saved;
another reader's, which can't be changed, stays `"replaced"`. The statistics come when the viewer has drawn the region, so of one that
was loaded and not shown yet they are `"waiting"`. They have the number and unit of the viewer's label, its lists and what
it saves, worked out from the header of now: a corrected patient weight changes all of them.

<a id="own-annotations"></a>**An extension's own annotations.** `annotations.add` and what is drawn with `tools.use` make shapes that belong to the extension. `type` is
`"rect"` or `"ellipse"` (two opposite corners), `"polygon"`, `"freehand"`, `"arrow"` (the tip first), `"length"`, `"angle"` or `"cobb"`; `points` are `[column, row]` in pixels of the image, from the
outer corner of its first one, on a slide of its largest level. With `readOnly: true` the reader can't move or delete it. `label` is `{ id?, name, color?, dashed?, values? }`: `name` is shown at the shape, `values: false` leaves out lengths and statistics.

```js
session.tools.use("ellipse", { label: { id: "nodule", name: "Nodule", color: "#4fc3f7", values: false } });
session.on("annotations-changed", () => keep(session.annotations.list().filter((a) => a.extension === "host.labels")));
```

The reader moves and deletes them as their own, but the extension keeps them: they are in no draft and nothing the viewer saves, and leaving the study doesn't ask about them.
In `annotations.list()` they have `extension`, `label` and `made`, the points as `add` takes them. They need `allow.measure`, and work where the config hides the measuring tools.

**When something changes.** The listeners of `on` are called without arguments (but for `"study-opened"`), in a turn of their own after the change: what
they read then is what is there. Several changes in a turn are one call, and there is none when what is to be read is the same
as before. While the reader scrolls or drags `"view-changed"` comes for each step, so do little in it. A listener that throws
switches its extension off; the others are called.

`"study-opened"` comes for the first study and for [each next one](#the-next-study), with its `studyUid`, when the panels are
there and `view.state()` is the new study's. Its images may still be arriving. It is the only subscription that goes on from study to study. The
others end with the study they were made in, so make them in its listener:

```js
activate({ session }) {
  session.on("study-opened", ({ studyUid }) => {
    session.on("annotations-changed", () => send(studyUid, session.annotations.list()));
  });
}
```

Subscribe to it in `activate` before anything is waited for: one that comes later isn't told of the study that is open.
It isn't the `"study-changed"` of the host's session, which says that objects were added to the open study or replaced.

**A text has the room that is there.** In a corner that is four lines of all extensions together, and no more than 42% of
the pane's width; fewer in a small pane, down to none, because the viewer's own lines and marks are neither moved nor
covered. A line has at most 200 characters. What is left out ends in "…", and the whole of it is the text's title. Host
text has a look of its own, which no theme changes, so that it isn't taken for a value of the viewer.

**A panel's element** is in a shadow root. Neither the viewer's styles nor the page's reach it and its own don't get out:
put them on the root (`el.getRootNode().adoptedStyleSheets = [sheet]`), or a `<link>` in the element. The colours and the
font are those around it until the panel says otherwise. Keys typed in a field of it are no shortcuts, and a control of it
that has the focus keeps Enter, Space, the arrows and the like, whatever commands have them.

A panel is clipped: nothing in it is drawn outside, however it is placed. A menu has to fit in, or scroll. For something
larger `ctx.session` has nothing. What the browser has works: a `<dialog>` in the panel, opened with `showModal()`, and an
element with `popover` are drawn above the page. Open one only when the reader asked for it, as it lies over the images.

**On other screens** ([More than one screen](#more-than-one-screen)) lines and badges are in the panes there too, by the
same rules, and a pane's number counts on from window to window. Each window's toolbar has the extensions' buttons, with its
own "More tools", and makes room for the patient's details first. One that is pressed there acts on a pane of that window:
it makes one the active pane, if none of them is, as the viewer's own tools do. Whether it is shown disabled is, in every
window, what `when()` says now. What it leads to:

- A window that `run` opens: use `run({ window })` and `window.open(...)`, before anything is waited for. A browser lets
  only the window that was clicked open another, and blocks it from any other.
- Panels, the badges of studies and series, and "Switched off: ..." are on the viewer's own page only.
- The question before closing is on the viewer's own page too, whichever window it was asked from. While it stands the
  shortcuts do nothing in any window; the images on the other screens can be used with the mouse.

A window that shows nothing any more (the viewer was closed, another one took the window) has none of their text left.

**Shortcuts** are written as in `config.shortcuts`. One that the viewer has, by itself or by the config, or that another
extension has, is left out with a line on the console that names both; the command stays, without a key. So are the
browser's copy, cut, paste and select all. When
`session.configure` changes the viewer's keys this is looked at again.

**What the config forbids stays forbidden**: without `allow.exportImage` `capture` gives null, without `allow.keyImages`
the list is empty. `view.open` shows only studies that are in the series list: for any other, another patient's above
all, it answers false.

**Another study.** When the session goes on with [the next study](#the-next-study) the extensions stay: `activate` isn't
called again, and `ctx.signal` goes on. `unmount()` is called for each panel before the study goes, and `mount(el)` with a
new element once the next one is open; `view.state()` says in `unmount()` what was there, and then nothing until the next
study is open. A `view.open` or `view.capture` that isn't answered by then gives false or `null`. What was subscribed to with `on`
ends with the study, all but `"study-opened"`: subscribe again in its listener. What an extension keeps
of a study itself, it keeps by the study's UID, and what it shows outside its panel it closes in `unmount()`.

**Closing.** `session.close()` asks the extensions first and resolves with false when the reader stays. Work that isn't
saved is in the same question only where it would be lost: the sink keeps no drafts, or writing the draft failed; what
is on its way to the server is safe, and isn't asked about. A
draft that waits for its pause is written first and waited for, up to 5 s. Meanwhile no window of the viewer, those on
other screens included, takes input, and in each a line says "Keeping your work..." (`role="status"`); a change that
came all the same (a script) is written too, within the same 5 s. A sink that hasn't answered by then counts as one that
failed, and the question says that it hasn't answered. Where a draft keeps the work, the viewer closes without a question
(the reader finds the work when the study is opened again). A question waits for the reader's answer, however long that
takes; while it stands the windows on other screens still take no input and say so, until the viewer is closed or the
reader stays. What changed all the same while the question stood is written to the draft after "Close anyway", and if
that write fails the reader is asked again. When the storage
takes the study back (`revoked`) nobody is asked: the draft is written as the viewer goes, and if that write fails the
work is lost, with nobody left to tell.
`session.close({ ask: false })` asks nobody and takes a question that stands away: a host that closes for reasons of its
own (signing out, a timer, its page going) calls that. `session.openStudy` and "Open..." ask only what is there for
`"change-study"`: an extension with something to lose needs both. The question is above every other dialog, the page's
too, and while it stands only it can be used on that page. Neither is anybody asked when the browser closes the page;
for that the page has `beforeunload`, and `session.unsaved()` says whether work would be lost;
`await session.drafted()` says when the draft is written ([viewer-host-contract.md](viewer-host-contract.md) section 10.2).
Before anything else of the viewer goes, `unmount()` is called for each panel and `ctx.signal` is aborted. What an extension
has running of its own (timers, requests, listeners on the page) it ends then.

**When one fails.** An error in any function of an extension that the viewer calls, also in a promise it gives back,
switches that extension off: everything it added goes, its signal is aborted, and what it still calls does nothing. So
does an answer to `before` that takes longer than 5 seconds. The reader sees "Switched off: host.seen" in the status bar,
the console has the error. The images, the viewer's tools and the other extensions go on, and the viewer closes without
it.

That is meant for mistakes, not for what can go wrong in good order. A request that fails in `run` is an error like any
other: uncaught, it takes the extension with it, and what the reader had typed in its panel. Catch it and say it in the
panel, as the example does. What an extension's own timers or listeners throw is the page's: the viewer doesn't see it.

An extension runs in the page, with the page's rights. This keeps its errors away from the images; it doesn't confine
code the host doesn't trust. The element of a panel, for one, is in the viewer's own document, and from it an extension
can get anywhere in it. What isn't in `ctx.session` is no promise, and can be another thing in the next version.

## Labeling

`dcmnorm-viewer/labeling` makes the viewer a labeler's tool: it says what to do and in which order, has a button for each
label, asks questions about each image, shows what a model suggests, and gives the host the result as JSON. What labeling
doesn't use is hidden.

```js
import { mount } from "dcmnorm-viewer";
import { labeling } from "dcmnorm-viewer/labeling";
import { httpModel } from "dcmnorm-viewer/model";

const work = labeling({
  task: {
    id: "nodules-1",
    title: "Mark the nodules",
    instructions: "Mark each nodule of 4 mm or more.",
    steps: [
      { title: "Judge the image", text: "Can it be used?", questions: ["quality"] },
      { title: "Mark", text: "Draw around each nodule.", labels: ["nodule"] },
    ],
    labels: [{ id: "nodule", name: "Nodule", shape: "ellipse", color: "#4fc3f7" }],
    questions: [{ id: "quality", text: "How is the image?", options: ["good", "limited", "unusable"] }],
  },
  load: ({ studyUid }) => server.get(studyUid),        // what was kept, or null
  save: (result) => server.put(result),                // a moment after each change
  submit: (result) => server.finish(result),           // the reader is done with the study
  model: { name: "our model", send: httpModel({ url: "/label" }), maxSize: 768, batch: 4 },
});
const session = await mount(element, work.options({ storage, studyUid }));
```

**The demo** is at [pohcee.github.io/dcmnorm/labeling](https://pohcee.github.io/dcmnorm/labeling/). Its source is `viewer/examples/labeling/`: serve `viewer/` (after `npm run sync-wasm`) and open `examples/labeling/`. Its images are made up in the
page, and a few lines of image processing stand in for a model. It can also ask a server of your own.

**The task.**

| | |
| --- | --- |
| `id`, `version?`, `title?`, `instructions?` | `id` and `version` go into the result. |
| `unit` | What is finished one after the other: each `"image"` (default), `"frame"`, `"series"`, or the `"study"` as a whole. |
| `steps` | The method, in order: `{ title?, text?, labels?, questions? }`, or a text. A step is ticked off when what it names is done. |
| `labels` | `{ id, name?, description?, shape?, color?, shortcut?, min?, max? }`. `shape` is `"rect"` (default), `"ellipse"`, `"polygon"`, `"freehand"`, `"arrow"`, `"length"`, `"angle"`, `"cobb"`, or `"mask"` for [one that is painted](#masks-in-a-task). The first nine have the keys 1 to 9. `min` and `max` are per item. |
| `questions` | `{ id, text, type?, options?, required?, min?, max?, unit?, when? }`. `type` is `"choice"` (default), `"choices"`, `"text"` or `"number"`. `when: { question, is }` asks it only after that answer to an earlier one. |
| `images` | `{ modalities?, filter?(image) }`: which images of the study are part of it. |

A mistake in it is thrown by `labeling()` as a `TypeError` that names it.

**What the reader does.** The item is the one of the image that is shown, so scrolling moves on too. "Done, next" (N) goes to
the next one that is left, and says what is missing when something is. J skips, B goes back, Y accepts all suggestions of the
item. A label's tool stays until it is chosen again; while it is there, marks can be moved.

**The result**, `LabelingResult` in the types, is what `save`, `submit`, `work.result()` and `work.on("changed", listener)` give. Each item has its
`status` (`"todo"`, `"done"`, `"skipped"`), `answers` and `labels`. A label has its `points`, `[column, row]` in pixels of the image from the outer corner of
the first one, the image's size, whether the reader or a model made it (`source`), and its `state`. What a model said and the reader refused stays, as
`"rejected"`; what the reader moved is `edited`. So the result also says how good the model is.

- Labels aren't measurements: they are in no draft, no save as DICOM and no report. The host keeps the JSON, and gives it back in
  `load`. It is taken only for the same task `id`, `unit` and study.
- When `load` fails nothing can be labeled and nothing is saved, so that what is there isn't written over. The reader can try again.
- Saves of a study come one after the other, also when it is left and opened again in the same `labeling()`. Across pages and tabs your server has to refuse the older one.
- `submit` doesn't stand in for `save`: work that couldn't be saved is still asked about when the reader leaves, because `load` would give what was there before.
- When `save` fails the reader is told, and it is tried again with the next change. Leaving the study, or closing, saves first, and asks the reader
  when that fails. A page that is closed suddenly loses at most what was done in the last moment.

**`work`** also has `extension` (for a viewer you configure yourself; `work.options(more)` is only a preset, and `more`, with its `config`, goes over it), `progress()`,
`goTo(key)`, `suggest("all" | "current" | "view" | keys | { region })`, `stop()` and `apply(labels, { by, accept })`, which puts in labels that were made elsewhere, as a batch job's:

```js
work.apply([{ sop, labels: [{ label: "nodule", box: [120, 80, 160, 118], confidence: 0.8 }] }], { by: "nightly run 12" });
```

Of a whole slide image `sop` is the instance of its largest level, and the places are in pixels of that level. An image takes 200 labels at most.

**With a model.** `model` has `send` and what is sent, as in [Asking a model](#asking-a-model), and: `name` and `version`, kept with each label;
`instructions` beside the task's; `perItem`, how many pictures of a series, a study or an image with several frames (12, evenly spaced);
`apply: "accept"`, so that the reader needn't accept each; `auto: true`, so that it is asked when the study opens. The model is told the
task in words (`instructions`), as data (`input`), and with a JSON Schema of the answer (`output`):

```json
{ "images": [{ "id": "image-1",
  "labels": [{ "label": "nodule", "box": [30, 41, 44, 56], "confidence": 0.8 }],
  "answers": { "quality": { "value": "good", "confidence": 0.9 } } }] }
```

A `box` is `[left, top, right, bottom]`, other shapes are `points`, and masks are [below](#masks-in-a-task), in pixels of the picture as it was sent. The viewer turns them into pixels of the image.
What doesn't fit (an unknown label, a place outside the picture, too few points) is left out, and the reader is told how many. Suggestions are dashed
until the reader decides, and an item isn't done before that.

**Of a slide** a part is sent, since the whole of it says little when it is small. "Suggest for this view" sends what the pane shows; `work.suggest("view")` does the same, and `work.suggest({ region: [x, y, width, height] })`
asks about any part, in pixels of the largest level. The model gets the picture with `micronsPerPixel`, the viewer puts its labels in their place on the slide, and suggestions that were still open in that part make room for them. Only the labels are
asked for: the questions are about the whole slide. Slides aren't in "Suggest for all" and `auto`.

<a id="masks-in-a-task"></a>**Masks in a task.** A label with `shape: "mask"` is painted, pixel by pixel:

```js
labels: [{ id: "liver", name: "Liver", shape: "mask", min: 1, color: "#81c784", type: { value: "10200004", scheme: "SCT", meaning: "Liver" } }],
```

- `type`, `category`, `anatomicRegion` and `laterality` are optional, as in `config.segmentation.labels`. `min` is 0 or 1 and there is no `max`: all that is painted of a label on an image, or a frame, is
  one mask, whatever its parts; a slide can have several.
- Under the label that is chosen are the brush (D), the eraser (E), the freehand and the polygon fill, and Grow region. The size of the brush and its range of values are in the
  toolbar, under Segment. Undo is Ctrl+Z. The labels are independent: painting one takes nothing from another, unless `config.segmentation.overlap` is `"replace"`.
- **In the result** the label has `type: "mask"` and a `mask` in place of `points`: `{ size: [rows, columns], encoding: "rle", order: "rows", counts }`, runs as in [Masks from code](#masks-from-code),
  always at the image's own size. In a study or a series there is one for each image that has some. On a slide it is of one level, `size`, and has `tiles` with
  `{ row, column, rows, columns, encoding, order, counts }`, and a slide can have several of a label: one for each part that a model was asked about, and one for each level that the reader painted at ("Paints at"
  in the tool's settings). A model's is of that level too. Choose one in the list to go on with it.
- **From a model** a mask is `"polygons": [[[x, y], ...], ...]`, the outlines of its parts, which is what the instructions ask for, or `"mask"`:
  `{ encoding: "rle", order, counts }`, `{ encoding: "png", size, data }` with the PNG in base64, or `{ encoding: "polygons", polygons }`. `size`, `[rows, columns]`, is the
  picture's unless it says otherwise. All masks of a label on a picture are put together. `work.apply` takes the same, but no PNG, and of a slide only a `mask` with `size` and `tiles`, as a result has it.
- A mask that is suggested has a dashed outline. The reader accepts it, rejects it, or paints on it: then it is accepted and `edited`, and `by` still names the model. Where the reader has painted that label on
  an image (not a slide) already, a model's isn't taken.
- They are the host's, as all labels: they are saved by the page as JSON, not as DICOM. To have a DICOM SEG, give the `mask` as a plane to `segmentations.add`.

**Limits.** Masks are painted on images, not on MPR planes, which the labeling mode hides. The patient bar always has the
patient's name, so give labelers de-identified studies. The build for a page opened from disk doesn't have it.

### Several labelers

`reviewing()` shows a reviewer what several labelers did on the same study: each one's marks in a colour of their own, which can be hidden, their answers side by side,
and where they differ. "Next difference" (J) goes to the next image they don't agree on. Nothing can be changed, and nothing is saved.

```js
import { reviewing } from "dcmnorm-viewer/labeling";

const review = reviewing({
  task, // the labelers'
  load: async ({ studyUid }) => (await server.allOf(studyUid)).map(({ name, json }) => ({ reader: name, result: json })),
});
await mount(element, review.options({ storage, studyUid }));
```

`review.comparison()` is what it shows, as data. `compareResults(readTask(task), results, { overlap })` gives the same without a viewer or a page, for example in Node:
`{ readers, items, compared, differing }`. Each item has its `labels` as findings, `{ label, agreed, marks }` with a mark or `null` for each reader, and its `answers`, `{ question, agreed, values }`.

- Only those who have finished an item (`"done"`) count for it, and it takes two of them: otherwise `agreed` and `differs` are `null`. Suggestions that nobody has accepted aren't compared.
- Two areas are one finding when they have the same label and frame, and their bounding boxes share at least `overlap` (0.5) of what they cover together. Of two masks the pixels themselves count, image by
  image; on a slide only masks of the same level are compared. Lines, angles and arrows are one when each point is
  within 2% of the image's longer side.
- It throws when a result is of another task or study.

## Asking a model

`dcmnorm-viewer/model` sends small copies of many images to a model of yours, with instructions, and gives back each answer with the
images it is of. Labeling uses it; it is as good for a finding, a description or a draft of a report. The viewer knows no model and no address: `send` is yours.

```js
import { runModel, httpModel } from "dcmnorm-viewer/model";

const drafts = {
  id: "host.drafts",
  activate({ session, signal }) {
    session.commands.register({ id: "draft", title: "Draft a report", run: async () => {
      const images = session.images.list().filter((image) => image.modality === "DX");
      const { results, failed, skipped } = await runModel({
        session, signal, images: [images], maxSize: 1024, // all of them in one request
        kind: "report", instructions: "Describe what you see.", schema: { type: "object", properties: { text: { type: "string" } } },
        send: httpModel({ url: "/ask" }),
      });
      showDraft(results.map(({ value }) => value.text)); // your own: a draft for the reader to check
    } });
    session.toolbar.add({ command: "draft", group: "ai" });
  },
};
```

| Option | |
| --- | --- |
| `session` | An extension's `ctx.session`. |
| `images` | Of `session.images.list()`, with a `frame` for one of several (`framesOf(images)` gives all). Of a slide with a `region` (and `focalPlane`, `opticalPath`), as for `images.render`. Lists of images are one request each. Left out: the whole study. |
| `send(request, { signal })` | Asks the model; gives its answer, or a promise of it. An error is tried again, unless it has `retry: false`. |
| `kind`, `instructions`, `input`, `schema` | Go to the model as they are. |
| `read(answer, request)` | Makes of an answer what you want. Default: JSON, from text too. |
| `onResult({ request, images, value })`, `onProgress({ total, done, failed, skipped })` | As the answers come. |
| `batch` 1, `parallel` 2 | Images in a request, requests at a time. |
| `retries` 2, `timeout` 120000 | |
| `maxSize` 1024, `format` `"jpeg"`, `window` | Of the pictures, as for `images.render`. |
| `allowBurnedIn` `false` | Also send images whose header says that text is in the pixels. |
| `signal` | Stops it. |

A request is `{ version: 1, id, kind, instructions, input, output, images: [{ id: "image-1", mime, blob, width, height, modality?, frame?, frames?, micronsPerPixel? }] }`.
`httpModel({ url, headers?, credentials? })` posts it as JSON, each image with `data` (base64) in place of `blob`, and reads JSON.

- **Keep the model's key on your server.** Anything in the page can be read by whoever opens it. Let `httpModel` ask your server, and that the model.
- **What is sent.** No UID, name, date or other text of the header but the modality. The picture is the whole image, or the `region` of a slide that you gave: not cropped, padded or turned. Text that is burned into
  it is sent with it. Images whose header says so (Burned In Annotation: YES) are skipped, but many files with such text don't say it: check yours before you send them anywhere.
- `skipped` says which images weren't used and why: `"burned-in"`, `"slide"` (without a `region`), `"not-here"` (still arriving), `"replaced"` (the host replaced the image while the model was asked, so
  the answer is of the old one, and it isn't used for the others of that request either, unless `partial: true` says that the answer tells what is of which picture). `failed` has the images of a request that failed, with the error. `runModel` doesn't reject for either.
- For a run over many studies without a viewer, the [command line](cli.md#whole-slide-images-wsi) makes the same pictures: `dcmnorm --wsi slide/*.dcm part.jpg --region X,Y,W,H --scale-max-size 1024`, with `X,Y,W,H` as in `region`. Labels
  made from them go in with `work.apply`.
- What a model says is a suggestion. The viewer is not for diagnostic use, and that goes for answers shown in it.

## Hanging protocols and saved states

The Protocol menu has two ways to come back to a screen that a reader has arranged:

| | A protocol | A saved state |
| --- | --- | --- |
| Made with | Save current layout as my protocol... | Save the state for this patient... |
| Is for | every study that fits its rules | the studies on the screen, no others |
| Holds | rules: no UID, no date, no patient | how each pane was: slice, zoom, pan, window, plane, camera, crop, place on a slide, tiles, fusion; and Link with what linked panes share |
| Is kept | in this browser, or by the host (`stores.protocols`) | in this browser, or by the host (`stores.states`) |
| Is used | when a study is opened, if "Apply automatically on open" is on; or from the menu | only from the menu, where it is at the top while one of its studies is open |

What a browser keeps is for whoever uses that browser: it doesn't know one reader from another, so a second reader who may open
the study there sees the first one's saved states, and can delete them. Where readers share a computer's account, let the host keep
them for each (`stores.states`), or use `persistence: "none"`, which keeps new ones only until the page is closed (those stored
before are still listed). When the browser refuses to store a state, the viewer says that it is kept only until then.

**The Save dialog** derives a protocol from what is on the screen, and shows it to be changed first:

- **Use when a patient has:** the modalities, the body part and, if the reader types them, words of the study's description.
  With more studies on the screen (up to four) there is a rule for each: another kind of study by its own modalities, an
  earlier one of the same kind by its place, as the most recent, the second or third most recent, or the
  oldest. A study has to have all the modalities of its rule, so a protocol made of a PET/CT isn't hung for a CT alone.
- **Panes:** a line for each, with the shortest rule that finds its series among those of the study: the modality alone where
  that is enough, else a plane, an image type or a word of the description. The list beside it has the other rules that find it.
  A pane can be left empty.
- Under a pane is what isn't kept of it, and why. **The check:** with every change the dialog hangs the protocol on the studies
  that are open, and says where another series would come than the one on the screen.
- **Update** changes the protocol that the screen was hung by; **Save as new** leaves that one alone.

Of how a pane is shown, a protocol keeps what means the same for another patient: the plane, the 3D preset and side, a CT's
window in HU, a PET's range in SUV, the colour map, an inverted picture, the slab, the fused series with its colour map and
opacity, and the link groups. It leaves out an MR's window (the values differ between scanners), the range of a PET without
SUV, the slice, zoom, pan, crops, and the place and magnification on a slide.

**A protocol for several studies** (current, latest and oldest prior of a mammogram; a PET/CT and slides) hangs from any of those
that it has a rule of modalities for, whichever is older, and is applied by itself only for a patient who has all of them.
From the menu it hangs what there is, and the other panes say which study is missing. "Mammography: with oldest prior" in the
menu is one: a screen for each study, or the three above each other on one window, the oldest on top. The patient's other studies are often
known only a moment after the first images: the viewer changes to such a protocol by itself within 15 seconds of the opening, and
only while the reader hasn't changed anything on the screen. After that a line of text says that it is in the menu. Of several
studies that fit a rule of modalities, the closest in date is taken, and only one whose Patient ID and birth date agree.

**An overlay may be of another study than the pane's**, such as last year's PET over today's CT. It comes when that study is
there. Two studies are in two frames of reference, so the overlay needs a registration: with Link on and both studies on
the screen the viewer makes one by itself, and the overlay follows; if there is none after 30 seconds, or Link is off, the
viewer says what to do. One that the reader has to confirm keeps the overlay hidden until then, as always.

### No blank panes

A pane without images is room that the others could have, so the viewer looks at what a study fills before it hangs it.

**Which protocol.** The reader's own go before the organisation's, and those before the built-in ones. Among those of one kind the first
choice is the one with the closest rules (a protocol for several studies, then words of the study's description, body part, modality,
then the order in "Manage my protocols"). It hangs when the study fills its panes as they ask. When a pane would stay empty, or
would get another series than it asks for, the protocol with **the most panes that get what they ask for** hangs instead:

- A pane counts when it names something of a series (a modality, side, view, plane, body part or word) and there is such a series. A
  pane that follows another counts when it gets the series that belongs to that one. A pane for "the first series" doesn't
  count: any study fills it.
- Of two protocols with as many, the one that shows the most series; then the first choice.
- Rules of one kind only: a protocol of the reader's gives way to the organisation's only when it would show no image at all.

**Which panes.** Panes of the main window that the study has nothing for go, and the images get the room: an MR of three series without
a prior is 1x3, a CT of one series 1x1, a mammogram without a prior its four views in one row. Whole rows and columns go
first. Where empty panes are left between the others, these move together into the layout with the fewest left over; with a prior on
the screen only into one row, so that a prior never stands above another view than its own. A pane stays when something is
still to come for it, when it says why it is empty (a study that is missing, or that may not be shown), and when the protocol
leaves it empty on purpose. Windows on other screens keep their layout.

**When.** What isn't known yet counts as filled: while the patient's other studies are looked up, the pane for the prior is there. Once
every series and the prior are known, or it is known that there is none, the viewer goes over both once more; the images on the
screen stay as they are. It does so only within 15 seconds of the opening, and only while the reader hasn't clicked, scrolled or pressed
a key. After that nothing moves until the reader picks a protocol, which is then laid out by what the study has.

**To keep the empty panes** of a protocol, tick "Keep empty panes" in the Save dialog or in "Manage my protocols" (`emptyPanes: "keep"` in the
protocol). A host's store has to say that it takes this: `accepts: ["emptyPanes"]` in [`stores.protocols`](#stores). A protocol saved
from a screen whose pane for a prior was dropped still has that pane, for the next patient.

### Protocols as DICOM files

"Manage my protocols" exports a protocol as a DICOM Hanging Protocol object (SOP class `1.2.840.10008.5.1.4.38.1`) and imports
one. The object is about no patient and names no person.

Its standard attributes say what the standard has words for: the modalities, the current study and its priors (the nth, or the oldest), each display's
place on the screens, its series by Modality, Body Part Examined, Laterality, View Position, Image Type and plane, MPR, slab and
3D, fusion, the standard palettes, the CT windows that have a VOI Type, the patient's orientation, true size, and the displays
that scroll together. The whole protocol goes along as JSON in a private element, `(0099,2012)` UT under the creator
`DCMNORM VIEWER`, and this viewer reads that one back, so nothing is lost between two of them. Another product sees the
standard part only: a series found by words of its description, "the second such series", opacity, a window other than those
named, a PET's range and an overlay of another study aren't in it.

Partial Data Display Handling (0072,0208) is `ADAPT_LAYOUT`, or `MAINTAIN_LAYOUT` for a protocol that keeps its empty panes. Read
from another product's file, `MAINTAIN_LAYOUT` keeps them too. Files that this viewer wrote before it had the choice all say `MAINTAIN_LAYOUT`:
there the protocol in the private element counts, which says nothing of it.

A file of another product is read from its standard attributes. The dialog lists what it asks for that this viewer doesn't do:
rules on other attributes, a fifth study, further presentation groups, tiled and cine boxes, other orders of the images,
other VOI types, procedure codes, and priors by their age (they are taken by their order). Its places on the screen go to the
nearest of the viewer's layouts. A protocol that names no modality or body part isn't applied automatically until the reader
says so.

## Reading protocols

A hanging protocol says how images are laid out once. A reading protocol goes through a whole read: a list of steps, each with a layout, the
place to go to, what plays, the tool to use, what to look at and why. Feature `reading-protocols`.

**To read by one**, take it from the Protocol menu, **Read step by step**, which lists those that fit the study. The bottom bar says which step it is.
**N** goes to the next step and **Shift+N** to the previous one, which is as the reader left it. The Guide tab in the sidebar has what the step is about,
the reason, the sources and the list of steps. Nothing is drawn over the images. A step that the study has nothing for is left out, and the Guide says why: no scan over
time, no prior, nothing outlined. Whoever lays the panes out otherwise, or puts another series in one, has left the step: the bar then offers
**Return to step**. What was measured stays in any case. **Learn**, in **Reading protocols...**, opens the Guide from the start.

**Two come with the viewer**: *4D CT of the lung* and *Chest x-ray, two views*. Both are drafts made from published sources, which each step names, and no radiologist has reviewed them
yet; the Guide says so. They are in English. The chest protocol finds the frontal and the lateral image by their series description or View Position (`PA`, `AP`, `LAT`, `LL`, ...); where neither
says it, the images are in the order of the series.

**To record one**, choose **Reading protocols...** and **Record a new one**, read as always, and press **New step** in the bottom bar each time the screen is as the step should show it. It notes the layout, the windows, MPR and 3D, what plays, a
scroll through the scan, the kind of measurement that was drawn and whether a key image was marked. **Finish** opens the editor: give each step a name, say what to look at, join,
move or delete steps, and save. Places are kept in a form that suits the next patient too: a structure that is outlined (`GTV`, `Lungs`), the point last shown with the crosshair, which the next
reader is asked for, or the distance from the middle of the scan. A measurement's value, a note's text, names, dates and UIDs are not recorded, and a protocol with a date or a UID in
its text isn't saved.

**Reading protocols...** has all of them: start, learn, edit, export and import as a JSON file, and **Export for an agent**, the same steps as a `SKILL.md`. They are also in
the file of [Export my settings](#settings-that-travel).

### The file

```json
{
  "type": "dcmnorm-reading-protocol", "version": 1, "id": "lung-target", "name": "Lung target",
  "match": { "modalities": ["CT"], "overTime": true },
  "review": { "status": "draft" },
  "marks": { "target": { "label": "the tumor", "structure": "^(gtv|itv)", "else": "ask" } },
  "steps": [{
    "id": "watch-it-move", "title": "Watch it move", "needs": ["time"],
    "hang": { "layout": "1x2", "panes": [{ "study": "current", "modality": "CT", "view": "coronal" }, { "study": "current", "sameSeriesAs": 0, "view": "sagittal" }] },
    "panes": [{ "at": { "mark": "target", "centered": true }, "zoom": 2 }, { "at": { "mark": "target" }, "time": "farthest" }],
    "play": [{ "pane": 0 }], "ask": { "measure": "length", "pane": 1 },
    "guide": { "say": "Which way does it go, and how far?", "why": "Lung tumors mostly move head to foot." }
  }]
}
```

- **`match`** is for which studies it is offered: `modalities`, `bodyParts` and `descriptions`, of each any of the words, and `overTime: true` for a scan over time only.
- **`hang`** is the `layout`, `panes`, `link`, `studies` and `priors` of a [hanging protocol](#hanging-protocols-and-saved-states).
- **`marks`** are the places. `structure` is a regular expression for the name of an outlined structure, `all: true` takes every one that fits as one place. Where there is none, `else`
  counts: `"ask"` (the reader clicks on it with the crosshair), `"middle"` of the scan, or `"skip"`, which leaves out the steps about it. In a scan over time with the structure
  outlined at each time point, `time: "farthest"` is where it has moved the most, and the Guide says how far.
- **`panes`** says for each pane of `hang` the place (`at`, with `offsetMm` to the head, front or left), `zoom` and `time`, in percent.
- **`needs`**: `"time"`, `"prior"`, `"outlines"` or a mark. Without it the step is left out.
- **`outlines`**: `"none"`, `"mark"` (that of the first time point) or `"all-times"`. How the reader had them comes back at the end.
- **`play`**, **`scroll`**, **`tool`**, **`ask`** (`measure` or `mark`), **`keyImage`**: what happens in the step, and what the reader does.
- **`report`**: `findings` and `impression`, text that the reader can add to the Report tab with a button. What is in brackets is theirs to fill in; `[range]` is filled in from the outlines
  of `mark`, or of the one place in the step that moves.
- **`guide`**: `say`, `why` and `sources` (`{ title, url? }`).

`dcmnorm-viewer/reading` checks a file without a viewer: `validate(protocol)`, `read(text)`, `toSkill(protocol)`, and `BUILTIN`, those of the viewer.

### Reading protocols from code

```js
session.reading.list();                                        // [{ id, name, scope, fits, status, steps }]
await session.reading.start("4d-lung-ct", { mode: "learning" }); // or a protocol of your own, which isn't stored
await session.reading.next();                                  // previous(), goTo(stepId), resume(), stop(), state()
session.on("reading-changed", (state) => state && show(state.step)); // null: it ended
const recorder = await session.reading.record({ name: "Mine" });
recorder.newStep("Overview");
const id = await session.reading.import(await recorder.finish()); // export(id), remove(id), toSkill(id)
await session.reading.start("4d-lung-ct", { mode: "learning", autoplay: true }); // the steps go on by themselves
```

With `autoplay: true` (feature `reading-autoplay`), or **Watch** in the list of reading protocols, each step is shown as long as its text takes to read, its scan is scrolled through, and the next one comes: for
teaching and for showing what a protocol does, not for reading a patient's study. It pauses with the first thing the reader does in the viewer, when a place is to be
pointed at, and at the last step; the button in the bottom bar or `session.reading.autoplay(true)` goes on. `marks: { target: [x, y, z] }` says where a
mark of the protocol is, in the patient's coordinates, so that the reader isn't asked.


`reading-next-step` and `reading-previous-step` are [commands](#configuration), so dictation or a foot pedal can move on with `session.commands.run("reading-next-step")`, and `shortcuts` gives
them other keys. N and Shift+N are theirs only while a protocol runs, and only where no command and no extension has them. `stores.readings` keeps the reader's protocols with the host,
`allow.reading: false` takes all of it away, and a [labeling](#labeling) viewer doesn't have it.

### How a reader uses the viewer

To find out where the viewer costs a reader time, it can record which controls and keys they use, and when. Feature `use-recording`.

It is off unless the host sets `allow.recordUse: true`. The reader then finds **Record how I use the viewer...** in the Protocol menu and gets a JSON file when they stop, or the page calls `session.useRecording.start()` and gets the
file from `stop()`, or from the event `use-recording-changed` when the reader stopped it. While it runs the bottom bar says "Your use is recorded", with a button to stop it, whoever started it. It ends when the study is
closed or another one opened. The viewer sends the file to nobody.

**What is in it.** For each event the time since the start, and: the command of a key, the name of a control in the viewer's markup, the tool, the layout, the pane, wheel steps, the length of a drag, the way of the mouse, the
step of a reading protocol. **What isn't:** anything of the patient or the study, the text on a control, what is typed, keys that are no command, screenshots, the reader's name, and what happens on the page outside the viewer. It
does say when something was done to the millisecond from the start, so treat it as data about the reader, and ask them.

`summary` has what to look at first: the time without breaks, how often each key and control was used and how long each tool, `repeats` (the same key or control three times or more in a row, often a sign of a missing shortcut or a
wrong default), changes of scroll direction, how far the mouse travelled and how much of that off the images, and all of it by step when a reading protocol ran.

## Prior studies

A hanging protocol shows an earlier study by itself only when it is **relevant** to the open one: of the same kind of modality (CR and DX are
one kind), and of the same body part or one next to it. When there is none, there is no prior on the screen; the reader can open any
earlier study by hand, and one that they opened is never replaced.

**How relevant.** Each earlier study is one of these, and only studies of the best kind that there is are taken, the most recent first. So
an ankle of three years ago goes before a foot of last week, and "the second prior" and "the oldest prior" count among the ankles.

| | |
| --- | --- |
| The same | The same body part: a limb by its joint or bone, the spine by its level (below) |
| Near | A part next to it (ankle and foot, hip and pelvis, heart and chest), or one that holds it (a whole arm and an elbow; a whole-body study and any part); a spine whose level isn't said; the right or left one alone, where the open study is of both |
| Not known | What the earlier study or the open one is of can't be told. It is hung, with a warning sign beside its date: point at it, or tap it, to read why |
| Other | Another body part, or the other side. Never hung by itself |

A study of several parts, as a cervical and lumbar spine, is like an earlier study of any of them.

**What a study is of** is read from its Study Description first, in English, Spanish, Portuguese or French. Body Part Examined and the
Anatomic Region Sequence count where the description names no part, or only a limb ("LOWER EXTREMITY"): they are often a default of the
machine. "Arm" and "leg" are the whole limb. A PET that names no part is of the whole body, and a mammogram of the breast.

**The side** is the one in the description, for each part its own ("LEFT KNEE, RIGHT ANKLE"). When it isn't said, the study may be of either
side, and is never refused for it. Only for mammograms do the images say it too (Laterality), and one that doesn't say it is of both.

**The headers have the last word.** A list of studies often says little of them. When the earlier study is read and its headers show another
body part, it isn't hung, and the next one is looked at. That goes on only until the reader has done something, or 15 seconds after
the opening: after that a prior on the screen stays.

**For a protocol of your own** all of this can be chosen under "Prior studies", in the Save dialog or in "Manage my protocols". In the protocol
it is `priors`, which a host sets with `session.hanging.saveCurrentAs({ priors })` or in the protocols of its store:

| `priors` | |
| --- | --- |
| `bodyPart` | `"near"` (default), `"same"`, or `"any"`: the most recent study, whatever part and side it is of |
| `laterality` | `"same"` (default), or `"any"`: the other knee is a prior too |
| `modality` | `"same"` (default) or `"any"` |
| `unknown` | `"show"` (default), with the warning sign, or `"hide"` |
| `maxYears` | None older than this. No limit by default |

It is for `{ prior: 1 }`, `{ prior: "oldest" }` and the like, and for the "prior" panes of a protocol without them, not for another kind of
study that a protocol asks for. A host's store has to say that it takes it: `accepts: ["priors"]` in [`stores.protocols`](#stores). The
built-in protocols have the defaults.

It goes along when a protocol is exported and imported, in a settings file and in a DICOM Hanging Protocol file. DICOM has no attribute for it, so
there it is in the private element that this viewer reads back, and another product doesn't see it. Imported where the store doesn't take it, the
protocol is saved without it, and a note says so.

Spine studies also have levels: cervical, thoracic, lumbar (with the sacrum and coccyx), or all of them for a whole
spine or scoliosis study. Two spine studies that both name a level, in the study description or Body Part Examined, by
name, abbreviation or vertebra, have to share one: a lumbar spine is never hung beside a cervical one. A word that
could be a level written short or wrongly ("CERVICAL SPINE/THRC") leaves the study's level open: it's never refused
for it, but comes after an earlier study of the same level. Any other word, or a Body Part Examined that isn't a spine
level, makes no difference.

"Spine complete" is the whole spine where the description names no level; on radiographs, a level in Body Part Examined
wins over it.

## What to fetch first, without a viewer

`dcmnorm-viewer/hanging` (`viewer/src/hanging/index.js`) is an ES module with the viewer's hanging protocols and prior selection and nothing else:
no DOM, no WebGL, no request. Load it in a page, a worker or Node to fetch a study before it is opened. It runs the
viewer's own rules, so what it answers is what the viewer does when it opens the study. In a page or a worker it leaves
five names on `globalThis`, by which its own parts find each other: `DVPrivateTags`, `DVStudyStoreApi`, `DVBodyParts`, `DVHangingRules`
and `DVSeriesParts`. A viewer on the same page is not affected.

```js
import { planOpen, selectPrior, priorRelevance, selectProtocol, validate, describe } from "dcmnorm-viewer/hanging";

const { priors, order, priorOrder, volumes } = planOpen({
  current: { summary, headers },           // headers: DICOM JSON (PS3.18 F.2)
  candidates: [otherStudySummary],         // the patient's other studies, all of them
  priorHeaders: { [studyUid]: headers },   // of the candidates whose headers you have
  protocols,                               // the organisation's and the reader's; the built-in ones are always there
  station: { screens: [{ role: "primary" }, { role: "viewer" }] },
  complete: [studyUid],                    // studies whose every instance is among the headers given; may be left out
  searching: false,                        // true while the patient's other studies are still looked up; may be left out
  incomplete: [],                          // studies of which not every series is among the headers yet; may be left out
});
```

- A summary is `StudySummary` of the [host contract](viewer-host-contract.md) (3.1). The rules read `studyInstanceUID`,
  `studyDate`, `studyTime`, `studyDescription`, `modalities` and `bodyParts`, and where you have them `anatomy` and `sides`. A study without
  `studyDate` is never a prior.
- Give `priorHeaders` as they come, one per series: a candidate whose headers show another body part gives way to the next one, as in the
  viewer ([Prior studies](#prior-studies)). So ask again once you have those of the studies in `priors`, until the answer stays the same.
- Once you give headers of the current study, they choose its protocol and prior, as in the viewer; its summary is used
  only while there are none. So keep the study-level attributes (Study Date, Study Description) in the headers.
- Which protocol hangs depends on what the study fills ([No blank panes](#no-blank-panes)), so give a header of every series. While you don't
  have them, name the study in `incomplete`: panes that name a series wait for it, and what is missing counts as still to
  come. The same for `searching`: the pane for a prior is kept, where without it a series of the current study may take it. Ask again
  when more is known. Before these two came (`FEATURES` without `filled-panes`) what you gave was always taken for all there is.
- `volumes`: by study, the series that a pane will show in MPR or 3D, whose volume is worth preparing (the preparer's
  `volumes`, [Preparing without a viewer](#preparing-without-a-viewer)). Empty when no pane has a view.
- `priors`: the studies that will be hung beside the current one, up to three: what to download. Which they are depends on
  the protocol, so give all the patient's studies as `candidates`, not one that `selectPrior` chose: a protocol for a
  PET/CT and slides needs the slides, which are no prior of the PET/CT. Without `headers` it answers by the summaries
  alone. Empty when the protocol for the study shows no prior, when
  no candidate fits, or when the prior's headers don't have the same Patient ID and birth date.
- `order`: the current study's images, the one needed first at the top. `priorOrder[uid]` is each prior's, empty until
  you give its headers. An item is `{ sop?, series?, frames?: [first, count], priority }`.

**The order** is the list's. Fetch in that order, not by `priority`, which only says how the viewer would ask for the
item:
1. One image of each series: those on screen, pane by pane (`interactive`), then the others (`thumbnail`). A multi-frame
   image gives its first frame.
2. The rest of the series on screen (`visible`), of the series a reader opens next (`next`), and of the others, nearest
   first (`background`). For a prior, only the series on screen.
3. FOR PROCESSING images, unless they are on screen.

Reports, key object selections, presentation states and registrations are not listed: the viewer reads them from their
headers.

**Headers.** One per series is enough. Include Number of Series Related Instances (0020,1209) when you have it: the
largest stack is hung first, and only the count says which that is. An image whose header you gave is listed by `sop`; the
ones you gave no header for are listed together, as their `series`. With every header given, name the study in
`complete` (or give the count in each header), and nothing is listed by `series`. The same input always gives the same
output.

`selectProtocol(study, protocols, related)` gives the first choice for `{ modalities, bodyParts, description }`, by the protocols' rules
alone. It knows no series: which one hangs in the end `planOpen` says. One for
several studies is chosen only when `related`, the summaries of the patient's other studies, has all the others; give `study` its
`studyInstanceUID` and `studyDate` then. `planOpen` does so with its `candidates`, and those studies are in `priors`.
`selectPrior(current, related, priors)` gives the summary of the latest of the most relevant priors, or `null`, and
`priorRelevance(current, prior, priors)` says `"same"`, `"near"`, `"unknown"` or `"other"` of one (see [Prior studies](#prior-studies)); `priors` is a
protocol's own, and may be left out.
`validate(protocol)` gives `{ valid, errors }`: a host's server can accept or refuse a protocol by it. A member it doesn't
know is an error, so it has to be of the version of the viewer that wrote the protocol, or a later one. And `describe(protocol)` one line of text.

`viewer/src/hanging/vectors.json` has inputs with their expected answers (`spineLevels`, `priors`, `relevance`, `planOpen`) and names
of one spine level (`spineNames`), for a host that checks code of its own against these rules.

## Preparing without a viewer

`dcmnorm-viewer/prepare` (`viewer/src/prepare/index.js`) does the work of opening a study before anyone opens it, in a page that
shows nothing, and gives the results to the host to store. It uses the viewer's own decode workers and assembly, has no DOM
or WebGL and sets no global. It is an ES module that loads dcmnorm-wasm as it is imported. When that fails, the import works
all the same, and `createPreparer` and `canDecode` throw `DV_LOAD_FAILED` until `await load()` has worked. The contract is
[viewer-host-contract.md](viewer-host-contract.md) 5.1, 5.2 and 12.

```js
import { createPreparer, canDecode } from "dcmnorm-viewer/prepare";

const preparer = createPreparer({ workers: 2, maxMemoryBytes: 512 * 1024 * 1024 });
const { listing, instances } = await handle.snapshot();
// headers: [{sop, dicom}], a Map or an object by SOP
for (const item of preparer.plan(instances, headers, listing)) {
  const assets = await preparer.run(item, { handle, signal }); // [{key, format, from, meta, bytes}]
}
preparer.setLimits({ workers: 1 }); // at any time; 0 is a pause
preparer.close();
```

| Option | Default | |
| --- | --- | --- |
| `workers` | the cores less two, at most 8 | Decode workers, started when there is work. |
| `maxMemoryBytes` | 512 MiB | What the items that run may take together, by estimate. One item always runs. |
| `maxVolumeBytes` | 1 GiB | A larger volume is not planned. |

An item is `{produces: [{key, bytes}], needs, savesMs, memoryBytes?, size?, from}`. `run` gives exactly `produces`, in
that order; take entries out of `produces` to make only the rest of it. `bytes` is exact, but for an `index` whose headers are far
larger than the host's JSON says (it is then as large as it has to be). The handle needs `readable(sop)`, `headers(sops)` for an index, and
`snapshot()` for an item planned when an instance's `content` was not known. `priority` is a demand's (`"background"` by
default). Plan again when more headers are there: an instance without one is left out, and an `index` needs the header and
the `headerContent` of every instance of its series. An `index` and a `volume` are planned only when `listing` is
`"complete"`, the study's own word for it; without that argument they are not.

A series that will be opened in MPR or 3D (a hanging protocol's view pane) is worth its volume even where that is just its
frames in order: pass `plan(instances, headers, listing, { volumes })` with `"mpr"` (every series that makes a volume) or the
Series Instance UIDs to prepare (`planOpen(...).volumes[studyUid]`, from `dcmnorm-viewer/hanging`). The viewer then opens MPR
on the stored volume, a read and an upload with nothing to build; `FEATURES` has `mpr-volumes` where both do this.

However the volume comes (stored, built, or from the host's server), it goes to the GPU once per window, whatever number of
panes show it, in short tasks (no task of the upload holds the page for long), from the slice the pane looks at outward. A
plane is drawn as far as its slices are in while the rest comes; an axial pane on image 1 of an axial stack keeps showing that
image meanwhile, as it is the same plane. Until the volume is whole the pane says "Loading planes…", and its planes can't be
moved, scrolled, thickened or windowed, as while a volume is built. A pane counts as showing its content (`first-image`,
`layout-ready`) once its plane is whole. A series whose slices are in order and whose volume the host may have prepared is
built at once, and the store asked meanwhile: a stored volume that fits stops the build.

```js
const { volumes } = planOpen({ current: { summary, headers: dicomJson }, candidates, protocols, station });
for (const item of preparer.plan(instances, headers, listing, { volumes: volumes[studyUid] })) { /* ... */ }
```

An instance that is `failed` or `removed` is left out of the plan and of every `from`. When it arrives later, the same keys are planned with another `from`: a
stored asset stands for an item only when the two are the same as a whole. The series of an instance is its
`InstanceState`'s, also when the files name another one. An instance whose header can't be true (more frames than its file
can hold, no possible size) has no frames planned, and the rest of the study is planned as ever. A file too large to be
read whole is an unreadable instance in its series' index.

| Kind | Key | Holds | Read with |
| --- | --- | --- | --- |
| `index/1` | series | each instance's flat metadata (the file's with the host's header merged in) and frame index, the volume plan, a slide's layout | `decodeIndex(meta, bytes)` |
| `thumb/1` | series, `params`: the picture's SOP | the JPEG the series list draws. A series that is listed in several parts has one for each. | `decodeThumb(meta, bytes)` |
| `frames/1` | SOP, `params`: `"<first frame>+<count>"` | decoded samples (uint16 or int16 stored values, RGBA8 for colour) of at most 16 MiB of frames, one after the other with a fixed stride | `frameRange(meta, k)` gives the [offset, length] of frame `k`; `decodeFrame(meta, k, thoseBytes, {values})` |
| `volume/1` | series, `params`: `"2048"` if downsampled to that | the finished volume, where it isn't the frames in order: tilted, unevenly spaced, or larger than 2048 on a side; and a series' volume as it is, where `volumes` asks for it | `decodeVolume(meta, bytes)` |

`values` is the instance's `frameIndex.values` from its index; a grey frame can't be read without them. Each of these
functions checks the asset against its `meta` and throws `DV_ASSET_INVALID` for one that is cut short or damaged.
`frameRange(meta, k, size)` also checks the size of the whole stored asset, before any of it is read. Patient, study and
series attributes are in no asset but the index.

Not planned, so these are still decoded from the file when a study opens: frames that decode about as fast as a copy is read
(uncompressed, deflated, RLE, 8-bit grey JPEG, a colour JPEG still), the tiles of a whole
slide image, and videos. `formats()` has no `video`. The frames of an 8-bit colour JPEG baseline or extended cine (a
multi-frame instance, such as an ultrasound loop) are planned, as `frames/1` RGBA8 like any colour frames: its `savesMs` for
each byte is low (they decode fast and are about 25 times the file's size), so a host that ranks within a budget prepares them
last, and one that has them plays the cine from its first frame without a decode. They are as this browser decodes the
codestream (its own JPEG decoder where it gives the colours DICOM means, else dcmnorm-wasm's), the same as the viewer in the
same browser draws. 12-bit grey JPEG extended frames (1.2.840.10008.1.2.4.51, stills too) are planned as well, as `frames/1`
like other grey frames, with a `savesMs` a little higher than a colour cine's.

`run` rejects with `DV_DATA_PENDING` (bytes or a header that aren't there yet; `needBytes` where it is known),
`DV_STORAGE_FAILED`, `DV_DATA_DAMAGED`, `DV_PLAN_MISMATCH` (the files are not what their headers said: plan again),
`LOCAL_FILE_TOO_LARGE`, `LOCAL_WORKER_FAILED` (the worker crashed on the item, or was silent at one job for 60 s, not counting
a read of the files; the next item gets another), `DV_WORKERS_UNAVAILABLE` (no worker could be started, which says nothing of the item; the next `run` tries
again; exported as `WORKERS_UNAVAILABLE`), `LOCAL_SOURCE_CLOSED` (after `close()`), or the signal's reason.

Idle workers stay for the next item. `setLimits({ workers: 0 })` ends them at once, and a busy one after its job; `close()`
ends all. An abandoned run rejects at once, and a job of it that goes on for 2 s more is ended with its worker, so the
study's files are let go by then.

`canDecode(header, transferSyntax?)` says from the header alone whether an object can be shown: `true`, or
`{code: "DV_CODEC_UNSUPPORTED", detail: <transfer syntax>}`. A DICOM JSON header has no File Meta as a rule, so pass the
transfer syntax (an `InstanceState`'s); without one, it is `true`. An image with more than 16 bits allocated is refused too.

## Saving

Everything the viewer saves is a standard DICOM object built in the browser. Any DICOM viewer shows it, and this viewer
re-opens it as editable work.

| What | Object | Series (number, description) |
| --- | --- | --- |
| Measurements | Grayscale Softcopy Presentation State, ContentLabel `DV_MEASURE`; one per image series per save | 9907 "Measurements" |
| The same measurements as numbers, for reports ([below](#measurement-report)) | Comprehensive SR (TID 1500 Imaging Measurement Report); one per study | 9915 "Measurement Report" |
| A pane's colour map ([below](#colour-states)) | Pseudo-Color Softcopy Presentation State; one per image series | 9916 "Colour Presentation States" |
| A fusion | Blending Softcopy Presentation State; one per pair of series | 9916 "Colour Presentation States" |
| Measurements on a slide | Comprehensive SR (TID 1500 Imaging Measurement Report); one per slide series per save | 9909 "Slide Measurements" |
| Key images | Key Object Selection (TID 2010) | the series of a key image object this viewer saved before (one carrying its marker), else a new 9903 "Key Images"; never another key image series of the study |
| Save as DICOM (the shown image) | Secondary Capture, RGB | 9904 "Saved Images" |
| A registration | Spatial Registration (REG) | 9908 "Registration" |
| The Report tab | Comprehensive SR (TID 2000) | 9902 "Report" |
| "Also save a PDF" | Encapsulated PDF of the report | 9906 "Report PDF" |
| Segments | Segmentation (SEG, binary or fractional) or Label Map Segmentation; one for each segmentation that changed | 9910 "Segmentations" |
| Segments saved as contours | RT Structure Set | 9911 "Structure Sets" |
| Segments made into surfaces | Surface Segmentation | 9912 "Surface Segmentations" |
| Shapes on a slide | Microscopy Bulk Simple Annotations (ANN) | 9913 "Slide Annotations" |
| A map that [code made](#maps-from-code) | Parametric Map | 9914 "Parametric Maps" |

A picture that is saved (Save as DICOM, Save Image, Save Movie) is of the images as they are when it is stored. Over a host's
storage one of them can be replaced, withdrawn or corrected while you give your name or the picture is made, or before
"Download instead". Nothing is stored or downloaded then, and the status line says "Not saved" and why; save it again from
what the pane shows now. The same when the host has told of a change in the study and doesn't say within 5 s what it is:
"Not saved: the storage told of a change in this study and hasn't said yet what changed". Try again in a moment; once the host
answers, saving works again. Details that only the file has, read after the host's header, are no correction.

**Which study a saved image goes to.** With one study of the patient, that one. With several, Save as DICOM goes by the modality
of the series in the pane:
- the open study, when it has that modality (a prior CT beside the CT that is read: the one that is read);
- else the patient's latest study that has it (a CT beside a newer pathology study: the CT's);
- the shown study itself for a picture of what was made of images already (a saved image, modality OT, or SC, for example).

The Save menu lists the studies under "Save images to", with the one that the active pane's image goes to checked. Another choice
holds for the images of the study that the pane shows, until the open study is closed. The status line names the study
after a save. Measurements, key images, registrations and the report always go to the open study. A host's sink takes part with
[`otherStudies`](#sinks).

**Where the files go.**
- **DirectorySink** (Chromium, a folder opened through the folder picker or dropped as a folder): each object is written to
  `<opened folder>/dcmnorm-viewer/<SeriesInstanceUID>/<SOPInstanceUID>.dcm`. The browser asks for write permission when
  you click Save the first time. If you refuse or dismiss the prompt, that save fails ("Download instead" is offered) and
  the next Save asks again; once granted, it is not asked again for the session.
  The new files join the open study straight away, and are there when the folder is opened again.
- **DownloadSink** (Firefox, Safari, or files picked without a folder): one object downloads as `<SOPInstanceUID>.dcm`,
  several as one `dcmnorm-viewer-<time>.zip` of the same paths. Put them in the study's folder (or open them together
  with it) and the viewer shows them; until then the bar says so and the draft is kept.
- If a write to the folder is refused or fails, the objects that failed stay unsaved, the status line says which kind
  failed, and the Save menu offers "Download instead".

**The path rule.** The UIDs come from study metadata, so they are not trusted. A UID used as a path segment may hold only
digits in components joined by single dots (`^[0-9]+(\.[0-9]+)*$`: no leading, trailing or doubled dot, so never `.` or
`..`) and is 1 to 64 characters long; anything else is rejected (that object fails to store), never rewritten. Only those
two segments come from the data. An existing file is never overwritten; the one exception is an empty (0-byte) file,
which is not a DICOM file and is what a failed earlier write can leave.

**Drafts.** (With `persistence: "none"` the drafts of the folder and download sinks are kept in the page's memory instead:
they count as nothing kept, so leaving the study or the page asks first, as without drafts.) Work not saved yet is kept in localStorage under `dv-draft-v2:<StudyInstanceUID>` and restored when the same
study opens again. Each user's work is kept under their own name (`{v, users: {<user key>: {parts, changedAt, gone?,
previousReport?, downloaded?}}}`, where `<user key>` is the identity's `(id || name).toLowerCase()`: an identity with an
`id` is kept under its id; `v` is 3 with segments or parametric maps in it, else 2), so several people can leave unsaved work on one study in the same browser. A draft holds, per
part: your measurements (with the objects they were saved in), the key image list and its title, and the Report tab's text,
measurement choice and PDF box; plus `downloaded: true` after a download. Your part of it is removed once everything is
saved into the study. A draft over about 2 million characters, or one the browser's storage can't take, is not kept and the
status line says so; the work stays on the page. You only ever see your own draft: another user's unsaved work is not shown,
never saved under your name, and stays for them. Unsaved work is never copied from one name to another and never
overwritten:
- Changing the name in the Save menu moves the previous name's unsaved work into that name's draft and takes it off the
  page (their saved measurements stay, read-only), but only once that draft has been written. If it can't be written (no
  draft storage, storage full, the draft too large), their measurements stay on the page, read-only, and the status line
  says so; while their unsaved key images, report, segments or parametric maps can't be kept, the name change is refused until they are saved, or downloaded or deleted
  where they can't be. The
  new name's own draft, if any, comes back.
- A name the host changes can't be refused: then the previous user's unsaved key images, report, segments and parametric maps stay on the page,
  held for them. While someone else is the user they are not that user's work: never saved, never in that user's draft,
  and a Save with nothing else to store is refused. The held work is kept as it was when the hold began, and the held
  fields (the report's text and ticks, the key image list and its title) are read-only meanwhile, so nothing typed there
  is lost or credited to its owner. The Report tab and the Key images section say so ("Ana's unsaved report: held, not
  yours") in place of the saved line, the key image tiles show it (no saved tick), the Save badge shows "held" (apart from the user's own count),
  and the status line names whose they are and how to keep them: switch back to that name and save. **Discard held work**
  in either notice (confirmed first) drops them and shows the current user's own stored or drafted work again. As soon
  as a draft can be written again, the held work (as it was when the hold began) goes into its owner's draft, the hold
  ends and the fields show the current user's work, with a status line saying so. When the owner is back, their held
  work comes back to the page as they left it.
- Unsaved key images or a report whose draft can't be made at all (the host's key image or report API fails, or can't
  even say whether there is unsaved work) count as not kept, even when the rest of the draft is written: the name change
  is refused, or, for a host change, they are held. Such a hold has no copy to write: it stays, read-only, until the
  owner is back (the fields are already theirs) or **Discard held work**. A held report keeps the measurements its owner
  had ticked; ticks that were her default selection are the default again when she is back. While a part's draft can't
  be made, every draft write keeps that part's last stored copy, so an older copy of her own work stays rather than none.
- Work done before any name is known is kept apart (under `""`). When a name is given, it moves into that name's draft and
  the unnamed draft is removed.
- If that name already has a draft, the two are merged, and no clock says which copy replaces another. Every unsaved
  measurement, key image and report text names the version it was made from (`hist`: a short hash of what each earlier
  state said, so the saved objects need nothing new), and a deletion is a record of its own that names the version it
  deleted (`gone`). One rule decides, for the stored objects, other windows' drafts and this window's own: a version
  that another one was made from is replaced by it; two that were made from the same one are two versions (of a
  measurement: both are shown, marked, below); two that say the same are one. A deletion hides the version it names and
  those that one was made from, never another one, and nothing is ever taken for deleted because a copy lacks it. The
  key image lists are combined in the same way. Of two report texts that don't know of each other, the one edited last
  is in the fields and the other is kept in the draft as `previousReport`; the Report tab shows it above the fields,
  with **Use this text**, **Keep mine** and **Join both** (see Reports from two places, below), and no report is saved
  before the reader has chosen. When earlier unsaved work is brought in, the status line says how much; a Save that
  brings it in stores nothing, so it can be checked first, and the next Save stores it. A draft of an earlier viewer,
  without `hist`, is read so that it shows too much rather than too little: two copies that differ are two versions.
- A merge never cuts the key image list. When two lists together come to more than 200 key images (the most one key
  image note holds), the draft keeps them all, the Key images section and the status line say how many there are, and
  saving the key images is refused until the list has at most 200. Marking a new key image past 200 is refused.
- Two tabs of the same browser may have the study open. Each draft write reads the stored draft, merges and writes it
  under an exclusive Web Lock (`navigator.locks`) named `dv-draft-v2:<StudyInstanceUID>`, so two writes never
  interleave. What another tab wrote into your entry since this tab last wrote it is merged in record by record, as
  above: what one tab deleted stays deleted, and another tab's copy of the version it deleted does not bring it back (a
  later version, made there, is that tab's work and is kept). A tab whose copy is what another tab changed or deleted
  takes that over when it next writes the draft and before it saves, and its status line says so; a tab that saves goes
  on from the versions it took over, so a later save of either tab doesn't bring back what was changed or deleted.
  Without Web Locks, or when the lock is refused or not granted within 10 seconds (another tab's write that never
  finishes), the draft is written as before, without a lock.
- A change of the last half second before the page goes is written as it goes (`pagehide`), without the lock and without reading
  first. It replaces the stored draft only if that is still the one this tab last read or wrote; otherwise it is kept beside it, under
  `dv-draft-last-v2:<StudyInstanceUID>`, is merged in whenever the draft is read, and goes with the next draft write.

Deletions are remembered for 7 days, for a viewer that still has what was deleted, and so is the history of a saved
version that the study alone can't tell (a state of it that was only ever in a draft). An entry may have nothing but
those (`gone`, and `parts` empty): that is no unsaved work, nothing is said of it, and it goes when the study is next
opened after the 7 days.

A draft written before drafts were kept per user (`dv-draft-v1:<StudyInstanceUID>`) is still read, as the work of the
user it names (or, naming nobody, of whoever opens the study next), and moves to the new key on the next write. If that user
already has a per-user draft, the two are merged as above. An older
viewer tab still open reads and writes only that old key, so it can't replace or remove the per-user drafts.

A draft also has what is given to the sink: `outbox`, the objects themselves with what is known of them, from before `store()` is
called (`n` says which sending of the object it is, so that two tabs or computers with one draft agree on what is newest), and `clean`,
the parts that are in it only as they were sent. They go when the objects are settled. When the study is opened
again:

- A queued object that the study has is shown as stored; its bytes may stay a while (see [Sinks](#sinks)). One that it doesn't have
  is shown from the draft and is still "Saving..."; since the host may have lost it meanwhile, the next Save gives it to the sink
  again.
- One whose `store()` had not answered when the page went is there if the study has it. Else it is unsaved, and Save sends the same
  object: "Not saved: ... the viewer was closed before it was known whether it arrived". Where another tab is still sending it, that
  goes once the answer is in the draft.
- One that failed is offered for saving again, also when the study has it.
- A part that is there only as it was sent never hides newer work: if you changed or deleted it on another computer meanwhile,
  the study's newer version is shown. If that one didn't know of what is on its way here, both are shown, as unsaved, and the next
  save replaces both (of a report, the reader chooses first, as below).

If the draft is too large with the objects, this page's images, registrations and a host's own objects are left out first, then the
others, whose measurements, key images and text are in the draft anyway. If one that is in no draft is on its way, or no draft can be
written at all, the save goes on and the status line says to keep the viewer open until it is saved. A `saveDraft` or `loadDraft` that
doesn't answer is waited for at most 5 seconds: the save goes on and ends, and the status line says that no copy is kept on this
computer. What the store does when it answers later still counts. A draft of a newer version of the viewer (`v` above 3) is neither read, replaced nor
removed: the status line says so, and unsaved work lasts only for the page.
The status line says "Saved" only once the whole save is done, the draft written last included: from then on closing the
viewer asks nothing about that save.

**Who saved it.** Each object carries the user's name (see Identity above) in the private block that DICOM keeps for the
writer: creator `DCMNORM VIEWER` at `(0099,0020)`, so the records are at `(0099,2010)` and the supersede marker at
`(0099,2011)`, both UT JSON. Readers find the block through the creator, never by slot. Measurements of other users are
shown read-only; those whose object has been replaced leave an open view when the study's new object comes in. What another
application wrote (a presentation state without that creator) is drawn as graphics, read-only: it is never unsaved work, and
nothing saved here supersedes it. Changing the name in the Save menu makes the previous user's records read-only, so they
are never saved again under the new name; a name confirmed while a save runs takes effect when that save is done.

**A text that was saved and isn't true any more.** An object has the measurement's text as it was when it was saved, which is what other
applications show. This viewer measures again and shows what it reads now, also in a pane with the saved presentation state; a measurement
that it can't read back, and another application's object, is drawn as it was written. If it can't tell which drawing is of which
measurement, it draws them all as written, and the pane says "Values as saved. The measurement list has the values of now." Where your own
saved measurement reads otherwise now (a PET's patient weight was corrected, or the object is from before the unit was written) it counts as
a change, and Save replaces the object. For a region's numbers that is known once its image has been shown without loss; for a length, an
angle or an area the image's header is enough. "(detector)" that came or went is no change.

What a save writes of a region that you didn't change, on an image that you haven't shown, is the text it has, as long as everything that
its mean was made from is known to be the same: the image's content, the SUV factor and the unit. If the image was replaced, or its header
corrected so that the factor or the unit is another one, the text is written without a mean, and the region counts as a change once its
image is shown. The same holds for drafts. (A corrected rescale slope or intercept changes nothing: the viewer takes the rescale from the
file alone, and another file is another content.)

So that this is noticed also when it happened while the study was closed, each mean is saved with what it was made from: the factor, the
unit, and the image's `content` as the storage gives it (`docs/viewer-host-contract.md` section 3). They are in the viewer's private
record in the object, as a presentation state has no standard place for them, and in the draft. Without a `content` (files from disk, a
storage that gives none) an image that was replaced while the study was closed isn't noticed until it is shown. The same goes for that and
for a corrected weight with an object that an earlier version of the viewer saved: only a change since the study was opened is noticed, or
another unit than the text says. A region that was saved without a unit loses its mean in a save that is made before its image is shown.
What a later version of the viewer wrote beside a measurement stays in its record as long as the measurement and its text are written as
they were. Of another user's measurements nothing is saved.

**Supersession. Nothing is ever deleted.** A new save of the same kind (and, for measurements, the same image series)
supersedes your previous one through the marker: the old file stays in the folder, and the viewer (and any reader that
honours the marker) stops showing it. Removing every measurement of a series saves an empty "tombstone" object over the
old one. Only your own objects are superseded, never another user's.
- **What is in force** is said by the markers alone, never by a time: an object that another one of the same person names is
  not, even if the one that names it says it is older (a computer's clock may have gone back). A tombstone hides what it
  names, and nothing else.
- **Measurements saved from two places.** Two computers that didn't know of each other each leave an object for the same
  series. All of them are in force, and all their marks are shown, to you and to others. You are told once ("Measurements of
  two saves are shown together"), they count as unsaved, and the next save replaces them all with one object. Opening the
  study saves nothing.
- **One measurement in two versions.** The same measurement in several of them is shown once if it is the same in all,
  or if one was made from the other (changed in one save, unchanged in the other: the changed one). If it was changed in
  both, each version is shown, marked "one of 2 versions" in the list of findings and in the Report tab.
  Delete one, or keep both: a save keeps what is shown. Neither is ticked for the report by itself until you choose; a
  report with both says by each that it is one of 2 versions of one measurement.
- **Deleted in one place, kept in another.** A measurement or key image whose deletion was saved stays deleted, also
  where an object of another save that didn't know of the deletion still has it unchanged (two computers, one deleted
  it): keeping a mark is no decision about it. One that the other save changed is a version the deletion doesn't name,
  and is shown.
- **Key images and registrations from two places.** The newest is shown. The status line says once that there is more
  than one, and the next save replaces them all (Save is possible for that alone).
- **Reports from two places.** A text of your report that the one in the fields doesn't know, saved from another
  computer or in another window's draft, is shown above the fields with when it was saved; nothing is saved or
  superseded before you have chosen: **Use this text** puts it in the fields, **Keep mine** keeps the fields as they
  are, **Join both** puts it under what the fields have. Then the next save replaces both. **Save report** reads the
  study first: a text the study has already (another window saved it) is taken over and not stored a second time, and a
  different one is shown to choose from before anything is stored. A report is saved only when it was edited in this
  window: Save in a window where the report wasn't touched (a draft restored, say) leaves the report out and the status
  line says so; **Save report** in the Report tab saves it. The viewer's own report SRs are never signed
  (VerificationFlag `UNVERIFIED`); a report it didn't write, signed or not, is never superseded, and one of yours only
  once you have seen it.
- A save of measurements, key images, a report or a registration never replaces one that you have not been shown or told
  of yet (it came in a moment ago).
- A series whose images need different Modality LUTs is saved as one object per group. An old object is superseded only
  when every new object holding its records was stored: if one fails, the old one stays shown, its records stay unsaved,
  and the next save supersedes it. An old object whose records now fall into several groups is superseded by one of those
  groups' objects, stored in a second call after the others, and only once all of them are stored. When the first call
  stores nothing, there is no second call: those records stay unsaved too. A download is one call, so for a download
  that object goes in the same call and the save is one download; it supersedes the old object only when every other
  group's object encoded. That relies on the download taking every object of the save, which holds for the viewer's own
  objects (see the sink's `kind` above).
- While such a save is stored only in part, another reader (or another computer of yours) sees the parts that arrived in
  force beside the old object, until the rest is stored. **Every object of a save for a series carries all that the save
  deleted of that series** (`deleted` in its records: the measurement's id and the version deleted), so a mark deleted
  in that save stays deleted for every reader whichever part arrived, without knowing how many parts the save has. A
  deletion counts as saved once one object of its series in that save is stored. You see your own state, with "Saved 1
  object; 1 failed", and the next save sends the rest.
- A REG you saved shows as the saved registration. Editing the pair again enables Save, and the next save stores a new REG
  that supersedes it. Reset on your own REG hides it for this session only: it comes back the next time the study opens
  (nothing deletes the file).
- The report SR supersedes your previous report SR. With "Also save a PDF", the same save adds the PDF, which supersedes
  your previous PDF; a report saved without the PDF supersedes your current PDF, since an older PDF would misrepresent the
  report.
- The report and its PDF go out in one `store()`. If the SR fails and the PDF is stored, the report stays unsaved, and
  the next save supersedes that PDF.

**Segmentations.** Each segmentation that you made or changed is an object of its own, on the images that you drew on, with only the frames that
have something. (See [Drawing segments](#drawing-segments).)
- Your next save replaces the object that you started from. A segmentation of someone else, or of another system, is never replaced: "Edit a
  copy" makes one of your own, which names the original (Referenced Instance Sequence). One of your own has "Edit" instead.
- Deleting a saved one, or erasing all of it, saves an empty object over it, as with measurements.
- Saved from two places, or in two windows that didn't know of each other: both are in the Segments tab, marked "one of two versions". Two masks
  are never merged, and a save replaces only the one that it was made from.
- How a segment came to be is written with it: manual; automatic with the algorithm's name for one that code made and nobody changed; semi-automatic
  once you have changed it, or when you made it by the images' values (a range, or Grow region).
- **In a draft** the pixels are apart from the rest: compressed in IndexedDB (`dcmnorm-viewer-drafts`), under a name that follows from what they
  are, and the draft names them. They are written half a second after a stroke, and unlike the rest of a draft they can't be written as the page
  goes: a stroke of that last half second can be lost, and the page asks before it is left. What comes back then is the segmentation before that stroke. Pixels
  that are damaged or gone aren't shown, and the status line says so.
- What code made with `readOnly: true` or `keep: false` is no unsaved work, and no save has it.

<a id="measurement-report"></a>**The measurement report.** A presentation state says how measurements are drawn, not in a form that a reporting system can read numbers from. So a
save of measurements also writes one Comprehensive SR of all of yours in the study: lengths, angles, areas and region statistics, each with its unit, its image and its place on it.
- The presentation states stay what the viewer opens again. The report is made from them, and is written only when what it says has changed. It replaces your
  one before, and is empty when you have deleted the last measurement.
- Arrows and texts aren't in it, nor what other readers measured. Slides have their own SR.
- It is written when the sink takes `"sr"`, and not when the host has its own `reporting`: such a host takes the measurements into its own report
  ([Measurements for a report of your own](#measurements-for-a-report)). `config.measurementReport`, `true` or `false`, decides otherwise.
- The [report tab's](#saving) SR has the measurements too. They have the same Tracking Unique Identifier in both, so they can be told to be the same ones.

<a id="colour-states"></a>**Colours and fusions.** "Save colours to study" and "Save fusion to study", at the end of a pane's Fusion & colour menu and of the fusion line's
menu, save what the pane shows as a presentation state that any viewer with the same standard can show: which images, their windows, the colour map as a table,
and, of a fusion, both series with the opacity.
- It is of the whole series, not of the slice. Saving the same series, or the same pair, again replaces the one you saved before; another reader's stays.
- Two series in different frames of reference need a registration that is saved in the study ("Save registration to study"): the state names it. An
  unconfirmed one, or "Use scanner coordinates", is refused, and the menu says why.
- What the standard has no place for isn't in it: a colour map of the series underneath a fusion, an inverted picture, zoom, an MPR plane. That a PET leaves the
  series underneath as it is where it has no uptake is kept for this viewer; another one may darken it there.
- A state opens from [the list](#findings-documents), like any presentation state, also one that another program made, with that program's own colours. A fusion
  opens when both series are here. Where the colours can't be drawn (a series that isn't a volume, a browser without WebGL2, the other series missing or
  not registered), the images are shown with the state's window, and a line on the pane says "Shown without its colours" and the reason. Of a series whose
  colours show in MPR only (several images at one position, uneven spacing, a tilted gantry), the pane says "only on planes", and MPR has them.
- They are saved where the sink takes `"gsps"`. A storage that takes objects by their SOP class has to take `1.2.840.10008.5.1.4.1.1.11.3` and
  `1.2.840.10008.5.1.4.1.1.11.4`. (Feature `colour-states`.)

<a id="presentation-states"></a>**Presentation states of other systems.** One opens from [the list](#findings-documents), or from [its icon](#on-this-image) at an image that it is of: over that image's own
series, with its window, displayed area, lines, ellipses and texts at the images that it names. The others of the series are there too, as they are without it.
- Some vendors leave out the list of the images (Referenced Series Sequence, which the standard requires). They are then the ones that its windows, areas and marks name.
- A state without marks looks like the plain images, so the menu of its icon says what it holds ("Window settings only, no marks"). What a state says that isn't shown is named too:
  rotation or flip, a shutter, inverted greys, and marks of a kind that isn't drawn.
- One that can't be shown says why: its images aren't in the study, it is only of other states, or it names no images.

<a id="findings-documents"></a>**Findings, documents.** What a study has that is no image is in one list below its series, closed at first. Its title says what is in it, and how much: "Documents, Key images (4)". The images' series
above it are in a row, with nothing between them. A series that has images and other objects keeps its thumbnail. The study's header names the modalities of its images; KO, PR, SR and the like only where it has no images.
- In it, each with an icon and the newest first: your measurements, documents (reports and PDFs), key images (yours, then the notes of others), presentation states, segmentations, parametric maps, CAD
  results, others. A prior's list has the prior's.
- Each is one line. A long name is cut, and is whole in a tip: under the pointer, by keyboard focus, or where a finger is held. Names that start the same keep their ends.
- The icon turns it on and off where it is, and is filled while it is on. The name shows it in the active pane; a row can be dragged to a pane as a thumbnail can.
- Where a study has several segmentations, parametric maps or CAD results, the icon at their heading turns all of them on, or off again.
- One that can't be shown is there too, dimmed, with the reason in its tip. One that didn't arrive has a warning sign and, where that can help, "Try again".
- The sidebar is wider or narrower by dragging its edge (or the arrow keys on it), up to half of the viewer. That is remembered for the screens it was set on; a double click, or Enter, undoes it.
  The thumbnails grow with it.
- The button at its top hides the sidebar, and the strip that is left shows it again. That too is remembered for these screens. "Show all in study" shows it.
- `badges.add({ target: "series" })` of an [extension](#extensions) is on the rows as on the thumbnails. (Feature `findings-documents`.)

<a id="on-this-image"></a>**On this image.** Presentation states, segmentations, parametric maps, CAD reports and key image notes are about images that are in the
study, and images have [overlay planes](#overlay-planes) of their own. An image that one of them is of says so with small icons under the pane's first lines, whether it is on or not, and so does the thumbnail of its series.
- One icon for each kind, with their number if there are several. It is filled while one of them is on. A warning sign beside them: something can't be shown, or not all of it.
  MPR and 3D have those of the segmentations and parametric maps in the volume, and a fused pane also those of the overlay while it is shown.
- A click opens "On this image", which the pane's menu has too: each by its name, to turn on or off where it is, with the reason of what can't be shown and the notes of what is on. What is turned on is on at every
  image that it is of. "Turn all on" is for all segmentations, parametric maps, CAD results and overlay planes of the series. Only
  this menu has longer texts; over the image there are none.
- The star at the top right is for your own key images: gold when you marked the image, and filled in white when it is only in a key image note of the study, which its tip names.
- Key images are shown alone, one after the other, and turning them off gives the whole series back at the same image. A CAD report of another kind than mammography opens as a report.
- `objects.list()` has these and the documents: `{ sop, study, series, kind, name, date, shown, canShow, reason }`. `kind` is `"presentation-state"`, `"segmentation"`,
  `"parametric-map"`, `"cad"`, `"key-images"`, `"document"` or `"other"`. `await objects.setShown(sop, true)` turns one on, a presentation state, key images or a document in the active pane; it
  gives whether it is so now. (Feature `study-objects`.)

<a id="overlay-planes"></a>**Overlay planes.** An image can hold up to 16 overlays (groups 6000 to 601E): text and graphics that a scanner or a workstation put over it. They are read
apart from the picture and drawn over it, also those that older files keep in unused bits of Pixel Data, and those that differ from frame to frame.
- An image that has any shows [their icon](#on-this-image), two squares in a frame, whether they are on or not. Its menu has each by its label, to turn on or off. Several can be on at once.
- A choice is for the series, in every pane, until the viewer closes. "Overlays on from the start" in the same menu is your setting for all others. It wins over the host's `config.overlayPlanes`.
  One that only says which area of the detector was active (Overlay Subtype) covers most of an image, and is off until you turn it on.
- They are white, in color images too, and black while the image is inverted. In a reduced image thin lines are kept.
- They are on 2D images, in tiles, in saved images and in movies, as the pane has them. MPR planes, 3D and slides have none. The small pictures of the series list, `images.render` and what the libraries render have the first one drawn into the picture.
- A remote source without the capability `overlays` draws the first one into the picture that it sends; the menu says so. (Feature `overlay-planes`.)

<a id="cad-marks"></a>**CAD marks.** When a study has a Mammography CAD SR, each pane whose image it is about has [its icon](#on-this-image), a target. Its menu, which is
in the pane's menu too, shows what the algorithm marked: the outline or centre of each finding with its name and certainty, in every pane of the study.
- They are off at first, and the icon gives nothing of them away, so that the images can be read before. `config.cadMarks: true` has them on from the start.
- Once they are on, a line says how many marks the image has, or which frames of a tomosynthesis have them (the menu goes there). "Nothing marked", a detection that failed and
  an image that wasn't analysed are different things, and are said as such. The menu has the algorithm and what it looked for.
- Marks that the report calls optional are dashed, and are shown on request. Those that it calls not for presentation are never shown, nor counted.
- Algorithms often read the image as the detector gave it, of which the one on the screen was made. Its marks are shown on that one where the header says that
  places stayed the same (Spatial Locations Preserved) or how the image was turned over, or where the first is in the study with the same size, directions,
  pixel spacing and field of view. A mark on one frame is shown on the frame that was made of it. Otherwise the line says that they can't be placed.
- They are on 2D images and tiles, not on MPR planes, and in a picture saved while they are on. A report that a later one replaces (Predecessor Documents) isn't read.
- The viewer doesn't make such reports: [`dcmnorm --cad-create`](cli.md#cad-reports) and the libraries do. (Feature `cad-marks`.)

**What can't be saved.** Measurements on an MPR or 3D view (no source image), on an image of unknown SOP class, and on an image whose size (Rows, Columns) is unknown stay in the draft.
So do a slide's when the sink takes no SR (its capabilities have no `"sr"`): "on a slide: this storage takes no SR".
A key image the study doesn't have is reported the same way. The Save badge counts them and the status line says how many weren't saved and why.
Saving never tries them again by itself.
If the viewer can't work out what changed in your measurements, key images or report, that counts as one unsaved change: the question
before leaving and the status line after a save name it, and the rest is saved.

**Details of the objects.**
- Measurements and annotations on a grayscale image are saved as a Grayscale Softcopy Presentation State (GSPS), on a colour image
  (ultrasound, video, photographs, captures, palette images) as a Color Softcopy Presentation State, SOP class
  `1.2.840.10008.5.1.4.1.1.11.2`. Both have the kind `"gsps"` and are in the series "Measurements"; a series with images of both
  sorts gets one of each. A storage that takes objects by their SOP class has to take both. A slide's are an SR.
- A colour presentation state must have an ICC profile, which says what the image's stored colours are. It is always sRGB's. So for an image that has another
  profile of its own, another viewer that applies the presentation state may show slightly other colours.
- Dates and times follow the study's own convention, since the StudyDate and StudyTime copied from it are in it and one
  TimezoneOffsetFromUTC covers every date and time of an object: when the study's instance has a TimezoneOffsetFromUTC,
  it is copied and the object's own dates and times (instance creation, series, content) are written in that offset;
  when it has none, the object has none either and its own dates and times are the browser's local time. Only a valid
  offset (`+HHMM` or `-HHMM`, from -1200 to +1400) is honoured: a malformed one (`0100`, `+01:00`) counts as none, since
  guessing what it meant could shift every time by hours. SpecificCharacterSet is `ISO_IR 192` (UTF-8), so names
  such as `Müller^Jörg` or `山田^太郎` are kept; a `\` in a copied description becomes `/`.
- The patient's identity (PatientName, PatientID, IssuerOfPatientID) is copied exactly from the study: every value, and
  every component group of a name such as `Yamada^Tarou=山田^太郎=やまだ^たろう`, never clipped or rewritten. A reader
  that files objects by patient (this viewer does) puts the saved objects with their study.
- New UIDs are `2.25.` plus a random 128-bit number.
- A Secondary Capture holds the screen pixels as shown, so no Pixel Spacing is copied. Its LossyImageCompression is `01`
  when the shown image was lossy: its own `(0028,2110)` is `01`, or its transfer syntax is one of the lossy ones the scan
  warning uses (`LOSSY_TS` in `viewer/src/core/import/dicom.js`).
- The report's measurement concepts the DCM and SNOMED codes don't cover use the viewer's private scheme `99DV`
  (`DV-...` codes); nothing reads them back.
- The report PDF is written by the viewer's own small PDF writer in the base-14 Helvetica fonts. Its character widths are
  the glyph widths of Adobe's Core14 AFM files (Helvetica, Helvetica-Bold). Text outside Latin-1 prints as `?`.

## Tools by viewport kind

The toolbar follows the active viewport. Tools that can't apply to that viewport's kind are hidden, not greyed out;
tools that apply but aren't usable right now stay greyed out (for example, Previous instance on the first image).
Shortcuts for a hidden tool do nothing in that viewport. The table is `viewer/src/viewer/viewport-kinds.js`
(`TOOLS_BY_KIND`); `viewer/test/ui/toolbar-kinds.spec.js` checks that the toolbar shows exactly these tools for a
stack, tile mode, a slide, MPR, 3D and a document.

- Switching the active pane swaps the toolbar both ways, for example between a slide and a CT.
- A secondary screen's toolbar shows the same tools, and so does the pane's right-click menu (its Measure list too).
- A tool that was active and is hidden in the new viewport falls back: to Pan on a slide, to Rotate in MPR and 3D,
  to Scroll elsewhere.
- Window/Level is hidden on a colour slide, with its keys (W, A, 0-9).
- A slide has a link group (L, the Link control, its HUD chip) but links only with other slides, and only their view
  (see Two slides in step under [Whole slide images](#whole-slide-images)); linked panes of other images never move it.
- Fit and 1:1 in the zoom panel zoom a slide through its own viewport (1:1 is one base-level pixel per device pixel).
- On a slide every control the toolbar shows acts on the slide: Transform, Reset view, Fit and 1:1, the W/L presets and
  their keys, Default and Auto, and Invert.

"✓" is shown, "–" is hidden. A "(...)" says when the page shows the tool only if the open data allows it.

| Tool | Stack | Tiles | Slide | MPR | 3D | Document |
|---|---|---|---|---|---|---|
| Series navigation (Shift+↑/↓, the series steppers) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Slide navigation and the slide tray (, and ., the slide steppers) | – | – | ✓ (2+ slides in the study) | – | – | – |
| Instance and frame navigation (←/→, ↑/↓, Page Up/Down, Home/End, the instance and frame steppers) | ✓ | ✓ | – | ✓ | ✓ | ✓ |
| Scroll (S) | ✓ | ✓ | – | – | – | ✓ |
| Rotate (the MPR plane) | – | – | – | ✓ | ✓ | – |
| Window/Level (W) | ✓ | ✓ | ✓ (monochrome slides) | ✓ | ✓ | – |
| Zoom (Z), including Fit and 1x | ✓ | ✓ | ✓ | ✓ | ✓ (no Fit or 1x) | ✓ (a PDF) |
| Pan (P) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (a PDF) |
| Measure: length, angle, ellipse, rectangle, freehand, polygon (M G E X F U) | ✓ | ✓ | ✓ | ✓ | – | – |
| Measure: arrow, text (Q T) | ✓ | ✓ | ✓ | ✓ | – | – |
| Measure: Cobb angle (O) | ✓ | ✓ | – | ✓ | – | – |
| Count (D; Shift+D the next class) | – | – | ✓ | – | – | – |
| Segment: brush, eraser, freehand and polygon fill (B R) | ✓ | ✓ | ✓ | ✓ | – | – |
| Segment: grow region, by values | ✓ | ✓ | – | ✓ | – | – |
| Cine controls | ✓ (multi-frame) | – | – | – | – | – |
| Transform | ✓ | ✓ | ✓ | – | – | ✓ (a PDF: it turns, without the flips) |
| MPR / 3D (V) | ✓ (a volume) | – | – | ✓ | ✓ | – |
| Crosshair (C) | ✓ | – | – | ✓ | – | – |
| Link | ✓ | ✓ | ✓ (with other slides) | ✓ | ✓ | ✓ |
| Overlay (fusion; H [ ]) | ✓ (a fusion series) | – | – | ✓ (a fusion series) | – | – |
| Info: Metadata | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Info: Histogram | ✓ | – | – | – | – | – |
| Save Image, Save as DICOM | ✓ | – | – | ✓ | ✓ | – |
| Save Movie | ✓ (multi-frame) | – | – | – | ✓ | – |
| Key image (K) | ✓ | ✓ | ✓ | – | – | – |
| Layout, Protocol | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

The audit found no control that is shown but greyed out in every MPR and 3D state because it can never apply there
(the greyed controls it saw depend on the state: Previous instance on the first image, Crosshair in a pane that is not
linked), so no MPR or 3D tool is hidden beyond the table: those columns have no greyed-out-forever entries ("–"). Scroll is shown, and greyed out, on a
document that is the only instance of its series.

### PDFs

A PDF (`src/viewer/pdf-document.js`) opens as wide as its pane, but at most at 125% of its real size, in the middle: a small
scan isn't blown up. Each page is fitted by itself. 100% is the size the PDF says its pages have, at 96 CSS pixels an inch.

- The wheel scrolls the pages, also where the host's config gives it something else to do. Ctrl or Cmd + wheel, a touchpad's pinch
  and two fingers zoom about where they are, whatever the tool is; so does the wheel with the Zoom tool,
  unless the host's config sets what the wheel does (`tools.mouse.wheel`): then it only scrolls.
- The zoom panel and the menu of the zoom in the pane's corner have 50%, 100% and 200%, **Fit page** and **Fit width**. The reader
  can zoom from 25% (or the whole page, if that is less) to 500%. A fitted page is fitted again when the pane changes size.
- The frame steppers and Page Up/Down go through the pages; Page Down on the last one goes on to the series' next document, and
  Home and End to the first and the last page. ↑ and ↓ scroll the page. The pane's corner says which page is read ("Page 2 of 5").
- Transform turns every page by 90° or 180°, for a scan that was fed in sideways. The PDF itself isn't changed.
- The Pan tool drags the page. **Reset view** goes back to how the PDF opened. The zoom and the turn aren't linked between
  panes and are in no saved view.
- The pane's menu leaves out what is only an image's: window/level, flips, key image, fusion, saving the image.
- Nothing can be measured on a PDF: a scan's page doesn't reliably say how large what is on it was.

## One pane on its own

With more than one pane, a double-click on a pane makes it fill its window, and another one brings the layout back (also "Maximize pane"
and "Restore layout" in its menu). This is so for whatever the pane shows: images, video, a slide, an MPR plane or 3D, a PDF, a structured
report, a message, or nothing. Each screen has its own. What a double-click means otherwise stays:

- With a measuring or segmenting tool it is the tool's on an image, a slide or an MPR plane, where the tool draws (two points, or the end of a
  polygon). On a PDF or a report next to it these tools draw nothing, and the double-click expands the pane.
- On a tile it shows that image in 1x1 ("Tile mode").
- On a button, a link or a field it does nothing more than two clicks.
- A report's text is selected by dragging over it. In a layout of one pane, where there is nothing to expand, a double-click selects a word.

## Touch

On a phone or a tablet the panes take fingers (`viewer/src/viewer/touch-input.js`, feature `touch-input`). A finger is the
active tool, as the left mouse button is; two fingers zoom and pan whatever the tool is. The browser's own zoom, scrolling,
text selection and callout never take a touch that starts on an image. A touch that starts on a control in a pane (a HUD
value, a button, a field, a PDF's pages, a report's text) is the browser's: a tap there is a click, a PDF scrolls (two fingers zoom it, "PDFs" above). A double tap on a PDF or a report expands the pane, as on an image. A pen that
the browser gives as a mouse is a mouse. A mouse works as it always has.

| Gesture | What it does |
|---|---|
| One finger drag | The active tool: Scroll goes through the images (15 px an image), Window/Level, Zoom, Pan, Crosshair, a measuring tool draws (a drag, or a tap for each point), a press on a measurement moves it or its handle. It starts once the finger has moved 10 px, from where it was put down. |
| One finger drag in an MPR plane with Rotate | Goes through the planes, as the wheel does there; the orientation cube turns the plane. In 3D it turns the volume. |
| One finger drag on a slide with Scroll | Pans the slide (Scroll does nothing there). |
| One finger drag on the orientation cube | Turns the MPR plane. |
| Two fingers | Zoom about the fingers' middle (pinch) and pan with it (drag), whatever the tool. A drag the first finger had begun ends there (a W/L change of those few px stays); a measurement being drawn is dropped. Until every finger is up the rest are not a tool. |
| Tap | Picks the pane; places a point of a measurement; on a HUD value opens its menu. |
| Double tap | What a double click does: the pane fills its window and back, a tile shows in 1x1. |
| Long press (500 ms, moved less than 10 px) | The pane's menu, as a right click. |

## On a phone

A viewer whose element is at most 700 px wide, or 480 px high and 1000 px wide, on a screen of fingers (`pointer: coarse`), is laid out
for a phone (`viewer/src/viewer/layout-state.js` `PhoneLayout`, `viewer/app/css/phone.css`, feature `phone-layout`;
the viewer's element has the class `dv-phone`, and `dv-phone-land` on its side). With a mouse a viewer as small is laid
out as it is on a desktop, and a desktop's layout and mouse are as they were.

- **Upright:** a row at the top with the series button, the patient's name (a tap shows the rest of the details: ID, birth date,
  sex, the study), what is saved (Save) and the menu (the top bar's Open, Help and notice). Under it the images, which take
  the rest. At the bottom one row of tools: Scroll, Window/Level, Zoom, Pan, Measure, Layout and "More tools" with every other
  one, and under it the status line as one thin row, which scrolls sideways. Every target is 44 px.
- **On its side:** the same top row, 40 px high, and the tools as a column at the right, so that the images keep the height.
- **The series list**, with the findings and documents, is a drawer over the images, closed at first: the series button opens it, choosing a
  series or tapping beside it closes it.
- **A tap on the active tool** opens its settings (window presets, zoom, the measuring tools) as a sheet.
- **One pane at first,** whatever the hanging protocol; the reader can choose more with Layout. Upright, 1x2, 1x3 and 1x4
  are shown stacked (the layout is still the one chosen, and `session.layout` says it). Turning the phone keeps the active
  pane, its series and its image. Nothing of this is stored as a layout of the desktop.
- **Menus, a pane's menu included, and dropdowns** open as sheets at the bottom (from the top for the top row's), with 44 px
  rows, within the screen and scrolling. A submenu opens in the sheet's place with a row to go back. **Dialogs** fit the
  screen and their bodies scroll. An extension's panel opens from the menu as a sheet of the whole screen with a close button.
- **The status row** is a thin strip that scrolls sideways; with a host's buttons in it (`session.statusSlot()`) it is 40 px high.
- **Fields** are 16 px on a screen of fingers, so that the phone doesn't zoom the page when one takes the focus.

What a host does for a phone: give the page `<meta name="viewport" content="width=device-width, initial-scale=1,
viewport-fit=cover">`, and the viewer's element the whole of the screen, with `height: 100dvh` where the browser has it
(`100vh` is taller than what is seen while the address bar shows). The viewer keeps its rows out of the screen's notch and
rounded corners (`env(safe-area-inset-*)`) itself; the viewer's own page (`viewer/app/index.html`) does all this.

## On a tablet

A viewer on a screen of fingers that is larger than a phone's (`pointer: coarse`, and not laid out for a phone above)
keeps the desktop's layout: the top bar, the tools' row, the series list beside the images, the hanging protocol's
panes (`viewer/app/css/tablet.css`, feature `tablet-layout`; the viewer's element has the class `dv-touch`, and
`dv-touch-narrow` when it is narrower than 900 px, a tablet upright). What changes is for a finger:

- **Targets.** The row's tools, their chevrons, the series toggle, the top bar's buttons, the sidebar's tabs, a pane's
  buttons (the key-image star, reset), More tools' entries, every menu's rows, a tool's settings and a dialog's buttons are
  40 to 44 px. The row holds fewer tools at a width than a desktop's; the rest are in More tools, as always.
- **The series list.** Its toggle is first on the tools' row (first under the patient's details when they have a row of
  their own). Upright the list is closed at first and opens over the images, which keep their size; choosing a series,
  a tap beside it or Escape closes it. On its side the list is the column beside the images, which the toggle folds to
  give them the width and brings back; folded stays folded while the viewer is open. Turning the tablet keeps the panes,
  the active one, its series and its image.
- **Menus.** A long press on a pane is its menu (see [Touch](#touch)). Its submenus open by a tap, beside it as on a
  desktop, and no row is drawn chosen before a finger chooses one. Every menu stays on the screen and scrolls when it
  is longer. A tap beside a dropdown closes it.
- **Dialogs** fit the screen and their bodies scroll; fields are 16 px, so that the tablet doesn't zoom the page when one
  takes the focus. A panel's grip has a wider hold for a finger.
- **A Split View** as narrow as a phone's (at most 700 px wide) is the phone's layout, and the tablet's again when the
  split is made wider, without the study, the panes or the images being opened again.
- **Safe areas.** The top bar and the status row keep out of the rounded corners and the home indicator
  (`env(safe-area-inset-*)`), with the same `viewport-fit=cover` a phone needs.

An iPad with a mouse or a trackpad that the browser reports as a fine pointer is a desktop. What a host does for a
tablet is what it does for a phone (above).

## Wheel across series, reference lines, 3D redraw

- **Wheel.** At the last image of a projection X-ray series (CR, DX, MG, IO, PX, RG) or of a series of one image, the
  wheel goes on to the next series that has images; at the first image it goes back to the previous series, opened on
  its last image (and last frame). CT, MR and other stacks stop at their ends, and so does a series of multi-frame
  images (tomosynthesis, multi-frame PX or RG), also while cine plays. Passed over: reports (SR), key-image views,
  presentation states, slides, modality DOC, and Secondary Capture objects of Conversion Type SD (scanned documents)
  whatever the modality; saved images and reformats (SC, OT) are landed on. One series per flick: after a crossing the
  pane ignores the wheel while the series loads and until 350 ms have passed since it loaded and 150 ms since the last
  wheel event (a touchpad's momentum goes on for a second or more; a change of direction does not end the wait).
  Choosing a series by any other means ends the wait at once, and a load that does not settle in 5 s no longer holds
  the wheel. An event with no vertical movement (a horizontal swipe, Shift+wheel) does nothing, in any tool (Zoom, MPR and 3D too). A Scroll drag is
  unchanged. A series the reader chose (the wheel, the next and previous series buttons, a thumbnail, a report's image
  reference, a key image, a measurement in the list of findings) stays in its pane when a host's other screens
  come later and the protocol is fitted again: the main window keeps as many panes as that takes. The same goes for MPR
  or 3D the reader opened in a pane the protocol hung without it, and for an overlay the reader fused or removed.
  `src/viewer/wheel-series.js`.
- **Reference lines.** Linked panes draw only the reference line of the pane last scrolled, or last clicked with the
  crosshair, and that pane draws none. Until a pane is scrolled or clicked, and again when that pane leaves the link, the
  source is the active pane. "Lines from every pane" in the Link panel (off) draws every pane's line in every other.
  Panes of parallel planes draw nothing of each other (no ring); crossing planes keep their line and the crosshair
  keeps its marker.
- **3D.** When a finer volume arrives while the pane shows MPR or 3D, that view is drawn again at once; the upload
  resizes, and so clears, the canvas of a pane that shrank meanwhile.

## Whole slide images

A VL Whole Slide Microscopy series (SOP class 1.2.840.10008.5.1.4.1.1.77.1.6) opens as one slide in a deep-zoom viewport,
not as a stack of tiles: only the tiles in view are fetched and decoded, so a slide of 100,000 × 100,000 pixels opens
as fast as a small one.

**Levels.**
- The series' VOLUME instances are the pyramid's levels; THUMBNAIL is the smallest level. LABEL and OVERVIEW images are
  extras, not levels. The series counts as one image, and its panel thumbnail is the THUMBNAIL level's, else the smallest
  level's (a multi-tile smallest level's thumbnail is its first tile). It is never the LABEL, and never the OVERVIEW: a
  macro image of the whole glass often shows the label too, so it stays behind its button. A series of only a LABEL and
  an OVERVIEW has no thumbnail.
- A level's scale is per axis: the base level's TotalPixelMatrixColumns over the level's, and the same for rows, so a
  level that is not an exact power-of-two downsample still lines up. A level whose aspect ratio differs from the base
  by more than 1% is left out, with a console warning.
- The level is automatic by default: the coarsest level whose pixels are no larger than a device pixel at the current
  zoom (the base level when none is), so a HiDPI screen gets the finer level its pixels can show, with the coarsest level drawn underneath until the tiles of the chosen one arrive. The level line in the
  overlay ("Level 2/4 (1/16) · Auto") opens a menu to choose a level: the view zooms to that level's own resolution (one of its
  pixels per device pixel) about the same centre, or to the whole slide when the level is coarser than the fitted view
  needs. "Pinned" holds the level while zooming; "Auto" returns to the automatic choice and leaves the view as it is.
- A sparse level (TILED_SPARSE) is drawn at each tile's own position; a hole is white.
- **Metadata** shows the header of the level that is drawn, so another one after zooming to another level, and of an optical
  path in files of its own that path's file. Measurements and key images are of the largest level whatever is drawn.
- In the series list a slide has a mark of its own, a pyramid of levels, and not the film of a multi-frame image. The pyramid is in
  colours when the slide has several optical paths (fluorescence). Its tooltip says how many levels and channels there are.

**The overlay** (top right and bottom right of the pane):
- the magnification, "≈ 12×", is 10 / (µm per screen pixel), so 40× is 0.25 µm per pixel and 10× is 1 µm; "scanned 40×" is
  the ObjectiveLensPower when the slide has one. Both need PixelSpacing;
- "Lossy" when a level was compressed with loss;
- the level line, and, when the slide has more than one, pickers for the focal plane and the optical path (one optical
  path is shown at a time, each with its own window). A slide that keeps each optical path in files of its own, as
  fluorescence slides with a file per channel do, has them all in the picker. Its measurements and key images name the
  first channel's image, whichever is shown;
- a scale bar in µm or mm, 1, 2 or 5 × 10ⁿ, the longest that fits in 120 CSS pixels;
- an overview inset: the coarsest level drawn small with the view as an outline. A click in it moves the view there. It
  is drawn from tiles the viewport already has and never requests any;
- LABEL and OVERVIEW buttons, for each one the slide has.

**Label privacy.** A label can carry a patient's name or a barcode. The LABEL is never fetched, rendered or cached until
its button is pressed, and closing the pop-over drops the image. A series of only a LABEL and an OVERVIEW says there is
no slide image and opens no viewport.

**Navigation.** The wheel (and a pinch) zooms about the pointer; the Pan tool drags; Fit and 1:1 in the zoom panel zoom
the slide (1:1 is one base-level pixel per device pixel); the Transform controls rotate and flip; Reset view (the zoom
panel's, the pane menu's and the HUD's) fits the slide again with no rotation, flips or invert. Zoom runs from a
quarter of the fitted scale to 32 CSS pixels per base pixel. The magnification number is per CSS pixel;
the percentage readout of other images is not shown on a slide. Frame and
instance navigation (the arrow keys, Page Up/Down, Home/End and the frame and instance steppers) does not apply to a
slide and is hidden; Shift+↑/↓ and the series steppers change series as usual.

**Two slides in step.** Slides side by side (an H&E beside an IHC of the same block, say) move together while Link is
on, they share a link group and zoom/pan linking is on (for every pane, and for both panes in their HUD zoom menu): a
pan, a zoom (wheel, pinch, drag, Fit, 1:1, a level choice, the overview inset) or a turn of one moves the others.
- They are matched in micrometres: the other slide's centre goes to the same point in µm, its zoom to the same CSS px
  per µm (the same magnification), its turn to the same angle. When either slide has no PixelSpacing, the pair is
  matched by the share of each slide's width instead (the same fraction across, the same fraction of the width on
  screen).
- Flips are each slide's own. While only one of the two is mirrored, a turn of one does not turn the other.
- A slide links with slides only: a pane of other images in the same group neither moves it nor is moved by it (no
  scroll, W/L, crosshair or reference line either way), and those panes link among themselves as before. Window/Level
  and invert are not linked between slides.
- **Alt** held while dragging, wheeling or zooming (or pressing a Transform button) moves that slide alone. Its new
  place against each slide it is linked with is kept as that pair's offset (position, turn and zoom, per pair of slides
  by their base level's SOP Instance UID, for the session) and they move on together with it. The link chip then reads
  "A · offset" on both.
- **Reset slide alignment** (the link chip's menu and the pane menu's Link group submenu) drops the pane's offsets: it
  moves onto the first slide it is linked with, centres matched in µm again.
- The two can be the same slide (two panes on one series): they follow each other with no offset.

**Window/Level** works on a monochrome slide: the window comes from the first tile that arrives and holds for every
level until you change it, with the W/L drag, a preset (the toolbar list, the W/L menu, the 1–9 keys) or a window set
from elsewhere. Default (0) and Auto (A) both go back to the first tile's window: there is no histogram pass over a
slide (it would mean decoding tiles nobody is looking at), so Auto has nothing else to go on. The presets are the slide's own (its
base level's windows), and the W/L readout shows its window. Invert works on a slide. On a colour slide Window/Level is
hidden.

**Colour.** ICC profiles are applied, using the selected optical path's profile.

**Measurements.** Length, angle, ellipse, rectangle, freehand, polygon, arrow and text work on a slide (Cobb angle does
not). They are always computed in base-level pixels and the base level's pixel spacing, whatever level is on screen, and
shown in µm or mm (in pixels when the slide has no PixelSpacing). They stay on their tissue through pan, zoom, rotation and
flips, are shared by the panes showing the same slide and kept when a pane leaves it: they are the reader's work, in the
draft and saved like any other measurement, and shown again when a pane shows the slide.

- **Polygon ROI** (U, also on images): click the corners; a double-click or Enter closes it (three corners at least),
  Esc drops it. Its area is shown as a freehand region's.
- **Count** (D): each click places a point of the class in use; a click on a point picks it up to move it, Delete removes
  the selected one. There are four classes, each with its own colour, named "Class 1" to "Class 4" until renamed. The class
  in use is chosen in the measure panel's count section, the pane menu's **Measure > Count class** and the slide overlay's
  count line, "Count: 12 · 3 · 0 · 0" (each class's points, the one in use underlined; shown once the slide has a point or
  Count is in use), whose menu also renames a class ("Rename...", the name your points of it carry on every slide of the
  study) and clears a class's points, or every class's. Shift+D takes the next class.
- A closed region (rectangle, ellipse, freehand, polygon) on a slide lists the count points of each class inside it, with
  their density per mm² when the slide has a pixel spacing: "Class 1: 12 (340/mm²)".

**Saving them.** A slide series' measurements are saved together as one Comprehensive SR (TID 1500 Imaging Measurement
Report) in the series 9909 "Slide Measurements", which any DICOM viewer reads: per measurement a Measurement Group
(DCM 125007) with its Tracking Identifier (DCM 112039) and a Tracking Unique Identifier (DCM 112040) made once for it and
kept from save to save, the shape as an SCOORD selected from the base level with Pixel Origin Interpretation (0048,0301)
`VOLUME` (coordinates in its Total Pixel Matrix), Length (SCT 410668003) in `um` or `mm`, Area (SCT 42798000) in `um2` or
`mm2`, and per class the count of the points inside a region with its density (`{count}/mm2`); per count class a group with
its points as a MULTIPOINT and their number. Counts, densities and classes use the private scheme `99DV`. The viewer's own
records are in the object's private block, so it re-opens them as editable work (another reader's are read-only, theirs);
the next save of the series supersedes it, and deleting them all writes an empty SR in its place. They are not written as
DICOM Microscopy Bulk Simple Annotations, and stay out of the report's references and the measurement links of the list of findings.

**Key images.** K on a slide marks the base-level instance with no frame; the key image object stays standard. The
view (centre, zoom, level, focal plane and optical path) is kept only in the viewer's draft, and opening the key image
restores it. A key image that references any other level, the OVERVIEW or the LABEL opens the slide fitted, and never
shows the label. The key image's picture in the panel is the slide's thumbnail. A key object selection series that
references a slide (any of its instances) opens that slide in the slide viewport: never one base-level tile as an image, never the LABEL. When such a document also references other
images, those are shown and the slide opens from its own series; the status line says so.

**Large slides.**
- A file of several GB is never read whole (see [Frame indexes and large files](#frame-indexes-and-large-files)).
- A TILED_FULL level is described compactly (its grid and its ordering rule), so 153,000 tiles in the base level cost
  nothing at open; a TILED_SPARSE level lists each tile's position.
- At open, every tile of the coarsest level is requested when it has at most 64 tiles; otherwise only those in view.
  At most 16 tile requests are in flight; a tile that leaves the view is cancelled.
- A view never lists, requests or draws more than 1,024 tiles of one level. A pinned (or the only) level zoomed out so
  far that more would be in view gives way to the finest coarser level that fits; with none, only the part of the slide
  in view about its centre is drawn. On a sparse level a frame a later frame at the same position covers is not listed,
  and of frames stacked on the same cells only the last 1,024 are.
- The level drawn always has the focal plane and optical path shown: a level without them is passed over, and a pin
  on one falls back to the automatic choice.
- Focal plane i is the same plane at every level. A sparse level beside a sparse base must have the base's first focal
  planes (by Z offset) or it is left out; a TILED_FULL level (or any level beside a TILED_FULL base) has no per-plane Z
  to compare, so only its number of focal planes counts: its plane i is taken to be the base's plane i.
- A tile that can't be decoded or uploaded is outlined in dark red over its own area, with the coarser level showing
  through, and the status bar names the first one. It is requested again whenever the view changes (and so when it
  comes back into view). Only a slide whose layout can't be read shows an error in place of the slide.
- Decoded tiles are textures in a cache of 256 MiB per document, evicted least recently used first; the tiles on screen
  are never evicted. The cache is per viewport within that document: two panes on the same slide decode and hold its
  tiles separately, and a slide shown again after another series fetches its tiles again (but the slide loaded ahead,
  see **Load ahead** below).
- `viewer/bench` has a smoke check on a synthetic 100,000 × 100,000 slide that asserts fewer than 200 tile requests while
  opening it and zooming to the base level (see [`viewer/bench/README.md`](../viewer/bench/README.md)).

**Slide tray.** When the study a pane shows has two slides or more and the pane shows one of them, a strip docked at
the pane's foot (below the slide, which shrinks to make room: never over the tissue) has a thumbnail of each slide, in
the study's series order: the series' own thumbnail, as the series panel has it, never the LABEL or the OVERVIEW. Each
is named from its base level's Specimen module: the specimen's Specimen Short Description (else its Specimen
Identifier) and the stain, the Code Meanings (or Text Values) of its preparation steps' "Using substance" items
(SCT 424361007); hematoxylin with eosin is "H&E". A slide without them is its Container Identifier, else its series
description, else "Slide N"; the tooltip has every one of these. The slide shown is marked; a click opens another in the
pane. `,` and `.` go to the previous and next slide (the series between them that are not slides are passed over; no
wrap at the ends). The tray, previous and next are in the toolbar (the slide steppers and the tray button, after the
series steppers), in the pane menu's **Slides** submenu and in the overlay's slide line ("Slide 2/5 · H&E", above the
level line), whose menu also lists the slides with the one shown ticked. Whether the tray shows is the pane's own
setting (on by default; also its strip's own hide button). No tray, slide line or slide steppers on a pane that does not
show a slide (a key object selection's slide too), or in a study of one slide. Labels and order:
`src/viewer/slide-tray-model.js`; the strip: `src/viewer/slide-tray.js`.

**Load ahead.** While a slide of the tray is shown, the next one (one slide; `DVSlideTrayModel.AHEAD_SLIDES`) is
loaded ahead in that pane: its layout, then the tiles of its fitted initial view for this pane's size and device pixel
ratio (every tile of a coarsest level of at most 64 tiles, then the automatic level's in view, nearest the centre first:
what opening it would request first), at most 64 tiles, two requests at a time, and only once the slide on screen is
drawn and needs nothing; a view change that needs tiles cancels them until it is drawn again. They are cached in the
document's tile cache like any tile not on screen (evictable). Opening that slide in the pane (next, its thumbnail, its
menu entry) asks for neither its layout nor those tiles again. Moving on cancels what is still in flight; what arrived
is kept only for the slides still ahead, and a pane that leaves the slides keeps nothing.

Tile mode is not offered on a slide.

### Vendor slide files

The local viewer opens the scanners' own whole slide files as they are, without converting them to DICOM first: Aperio
SVS, tiled (pyramidal) TIFF, OME-TIFF, Philips TIFF, Leica SCN, Ventana BIF and Hamamatsu NDPI (whatever dcmnorm-wasm's `isSlideFile` /
`slideOpen` read; `dcmnorm wsi convert` makes DICOM of them, [cli.md](cli.md)). The file chooser offers `.svs`, `.tif`,
`.tiff`, `.scn`, `.bif` and `.ndpi`. They open in the same
slide viewport as a DICOM slide, with the same levels, overlay, label button, measurements and limits.

- **What a file is** is told by its content, not its name: a file that is DICOM (a TIFF header in its preamble too) stays
  DICOM. A file that dcmnorm-wasm takes for a slide becomes one series of the viewer's own: one VL Whole Slide
  Microscopy instance (modality SM) for each pyramid level and for the label, the overview (macro) image and the
  thumbnail. Its layout (levels, tile grid, pixel spacing, objective power) is the file's own, read once with the
  directories when the files are opened (`src/core/index/slide-file.js`). An NDPI is known by its `.ndpi` name from the
  file's first bytes (its directories are further in), then by its directories when it is opened.
- **Who and what.** The files say nothing about a patient: every vendor slide opened is of one patient without a name or
  an ID ("(no name)" in the patient chooser). The slides of one folder are one study, named after the folder, dated by
  the scan's date when the file has it; each file is one series, named after the file. Several files are several series;
  DICOM files opened with them stay their own patients' and studies. The UIDs are `2.25` ones made from the folder's path,
  and from the file's path, size and time, so the same file opened again has the same ones. The file's own name/value
  metadata (an Aperio description, an OME XML) stays in the worker.
- **Tiles** are read from the file in the decode workers, one at a time, when the view needs them: each worker keeps the
  file's directories open (`slideOpen`, at most 4 files) and reads a tile's bytes (`readTile`), which are decoded as a
  DICOM frame of that transfer syntax would be (JPEG by the browser where it can, JPEG 2000 and the rest by
  dcmnorm-wasm). A file of several GB is never read whole. An NDPI level is one large JPEG: a tile is cut from it at
  its restart markers (about 512 × 512, a complete JPEG of its own, nothing recompressed); the worker reads the
  level's restart marker positions once (from the file's tags, or by reading the level's JPEG through when they are
  missing). A small level without restart markers is decoded whole once and served as raw tiles.
- **The label** is read only when its button is pressed, as on a DICOM slide; the series' thumbnail is the thumbnail
  image or the smallest level, never the label or the overview.
- **Not a slide.** A TIFF that isn't one (a picture of one strip, no tiles) is listed as not opened, "a TIFF picture, not a
  slide" (reason `not_a_slide`); a slide file that can't be read (cut short, damaged) is "a slide file that could not be
  read" (`slide_unreadable`); a format dcmnorm recognises but doesn't read yet (3DHISTECH MIRAX, Zeiss CZI, Hamamatsu
  VMS/VMU, by their names) is "a slide format that can't be read yet" (`slide_unsupported`). The rest opens.

## Tile mode

A viewport can show consecutive images of its series, or the frames of its multi-frame image, as a grid: "Tiles" in the
pane's menu and in its image line's menu offers 1×1 (off), 1×2, 2×2, 3×3 and 4×4.

- The image line reads like "Images 9–17 / 117". The last page is always full: 3×3 on 117 images ends on 109–117.
- The wheel and a Scroll drag move a row; Page Up / Page Down move a page; Home / End go to the first / last page.
- W/L, zoom, pan, rotation, flips and invert are the pane's and apply to every tile. Each tile shows its image number.
- The pane's position (for linking, the HUD and prefetch) is its first tile's image.
- Only the tiles on screen are requested; a tile scrolled away is cancelled. A tile that can't be shown is marked red
  and the status bar names its image; it is tried again when it comes back on screen or the grid changes. While the
  browser has taken the graphics context away, a tile without its image says so; it is drawn once the context is back.
- An image the 1×1 view takes from the source's render (an overlay plane that the source can't give apart, a colour JPEG sent as it is, or no GPU
  texture tier) is drawn from that render in its tile too, at the grid's window, and rendered again when the window
  changes (once a W/L drag stops; the tile keeps its last render meanwhile).
- Tiles are full-resolution textures. A 4×4 grid of very large images (full-field mammograms) can hold more than the
  256 MiB tile cache on screen: the tiles on screen are never evicted.
- A presentation state's crop and annotations are not applied per tile.
- An image's pixels are square on screen in 2D, in a tile as in 1×1 and whatever the image is drawn from (its own
  texture, the series' volume or the source's render), also when its Pixel Spacing says otherwise. MPR and 3D have the
  patient's proportions.
- Tile mode is not offered on a slide, in MPR or 3D, or with fusion; turning any of those on turns it off. Choosing
  another series turns it off too.
- Each tile shows the [overlay planes](#overlay-planes) of its image that are on.
- Measurements belong to the tile they are drawn on and are saved as in 1×1. ROI statistics are read in 1×1 only: a
  tile's ROI shows "Statistics in 1×1".
- A double-click on a tile returns to 1×1 on that image; linked panes follow it.
- K, and the pane menu's key image item, mark the tile under the pointer. A key image marked on a tile reopens fitted in
  1×1: the grid's zoom and pan are not stored (they are relative to a cell), while W/L, rotation, flips and invert are.
  Opening a key image from the panel always shows 1×1.
- Linking: a tile viewport's position is its first image; scroll linking moves that image, position linking syncs it,
  and W/L and zoom linking apply to the whole grid. Turning tile mode on keeps the link group.

## Video

A video is a DICOM file whose pixel data is one MPEG-2, H.264 or HEVC stream. The local source decodes it in the page's
workers, without the browser's own video player.

- **Which videos open** is what the page's dcmnorm-wasm says it can decode (`listTransferSyntaxes`); the viewer has no
  list of its own. That is MPEG-2, H.264 and HEVC. For a video that it can't decode the pane says that the viewer can't play
  it, with the reason, such as 4:2:2 chroma in HEVC, and for a stream that can't be read that the file is damaged; the rest of the
  study is shown. What is refused is listed in [cli.md](cli.md#video-transfer-syntaxes).
- **Opening.** The stream is indexed once, when the video is first shown: its frames, its segments (runs of frames that
  decode without any other, mostly a group of pictures), its frame rate and what is missing. The stream's own frame count is used, whatever
  NumberOfFrames says.
- **Decoding.** A segment is a job of the decode workers. The shown frame's segment is first, then the ones next to it.
  A keyframe of H.264 can promise that its segment needs nothing before it when that is not so. Then it is decoded again,
  together with the segments before it, back to a keyframe that can be relied on.
- **Memory.** A video is held as a [frame stack](../viewer/src/viewer/gpu-volume-renderer.js) like any multi-frame image:
  a short one whole, a longer one as a window of frames around the shown one that moves with it. So the textures don't
  grow with the length of the video. Decoded frames are not kept besides, and the file's bytes are read as they are needed.
- **Playing** starts at the file's own rate and goes by the clock, as any cine does (see "Cine"): it buffers about a second
  of decoded frames first, and a frame that isn't decoded in time is waited for (a stall), never dropped. The page stays
  responsive. While a video plays, most of the window is decoded ahead of the picture, at the end of the
  video from the start again, since playing loops. Scrolling, the frame steppers and the keys go to any frame, both ways.
- **Damage.** A damaged frame is black, and a note over the picture names it and the reason. On the good frames, which
  play as usual, the note lists the damaged ones found so far, and says when the stream is cut short or NumberOfFrames is
  wrong. Damage inside a frame is only found when that frame is decoded.

`viewer/bench/video.mjs` measures playing (see [`viewer/bench/README.md`](../viewer/bench/README.md#video)).

### Cine

Any other multi-frame image (an ultrasound loop of colour JPEG baseline frames, an angiography run) plays as a video does
where the source has the files or the host's storage (`textureFirst`: the local files, a storage) and the page has WebGL 2:
its frames are decoded once, in the decode workers, into the pane's frame stack (a colour JPEG
by the browser's own JPEG decoder where it is faithful, else dcmnorm-wasm's; never decoded, windowed and encoded again), and
playing goes by the clock from there. A long one is read in slabs ahead of the playhead and kept as a window, as a video is.
This clock never skips a frame: on Play (and when the reader moves to another frame while it plays) it
waits until the frames of about the next second are decoded (all of a shorter loop, at most half of the window that fits on
the GPU), and should decoding fall behind it stalls on the frame that isn't there and goes on once a little is decoded ahead
again. A local video plays the same way. While it waits the frame count in the toolbar pulses (its attribute
`data-buffering`), the pane has the attribute `data-buffering`, and the `playback` event says `buffering: true` (a cine whose
frames are all decoded already starts without it). A frame whose bytes can't be decoded (its JPEG is damaged) is black in the stack
and on its own, the other frames of its slab are decoded as usual and it plays on; a note over the picture names that frame
and the decoder's reason (on the other frames it lists the damaged ones), as for a video. Such a frame is remembered for the
session and not decoded again. A frame that fails for another reason (a decode worker that ran out of memory, a file that
couldn't be read) is tried once more; failing again it is black with the note "Frame N couldn't be shown", is not
remembered, and nothing that holds it is kept, so a later request decodes it again. While the pane shows that image, such a
frame is asked for again on the next Play and about every 10 s, and its layer of the stack is written over once it decodes
(a stack that is only a window on the GPU asks for its slabs again as the window comes back to them).
`source.frameDamage(studyUid, sopUid)` gives `{damagedFrames, unshownFrames}` (each `[{frameIndex, reason}]`) or null. A
slab that still fails as a whole is asked for frame by frame, so only its frames that fail again are black and the stack
stays; not when the failure isn't about a frame (the storage failed or hasn't the data yet, no decode worker, the source
closed, a server error or timeout): the slab's own error stands, as before.

Ahead of time the viewer decodes the colour JPEG cines of a study only near the reader: the stacks of the open loop and of
the next two in series order, within half of the page's texture cache (a pane still decodes any loop it opens). While a pane
plays a cine, the viewer's own prefetch (lossy and lossless) waits, but for that cine's own work, and goes on when it stops.

Drawing on a cine that plays (a measurement, an annotation, a segment) stops it: the press holds the frame that is on the
screen, and what is drawn is on that frame. Play goes on from there.

<a id="marks-on-all-frames"></a>**Marks on all frames.** "Show on all frames" in the measure panel, on an image with several frames, is for marks of the whole clip: arrows, texts and
regions (ellipse, rectangle, freehand, polygon) that are drawn with it on are on every frame, and drawing or moving one doesn't stop the cine. The
button beside a mark in the panel's list puts it on all frames, or back on the one that is shown. Lengths and angles stop the
cine and belong to one frame all the same, and so does what is drawn with an extension's tool. A region on all frames shows its size and no
statistics: its pixel values are other ones on each frame. It is saved as a reference to the whole image, without a
Referenced Frame Number, which is how DICOM says that it applies to every frame. A viewer before this one shows it on the first frame.

A remote source keeps its own route: a colour JPEG baseline image that it sends as it is (its passthrough) is shown frame by frame from what
it sends, each one in turn.

`session.on("playback", fn)` (feature `playback`) tells a host when a pane's cine starts or stops, and when a playing one
begins or ends buffering: `{ playing, panes, started, study, series, sop, buffering }`, with `fps` and `clock` while it plays.
The stop is told also when the session closes. `playing` is whether any pane plays, `panes` how many. A host
that prepares or downloads in the background can make way while one plays (`setLimits` of its preparer, fewer lanes of its
own). The latest of each study is kept, so a listener that comes later hears whether one plays now.

`viewer/bench/cine.mjs` measures a cine's first pass and how soon it plays at its rate (see
[`viewer/bench/README.md`](../viewer/bench/README.md#cine)).

**Interfaces** (local source, additive): `isVideo(studyUid, sopUid)`; `studies.videoInfo {studyInstanceUID,
sopInstanceUID}` gives `{frames, declaredFrames, frameRate, codec, incomplete, damagedFrames: [{frameIndex, reason}]}`;
`videoStatus(studyUid, sopUid)` is the same at once, with the damage found since, or null before the video was opened.
Error codes: `LOCAL_UNSUPPORTED_VIDEO` (with `reason` where there is one to give), `LOCAL_VIDEO_UNREADABLE`, `LOCAL_VIDEO_FRAME_DAMAGED` (a render of that frame).

## Scans over time

CT and MR perfusion, dynamic contrast MR, gated and multiphase CT and a cine of one slice take the same slices again and again. The
viewer finds such a scan by itself, and only then a bar is below the pane's image, with the pane's image line saying both places: "Slice 5/20 · Time 3/45".

- **Moving.** The wheel, a Scroll drag, Up and Down go through the slices and stay at the time point. Left and Right, the bar's slider and its
  arrows go through time and stay on the slice. The bar says the time since the first one ("20/45 · 38.2 s"), or the phase of the heartbeat ("5/10 · 40%").
- **Playing** runs the slice that is shown through time, 5 time points a second (one heartbeat at its own rate) unless the reader sets another rate. Moving
  to another slice goes on playing there. Every time point is shown: one that isn't loaded is waited for.
- **Window.** The other time points of a slice are drawn with the window of the one the reader left, also where each image has a window of its own: else
  what changes from one to the next would be the window and not the contrast.
- **MPR and 3D** are made of the time point that is chosen, and their image line says which. The bar changes it: plane, camera and window stay, and the
  picture before it stays until the volume is there. One that can't be made says so in the bar, and the others go on.
- **Playing in MPR and 3D** (the bar's play button) runs the plane or the volume through time, and the view can be turned, moved and windowed meanwhile. The volumes
  are loaded from when it is started, each is shown as soon as it is there, and they stay on the GPU until the pane leaves MPR and 3D: from the second round on a
  step only changes which one is drawn. Those of all windows of the viewer may take 4 GB together with a discrete GPU or an Apple chip that the browser names, else 2 GB, or 1 GB where the browser says that the computer
  has 4 GB or less. Where they don't fit, the next ones are loaded in the place of those that were passed; phones and tablets hold only the one that is shown and the next. It is always the full
  resolution: what can't keep up with the rate plays slower. Without playing nothing more is loaded or held than for one time point. Needs volumes from the source (`mprVolumeTexture`)
  and, to hold them, the window's shared GPU context (without it each step loads its volume).
- **Curve** opens a chart above the bar: the mean of each region (ellipse, rectangle, freehand, polygon) of the slice at every time point, in the unit of the
  readout (HU, SUV, or none for MR). A region is drawn on one image and stays a measurement of that one; on the others it is outlined, dashed, with its number
  in the chart. Pressing or dragging on the chart goes to that time. It has up to four regions. Nothing in the chart is saved, and perfusion maps (flow, volume, transit time) aren't calculated.
- **Linked panes** that both show such a scan follow each other's slice; each has its own time point.
- **Tiles** show all images in the series' order, without the bar.

What counts as a scan over time (`src/viewer/time-points.js`): CT, MR or PET whose images are parallel and of one size, with at least 8 of 10 positions taken more than
once and at least three quarters of all slices there at all time points. The time points can be in one series, in the frames of one enhanced object, or each a
series of its own: of the same frame of reference, slices, technique and name, but for words such as "arterial", "delayed" or "2nd pass" (just two series have to have such a word).
What says the order is the first of these that tells all images at a position apart: Temporal Position Index or Identifier, Nominal Percentage of
Cardiac Phase (or `TP80PC` in a CT's Scan Options), Trigger Time, Frame Reference Time, Acquisition Number, Acquisition Date and Time, Content Date and Time. Where each time point is a series, also
the percentage in the series' names, if no image has another one, a word such as "gated", "phase" or "4D" is in them, they are otherwise the same (but for one
number that runs with the phases, as in "I00003, Gated, 0%", "I00004, Gated, 10%"), and at least four make a whole
cycle in even steps ("Gated, 0%" to "Gated, 90%", as of a breathing-gated CT). A series whose images differ in something else at one
position, as b-values, echoes, inversion times or kernels, isn't one: its [sets](#sets-of-one-series) are listed apart.

A host's metadata has to have those attributes for it, and a source that makes the volumes itself says whether it can make one of some of a series' images: the capability
`mprVolumeSlices`. Its `studies.mprVolumeTexture` (and `studies.mprReformat`) then gets `slices`, `[{ sopInstanceUID, frame? }]` with `frame` from 0, where the volume
isn't of the whole series. Without it MPR and 3D show what the source makes of the series, and the bar says "MPR and 3D show the first time point". A `storage` and local files need nothing.
`tools.hide: ["time"]` turns all of it off. Feature `time-points`.

## Sets of one series

A diffusion scan with its b-values, a scan of several echoes, inversion times or flip angles, a dual-energy CT, magnitude beside phase: one series often
holds the same slices several times. The series list then has an entry for each set, named by what tells it from the others: "DWI · b 0", "DWI · b 1000",
"T2 map · TE 20 ms". A bar beside the entries holds the sets of one series together, and each has its place among them, "2/4".

- **A set is like a series of its own**: it's scrolled, played, hung in a pane, linked with the others at the same slice, and has its own MPR and 3D view.
  Its image line says the place in the set and the number that the image has in the series: "Image 17/24 (no. 41)".
- **Nothing is changed in the study.** Measurements, key images and saved objects are of the same images and series as before.
- **As one series.** "Show as one series" in the menu of the image line lists the series whole until the study is closed, and "Show as 4 sets" lists its sets again. The pane stays at its image.

A series is listed so only where its headers leave no doubt (`src/core/viewer-core/series-sets.js`): CT or MR images of one frame each, of one size and orientation, at
three positions or more, with every set there at every position exactly once, and named by one or two of b-value, echo time, inversion time, flip angle, tube voltage,
kernel and image type. Everything else stays as it is: a [scan over time](#scans-over-time), many diffusion directions, a set with a missing slice, an enhanced multi-frame object.

For a host: the UIDs are the series' own, and `set` says which set is meant, `{ index, count, label, sop }`: in `view.state()`, `view-changed` and what `text(place)` gets,
and in the `{ study, series, set }` of a badge at a `"series"`. `sop` is the set's first image: `view.open({ study, series, sop })` opens that set, and a series' UID alone the
first one. A source that makes the volumes itself needs the capability `mprVolumeSlices` (above); without it series are listed whole.
`tools.hide: ["sets"]` turns it off. Feature `series-sets`.

## Segmentations

A DICOM Segmentation (SEG: binary, or fractional with probabilities), Label Map Segmentation, [RT Structure Set](#contours-rt-structure-sets) or [Surface Segmentation](#surfaces) of
the study is drawn over the images it was made from, whatever they are: CT, MR and PET stacks, X-rays and mammograms without a frame of reference, single
frames of an ultrasound loop, [whole slides](#segmentations-on-slides). `dcmnorm-wasm` reads it in the decode workers.

- **They are off at first**, but for what is drawn, made or imported here. [Its icon](#on-this-image) at each image that one is of turns it on, as does the eye in the Segments tab or a click on
  its series. `config.segmentation.shown: true` has them on from the start.
- **On which image.** By the source image (and frame) that the object names; else, in the same frame of reference, on the parallel slice
  that is nearest, within half the distance of two slices. An image of another series in that frame of reference has it too, at its place in
  the patient. Where the frame's own position and the image that it names contradict each other, it is drawn at its position; images named once for all frames, as 3D Slicer does, place none. Without one of these it isn't drawn at all.
- **A 4D scan** has several images at one place, its moments or phases. A segment is on the images that the file names, and not on the others at that place. Where the file names none,
  it isn't drawn on any of them, and the tab says so. A segment on several moments has no one volume, so none is given. In MPR and 3D, whose volume is made of the first image at
  each place, it is that image's segments that are shown.
- **Images between the slices** that a file has something on have nothing, also when the file doesn't say how far apart its slices are.
- **Of which patient.** Over another study's images only when both have the same Patient ID and it names those images. One that lies in the study but says another Patient ID is
  drawn, as after a correction of the ID, and the tab says both IDs. `importObject` refuses it.
- **How.** A fill and an outline, or one of them. The outline runs along the edges of the mask's own pixels and keeps its width at every
  zoom; the fill is never smoothed when it is enlarged. Of a fractional segment the fill's opacity is the value, and the outline is at
  one half. In a loop the mask of a frame is drawn with that frame, and never over another.
- **Probabilities of only 0 and 1** in a file that counts to 255 (some public MR collections have such masks) would be next to nothing: 1 is taken for the whole pixel, and the tab says so.
- **In MPR** a segment is drawn at its place in the patient, in every plane and in a slab, where it shows wherever any of it is in the slab. It is read from its own pixels, not
  from the volume of the pane, so it is as exact over a tilted or unevenly spaced stack. A label at the edge is chosen among the eight pixels around a point, so an
  edge between slices is smooth. "Go to" moves the plane. A segmentation of the PET is over the CT of the same examination too. Over a fused series of
  another frame of reference it follows the registration, and like the series itself it isn't shown while nobody has confirmed that.
- **In 3D** segments are solid, over the tissue, without it or not at all ("Segments" in the 3D panel). A ray stops at the first one, so an opaque segment hides what is behind it; its
  opacity makes it clearer. The crop box and the clip plane cut segments as well. MPR and 3D need WebGL2: a plane that a server makes has no segments.
- **The Segments tab** (beside Series, there when the study has a segmentation) lists every segment with its color, name, code and volume, or
  its area when it is on one image. The eye hides one, or all of a segmentation; a click on a name goes to the image that has the most of it. How segments
  are drawn is remembered in the browser. A volume is given over parallel slices, each as thick
  as half the way to its neighbors, so uneven distances are right too.
- **In [the list](#findings-documents) above the series** a click on a segmentation's name shows it on its images, and says so when they aren't here. "Show as plain
  frames" in the tab lists its frames as images, as they are stored. A hanging protocol doesn't choose one for a pane.
- A saved picture of a pane (Save Image, Save to study, `view.capture`) and a movie of a loop have the segments that are shown.
- The header is read first and then the frames, those of the image on the screen before the others, so a file of 100 MB shows its first slice
  at once. Up to 512 MB of masks are held; what is beyond isn't drawn, and the tab says so.
- `panels.hide: ["segments"]` takes the tab away. A `source` of the host's own shows segmentations when it has the capability `segmentations`
  (`studies.segmentation` and `studies.segmentationFrames`; `studies.structureSet` for contours, `studies.annotations` for those of slides, `studies.surfaces` for surfaces; see `viewer/src/viewer/study-source.js`); the package's own do.

### Segmentations on slides

A tiled segmentation or label map (`TILED_SPARSE` or `TILED_FULL`) is drawn over the slide at every zoom, turned and flipped with it, with the same list and
the same choices as elsewhere. The code is `viewer/src/viewer/segmentation-slide.js`.

- **Of which slide.** Of the one that it names an image of, or that has its frame of reference.
- **Where.** With the size of one of the slide's levels it is that level's, pixel for pixel. Another size is scaled when it covers the whole slide, and placed by its
  coordinates on the glass (Total Pixel Matrix Origin, Image Orientation (Slide), Pixel Spacing) when it is of a part. One that says none of this isn't drawn, and the tab says so.
- **Several files of one pyramid** (one series, the same segments, other sizes) are one segmentation, and the file that fits the zoom is read. A single file is
  made smaller in the browser: a segment that is there stays to be seen, so when zoomed out something small is shown up to one pixel of the screen larger than it is.
- **Only what is in view is read**, the middle first, up to 16,384 tiles; with more in view the tab says to zoom in. Masks over 512 MB are let go where no pane shows them. Up to 4,096
  tiles are read whole when the Segments tab is open, for the areas.
- **Outlines** aren't drawn while more than 60,000 edges of pixels are in view, as with every nucleus of a slide zoomed out: the fill is, then.
- A segmentation with one focal plane is shown in all of the slide's; with several, each in its own.
- A mask lies where its own coordinates say. One whose size fits the whole slide while its coordinates cover only a part has a note in the tab: one of the two files may give a wrong pixel size.
- A picture of a slide (a key image's, for example) has no segments, as it has no measurements.

They are [drawn](#drawing-segments) with the brush, the eraser and the two outlines, at one size of the slide:

- **"Paints at"** in the tool's settings has the slide's levels by their magnification (10× is 1 µm for a pixel; without a pixel size a part of the largest level, as
  1/4). It starts with the smallest level whose pixels are 2 µm or finer. The pixels are that level's own, however far the view is zoomed. What is painted
  at another level is another segmentation, and a click on a segment's name goes back to its level.
- **The brush is as wide on the screen at every zoom**, so it is finer when zoomed in: from one pixel of the level up to 2,048 of them. Alt + wheel moves one slide alone, as
  before; the slider changes the size.
- **An outline** can have up to 134 million pixels of the level around it; a larger one is refused, and a lower magnification takes it.
- **Not on a slide:** what goes by values (Grow region, a range), as colors are none, and what goes from image to image. Largest piece, Fill holes and Smooth work
  on a segment whose rectangle has up to 67 million pixels.
- **All focal planes** have what is painted on one of them.
- **Saved** is a tiled segmentation (`TILED_SPARSE`, tiles of 256 × 256, only those that hold something) or label map of that level: its Total Pixel Matrix, its place on the glass, its frame
  of reference, and the slide's container and specimen. A slide without a pixel size takes segments, but they can't be saved.
- **"Edit a copy"** of a file with the size of a level is of that level; another one keeps its own size and place, and a stroke where it has no pixels says so. All of it is read first, so it has to fit in 512 MB.
- **A slide that is no DICOM file** (SVS, NDPI) takes segments too. They name this file at this place, as its measurements do, and aren't found again once it is
  moved; the tab says so. Convert it to DICOM first to keep them together.

### Shapes on slides (annotations)

Microscopy Bulk Simple Annotations (ANN), with every nucleus that a program found for example, are in the Segments tab too, each annotation group as a
segment of shapes. The code is `viewer/src/viewer/segmentation-shapes.js` (the shapes), `segmentation-shapes-draw.js` and `segmentation-shapes-tool.js`.

- **Shown** are points, open lines, polygons, ellipses and rectangles, as lines with a fill, at every zoom. A shape smaller than 3 pixels of the screen is a dot, as is a
  smaller one than usual when more than 200,000 points are in view. The points are the file's own, never put on pixels.
- **Where.** By pixels of the image that the file names, whatever its level, or by mm on the glass (3D coordinates in the slide's frame of reference). Coordinates of one
  tile are placed when the image has all its tiles in order (`TILED_FULL`). Heights aren't used: every focal plane has all of them.
- **Labels and measurements.** The tab has each group's name, code, algorithm and number of shapes, and of the chosen group the least, largest and mean of what the file measured.
  The pointer on a shape shows its group and its own measurements, with any tool. The eye hides a group.
- **Drawn** with "Shapes" in the Segment button's settings: Polygon, Ellipse, Rectangle, Line, Point. Click the corners, or drag along a polygon or a line; a double-click or Enter
  ends it. An ellipse and a rectangle are dragged from corner to corner, upright on the screen. A segment has one kind of shape; another kind makes another segment.
- **"Change a shape"**: click on one, then drag one of its points, or drag inside it to move all of it. Delete removes it, and so do Shift and a click with any of the kinds.
- **Saved** are pixels of the slide's largest level, with parts of a pixel, as ANN that names that image. Measurements stay with the shapes that weren't
  changed. Where a polygon crosses itself or goes back on its own line, the smaller loop or the spike is left out: the standard has no crossed ones.
- **"Edit a copy"** takes the shapes of another's file, its measurements and its codes.
- **Apart from masks:** the brush doesn't paint on shapes, and one isn't made into the other. An ANN polygon has no holes; what needs them is painted.
- Lengths and areas that you [measure](#whole-slide-images) are something else: they have their values on the slide and are saved as a report (SR).

### Contours (RT Structure Sets)

An RT Structure Set of the study is in the Segments tab too, each region of interest as a segment with its name and color. The code is
`viewer/src/viewer/segmentation-contours.js`.

- **Over its images** the lines go through the points that the file has, not along pixels, on the image that lies in the contour's plane: within half the
  distance of two slices. Images are found by the frame of reference and the place, so a series of the same frame of reference that the file doesn't name has them
  too. A contour with no image there isn't shown, and the tab says how many there are. Open lines and single points are drawn as such; they have no area.
- **For MPR, 3D, volumes and the fill** the closed contours are filled: a pixel is in when its center is inside. A contour inside another of the same region
  and slice is a hole, as is one joined to the outer line by a keyhole, whose seam isn't drawn.
- **"Edit a copy"** makes pixels of the closed contours, to draw on with every tool. Regions that overlap keep doing so: painting the target takes nothing from the organ around it. "Saved as" is contours then, and can be a segmentation. Open lines and
  points aren't in a copy.
- **Saving as contours**: any segmentation on images with a place in the patient (not a single X-ray) can be "Contours (RT Structure Set)". The lines run along the edges
  of the pixels, so filling them again gives the same pixels. Probabilities are cut at one half. Contours are only on slices that were drawn on; nothing
  is made up between them.
- **Regions of another frame of reference** than the images aren't drawn, as their positions mean nothing there; the tab says how many. Over a series with several images at one place, as a
  4D scan has, no contours are drawn and the tab says why, and segments on one can't be saved as contours.
- A structure set that comes before its images says that they aren't here, and is placed when they come.

### Surfaces

A Surface Segmentation (meshes of triangles, in mm in the patient) is in the Segments tab too. The code is `viewer/src/viewer/segmentation-surfaces.js`
(meshes and what a plane cuts of them) and `gpu-surfaces.js` (drawing them).

- **In 3D** the surfaces are solid and lit, with the depth of the segments that are pixels: what is nearer hides what is behind it, whichever it is. The crop box, the
  clip plane and the "Segments" choice hold for them too. A segment that is a cloud of points without triangles is drawn as points, in 3D only.
- **Over images and in MPR** a surface is the line in which the plane cuts it, exact at any angle, and never a fill. A slab shows the cut in its middle.
  Over a fused series it follows the registration, like the other segments. Any image of the same frame of reference has it.
- **Volume** is that inside a closed surface; one that isn't closed says "open".
- **"Make surfaces"**, for a segmentation on slices of one volume, makes a smooth surface of each of its segments, as a segmentation of its own in the study, and
  hides the one that it was made from. One undo takes it back. Where slices are unevenly far apart the smoothing is approximate. Drawing on the pixels later doesn't change the
  surfaces: make them again.
- A surface can be renamed, recolored, deleted and saved, or copied from someone else's; its form can't be changed, and it can't be made into pixels again. There are none of slides
  and of images without a place in the patient.
- A file that asks for wireframe or points of a mesh is shown solid all the same.

### Drawing segments

The toolbar's Segment button has the tools, and its arrow their settings. They work on every image that is shown by itself: stacks, single
images in color or grey, the frames of a loop or video (drawing stops it), the cells of the tile mode, [MPR planes](#drawing-on-mpr-planes) and [whole slides](#segmentations-on-slides).
The viewer code is `viewer/src/viewer/segmentation-edit.js` (changes, undo), `segmentation-tools.js`, `segmentation-space.js` (planes through a
stack) and `segmentation-values.js`.

- **Brush** (B) and **Eraser** (R), as wide as the ring that is shown; Alt + wheel or the slider changes that. The size is a share of the image's smaller
  side, so it fits an X-ray as well as a CT. **Ball** paints through the neighboring slices too, on series whose slices have a place in the patient.
- **Freehand fill** and **Polygon fill** fill an outline, or cut it out. A polygon ends with a double-click, Enter or a click on its first point; Backspace takes
  the last corner back.
- **Only values in a range**: the brush paints pixels of such a value alone, in the unit of the readout (HU, SUV, or the stored value where there is
  none). It starts with the range of the window, and "As the window" takes that again. A color image has no values.
- **Grow region**: a click takes what hangs together with that point and has a value like it: within "Alike", a share of the window's width, of the
  middle value of the 3 x 3 pixels around the point, or within the range that was set. On this image, or "Through the slices too". Escape stops it.
- Shift turns a tool around for one stroke: the brush erases, an outline is cut out, a grown region is taken away. Escape drops what isn't finished.
- **A pixel is in** when its center is inside the brush or the outline; what is drawn are pixels of the image itself, whatever the zoom, rotation or flip.
- **The first stroke makes a segmentation** of the series with one segment in it. More segments come from "New segment", in the tool's settings and in the Segments
  tab, where a click on a name says which one is drawn. The chosen one has its name, color, opacity, a lock and Delete there. The name field offers names with a
  coded meaning (SNOMED CT); any other name is written as "Tissue".
- **Copy to next image** and **previous**: the segment as it is on this image, and the image after it is shown.
- **Fill between slices** draws the empty slices between those that have the segment, by the shapes on both sides. **Keep the largest piece**, **Fill holes**
  (those closed on all sides) and **Smooth** work on the whole segment, or "Only on this image". What they add never takes a pixel from another segment.
- **Saved as**, in the Segments tab: yes or no for each pixel (a binary segmentation), a label map (one segment for a pixel; not while two overlap, nor with frames of a 4D scan that don't say which image they are of),
  [contours](#contours-rt-structure-sets), or probabilities (fractional). Probabilities give the brush a **Soft edge**: less and less from half its radius on. Back to yes or no, a pixel is in from one half.
- **Undo** (Ctrl+Z) and Redo go through the last 100 changes, or 128 MB of them, whoever made them: the reader's, those in the tab, and a call from code each count as one.
- **What a file has can't be changed.** "Edit a copy" in the tab takes the place of it, and the original is hidden, not lost. One that you saved yourself has "Edit":
  your next save replaces it.
- **Save** writes them, and an unsaved one is kept as a draft: [Saving](#saving).
- Of a series whose images have different sizes a segmentation is of the one image, or of the stack, that was drawn on.
- On a series with several images at one place (a 4D scan) what is drawn is on the one image that is shown: Ball, "Through the slices too" and "Fill between slices" are off, and
  nothing is drawn on its MPR planes.

#### Drawing on MPR planes

The tools work on an axial, coronal, sagittal or oblique plane as on an image, once the volume is here. What is drawn are the pixels of the
images that the plane goes through, one layer of them, so the segment is the same in every view and is saved like any other. Between two layers it is the
one that is drawn there. **Ball** paints in all directions. In a slab the stroke is on the plane in its middle.
- The range and Grow region go by the images' own values, not by the picture. For tilted or uneven slices those are read first; a stack too large to
  hold (384 MB) goes by the values of the volume, which are interpolated at edges.
- Copying to the next image is for images. Nothing can be drawn in 3D, or on a plane that a server makes.

### Segments from code

`ctx.session.segmentations` of an [extension](#extensions), and `session.segmentations` for the page:

| Call | What it does |
| --- | --- |
| `create({ on, title?, readOnly?, encoding?, level?, keep? })` | A new segmentation, empty, on the images of `on: { study?, series, sop? }`; with `sop` on that instance alone. On a slide at the level `{ totalRows, totalColumns }`, or that of `sop`. Gives its id. `readOnly: true`: the reader can't change it, your code can. `keep: false`: you keep what is in it yourself, so it is in no draft and no save and is no unsaved work |
| `add(id, { label, source }, mask?)` | A new segment. `label` is as in `config.segmentation.labels`, or `{ id }` of one there. `source` is `{ kind: "manual" }`, or `{ kind: "automatic" \| "semiautomatic", name, version? }` with the algorithm's name. Gives the segment's `uid` |
| `update({ segmentation, segment }, { label?, source?, mask?, mode?, dashed? })` | `mode` is `"replace"` (the default: frames that the mask doesn't name are emptied), `"add"` or `"subtract"`. `dashed: [{ sop, frame? }]`: the images on which its outline is dashed, for example until somebody has looked at it |
| `remove({ segmentation, segment? })` | The segment, or all of it |
| `mask(ref, { frames?, encoding?, order? })` | The segment's mask at the image's own size, only of frames that have some: `"bytes"`, `"bits"`, `"rle"` or `"fraction"` |
| `setActive(ref \| null)` | What the reader draws next. With `tools.mouse.left: "segment-brush"` a page can open with the brush in hand |
| `importObject(bytes)` | A DICOM SEG, Label Map Segmentation, RT Structure Set, Surface Segmentation or [slide annotations](#shapes-on-slides-annotations) as a file, from a model for example. Read-only; the reader can edit a copy. Shapes and surfaces have no mask: `mask()` and `update` with one are refused (`DV_SEG_ENCODING`), and `list()` has their number |

Each call is one step of the undo, but for one that changes only what has `keep: false`: that is no step, and the reader can't undo what they did before on the same images. One that is refused has changed nothing, and its error has a `code`: `DV_SEG_GRID`, `DV_SEG_ENCODING`, `DV_SEG_LABEL`,
`DV_SEG_LOCKED` or `DV_SEG_LIMIT`. An extension changes only what it made itself; the page changes what no extension has, also what the reader drew. A locked segment is changed by neither, and a segmentation with one isn't removed. The reader can change what code made: `edited` of the segment is true
then, and `by` in `segmentations-changed` is `"reader"`.

#### Masks from code

```js
await session.segmentations.add(id, { label, source: { kind: "automatic", name: "Lung model", version: "2.1" } }, {
  size: [512, 512],               // rows, columns of the picture that the model had
  sourceSize: [2048, 2048],       // of the image; needed when it is another
  planes: [{ on: { sop, frame: 0 }, encoding: "rle", order: "rows", counts: [2, 1, 3] }],
});
```

- **`rle`**: the lengths of runs, the first outside the mask; it is 0 when the first pixel is inside, and no other may be. They add up to rows × columns. `order` has to
  be given: `"rows"` goes along the top row first, `"columns"` down the left column, as COCO's uncompressed counts do. Of 2 rows of 3 pixels with only the top right one
  inside it is `[2, 1, 3]` by rows and `[4, 1, 1]` by columns.
- **`png`**: 8 bit grey without transparency; whatever isn't 0 is inside.
- **`polygons`**: `[[[x, y], ...], ...]` in pixels of the picture from the outer corner of the first one, whose center is (0.5, 0.5). By the even-odd rule: an outline inside
  another is a hole.
- **`bytes`**, **`bits`** (eight pixels to a byte, the lowest bit first, rows without padding) and **`fraction`** (0 to 255 for 0 to 1), by rows.
- **Another size** is brought to the image's by the nearest pixel center; polygons are scaled as points and filled then. The picture has to be the whole image, not cropped,
  padded, turned or flipped. `sourceSize` that isn't the image's is refused, and so are other proportions, unless `anyAspect: true` says that they are meant.
- **On a slide** a mask is of the segmentation's level (`level` in `list()`), and `on.sop` that level's image. A plane with `tile: { row, column }`, its first pixel in the level's matrix from 0, is a
  part of it: `size`, or `sourceSize` when the model had it smaller or larger, is then the tile's. Without `tile` the mask is of the whole level; over 67 million pixels only
  polygons can be. `mask()` gives tiles of 256 × 256, those that have something.
- What it takes from the other segments of its segmentation goes by that one's `overlap`, whichever the reader is drawing on.
- Frames are named, never counted; `frame` starts at 0. A mask is of one segment: a label map takes an `add` for each of its values.

### What segmentations can't do

What a kind can't do is with it above. In short:

- **Objects.** Shown and saved are SEG (binary, fractional), Label Map Segmentation, Surface Segmentation, RT Structure Set and slide annotations (ANN). Height maps and
  the dose of a radiotherapy plan aren't drawn over images; [parametric maps](#parametric-maps) are. What a file from elsewhere has is changed only in a copy. Saved masks are written without compression.
- **One kind into another.** Pixels become contours, surfaces, a label map or probabilities. Contours become pixels in "Edit a copy", without their open lines and points. Surfaces and slide
  annotations don't become pixels, and pixels don't become annotations.
- **A copy of a file whose pixels aren't the images' own** (another size or direction) keeps the file's pixels and can only be drawn on where these are; elsewhere on the image a stroke says so. Frames that are only a cut-out of the images grow
  to all of them.
- **MPR and 3D.** Planes that a server makes, and browsers without WebGL2, show none. A stroke on a plane is one layer of the images' pixels, so on an oblique one it can look
  broken between slices: Ball fills them. A slab shows the segment that is nearest its middle, where several are behind each other. "Over the tissue" in 3D shows a segment
  also where tissue in front of it would hide it. Nothing is drawn in 3D.
- **Slides.** Up to 16,384 tiles are read for a view, outlines go above 60,000 edges, an outline is of up to 134 million pixels and a cleanup of 67 million. What goes by values, or from image to image, isn't
  there. A slide without a pixel size can't have its segments saved; those of a slide that is no DICOM file belong to that file at that place. What is painted is on all focal planes, and
  a file's focal planes are matched by their order. A picture of a slide has no segments.
- **Slide annotations.** A segment has either pixels or shapes, and shapes of one kind. Polygons have no holes and no corners can be added; in a copy of a 3D file the heights are gone. From code they can be
  counted, not made or read. Lengths and areas of single shapes that a report needs are [measurements](#whole-slide-images).
- **Contours** run along the edges of pixels, not smoothed, and are only on the slices that were drawn on.
- **Labeling.** A task's masks are given to the page as JSON, not as DICOM. Suggestions put in with `apply` aren't PNG, and on a slide are in tiles; masks of two levels of a slide are never one finding; nothing is
  painted on MPR planes. See [Masks in a task](#masks-in-a-task).
- **Drafts.** The last half second of a stroke may be missing from the draft when the browser is closed by force.

## Parametric maps

A DICOM Parametric Map of the study (`1.2.840.10008.5.1.4.1.1.30`: an ADC, Ktrans, T1, a fat fraction, the attention of a model) is drawn in colors over the images it was made from,
with a scale in its unit and the value under the pointer. Which images those are, and of which patient, is decided as for [segmentations](#segmentations): CT, MR and PET stacks, single
X-rays, frames of a loop, [whole slides](#parametric-maps-on-slides). `dcmnorm-wasm` reads it in the decode workers. An ADC series of plain MR images stays what it is: images, to be
fused or shown in colors.

- **Over a 4D scan**, with several images at one place, a map is on the image that its frame names and on the others there that the file names as what it was made from, but not on
  one that another map of the file is of. A frame that names no image is on all of them. In MPR and 3D it is the image that their volume has at each place that decides: the first, or that of the time point shown.
- **Its own pixels.** A pixel of the map is one block of one color, at every zoom: what is between two values isn't measured. "Smooth between pixels" draws what lies between them.
- **The scale** is a bar at the right of the pane with the two ends of the color range and the unit, or "no unit" when the file gives none. Dragging it across changes how wide the range is,
  dragging it up and down where it lies, the wheel on it the opacity; a click opens the map in the sidebar.
- **Under the pointer** is the map's own value with its name and unit, beside the image's. Outside the map, and where it has no value (padding, NaN, a number that the file gives no meaning), there is none.
  Where the values come from a table, or the file has several ways to read one quantity, the name says which one is shown.
- **The color range** is the one that the file names, else its window, else that of most of its values (the 2nd to the 98th percentile). It is one for the whole map, so colors can be compared from
  slice to slice. What is at the lower end or below it isn't drawn, unless "Color values below the range too" is on.
- **Colors**: the file's own palette, or the standard one that it names; else hot iron, or blue, white and red around 0 when the range has both signs. Others are in the tab.
- **In the Segments tab** the maps are above the segments: the eye, the colors, the two ends of the range, the opacity, "Go to". A file with several maps (quantities, times, b-values, two units) has a
  choice of which one is shown. One map is shown at first; more can be, one over the other.
- **Keys**: H hides the maps of the pane and shows them again, [ and ] change the opacity, as for a fused series.
- **A region** (rectangle, ellipse, freehand) has the mean, SD, lowest and highest value and the number of pixels of each map that is shown, in its unit, beside those of the image. They are of the map's
  own pixels whose centers are in the region.
- **In MPR** a map is at its place in the patient, in every plane, looked up in its own pixels. In a slab it is the value nearest to the middle of the slab, never a mean.
  Over a fused series of another frame of reference it follows the registration once somebody has confirmed that.
- **In 3D** the highest value along each ray is shown over the tissue, or of a map around 0 the one farthest from it. The lower half of the range fades out. The crop box and the clip plane cut maps too.
- **In [the list](#findings-documents) above the series** a click on a map's name shows it on its images. When they aren't in the study it is shown as the images that it has.
- A saved picture of a pane (Save Image, Save to study, `view.capture`) and a movie have the maps that are shown, with their scale.
- Up to 512 MB of values are held, as 32-bit numbers. Of a larger map the images in view and some around them are read; it isn't in MPR and 3D, and the tab says so.
- A `source` of the host's own shows maps when it has the capability `parametricMaps` (`studies.parametricMap` and `studies.parametricMapFrames`; see `viewer/src/viewer/study-source.js`); the package's own do.

### Parametric maps on slides

A map of a slide is tiled as a segmentation is, or one picture of the whole slide or a part of it. Only the tiles in view are read. Zoomed out, blocks of values are drawn as their mean; the pointer reads the
pixel itself once it is there. A single picture that names the slide's own matrix, as some public maps do, is laid where its pixel spacing says and not in the slide's first corner; the tab notes it.

### Maps from code

`ctx.session.parametricMaps` of an [extension](#extensions), and `session.parametricMaps` for the page (feature `parametric-maps`):

| Call | What it does |
| --- | --- |
| `list()` | The maps that were read or made: `{ id, title, on, visible, shown, extension, saved, source, maps, style }`. `maps` are those of the file, each with `name`, `quantity`, `unit` and how many `frames`; `shown` is which of them is drawn. An object of the study is read when it is first shown |
| `setVisible(id, visible)`, `goTo(id)` | Shows or hides one; shows the middle of it in the active pane, without the other maps |
| `setStyle(id, { map?, colormap?, range?, opacity?, below?, smooth? })` | How it is drawn. `colormap` is an ID such as `"hot-iron"`, `"blue-white-red"` or `"grayscale"`, or `"file"` for the file's own colors; `range` is `[lowest, highest]` in the map's unit |
| `valueAt(id, { on: { sop, frame }, at: [x, y] })` | `{ value, unit }`: the map's own value at a point of an image, in the image's pixels from the outer corner of the first one. `value` is `null` where there is none |
| `create({ on, name, unit, source, size, planes, quantity?, range?, title?, level?, anyAspect?, keep? })` | A new map, which is shown alone. Gives its id |
| `remove(id)` | Takes away one that the caller made |

```js
const id = await session.parametricMaps.create({
  on: { series },                                    // with `sop` for one image of it
  name: "Attention", unit: null,                     // or a UCUM code: "mm2/s", "ms", "%"
  source: { kind: "automatic", name: "Lung model", version: "2.1" },
  range: [0, 1],
  size: [64, 64],                                    // rows, columns of each plane's data
  planes: [{ on: { sop, frame: 0 }, data }],         // a Float32Array by rows; NaN: no value
});
```

- **The unit has to be said**, and `null` says that the values have none. A code of another scheme is `{ value, scheme, meaning }`, and so is `quantity`.
- **`size`** can be smaller than the image: the map lies over all of it, one value over many pixels. It needs the image's proportions, unless `anyAspect: true` says that others are meant.
- **On a slide** a plane needs no `on`. With `level: { totalRows, totalColumns }`, how large all of the map is, and `tile: { row, column }`, where a plane begins in it, a map comes in parts.
- **It is saved** with the reader's own work as a Parametric Map object of 32-bit values, with what made it, and is in the draft until then. `keep: false`: you keep it yourself, so it is in no draft
  and no save. A sink takes it with the capability `pm`; without it the tab says that this storage takes none.
- **Its ID** is the one that `create` gave as long as the page is open, also after a save. When the study is opened again, the saved map is an object of the study: its ID is the SOP Instance UID,
  `source` is `null`, and it is drawn as any map is at first.
- The maps that code made have at most 256 MB together (`DV_PM_LIMIT`). A call that is refused has changed nothing; the codes are `DV_PM_GRID`, `DV_PM_VALUES`, `DV_PM_LOCKED` and `DV_PM_LIMIT`.
- An extension removes only what it made, the page what no extension has, and the reader can delete those of the page or of an extension that has ended. Objects of the study are removed by nobody here.
- While the page holds the unsaved maps of another user (see Drafts under [Saving](#saving)), none is made or removed: `DV_PM_LOCKED`. One with `keep: false` still is. The same is true of segmentations, with `DV_SEG_LOCKED`.
- `parametric-maps-changed` tells the page of every change; `ctx.session.on("parametric-maps-changed", listener)` an extension.

### What parametric maps can't do

- The reader can't draw or correct a map, only choose how it is shown.
- The colors and the range that the reader sets aren't written into the file.
- A slide's map is on its slide only, not in the MPR of anything. A saved picture of a slide has no maps.
- Height maps and the dose of a radiotherapy plan aren't shown over images. The dose grid itself is shown as images, with its values in Gy (Dose Grid Scaling) where its Dose Units say so.

## Registering a prior

With Link on, a CT, MR or PET series of another study (or frame of reference) of the same patient is registered to the
current study, and the panes then scroll by anatomy. The line in the pane says what they are linked by.

This runs by itself only when both studies are provably of the same patient: Patient ID and birth date are there in both, and
equal, and neither only stands for "unknown" (UNKNOWN, NONE, N/A, ANONYMOUS, zeros or one repeated character; a birth date of
1900 or before). A source that says whose studies they are (`samePatient`) is believed instead. Otherwise nothing runs by
itself and the line says **patient not confirmed**. The reader can still start the rigid registration, or align by hand; the
line keeps saying it. De-identified studies often have no birth date: a protocol doesn't hang such a prior, and its pane says
why. In a viewer of one window the reader opens it in the list of studies and chooses a series, and it can be registered. Studies with two different Patient IDs are never registered. When the patient or the side is corrected
while a run is on, or after it, so that it wouldn't have been started, the run ends and the automatic registration goes. Where
the source says whose studies they are, a Patient ID, issuer or birth date corrected in either study after the run was asked
for takes it back too; it isn't run again by itself, and the line says **patient not confirmed** until the reader starts it. One
that the reader accepted, or saved to the study, stays. The preview of a rigid registration stays open and says what was
corrected; Enter no longer accepts it then, and where the two state different sides by now nothing does. When an image of either
series comes, goes or is replaced by other bytes after the automatic registration was found, it goes and runs again on the
series as they are. A rigid preview made before such a change goes too, and isn't accepted: the status line says so, and
the reader runs it again. A registration that the reader accepted, adjusted or saved, and a REG of the study, stay: they are
the reader's word, or the study's, for the two frames of reference. Once an image that it was shown on is replaced or removed
(over a host's storage), its line no longer says how good it was but **images changed since**: the reader checks it, or
registers them again. Images that come since change nothing.

- **Registered: auto**: dcmnorm found one rigid transform (shift and rotation), and runs that began 40 mm above and below
  it came back to it. Its tooltip names the two series it was found on and how many mm both of them cover.
- **outside the part that was checked**: the transform is for all the series of the two frames of reference, but this image
  has nothing of the part that those two have in common, or its series states the other side of the body. A small rotation adds
  up there: compare the images.
- **Not aligned · other side**: both series state a side of the body, and not the same one (Laterality, Image Laterality,
  Frame Laterality, a side with the anatomic region or the body part, or with a limb or breast in the series' or the study's
  description). They are never registered, not by the menu either.
- **Not aligned · the files don't say which side**: one of the two is an MR, a PET without attenuation correction or a CT
  that isn't in HU, and their headers neither state one side nor a part in the midline (below). Rigid registration in the line's
  menu runs all the same; its result is called poor, so check the side and take **Accept anyway**, or align by scrolling. The preview, **Accept
  anyway** and the accepted registration say that nothing says the side, also when the result is poor for another reason.
- **Not aligned**: it didn't, or it isn't sure. The panes are then linked at the positions they showed, which may be
  other anatomy. Click the line to align by scrolling.
- The **Registration** menu of a pane is about that pane and the current study's. On the current study's own pane it is about
  the other pane, when only one other frame of reference is on screen that can be registered; with more, use the menu of the
  one that is meant.
- **Rigid registration (6-DOF)** in the line's menu runs it again from the present transform and shows a preview: Enter
  accepts it, Esc rejects it. Enter doesn't accept a poor one.

A pane in 3D shows no plane and has no line; back in a plane or the stack it has its line again, and a registration that its
images held back while it was in 3D is run then.

Over a host's storage every image of the two series is read first; while some aren't there, both series are named whole in the
demand (`visible`), and the line says **Registering** meanwhile. When an image of either series comes, goes or is replaced while
a run is on, or a header is corrected so that what it says of the side is another, the run ends and starts again on the series
as they are then. A source that
can't register (one with its own decode workers and no registration worker) offers neither "Register automatically" nor
"Rigid registration"; Adjust registration and Re-sync are still there.

The viewer prefers "Not aligned" to an alignment that may be wrong. dcmnorm registers from a few starts of its own, but
these can begin in nearly the same place, when both scans have their middle at the scanner's zero, so that they agree says
little. The viewer therefore runs it again from 40, 80 and 120 mm above and below the result, and twice the other way round
(the current series to the prior). The result is used only when

- both runs from 40 mm away and the two the other way round come back to it (within 3 mm), and no run, dcmnorm's own starts
  included, finds another place that fits nearly as well,
- both series show at least 40 mm of the same anatomy along their slices, and a quarter of the current one's body is in the
  other,
- the two match well enough, and two scans of one modality correlate,
- the rotation is under 30 degrees,
- what the two have in common isn't of the other side, as far as the images tell (below).

How far apart the two scanners' tables were doesn't count.

dcmnorm's quick estimate of the shift is never used alone, and the reader's own alignment is one more start, which confirms
nothing. A series needs at least 5 slices and 25 mm.

One knee looks much like the other, and the scanner's coordinates don't say which one it was. Two things can:

- **The files**: the headers of both series state the same side, or name a part in the midline and nothing else (head, brain,
  neck, spine). A body part that is missing, unknown or not the same kind says nothing, and a side in a description never allows
  a registration: it can only refuse one. Any word or code for left or right (LT, RT) takes "midline" away.
- **The images**, but only of a CT in HU and of a PET whose attenuation is corrected for: there the
  brightness says what is in the place, and not where in the scanner the place is. An MR is brighter near the coil, in the left
  knee and in the right one alike, and that can look like a side. So an MR is never registered by itself without a word of the
  files. Every image of the series has to say it. A CT has to be a CT Image (also Enhanced), without a Rescale Type other than HU
  and without "cone beam" or "CBCT" in its Image Type, Acquisition Type, Scan Options, description, protocol or
  model name. A PET has ATTN in Corrected Image or Attenuation Corrected = YES, and not NO. A series whose images state two modalities isn't believed.

Where the images are asked, the viewer registers the prior's mirror image too, from five starts. The result is used only when the
mirror image fits clearly worse, at a best place that two of these runs found, both over all that each of them covers and in the
part that both cover. So what looks much the same on both sides stays "Not aligned" without a word of the files: most heads,
necks and spines, and knees, hips and shoulders whose halves are alike. Whatever the files say, a mirror image that fits clearly
better refuses the result. A side or a body part that is stated wrongly, an orientation that is wrong in the header (a patient
who lay the other way round than it says), and a cone-beam scan stored as a CT in HU that doesn't say what it is, which
can be darker towards one side, aren't recognised. Where both series show two legs, both legs have to fit.

Measured on 2,000 synthetic pairs (CT, MR and PET; knees and other limbs, trunks, heads, spines; partial overlaps, nothing in
common, both sides; not on patients):

| | CT and PET | an MR in the pair |
|---|---|---|
| two sides of the body, registered | 0 of 260 | 0 of 218 |
| nothing or under 40 mm in common, registered | 0 of 109 | 0 of 150 |
| dcmnorm's result was right, with 40 mm or more in common | 472 | 443 |
| of these registered, without a side in the files | 121 (26 %) | 0 |
| of these registered, with a side or the midline in both files | 184 (39 %) | 217 (49 %) |

Of the 405 that were registered, four were over 5 mm off and none over 15 mm (the worst 12 mm, round limbs in an MR). A further 80
pairs were of two different people: five were registered, three of them over 15 mm off, so the images don't tell people apart; the
check of the patient does. Half of the registrations took 1 to 4 seconds, the longest 10.

For local files this runs in a worker of its own, which reads both series from the files, so scrolling and decoding go
on. It works on both series at about 2 mm: 512 x 512 x 300 becomes 171 x 171 x 150, and a pair of those takes about
190 MB and 5 to 9 seconds. Longer series are taken coarser, up to 8 mm, and refused beyond that.
The run ends when one of the two series leaves the screen, Link is turned off, the reader does something else with the
pair or the study is closed, and the worker ends with the pair, or 30 seconds after its last run. A run that takes over 20
seconds isn't used; it can end about a second later than that. Nothing is stored or sent.

A source of a host answers `studies.register` itself when it has the `register` capability (`src/viewer/study-source.js`). The
viewer uses its answer to an automatic request from a `confidence` of 0.3 up, and doesn't check it again. So the host has to
confirm its estimate by a rigid registration, keep the confidence of a bare estimate under 0.3, and refuse by itself what isn't
settled between left and right (`REGISTRATION_SIDE_UNKNOWN`).
A page that gives the local source its own `createWorker` gives `createRegistrationWorker` too, or it has no registration.

## Save Movie

Save Movie writes an MP4 file (H.264), which is downloaded. The viewer's own renderer draws the frames, and dcmnorm-wasm's
`MovieWriter` encodes them in a worker of its own, which is started when a movie is saved.

- **A multi-frame image**: the dialog asks for the frame rate, starting at the file's own (as the `dcmnorm` command reads it,
  FrameTimeVector included), or at the pane's cine rate if the file has none. One difference: a FrameTimeVector stored as UN,
  which is how one over 64 KB is written, is not read here, so the rate is then the video stream's or the cine rate. A movie has 0.1 to 120 frames per second; the
  dialog says so if the file's own rate is outside that. The movie has every frame, in order, whole and at the image's own
  size, in the pane's colours, inverted if the pane is, with the [segments](#segmentations) and [parametric maps](#parametric-maps) that are shown; when one of those can't be read any more, no movie is saved and the dialog says why. A window that was set in the pane, or that a presentation state
  gives, is for all frames; otherwise each frame has its own, as with the `dcmnorm` command. The pane's zoom, pan, rotation and flips are not applied, and measurements and
  annotations are not drawn. Text that is part of the image, such as names and dates, is in the movie.
- **A 3D pane**: the dialog asks for the axis (vertical or horizontal on the screen), the seconds for one turn and the
  frame rate. The movie is one full turn from the current view, as large as the pane and with its preset, window, crop
  and zoom. Its last frame is one step before the first, so that it loops.
- The dialog says this, and shows the first frame as it will be saved. The movie is of the pane as it was when the dialog
  opened. An odd width or height gets one more column or row, because H.264 wants even ones.
- While the dialog is open the viewer's shortcuts do nothing. It shows the progress; Cancel, the cross and Escape stop it.
  The pane is then as it was, and a clip that was playing plays on.
- A video that is cut short or has a damaged frame is not saved: the dialog names the first damaged frame. For a video
  that can't be played, or has not been read yet, the button is hidden.

A host source with the `movie` capability makes a multi-frame image's movie itself, at the chosen rate (`studies.movie`),
unless the pane is inverted or shows segments or parametric maps over the image. Then, from a source without it, and in 3D, the browser encodes.

The encoder is behind `viewer/src/core/movie/movie-writer.js`, the only file that knows `MovieWriter`.

## What the viewer reads

Measurements and key-image objects the viewer saved: measurements are GSPS objects with private creator
`DCMNORM VIEWER` and ContentLabel `DV_MEASURE` (creator at `(0099,0020)`, records at `(0099,2010)`, marker at
`(0099,2011)`; the creator is found in whichever private block holds it). Objects with another creator or label are
ignored.

**Host StudySource:** a host's remote source plugs in through `DVStudySource.register("remote", factory)` and
`mount(element, { source: { kind: "remote", options } })`. The viewer keeps the capability-gated remote paths:
- lossy render first;
- `mprReformat`;
- `movie` (see [Save Movie](#save-movie)).

A source that knows which studies are one patient's has `samePatient(openStudyUid, studyUid)`, which answers at once with
`true` or `false`. It is the only question then: the studies' own Patient ID, birth date and name aren't compared. It is
asked for every study but the open one that is to be shown (a pane, an overlay, a protocol's prior, documents), and again
while it is on screen, so an answer that changes counts. Without it the viewer compares the headers ("More than one
screen", patient safety, rule 1). Panes of two studies with different Patient IDs are still not registered to each other:
they link by position only within one frame of reference.

**Headers as DICOM JSON:** an instance's header may come as standard DICOM JSON (PS3.18 F.2, no Pixel Data) instead of
being parsed from its file (`src/core/index/dicom-json.js`). `flatFromDicomJson(dcmnorm, dicom)` converts it with
dcmnorm-wasm's own `writeJson` / `readJson`, so it gives the flat metadata the file header pass gives (text is read as
UTF-8, as DICOM JSON is). An element given as `{vr}` alone on a binary VR or on LUT data, or with a `BulkDataURI`, was left
out, not empty, and so is a malformed one: it is listed in `omitted` (the URI is never fetched) and read from the file.
`mergeHeader(dcmnorm, host, file, omittedKeys)` takes the host's value for the attributes of groups 0010, 0012, 0032 and
0038 (but those that describe the image) and for a list of study, series, equipment, request and performed procedure
attributes of groups 0008, 0018, 0020 and 0040 (an absent one was removed: the file's value is dropped, unless it was left
out), and the file's for everything else (group 0028, transfer syntax, functional groups, geometry, Pixel Data).
`headerResult` (`src/core/index/header-result.js`) makes the index entry from such a header before its file is there. An item of
the decode worker's `header` op takes one too (`dicom`): its answer then has the two merged.

## Dates and the documents window

**The study's date in a pane.** Every pane says the date of the study it shows. That of the open study is plain; any other
study's stands out in amber and starts with a word: `PRIOR 2024-03-05` for an earlier one, `OTHER STUDY 2024-03-05` for one of the same day
or later. A study without a usable date has no line, or only `OTHER STUDY`.

**Dates.** Every date the viewer writes (the patient bar's birth date, the series list, a prior's label such as `PRIOR 2024-03-05`,
the documents window, the study picker) goes through `DVDateFormat` (`src/viewer/date-format.js`):

- `DVDateFormat.set("YYYYMMDD" | "YYYY-MM-DD" | "MM/DD/YYYY" | "DD/MM/YYYY")` sets the format and returns whether it was taken: an unknown one is
  named on the console and ignored. The default is `YYYY-MM-DD`, as before. `get()` returns it, `onChange(fn)` calls `fn` after a
  change: the viewer writes every date on the screen again. A host sets it with `config.dateFormat`, which lasts for the session.
- `DVDateFormat.format(da)` writes a whole, real calendar date (eight digits, a month 1 to 12 and a day that month has, leap years included) in the format. Anything else
  is shown **as stored**: a year only, `2026.12.01`, month 13, text. A missing date is empty.

<a id="documents-window"></a>**Documents.** The patient bar shows **Documents (N)** when the study of the active pane holds documents
(`src/viewer/documents-window.js`). The button opens a window of its own: an empty same-origin popup that the viewer fills and
drives, so it also exists in a viewer of local files. N is the number of documents, which the window lists in the series list's order,
titled by the document's own title, else its series description. A host's storage may give titles and an order of its own
([viewer-host-contract.md](viewer-host-contract.md) section 3.1). Documents are:

- Encapsulated PDFs.
- Secondary Capture images that something calls a document: the host (a title or an order), a Conversion Type of `SD` (scanned document), the Modality
  `DOC`, or a Document Title or series description with a phrase such as "dose report", "patient protocol", "consent form" or "referral" (in English,
  Spanish, Portuguese or French; "report" or "dose" alone doesn't count, nor does a name when the Image Type says that it is a rendering: `VRT`, `MIP`, `MPR`, `3D`).
- Structured reports that a scanner stored as Secondary Capture (Value Type `CONTAINER` and a Content Sequence). They are shown as text: the picture in such a
  file is only a drawing of a page. Everywhere else in the viewer they are reports too, not images. Other structured reports are only in
  [the list below the series](#findings-documents).

Every other Secondary Capture is a **captured image**, such as a picture of a 3D view that a workstation saved, whatever its Conversion Type and however many frames it has.
It has its thumbnail beside the images and isn't counted here. The window's **Show captured images (n)** lists them after the documents; it is off each time the
window opens. A single image with a position and an orientation (a slice of a color map, say) isn't among them. A study with captured images alone has no button.

- Its title and name carry the patient and the study: `Documents - SYNTHETIC ALPHA - CT CHEST, 2026-11-01`. At its top
  are the study's own patient and, where a source names the patient's studies, what of that isn't as in the open study
  and what the study doesn't say ("Not as in the open study: ...", "Not said in this study: ...").
- It follows the active pane's study. Another study in the active pane, another opened study, or a patient other than the opened
  study's closes it in the same turn, before the new study's first image is drawn. It shows nothing of another patient: the rule is
  that of the panes ("More than one screen", patient safety, rule 1).
- It closes with the viewer (`DVDocumentsWindow.destroy()` when the session closes, which also removes the button and every listener
  the viewer added, and the page's `pagehide`), and releases what it drew. A window the user closed is forgotten. A read that
  finishes after the window closed, the study changed or the session ended draws nothing and makes no blob URL.
- A Secondary Capture object with several frames (scanned pages) shows every frame, one under the other, each read when it comes
  near the visible part. A saved object that joins the study updates the count and an open window at once.
- The popup's styles are a constructed stylesheet of its own, not a `<style>` element, so a host page whose policy forbids inline styles
  still gets a styled window. The window's document is not inside the viewer's element: the viewer builds its elements with the
  popup's own document and finds none of them by id.
- A browser that blocks the popup gets the status line "The documents window was blocked by the browser. Allow pop-ups for this page
  and try again."; the viewer goes on.

## The window of an image that has none

A grey image without a window in its file (or with an invalid one: a `WindowWidth` of 0 or less), and without one set by the
reader or a presentation state, is shown in the range of its own values: the smallest black, the largest white, as `dcmnorm`
renders it. A blank image is black (white in MONOCHROME1). In a multi-frame image each frame has its own range, as `dcmnorm` renders it, so **the brightness can vary
from frame to frame**, also while it plays. A frame looks the same however it was loaded. For one steady window in a loop, set
one: it then applies to every frame. A window in the file applies as it is.

MPR and 3D have one window for the whole volume. It is the reader's or the file's, else the range of all slices. Planes that
the host's server draws have the window that was on screen when MPR was opened: until the volume is in the browser, or for
good where the browser can't hold it (no GPU volume). For an enhanced multi-frame that is the range of the frame that was
shown. Window/Level (drag, a preset or its key 1 to 9) changes it for all planes.

Such a range is not a window that anybody set: a saved measurement or view of the image doesn't hold it.

## Current limits

- **Saving.** See [Saving](#saving) for what can't be saved (MPR and colour measurements, images of unknown class or
  size). A host source without `addObjects` shows saved objects only after a reopen.
- **VOI LUT.** An image whose file has a VOI LUT Sequence and no window is shown in the range of its values: the viewer
  doesn't apply the LUT, `dcmnorm` does.
- **Windows below 1.** A window that the reader sets by dragging is the DICOM linear one, which has no widths below 1. An
  image of very small values (a rescale slope of 0.001) opens in its own range, but can't be adjusted finely by a drag.
- **Multi-window.** The viewer's own page has one window; more need a host
  (see [More than one screen](#more-than-one-screen)). Dialogs (metadata, saving, the histogram) and the status line are
  in the page's own window, also for a pane on another screen. `session.layout` doesn't set oblique planes, tiles or
  zoom and window; a pane with tiles that it sets to `"stack"` shows one image again.
- **Panes.** The largest layout is 4x4: 16 panes on a screen, which share one WebGL context. A hanging protocol holds at
  most 16 panes on a screen and 36 in all; one saved from more is cut there. Where the panes can't share a context (it
  failed to start) a protocol hangs at most 14, but a 4x4 that the reader or `session.layout.set` chooses has its 16, and
  a browser that keeps about 16 contexts may then lose the oldest of them.
- **Thumbnails.** When a series' thumbnail is replaced while the page is open (a reload adds a THUMBNAIL level, a
  key image's picture changes), the earlier picture's object URL is not revoked: an image on the page may still show
  it. Each is one small JPEG, held until the page closes.
- **Slides.**
  - Status messages (a tile that can't be shown, a slide that can't be opened) go to the main window's status line,
    also for a pane on a secondary screen, as every viewport's messages do.
  - A remote source shows slides only if it serves frames by index (the `wsi` capability, `studies.wsiLayout` and
    `studies.wsiTile`); without it the viewer says it can't show whole slide images.
  - Hanging protocols can't ask for tile mode or slide settings.
  - A multi-tile smallest level's series thumbnail is its first tile.
  - A slide whose smallest level is over 50 MB, on a host that brings only whole files, has no thumbnail until its pane has
    fetched it.
  - The legacy wasm `metadata().wsiLayout` is superseded by `describeWsiLayout`.
  - A vendor slide file opens through the file providers (a folder, files, a host's `provider`), not from a host's
    `storage` or remote source, which serve DICOM. Its ICC
    profile is not applied; a file of several focal planes shows the first; one inside a compressed archive entry is
    skipped as a picture (a stored zip entry opens). Its measurements and key images name the viewer's own UIDs, which
    are of no DICOM file: a key image object saved on one references those.
- **Video.**
  - No sound.
  - Playing goes forward only; to go back, scroll or step.
  - A video is not cached between sessions: it is indexed and decoded again on each open.
  - MPR and 3D are not offered on a video.
- **Another study without a `storage`.** "Open..." loads the page again, also under a host's `provider` or `source`;
  `session.openStudy` is for a `storage`.
- **Archives.** A compressed `.zip` or `.tgz` entry is held in memory, with no size cap yet. A multi-GB deflated
  archive can exhaust the tab. Stored (uncompressed) zips are read in place.
- **Files read whole.** Files with no File Meta, deflated files, files with no Pixel Data, and files whose frames can't
  be located (bit-packed, or fragments that can't be assigned to frames) are read whole, up to `wholeReadMaxBytes`
  (default 1 GiB). Past it they are listed unreadable. Every other file is read frame by frame, whatever its size.
- **Host readables.**
  - A `{kind: "bytes"}` readable is copied into every decode job, so it suits small files only.
  - `{kind: "opfs"}` and `{kind: "parts"}` need Chromium 121 or later (read-only sync access handles). The workers hold
    the handles only while a job runs. Instances are read one at a time, with up to four files kept open for the next ones.
    A header scan, a whole read and a video's indexing open all files of their instance at once; a frame opens only those
    it is in. So make parts large (megabytes): an instance cut into hundreds of files costs as many handles in each scan.
  - `{kind: "parts", size, parts: [{at, handle, offset, length}]}` is one file over parts of OPFS files: bytes
    `[at, at + length)` of it are at `offset` in the file behind `handle`. Several instances may share an OPFS file. The
    parts are in order, from 0 on, without holes; others are refused with `DV_STORAGE_FAILED`.
  - Parts may end before `size` while a file is still arriving. A request that needs more rejects with
    `code: "DV_DATA_PENDING"` and `needBytes`, how much of the file it needs from its start. A file whose header can't be
    read for that reason is listed in `unreadable` with the reason `pending`. The viewer does not look again by itself yet.
  - A stored file that can't be opened or read, or holds less than its part says, fails the requests of its instance with
    `code: "DV_STORAGE_FAILED"`. When the study opens, that instance is listed in `unreadable` with the reason `storage`,
    and the others open.
