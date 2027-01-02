# Viewer host contract: storage, loading and windows

Status: **contract 1.5, as built.** `dcmnorm-viewer` implements it from its first published version; how to use it is in
[viewer.md](viewer.md). Contract 1.0 was never published: 1.1 is the first published version. 1.2 adds byte ranges on demand
(§3.5), which a host may offer or not: a 1.1 host works with a 1.2 viewer unchanged. 1.3 adds protocols for a pair of studies,
saved states and protocol files (§9.2); a 1.2 host works with a 1.3 viewer, but see there what a store has to keep. 1.4 adds segmentations and
parametric maps (§9.3, §10); a 1.3 host works with a 1.4 viewer unchanged. 1.5 adds single frames
of a slide (§3.5); a 1.4 host works with a 1.5 viewer unchanged.

This is what dcmnorm's viewer offers, and what it relies on, when a web application (**the host**) embeds it as its main
viewer and supplies studies from its own storage, not from files the user opens.

Type shapes below are normative in meaning, not in spelling. MUST / SHOULD / MAY are used in the usual sense.

## 1. Who owns what

> **The viewer owns what bytes mean. The host owns which bytes are here, when, and for how long.**

| The viewer (dcmnorm) | The host |
| --- | --- |
| Parse headers, index frames, decode, build volumes | Decide what to fetch and in what order |
| The format of every prepared asset, and its version | Download, resume, check integrity |
| Turn a study, its priors and the hanging protocols into an ordered list of what is needed | Store bytes; budgets, eviction, clearing |
| Draw, measure, hang, all viewer UI | Access control, audit, sessions |
| Say what it is waiting for | Act on it, and say what has arrived |
| Drive panes in every window it is given | Open and place windows; know the screens |

**A host never changes viewer code.** It configures, plugs in and listens. If it needs something it can't do that way, that's a
change to this contract, made in dcmnorm for every host; not a patch, not a monkey-patched global, not a CSS override of internals.

The viewer opens no network connection of any kind: no request, no WebSocket. It never asks for study data over the network and never deletes stored data. The host never interprets a prepared
asset and never decodes pixels.

### What it builds on

The viewer opens files and archives from disk through `StudyFileProvider`, `WorkerReadable`, `DVStudySource`, `StudySink`,
plugins, and `addObjects` for a study that grows. This contract extends those seams:

| | With local files | With `storage` |
| --- | --- | --- |
| Study contents | `provider.list()` is read to the end before `ready` | The study opens on its metadata and fills in (§3, §4) |
| Headers | Parsed from every file on every open | Supplied by the host, or read from a prepared asset (§3.3, §5) |
| Decoded pixels | In the page's memory only | Also prepared ahead, outside the viewer page, and read from storage (§5) |
| Missing data | Not a state: a file is listed or it isn't | Pending, partial, failed, per instance (§3) |
| Priors | Studies in the same provider | Found by the host across its whole store (§3.1) |
| Deciding what is needed | Inside the running viewer | Also callable without a viewer (§6) |

`mount` builds the viewer's own markup (§2); its session has windows on other screens (§7), loading events (§8) and config,
stores and extensions (§9); the package is on npm (§11). A page that only opens local files implements none of the storage
side.

## 2. Starting

The viewer is an npm package of ready-built ES modules. The host has an empty page with one element:

```js
import { mount } from "./vendor/dcmnorm-viewer/index.js";

const session = await mount(document.querySelector("#viewer"), {
  storage,                   // StudyStorage (§3)
  studyUid,
  station,                   // HostStation (§7), optional
  config,                    // ViewerConfig (§9.1), optional
  stores,                    // protocols, states, registrations, preferences, identity (§9.2), optional
  extensions,                // host panels, commands, overlays (§9.3), optional
  sink,                      // StudySink (§10), optional: none means nothing can be saved
  branding,                  // { name, logoUrl, homeUrl, helpUrl, notice, subtitle, links, start }, each optional
  disc,                      // of a page on a patient disc: { label, script }, each optional
  persistence,               // "browser" (default) or "none": nothing of a study in the browser's own storage, optional
  chrome,                    // "full" (default) or "compact": no top bar, optional
});
session.contract             // "1.5"
session.statusSlot()         // the host's element in the status bar's row
session.features             // FEATURES of the package: see Versions
```

- `mount` builds all its own markup, loads its own styles, and puts both only under that element. A host copies no page of
  the viewer's.
- With a host the viewer MUST NOT say that the studies are on the person's computer or that nothing is uploaded: only the
  host knows. `branding.subtitle` is the host's own line in the top bar (none by default). The viewer's version and the
  project's links are there only for `branding.links: true`, and `helpUrl: null` leaves out Help; the version and the licences stay in Info > Diagnostics.
- It takes the size of the element, which needs a height, and draws nothing outside it: a page can have a bar of its own
  above. Being one small widget among others isn't a goal.
- `provider` (local files) is accepted instead of `storage`. Both go through `mount`.
- `session.close()` leaves the element empty and the page usable: a second `mount` on it works.
- `storage.contract` and `session.contract` are `major.minor`. A different major MUST fail with `DV_CONTRACT_MISMATCH` before
  anything is drawn. A minor only adds optional things. What each minor changed is under [Versions](#versions).
- With `storage` the source's capabilities are: `textureFirst` (the stored image is drawn first and only, never a lossy stand-in),
  `metadata`, `imageTexture`, `imageStackTexture`, `mprVolumeTexture`, `mprVolumeSlices`, `pdf`, `histogram`, `addObjects`, `wsi`, `segmentations`,
  `parametricMaps`, `palettes` and `register` (§12). Never `server`, and not `movie` or `mprReformat`: the viewer does those itself. `register` reads all of both series'
  images first (while some aren't there, both series are in the demand, §4, as `visible`), and runs again on the series as they are when an image of them comes, goes or is
  replaced while it runs, or a header is corrected so that what it says of the side is another.
- `session.opened` resolves when the first snapshot has been laid out, not when pixels have arrived.
- **`persistence: "none"`** is for a host that keeps nothing of a study on the computer once the session is over. The viewer then
  writes nothing that is of a study or its patient to the page's own storage (localStorage, IndexedDB, OPFS, Cache Storage):
  - No frame-index cache, unless the host gives a `frameIndexCache` of its own (`false` or `null`: none).
  - No draft of its own. The drafts go to the host's sink (§10.2) when it has `saveDraft`. The default sink of local files keeps
    them in the page's memory and says so (`draftsOutlivePage: false`), so they count as nothing kept: while the reader has
    unsaved work `session.unsaved()` is `true` and `drafted()` `false`, and closing, Open... and another study ask the reader
    first, as with a sink that keeps no drafts.
  - A hanging protocol the reader saves (it has words of the study's descriptions), and a saved state (1.3), is kept in the page's memory, beside those
    stored before, which are still read. A host's own stores are the host's.
  - What the viewer keeps of the reader, not of a study, still persists: the name (`dv-identity-name`) and the side panel's tab,
    or the host's `stores` for them.
  - It is about the browser's storage only. What the reader saves on purpose still goes where it goes: the default sink
    downloads the objects or writes them to the folder the reader opened, and Save Image, Save Movie and Save as DICOM download.
    A host that wants no files on the computer either passes `sink: null` (or a sink of its own) and `config.allow` with
    `save`, `exportImage` and the other saving features off.

  The host's own sink, stores and storage are the host's. Any other value than `"browser"` and `"none"` rejects `mount` (and
  `DcmnormViewer.start`) with a `TypeError`.
- **`chrome: "compact"`** is for a host that shows the viewer as its whole page, with bars of its own. There is no top bar:
  the notice (when there is one: `config.notice` `""` is none), Save with its count and menu, Help (an icon; `helpUrl: null`
  leaves it out) and Open... (where there is one) are at the end of the toolbar's row, in that order, with the same ids. The
  brand's name is not shown; the logo is, small at the row's start, only when `branding.logoUrl` is given. Save is the row's
  one save control: the toolbar's Save as DICOM is its menu's "Save this image to the study". What doesn't fit on the row goes
  into More tools first, as it does with the top bar; a row that is too narrow for the patient's details and the core tools
  gives the details a row of their own. The start screen (no study open, or one that couldn't be opened) begins under the
  row, so Help and Open... stay usable there. `"full"` (the default) is the viewer as before. Any other value rejects `mount` with
  a `TypeError`.
- **`session.statusSlot()`** gives the host an element at the right end of the status bar's row, for its own controls (the
  next study, what is left to read ...) instead of a bar of its own below the viewer. The status bar is always one thin row
  (30 px), with either chrome, so the panes never change size as a status comes and goes. The slot is the same element for
  the whole session, also after `openStudy`, and its content is the host's: the viewer neither styles nor reads it, and
  never empties it. **What in it is of the study that is left (its patient, accession, a "next" that names it) is the
  host's to take away in `study-opening`**, as everything else it shows beside the viewer (§7, the next study); it is
  shown in every window. On other screens it is in a live copy of the row (§7). After `close()` it throws.
- The viewer fetches no study data of its own over a storage or a host source: the host reads the bytes (§3.4) and answers the
  source's requests, so headers and credentials of a session are the host's, in its own fetches.

### Versions

- 1.5: single frames of a slide (§3.5). A handle may say `onDemand: { bytes: true, frames: true }` and have `frames()`: the viewer then asks for a
  tile by its number where the file has no offset table to find it with. A host without it is asked as before. Feature `frame-reads`.
- 1.4: segmentations are drawn and saved (feature `segmentations`). A sink (§10.1) may take objects of the kinds `seg`, `rtstruct`, `surface` and `ann`, and keep the bytes
  that drafts name with `saveDraftData` and `loadDraftData` (§10.2). A sink without any of it works as before: segments can be drawn, and
  the reader is told that they aren't saved there. Parametric maps are shown over their images, and code can make them (feature `parametric-maps`);
  a sink may take the kind `pm`.
- 1.3: hanging protocols (§9.2) may have `studies` in the place of `match`, for one study or up to four of a patient, and
  their panes `study: "third"` and `"fourth"`, `blank`, `sameSeriesAs`, `imageTypes`, `words`, `look` and `linked`, with more in
  `fuse`, also a `study`. The layouts 2x3, 3x2 and 3x4 came, for protocols and `session.layout` (which gives them where it gave
  a larger one). `planOpen`'s `priors` may be several studies. The viewer writes them, so a host's store MUST keep
  members that it doesn't know, and a server that runs the headless module needs the one of this version: an older `validate` calls
  such a protocol wrong. `match` is still written beside `studies`, for an older viewer. Protocols from before work as they did.
  `selectProtocol` has a third argument, the patient's other studies. `stores.states` came, and
  `session.hanging.exportDicom` and `importDicom`, and `studies` for `saveCurrentAs`; without `match` it now writes `studies`, whose
  modalities a study has to have all. `stores.protocols.onChange`, the event
  `protocols-changed`, `session.hanging.list()` and `refresh()` are for protocols that several applications share. Features
  `paired-protocols`, `saved-states`, `protocol-files`, `protocol-changes`.
- 1.2: byte ranges on demand (§3.5). A handle may say `onDemand: { bytes: true }`; the viewer then reads a whole slide image's
  header, finds its frames and asks for the byte ranges of the tiles it draws (a `ranges` item in `demand`, §4), and its parts may
  have holes (§3.4). An instance may say how many bytes the host holds, holes and all (`received`, §3.1). A host without
  `onDemand` is asked as before, and a viewer from before 1.2 never reads its `onDemand` or `received`. Feature `ranged-reads`.
- 1.1: a reader's "Try again" names an object that the host failed for good once more in `demand` (§4), and the host
  answers it with a change of that instance; with no answer in 30 s it is failed again. A storage that says "1.0" isn't
  asked. `session.openStudy` (§7) came. With it `session.close()`, as `openStudy`, asks the reader for work that would be lost
  (§10.1), where before it asked only for an extension's objection; work that a draft keeps is written without a question. A
  host that closes for reasons of its own passes `{ ask: false }`. An extension's (§9.3) `view.state().view` and
  `view.open({ view }, { onMissing })`, what `annotations.list()` says beside `value`, and `on` came, with `"study-opened"`.
  For work of the last moment (§10.2) `saveDraft` is given a third argument, `loadDraft` may give an array, and a sink may have
  `lastDraftMaxBytes`; a sink without any of it works as before. `session.unsaved()` and `session.drafted()` came. For a host
  that writes about what the reader sees: `session.on` (§8) tells of `annotations-changed`, `key-images-changed` and
  `view-changed`, with what they are now; a kept view (§9.3) has the fusion; an annotation has `points` on its image, and its
  numbers also as they are drawn (`shown`), the presentation state it is saved in and, in a plane, the view it was drawn in.
  `view.state(pane)` is of any pane, and the form of a kept view is part of the contract. The load events have `series` and `bytes`. For a page of the host's own that opens
  files of the reader's or is on a disc: `branding.start`, `branding.helpUrl: null`, `disc`, and other names for the files of
  the build for such a page ([docs/viewer.md](viewer.md#the-package)). `session.save()` (§10.1) is for a host with a step of its
  own that finishes the study. An instance's `title` and `order` (§3.1) are for the documents window. The 4x4 layout came, and
  `persistence: "none"` (§2).

  Packages that all say "1.1" may have more or less of this. **`FEATURES`**, a list of names that `index.js` exports, the global
  `DcmnormViewer` has and `session.features` is, says which parts there are. `prepare.js` and `hanging.js` export the same
  list, for a worker that has no document to load `index.js` in (`mpr-volumes`, say, before it plans a volume). A name is never taken away or given another
  meaning within a major version; a package from before the list has no `FEATURES`, so import the module as a whole
  (`import * as viewer`) and ask `viewer.FEATURES?.includes("draft-base")`.

  | Name | |
  | --- | --- |
  | `draft-base` | `saveDraft`'s third argument with the draft a write is based on, arrays from `loadDraft`, `lastDraftMaxBytes`, `session.unsaved()` and `session.drafted()` (§10.2) |
  | `kept-fusion` | a kept view (`view.state()`, `view.open`) has the fusion (§9.3) |
  | `shown-values` | `shown` and `points` of an annotation (§9.3) |
  | `pane-state` | `view.state(pane)`; a kept view of version 1 may be read (§9.3) |
  | `annotation-links` | `presentationState` and `view` of an annotation (§9.3) |
  | `work-events` | `annotations-changed`, `key-images-changed`, `view-changed` (§8) |
  | `start-screen` | `branding.start`, and `branding.helpUrl: null` |
  | `disc` | `disc`, and the `data-styles`, `data-wasm` and `data-pdf` of the script for a page opened from disk |
  | `save` | `session.save()` (§10.1) |
  | `document-titles` | `title` and `order` of an instance (§3.1) |
  | `layout-4x4` | the 4x4 layout: of `session.layout` (§8, a viewer without it gives 3x3 for 4 rows and 4 columns) and of a protocol's `layout` and `screens` (§9.2) |
  | `persistence` | `mount`'s `persistence: "none"` (§2); a viewer without it ignores the option and keeps drafts and frame indexes in the browser |
  | `compact-chrome` | `mount`'s `chrome: "compact"` (§2); a viewer without it ignores the option and shows its top bar |
  | `status-slot` | `session.statusSlot()` (§2) |
  | `linked-windows` | `mount`'s `windows: { linked: true }`, `session.windows.focusAll()` and the `windows-closed` event (§7) |
  | `quiet-open` | a study that the host opens comes on the screen in one step: no start screen, black panes, their first images together (§8) |
  | `touch-input` | the panes take fingers: a finger is the active tool, two zoom and pan, a long press opens the pane's menu ([docs/viewer.md](viewer.md#touch)); a viewer without it leaves touch to the browser |
  | `phone-layout` | a viewer on a phone (a screen of fingers, its element at most 700 px wide, or 480 px high and 1000 px wide) is laid out for it: one row of tools, the series as a drawer, menus and dialogs as sheets, one pane at first ([docs/viewer.md](viewer.md#on-a-phone)); the host gives the page `viewport-fit=cover` and the viewer the whole screen |
  | `tablet-layout` | a viewer on a tablet (a screen of fingers, larger than a phone's) keeps the desktop's layout with a finger's targets (40 to 44 px), menus and dialogs on the screen, and a series toggle first on the tools' row: upright the list opens over the images ([docs/viewer.md](viewer.md#on-a-tablet)); the host gives the page `viewport-fit=cover` |
  | `playback` | `session.on("playback")` (§8): a pane's cine started or stopped; a prepared colour JPEG cine's frames (§5.1) |
  | `languages` | `config.language` and `config.messages` (§9.1): the viewer's words in another language, Spanish (Latin America) in the package, and `dateFormat: "DD/MM/YYYY"`; a viewer without it names both keys on the console as unknown and is in English |
  | `ranged-reads` | byte ranges on demand (§3.5): a handle's `onDemand`, `ranges` in a demand item, parts with holes, `received`; a viewer without it reads a slide's objects whole |
  | `own-annotations` | an extension's `annotations.add`, `update` and `remove`, `tools.use` and `tools.current`, and `tool-changed` (§8, §9.3) |
  | `image-renders` | an extension's `images.list()` and `images.render()` (§9.3) |
  | `labeling` | `labeling.js` ([docs/viewer.md](viewer.md#labeling)) |
  | `label-reviews` | `reviewing` and `compareResults` of `labeling.js` ([docs/viewer.md](viewer.md#several-labelers)), and `readOnly` of an extension's own annotations (§9.3) |
  | `slide-regions` | a part of a slide: `region` in `images.render()` and in `view.state()` (§9.3), in the images of `runModel`, and `suggest("view" \| { region })` of `labeling()` |
  | `model-runs` | `model.js` ([docs/viewer.md](viewer.md#asking-a-model)) |
  | `paired-protocols` | a protocol's `studies`, for up to four studies of a patient, what 1.3 added to its panes, and the layouts 2x3, 3x2 and 3x4 (§9.2); a viewer without it reads `match` and leaves out what it doesn't know, and its `validate` calls the protocol wrong |
  | `saved-states` | `stores.states` (§9.2): the screens of one patient, to come back to; a viewer without it names the store on the console as unknown |
  | `protocol-files` | `session.hanging.exportDicom` and `importDicom`: a protocol as a DICOM Hanging Protocol object |
  | `protocol-changes` | `stores.protocols.onChange`, `session.on("protocols-changed")`, `session.hanging.list()` and `refresh()` (§8, §9.2); a viewer without it reads the host's protocols as a study is opened and as its dialog is, and tells nothing |
  | `segmentations` | segmentations over the images: `ctx.session.segmentations` and `session.segmentations`, with what draws and changes them, the events `segmentations-changed` and `active-segment-changed` (§8), `config.segmentation`, the tool IDs `segment...`, `allow.segment`, the panel ID `"segments"` ([docs/viewer.md](viewer.md#segmentations)); a viewer without it names the IDs and keys on the console as unknown |
  | `parametric-maps` | parametric maps over the images: `ctx.session.parametricMaps` and `session.parametricMaps`, and the event `parametric-maps-changed` (§8) ([docs/viewer.md](viewer.md#parametric-maps)) |
  | `page-view` | `session.view`: `state`, `open` and `capture` for the page around the viewer, as an extension's `ctx.session.view` (§9.3) |
  | `slide-levels` | `level` in `view.state()`: which level of a slide is drawn, with its instance (§9.3) |
  | `colour-marks` | marks on colour images are saved: `kind: "gsps"`, SOP class `1.2.840.10008.5.1.4.1.1.11.2` (Color Softcopy Presentation State) |
  | `all-frame-marks` | `allFrames: true`, without `frame`, in `annotations.list()`: a mark on every frame of its image |
  | `frame-reads` | single frames of a slide by their number (§3.5): `onDemand.frames` and `frames()` of a handle; a viewer without it never calls it |
  | `start-sources` | `mount`'s `startScreen.sources` ([docs/viewer.md](viewer.md#the-start-screens-sources)), `sources.js`, and `rest: false` of a handle's `onDemand` (§3.5) |
  | `settings-file` | `session.settings.export()` and `import(file)`: the reader's settings and own protocols as one JSON object ([docs/viewer.md](viewer.md#settings-that-travel)), the tool ID `settings`; `segmentLook` and `brush` in `stores.preferences` and its `onChange` (§9.2). After 0.61.0 the object also has `settings.screen.sidebarHidden`, `true` or `false`; its `version` is still 1, and one without it is imported as before |
  | `overlay-rules` | the text on the images by rules: `config.overlay` as `{ version, rules }`, `allow.editOverlays` and `editOrgOverlays` (§9.1), `stores.overlays` (§9.2), `studyRoles` of `mount` and `openStudy`, `session.overlayRules`, `session.setStudyRoles`, the event `overlay-rules-changed` (§8), `dcmnorm-viewer/overlay-rules` ([docs/viewer.md](viewer.md#text-on-the-images)); a viewer without it takes only the list form of `config.overlay` and names the rest on the console as unknown |
  | `series-sets` | a series of several b-values, echoes and the like is listed as its sets, and `set` in `view.state()`, in `view-changed` and in a series badge's reference says which (§9.3, [docs/viewer.md](viewer.md#sets-of-one-series)); a viewer without it lists the series once |
  | `measurement-reports` | measurements for reports: `annotations.toDicom()` and `trackingUid` of an annotation (§9.3), and a measurement report (SR, TID 1500) that is saved with them, unless the host has `reporting`; `config.measurementReport` decides otherwise (§9.1) |
  | `colour-states` | a pane's colour map and a fusion are saved, and shown again: `kind: "gsps"`, SOP classes `1.2.840.10008.5.1.4.1.1.11.3` (Pseudo-Color Softcopy Presentation State) and `1.2.840.10008.5.1.4.1.1.11.4` (Blending Softcopy Presentation State) ([docs/viewer.md](viewer.md#colour-states)) |
  | `cad-marks` | what Mammography CAD SRs of the study marked is shown over the images ([docs/viewer.md](viewer.md#cad-marks)); `config.cadMarks` has it on from the start (§9.1), `tools.hide: ["cad"]` leaves its line without a menu, and takes it from the icons |
  | `overlay-planes` | the overlay planes of an image (groups 6000 to 601E) are drawn over it, each with a switch ([docs/viewer.md](viewer.md#overlay-planes)); `config.overlayPlanes: false` has them off from the start (§9.1), `tools.hide: ["overlay"]` leaves their icon and menu out |
  | `study-objects` | icons at the images that a presentation state, segmentation, parametric map, CAD report or key image note is of, with a menu that turns it on ([docs/viewer.md](viewer.md#on-this-image)); `ctx.session.objects` and `session.objects`, and the event `objects-changed` (§8, §9.3); `segmentations` in a kept view; segmentations are off until the reader or the host turns them on, or `config.segmentation.shown` is `true` (§9.1). A viewer without it has them on from the start |
  | `findings-documents` | what a study has that is no image is in a list with its series ([docs/viewer.md](viewer.md#findings-documents)), with the measurements and key images; there is no Findings tab, and `findings` in `panels` is that list; series badges are on its rows; `screen.sidebarWidth`, and in later versions `screen.sidebarHidden`, in `stores.preferences` |
  | `mpr-volumes` | the preparer's `plan(..., { volumes })` and `planOpen`'s `volumes` (§5.1, §6): the volume of a series that will be opened in MPR or 3D is prepared also where it is its frames in order, and the viewer opens MPR on it. A viewer without it builds such a volume from the frames; a preparer without it ignores the option |
  | `filled-panes` | the protocol whose panes a study fills best hangs, and panes that stay empty go ([docs/viewer.md](viewer.md#no-blank-panes)): `emptyPanes` of a protocol and `accepts` of `stores.protocols` (§9.2), `searching` and `incomplete` of `planOpen` (§6). Without it the closest rules alone decide, and every pane of the layout is there |
  | `relevant-priors` | only relevant priors hang by themselves ([docs/viewer.md](viewer.md#prior-studies)): `priors` of a protocol, for a store whose `accepts` has it (§9.2), `priorRelevance` and the third argument of `selectPrior`, and `anatomy` and `sides` of a `StudySummary`; `planOpen` passes over a candidate whose headers show another body part (§6). Without it any limb is a prior of any other, and a study whose body part isn't known hangs without a warning |
  | `updates` | the viewer says when the site has a newer version of it ([docs/viewer.md](viewer.md#newer-versions)): `mount`'s `updates: { latest, reload }`, `config.updates`, `session.updates`, the event `update-available`, the `closed` reason `"reload"`, `updates` in `stores.preferences`, and the export `VERSION` |
  | `pane-control` | what the reader does with the toolbar and the keys, for the page: `session.playback`, `session.commands` and `pane` of `session.view.open` ([docs/viewer.md](viewer.md#control-from-the-page)) |
  | `reading-protocols` | the steps of reading one kind of exam ([docs/viewer.md](viewer.md#reading-protocols)): `session.reading`, the event `reading-changed`, `stores.readings` (§9.2), `allow.reading`, the commands `reading-next-step` and `reading-previous-step`, `readings` of a settings file, and `dcmnorm-viewer/reading`. Also, a pane's `words` are looked for in the View Position |
  | `use-recording` | which controls and keys the reader uses ([docs/viewer.md](viewer.md#how-a-reader-uses-the-viewer)): `session.useRecording`, the event `use-recording-changed`, and `allow.recordUse`, which is off unless the host sets it |
  | `reading-autoplay` | a reading protocol whose steps go on by themselves: `session.reading.start(id, { autoplay, marks })`, `session.reading.autoplay(on)`, and `reads` of `idc()` |
  | `series-counts` | `expected.series` of a snapshot (§3.1): what a study that is still being listed is laid out by |
- 1.0: never published. Everything not listed under a later minor was already in it.

## 3. Storage

```ts
interface StudyStorage {
  contract: string;
  open(studyUid: string, opts?: { signal?: AbortSignal }): Promise<StudyHandle>;
  related(studyUid: string, opts?): Promise<StudySummary[]>;   // same patient only; the host decides who that is
}

interface StudyHandle {
  studyUid: string;
  snapshot(): Promise<StudySnapshot>;
  changes(since: number): Promise<StudyChanges>;
  subscribe(listener: (e: StudyEvent) => void): () => void;
  headers(sops: string[]): AsyncIterable<{ sop: string; dicom: DicomJson }>;
  readable(sop: string): Promise<WorkerReadable>;
  prepared: PreparedStore;                                    // §5
  demand(items: DemandItem[]): void;                          // §4
  onDemand?: { bytes?: boolean; rest?: boolean; frames?: boolean };             // §3.5 (1.2): any byte range of an instance, when asked
  close(): void;
}
```

`open` holds the study: until `close()` (or until the page is gone, however it went) the host MUST NOT remove anything of it
that it has announced as present. `revoked` (§3.2) is the one exception.

### 3.1 Snapshot

```ts
interface StudySnapshot {
  revision: number;                 // only ever goes up for a study while the handle is open
  listing: "partial" | "complete";  // complete: every instance the study has is in `instances`
  expected?: { instances?: number; bytes?: number;            // for progress only
               series?: Record<string, number> };             // how many instances each series will have (feature series-counts)
  summary: StudySummary;            // patient + study level, enough for a header and a prior picker
  instances: InstanceState[];
}

interface StudySummary {
  studyInstanceUID: string;
  studyDate?: string; studyTime?: string;                     // DICOM DA and TM
  studyDescription?: string;
  accessionNumber?: string;
  modalities: string[];             // Modality, one of each
  bodyParts?: string[];             // BodyPartExamined, one of each
  patientName?: string; patientId?: string;
  patientBirthDate?: string;        // DICOM DA
  patientSex?: string;
}

interface InstanceState {
  sop: string; series: string; sopClass: string;
  transferSyntax?: string; frames?: number; size?: number;    // size: of the whole Part 10 file
  header: "none" | "ready";
  bytes:  "none" | "partial" | "complete" | "failed" | "removed";
  available?: number;               // partial: bytes [0, available) can be read
  received?: number;                // partial (1.2, §3.5): bytes held, holes and all; changes as ranges come
  content?: string;                 // fingerprint of the file; changes if its bytes do
  headerContent?: string;           // fingerprint of the header as given; changes when an attribute is corrected
  error?: { code: string; message: string; retrying: boolean };
  title?: string; order?: number;   // of a document: how the documents window calls it, and its place there
}
```

- `title` and `order` are the host's own words on an Encapsulated PDF or a Secondary Capture image, for the documents window only. A Secondary Capture that has
  either is a document there, whatever its file says; without them most are captured images, which the window doesn't count ([viewer.md](viewer.md#documents-window)). Both
  are optional and may change like the rest of the state. A title comes before the object's own. Documents with an `order` come first,
  lowest first; the others after them in the study's order.
- The viewer MUST lay out series, thumbnail placeholders and panes from a snapshot whose headers are ready and whose bytes are
  all `none`.
- `listing: "partial"` is normal. The viewer MUST show the study as incomplete until it is `complete` **and** no instance is
  `none`, `partial` or `failed`. A reader must never take part of a study for all of it.
- `expected.series` (optional: a series UID -> how many instances the series has in the end) counts only while the `listing` is
  `partial`. A protocol that hangs the largest series first then hangs the same ones whatever order the instances are listed in,
  and a pane shows its series from the first image on: until the series is listed, or an image numbered 1 is, it stays black, for 5 seconds at most. Without it, the series that has the most
  instances so far counts as the largest. A series that isn't named there counts by what is listed of it.
- `failed` MUST be visible on the series and the pane. It is never silently skipped.
- `related` is asynchronous and covers studies with nothing stored yet. Opening a prior is `open` on another `studyUid`.

### 3.2 Changes: the stored state is the truth, an event is a hint

```ts
type StudyEvent =
  | { type: "changed"; revision: number }
  | { type: "revoked"; reason: "signed-out" | "access" | "storage-cleared" };

interface StudyChanges {
  revision: number;
  full?: StudySnapshot;             // given instead of a list if the host can't go back that far
  instances?: InstanceState[];      // current state of each one that changed
  listing?: "partial" | "complete"; summary?: StudySummary;
}
```

- `changed` carries no data. The viewer calls `changes(since)` with the last revision it applied. Events MAY be merged, repeated,
  late or lost; none of that may lead to a wrong state, only to a delay. The viewer SHOULD also call `changes` when its page
  becomes visible and after 5 s of waiting on something with no event.
- Applying changes MUST keep what the reader is doing: pane contents, scroll position, window, zoom, measurements. It's the
  existing `reloadStudyMetadata` path, with its series remap.
- An instance whose `content` changed has new bytes: drop what was decoded from the old ones. One whose `headerContent` changed has
  corrected attributes: read its header again, and update the patient details in every window.
- The viewer keeps `content` inside the objects that it saves (with a measurement, as what it was made from), and those leave the
  host: it must name no path, person or place.
- Bytes that were once called `complete` under a `content` never differ. A host that finds complete bytes wrong gives the right
  ones another `content`, or drops every prepared asset that names the instance (5.3).
- What was decoded from a `partial` instance is decoded again, or dropped, once the instance is `complete`: a damaged part may have
  been withdrawn and replaced in between, with the two events merged into one.
- A `removed` instance stays in the list, in that state, while the handle is open.
- On `revoked` the viewer MUST clear every window at once (pixels, patient details, textures), end its workers so that every file
  handle is released within 2 s, and emit `closed`. The host may delete everything from then on.
- After `revoked` every open handle of that study has been told. With the reason `access` or `signed-out`, `open` then refuses
  the study until the person may see it again: with `DV_ACCESS_DENIED`, or with `DV_STUDY_NOT_FOUND` where the host has deleted
  it. A host that gives access back does so by allowing `open` again, not through the old handle.
- `changes` MAY throw three codes. `DV_ACCESS_DENIED` and `DV_STUDY_NOT_FOUND` are the host's last word: the viewer ends the
  session at once, as on `revoked` with the reason `access`, whichever study of the session they are about (the open one or a
  prior). Everything that may pass MUST be `DV_STORAGE_FAILED`; the viewer keeps what it shows and asks again.
- A picture of the study's images does not leave the viewer while it knows of a change that it hasn't applied: an event told of
  a later revision than it has, and `changes` hasn't answered with it. This holds for Save as DICOM, Save Image, Save Movie,
  "Download instead", a key image's picture and `view.capture`. The viewer asks again after a `changes` that failed and waits up to
  5 s, then gives nothing (`capture`: null) and tells the reader why. Saving measurements, key images and reports is not held up:
  they carry no pixels. What a later event tells of is not waited for, so a study that keeps arriving doesn't hold a picture up.
- A host that cleared its storage MUST send `revoked` with the reason `storage-cleared`. If that event was lost, all that the
  viewer learns is that `changes` refuses the study, and it can't tell its reader more than `access`.

### 3.3 Headers

Standard DICOM JSON (PS3.18 F.2), one object per instance, without Pixel Data. The viewer turns it into whatever it uses
internally; the host does no conversion.

- `headers(sops)` is asked for one instance of each series first, then the rest: what a series is (its modality, side, view,
  description) is in any of its headers, and the hanging protocol waits for the series it names. A host SHOULD answer in
  the order asked. Until every instance is listed and each series has a header, a pane whose series isn't there yet waits.
  So does the first pane while the study has nothing but documents (a report before its slide).
- An element given as `{vr}` alone, or with a `BulkDataURI`, was **left out, not empty** (binary values over about 1 KB: palette
  and other LUTs, overlays, ICC profiles). The viewer reads it from the file when it needs it. It MUST NOT fetch the URI.
- **When header and file disagree**, the header wins for patient, visit, study, request, series, equipment and clinical
  trial attributes, because a correction may not have reached the file yet. The file wins for everything that describes
  pixels: group 0028, transfer syntax, functional groups, geometry. The host MUST NOT alter those in a header.
- A header is complete but for the elements it marks as left out: a patient, visit, study, request, series, equipment or
  clinical trial attribute that is absent from it has been removed, and the viewer MUST NOT show the file's value for it.
- If the host has no header for an instance, `header` stays `none` until the bytes are there; the viewer then parses the file
  itself, as it does a local file.

### 3.4 Reading bytes

```ts
type WorkerReadable = /* a file | opfs | bytes, as for local files */ | {
  kind: "parts";
  size: number;                                               // of the whole Part 10 file
  parts: { at: number; handle: FileSystemFileHandle; offset: number; length: number }[];
};
```

A part says: bytes `[at, at + length)` of the DICOM file are at `offset` in this OPFS file. One OPFS file may hold many small
instances, and one large instance may span several. Both matter: writing a thousand CT slices as one pack took a third of the
time of writing a thousand files, and a large multi-frame object has to be readable before it has all arrived.

- Parts are opened read-only, in workers, with `createSyncAccessHandle({mode: "read-only"})`. A published part never changes.
- Parts cover `[0, available)` with no holes. A read beyond that MUST surface as "pending", not as a damaged file. To see more,
  call `readable(sop)` again after a change.
- 1.2: of a handle with `onDemand.bytes` (§3.5), the parts of an instance the viewer reads by ranges may also lie beyond
  `available`, with holes between them: they are the ranges the host has brought. Parts still never overlap, and a read of a hole
  is "pending" as above.
- A `WorkerReadable` of another kind than `parts` is always the whole file.
- Workers SHOULD keep few handles open and MUST release them all on `close()`: a file with an open handle can't be deleted.
- The bytes are always a plain Part 10 file in its archived transfer syntax. Any container, outer compression and checksum has
  been dealt with by the host.

**Partial multi-frame objects.** `indexFrames` needs a form that takes a prefix and returns the frames that are complete in it,
with `complete: false` (the saved index already has that flag). Native frames follow from the header; encapsulated ones from
the offset table, or else from walking the items present.

### 3.5 Byte ranges on demand (1.2)

A whole slide image is gigabytes, and a reader looks at a few hundred tiles of it. A host that can bring any byte range of an
instance when asked (from a server that answers HTTP `Range`, an object store, a file) says so on its handle:

```ts
handle.onDemand = { bytes: true };   // read by `open`'s result, once; absent or false: as in 1.1
```

The viewer then reads each VL Whole Slide Microscopy Image (SOP class `1.2.840.10008.5.1.4.1.1.77.1.6`) by ranges, and every
other object as before:

1. **Its header**: a `ranges` item for `[0, 65536)` (the whole object if it is smaller), more if the header is longer.
2. **Its frames**: native frames follow from the header. For encapsulated Pixel Data it asks for the Extended Offset Table
   (`7FE0,0001`/`0002`) where the header has one, else the Basic Offset Table (the first item), and checks a table with 16
   bytes at the first, a middle and the last frame. With no table, or one that doesn't hold, it walks the items: 16 bytes for
   each item header, or 64 KiB at a time where the items are small, and no further than the frame it needs. JPEG, JPEG-LS,
   JPEG 2000, HTJ2K, JPEG XL, RLE and the encapsulated uncompressed transfer syntaxes, TILED_FULL and TILED_SPARSE alike.
3. **Each tile**: the byte range of its frame, when a pane draws it or loads it ahead.

What the viewer needs of a host for this:

- `demand` items (§4) with `ranges`. Each call replaces the last, as before: a tile that is no longer in view, and a request
  that was cancelled, is left out of the next list, and that is its cancellation. Priorities: what a pane draws is
  `interactive`, the pictures of the series list are `thumbnail` (also those of slides that no pane shows), what is loaded
  ahead of a slide (the next one in the tray, the ring around the view) is `next`, the rest `background`. Ranges of one priority come in order of need; adjacent ones are merged.
- The ranges arrive as parts (§3.4) with holes, and a `changed` event (§3.2). The instance stays `partial`; `available` is still
  the prefix from 0 with no hole, and `received` (any number that grows) tells the viewer that more has come beyond it. Once
  the host has the whole file it may say `complete`, as it always could.
- A host may bring more than was asked (a whole object, a larger block around a range), and may bring it in any order.
- The bytes the viewer holds in memory count against its budget as they are read; ranges are read from the host's parts, never
  copied whole.
- A slide whose frames can't be found by ranges (items that are neither frames nor fragments the viewer knows how to split) is
  demanded whole, as an instance `sop` item without `ranges`.
- A host that brings ranges SHOULD still fetch the rest of the study in the background as before, but need not fetch the
  slides whole: the viewer asks for what it draws.
- A host that never brings the rest of a slide by itself says `onDemand: { bytes: true, rest: false }` (feature
  `start-sources`). Its slides stay `partial` for good, so the viewer counts one as here once it has its header; each tile
  still says that it is loading. Without `rest: false` the study is incomplete until every slide is `complete`.
- 1.5: a file without an offset table has to be walked from its beginning up to the frame that is wanted, and for a large level that is thousands of
  small reads. A host that can also bring frames by their number (a DICOMweb server beside the object store) says
  `onDemand: { bytes: true, frames: true }` and has

  ```ts
  handle.frames(sop, [k, ...], { priority, signal }): Promise<{ transferSyntax, frames: Uint8Array[] }>
  ```

  with the frames numbered from 0, each as it is stored without its fragments' item headers, in the file's own transfer syntax. The viewer still reads the header and
  looks for a table by ranges, and asks this way only where there is none. `signal` aborts when nothing waits for the frame any more. Any other rejection, or an answer in
  another transfer syntax, is taken for a refusal: this instance's frames are looked for in the file from then on. So a host tries a failure that may pass again
  before it rejects.
- Not in 1.5: a host with frames by number but without byte ranges. It gives the viewer ranges of a file it builds, or brings the objects whole.

Local files (`provider`) need none of this: a `File` is read where it lies, a slice at a time, by the same frame index.

## 4. Demand: what the viewer is waiting for

```ts
interface DemandItem {
  sop?: string; series?: string;    // one of them
  frames?: [first: number, count: number];
  ranges?: [offset: number, length: number][];               // 1.2, with `sop`: these bytes of it (§3.5)
  priority: "interactive" | "thumbnail" | "visible" | "next" | "background";   // in this order
}
```

- Each call **replaces** the handle's previous demand. There is no cancel: what isn't in the latest list is no longer wanted.
- The list is in order of need, and so are the priorities: `interactive`, the first image of every pane; `thumbnail`, the pictures
  of the series list, which are small; `visible`, the rest of what the panes show (all of the series of a volume, a fusion or a slide,
  then what the reader scrolls to next); `next`, the series that is likely opened next; `background`. It is the order of `planOpen`
  (§6). (Up to 0.61 `visible` came before `thumbnail`, and a series that a pane needs whole was `interactive`.)
- A slide's picture is its smallest level (its THUMBNAIL instance, where it has one), of which one tile is needed. Of a host that
  brings no ranges (§3.5) one of more than 50 MB is not demanded for the picture alone.
- `interactive` is what a person is looking at an empty pane for. Panes in
  every window count, but for those of a window that can't be seen (minimized, or a tab in the background).
- Call it when the first snapshot is laid out, when panes or layout change, and during scrolling at most every 100 ms.
- It's a request, not a promise. The host answers by things arriving, or by `failed`.
- `ranges` (1.2) is only ever sent to a handle with `onDemand.bytes` (§3.5); an item may then name one instance more than once,
  once for each priority. The ranges are byte offsets in the Part 10 file, sorted and merged, and the host brings at least
  them.
- It names only what the host has yet to bring: no object whose bytes are `complete`, none that was removed or is damaged, and none
  that failed and isn't `retrying`. So the list is empty once the host can do no more for it.
- But for a reader's "Try again" (1.1): an object that failed and isn't `retrying` is named once more, priority
  `interactive`, after the reader asked for it, whether a pane shows it or not. It stays in the lists until the host
  answers with a change of that instance (bytes on their way, or `failed` again with its reason) that the viewer asked
  for after it sent that demand: an update in `changes()`, or a snapshot in which the instance is not as it was. Then it
  is left out as before. With no answer 30 s after the press, it is `failed` again as the host last said, and the
  reader may press again. One press, one answer: the viewer never names it again by itself. There is no button, and so no such demand,
  for an object whose error is `DV_ACCESS_DENIED`, `DV_STUDY_NOT_FOUND` or `DV_DATA_DAMAGED`, nor for one the host is
  `retrying`. A host MUST answer such an item with a change of the instance, `failed` again if it can do no more. A
  storage whose `contract` is "1.0" is never asked: the viewer offers no button for what it failed for good.
- Demand lasts as long as the handle. The viewer empties it before `close()`; the host drops it on `close()` and when the page is
  gone.
- The viewer MUST NOT demand the whole study "to be safe". The host already fetches the rest of an open study.

## 5. Preparing

The expensive work (parsing headers, indexing frames, decompressing, building volumes) has to be possible **before a viewer
exists**, in a page that shows no images.

### 5.1 Headless library

A separate entry point (`dcmnorm-viewer/prepare`), with no DOM, WebGL or global state:

```ts
const preparer = createPreparer({ workers?: number, maxMemoryBytes?: number });

preparer.formats();                                           // { index: "index/2", thumb: "thumb/2", ... }
preparer.plan(instances, headers, listing?, { volumes? }?): PrepareItem[];   // what is worth preparing, with estimates
preparer.run(item, { handle, priority, signal }): Promise<PreparedAsset[]>;
preparer.setLimits({ workers, maxMemoryBytes });              // may be called while working
preparer.close();

interface PrepareItem {
  produces: { key: AssetKey; bytes: number }[];               // everything run() will return, so the host knows what is done
  needs: string[];                  // SOPs whose bytes must be complete
  savesMs: number;                  // work it saves at open
  memoryBytes?: number;             // what making it takes, when that isn't a small multiple of what it produces
  size?: { width: number; height: number; depth: number };           // a volume's, which run() checks
  from: PreparedAsset["from"];      // what its assets will name, as of the plan; run() uses it
}
interface AssetKey { kind: "index" | "thumb" | "frames" | "volume" | "video"; uid: string; params?: string }
                                    // frames: uid = SOP, params = "<first frame>+<count>"
                                    // thumb: uid = series, params = the SOP of the picture (one for each part it's listed as)
                                    // volume: uid = series, params = the largest side it was downsampled to, if it was
                                    // (a tilted one is larger upright than its slices, and that size counts)
interface PreparedAsset {
  key: AssetKey;
  format: string;                   // "<kind>/<n>"; changes whenever the layout or meaning does
  from: { sop: string; content: string; headerContent?: string }[];  // headerContent: if header values are in it
  meta: object;                     // JSON, small
  bytes: ArrayBuffer;               // transferred, not copied
}
```

- `plan` MUST leave out what isn't worth storing. Uncompressed frames are the main case: reading them from the source file is
  as fast as reading a copy. An 8-bit colour JPEG baseline or extended cine (a multi-frame instance) is planned (feature
  `playback`), as `frames/2` RGBA8, with a low `savesMs` for its bytes; its frames are what the browser that prepares them
  decodes (the viewer draws the same in that browser). 12-bit grey JPEG extended frames are planned too, with a low `savesMs`.
- `headers` are `{ sop, dicom }` as `handle.headers` gives them. `plan` leaves out what it can't judge yet: an instance without a
  header, and the `index` of a series that lacks the header or `headerContent` of any instance. Plan again when there are more.
- `volumes` names the series that will be opened in MPR or 3D: `"mpr"` for every series that makes a volume, or a list of
  Series Instance UIDs (`planOpen`'s `volumes` for the study, §6). Their `volume` is planned also where it is just their frames in
  order (key without `params`, format `volume/2`, the same layout and `meta` as any volume), so MPR opens on it with nothing to
  build: a read and an upload. Without it only a volume that isn't the frames in order is planned (§5.2). It takes about twice
  its `bytes` while it is made (`memoryBytes`), and it counts against `maxVolumeBytes` as any volume: at 4 bytes a voxel, what
  is held while it is made, so a series between a quarter and a half of `maxVolumeBytes` opens in MPR but isn't prepared. A
  MONOCHROME1 series' volume isn't planned this way (the viewer would not take it). The viewer doesn't `put` such a volume
  itself: the store has the frames it is made of. A viewer that opens such a series begins its own build at once and asks the
  store meanwhile; a volume found that fits stops the build. A store slow to answer for it is passed over for that volume
  only: its other assets are still asked for (not the pause of §5.3).
- `listing` is the study's (`StudySnapshot.listing`). An `index` and a `volume` are of a whole series, so they are planned from a
  `"complete"` listing only; left out, it counts as not complete. `thumb` and `frames` are planned from a partial one too.
- A `failed` or `removed` instance is left out of the plan, and out of `from`. When it arrives later, the plan has the same keys
  again with a longer `from`: the asset made without it no longer stands (next point), and is made again.
- **An asset stands for an item only when its `from` equals the item's `from` as a whole**: the same instances, no more and no
  fewer, each with the same `content` (and `headerContent`). Entry by entry isn't enough: every entry of an asset of half a series
  still matches.
- `run` gives exactly what was planned, or fails: files that turn out to be other than their headers said reject with
  `DV_PLAN_MISMATCH` (another size, other bytes, no volume after all; an `index` may be larger than planned). The series is the host's, whatever the
  files say.
- The functions that read an asset check it against its `meta` and throw `DV_ASSET_INVALID` for one that is cut short or damaged.
  The viewer then does without it, as if there were none.
- `bytes` and `savesMs` are what let the host choose within a budget. Within a factor of two is enough.
- The viewer page and the preparer MUST run the same code, and opening from prepared assets MUST draw the same pixels as opening
  from source. The conformance kit checks it byte for byte.
- **Patient, study and series attributes MUST NOT be stored in any asset but `index`**, and `index` MUST name `headerContent`. A
  corrected name must never be undone by an old asset.
- `run` MAY be called for part of `produces`, to finish what an earlier run left.
- `run` MUST be abandonable at any time, and a worker that is silent for 60 s at one step of an item, while it isn't reading, is
  ended and the item failed (`LOCAL_WORKER_FAILED`, also for a worker that died on it). The reads are the host's: one that never
  ends is ended by abandoning the run. An abandoned run rejects at once; a job of it that is still running
  2 s later is ended with its worker, so no file stays open longer than that.
- When no worker can be started (its script or the decoder doesn't load), `run` rejects with `DV_WORKERS_UNAVAILABLE`. That says
  nothing of the item: keep it, and try later. Each `run` tries to start workers again.
- The import of the module doesn't fail when the decoder can't be loaded: `createPreparer` and `canDecode` throw `DV_LOAD_FAILED`
  until `load()`, which tries again, has worked.
- `run` rejects with `DV_UNSUPPORTED` where the browser can't read an `opfs` or `parts` readable (Chromium before 121).
- Workers here and in the viewer page compete for the same cores. The host uses `setLimits` to make way while someone is reading.
- `setLimits` ends nothing that has begun. With fewer `workers`, each one too many finishes the job it is at (a frame, a header, a
  volume's last step) and then ends; the items that run go on with the rest, so they may still finish first, and wait at
  `workers: 0` until there are some again. With less `maxMemoryBytes`, the items that run stay and no other starts until there is
  room. To stop an item at once, abandon it by its `signal`.
- Workers stay when there is nothing to do, so that the next item finds them warm. `setLimits({ workers: 0 })` ends the idle ones
  at once and the others after their job, and `close()` ends all; with more `workers` again, new ones start when there is work.

### 5.2 Kinds

| Kind | Holds | Used for |
| --- | --- | --- |
| `index` | Everything the viewer derives from headers for a series, and the frame index of each instance | Opening without parsing a file |
| `thumb` | The series thumbnail, as the JPEG the series list draws | The series list |
| `frames` | Decoded stored samples (u16 / i16 / RGBA8) with fixed stride, in slabs, and their stored range | Upload to a texture with no decode |
| `volume` | The finished volume when it isn't just the frames in order (tilted or downsampled), and the volume of a series the host asks for (`volumes`, §5.1) | MPR, 3D |
| `video` | Sample table and codec parameters | Starting playback and seeking |

`video` isn't made yet, and `formats()` doesn't have it: the decoder's table is an opaque state of one wasm build, and its size
isn't known before the file is read.

`frames` and `volume` are sample buffers laid out for `texSubImage2D` / `texSubImage3D`. GPU textures themselves can't be stored or shared
between pages. `frames` MUST be readable one frame at a time, so showing one image doesn't mean reading a whole series.

### 5.3 Prepared store

```ts
interface PreparedStore {
  get(key: AssetKey, formats: string[]): Promise<{ format: string; from: AssetSource[]; meta: object;
                                                   readable: WorkerReadable } | null>;
  put(asset: PreparedAsset): Promise<"stored" | "declined">;
}
```

- `null` is always a legal answer and `declined` is never an error: the viewer MUST be fully correct with an empty prepared store,
  only slower.
- The host returns an asset only if its format is in the list and its `from` is, as a whole, what the plan says now (5.1): every
  `content` and `headerContent` matches, and for an `index` or a `volume` the instances are all those of the series, no more and no
  fewer, not only each entry by itself. Other ones it drops.
- An asset that was made while one of its instances changed is dropped, not kept for when the instance is what it was before:
  `from` is what was known when it was planned, not what was read.
- `get` gives `from` as the asset was made with. The viewer checks it again, with the format and the length of the bytes, against
  what it shows at that moment, and `meta` against the headers and the volume it has planned itself; one that doesn't fit, or
  comes without `from`, is as if it weren't there.
- That the bytes are whole and undamaged is the host's promise, for assets as for files: the viewer sees that some are missing,
  not that others stand in their place. So is what `meta` says of the values: the rescale, the stored range, a window that no header
  has, and the flags (`lossless`, `defaultWindowFromRange`). The viewer can't tell them from the headers, and a wrong one gives
  wrong measurements. A preparer whose meaning changes writes another `format`.
- The viewer doesn't wait for a slow store: what isn't found and read within a second (a volume: each 16 MB of it) is made from
  the file, and nothing is asked of the store for some seconds.
- An asset may come while the study is open. It is used for what isn't decoded yet; what is on the screen stays.
- A study that a prepared `index` lays out opens and draws what is prepared without waiting for a decode worker. Workers start
  meanwhile. When none can be started, opening doesn't fail: an image that needs one says so in its pane.
- The viewer SHOULD `put` what it had to make itself for a study it opened unprepared. It offers one at a time, while it has
  nothing more urgent to do. `declined` changes nothing; a kind that is always declined is not offered for ever.

## 6. What will be needed, without a viewer

The host has to prefetch what the viewer is going to show, so the two must not have separate ideas of it. The hanging rules are
already pure functions; expose them:

```ts
planOpen({
  current: { summary, headers },                 // headers: one per series is enough; more is better
  candidates: StudySummary[],                    // all the patient's other studies
  priorHeaders?: Record<string, DicomJson[]>,
  protocols, station: StationSummary,
  complete?: string[];                           // studies whose every instance is in the headers given
  searching?: boolean;                           // the other studies are still looked up (feature filled-panes)
  incomplete?: string[];                         // studies with series that have no header here yet (feature filled-panes)
}): {
  priors: string[];                              // the other studies that will be hung: what to download
  order: DemandItem[];                           // current study first image to last; same shape as §4
  priorOrder: Record<string, DemandItem[]>;
  volumes: Record<string, string[]>;             // by study: the series a pane shows in MPR or 3D (`mpr-volumes`)
}

interface StationSummary {
  screens: { role: string }[];                   // "primary" and "viewer" screens show images; others are not counted
}
```

The list is in fetch order. A host follows the list, not `priority`, which only says how the viewer would ask for the item.
`volumes` is what to pass the preparer's `plan` for each study (§5.1): with it, a protocol that opens a series in MPR or 3D
opens on a prepared volume.

Feature `filled-panes`: the viewer hangs the protocol whose panes the study fills best, and drops those of the main window that stay empty
([docs/viewer.md](viewer.md#no-blank-panes)). So the answer depends on every series of the study, and on whether a prior may still be found. A
host SHOULD give a header of every series, and otherwise name the study in `incomplete`; it SHOULD set `searching` until it
knows all of the patient's studies. Absent, they mean that all is known. `selectProtocol` gives the first choice by the rules alone.

Feature `relevant-priors`: a candidate that its summary makes a prior and its headers don't is passed over, as in the viewer. A host SHOULD
ask again with the `priorHeaders` of the studies in `priors` before it downloads them, until the answer stays the same.

`StudySummary` is the type of §3.1. Once there are headers of the current study, they decide, as they do in the viewer;
its summary is used only while there are none.

It MUST be the same code the viewer runs when it opens, and be deterministic. It SHOULD take well under 10 ms per study.

## 7. Windows

One viewer page is the **owner**: it holds the session, storage handles, decode workers and toolbar, and draws into panes in
other windows (**surfaces**), one per extra screen. Surfaces never touch storage. The surface
page comes with the viewer (`src/surface/index.html`); the host's side is `HostStation`, the `station` option of `mount`. How to
use it, and what the rules below can't promise, is in `docs/viewer.md` "More than one screen".

```ts
interface HostStation {
  screens(): Promise<StationScreen[]>;           // { id, role: "primary"|"viewer"|"report"|..., bounds, mmPerPx? }
  openSurface(screenId): Promise<Window | null>; // null: blocked; the viewer says so and goes on with fewer screens
  focus(): void;                                 // bring the set to the front
  onScreensChanged(fn): () => void;
}
interface ViewerWindows {                        // session.windows
  list(): { screenId: string; state: "open" | "blank" | "closed" }[];
  closeAll(): void;
  focusAll(): void;                              // the host's (station.focus), the other screens', the owner's last
}
session.on("windows-closed", ({ reason, screen }) => {});   // "reader" (screen: "Screen 2" ...) or "host" (closeAll())
```

- **`mount({ windows: { linked: true } })`** makes the windows one set. The reader closing any surface closes the others
  (closing the owner already does, rule 5) and the bar doesn't say a screen was closed; the next study of the session opens
  them again. `windows-closed` tells the host, which closes its own companion windows, and the owner's page if it wants to.
  A study that opens, and a window of the set that the reader brings up from behind another application, bring the others
  up too (`focusAll`: the host's own windows through `station.focus()` first, the one the reader brought up last, so it
  keeps the keyboard). The reader moving from one window of the set to another brings nothing up: a focus within 100 ms
  of another of its windows, or the viewer's Documents window, losing it, before or after (decided 50 ms after the
  focus, so the order the platform tells them in doesn't matter), and the page's focus coming back from an iframe of
  its own. Nor does the focusing `focusAll` causes, or a window that gets the focus while a series is dragged onto it
  from another window. Without it windows close one at a time,
  with the bar, as before.
- A screen is called "Screen 2", "Screen 3" ... by its place among the host's screens: a reader never sees the host's id of
  a screen or the name of its window. A window the browser blocked is named in the bar ("Screen 3 couldn't open: allow
  pop-ups for this site", with "Open screen 3").
- Every surface has the owner's toolbar row and status bar, copied live: with `chrome: "compact"` the toolbar row is the
  first row of every window, and every window has the same bottom row with the host's slot in it (a click on its copy is a
  click on the host's own element).
- A surface that the hanging leaves with nothing (a protocol puts the prior there and there is none) gets the current
  study's series that no screen shows; a pane with nothing says "Nothing to show here. Drag a series here."

The host places windows and remembers the station. The viewer decides what is in them.

**Patient safety. These are requirements on the viewer, whatever the host does:**

1. Every window shows the same patient: the open study and that patient's priors, checked in code against the owner's study.
   A study that can't be shown to be of that patient is refused, and its pane says so and why. With `storage` the host
   says which studies are (§3 `related`), and a pane whose study has another ID, birth date or name than the open one
   shows them; for files their Patient ID, its issuer and the birth date are compared.
2. A surface blanks itself within 1 s when the owner is gone or shows another study.
3. Changing the study blanks all surfaces and the viewer's own window, each seen on its screen (a frame drawn; the viewer's
   own window is waited for at most 1 s), **before** anything of the next study is drawn in any window.
4. Every window that the viewer opens shows which patient it is: name, ID and date of birth, whatever the host's settings. The
   owner's own page always shows the name; a host whose `patientBar` (§9) leaves out the ID or the date of birth shows them
   itself, beside the viewer.
5. Closing the owner closes the surfaces.
6. A surface has one owner. When another viewer takes it, nothing of the earlier one is left in it, and that one stops
   drawing there at once.

**Changing study without reloading the page**, for a session with `storage`:

```ts
session.openStudy(studyUid: string, options?: { ask?: boolean }): Promise<boolean>;
```

- It resolves with true once the study is laid out, as `opened` does, and `session.opened` is the new study's from then on. The
  session, its sink, stores, extensions, listeners and windows stay; the host isn't asked again for windows that are there.
- It MUST release the previous study's handles, textures and workers' memory, and obey rule 3. The workers and the WebGL
  context themselves may stay, with nothing of that study in them. Nothing of the next study is drawn, in any window,
  before every window, the viewer's own included, is seen to be blank (one on another screen that isn't within 1 s is
  closed) and before the listeners of
  `study-opening` were called, so a host that shows something of the study beside the viewer takes it away there. What the
  previous study's storage, files or decoders still answer changes nothing.
- It asks first what `close()` asks (§9.3 `before("change-study")`, §10.1: work that no draft can keep), and resolves with false
  when the reader stays: then nothing has changed. `{ ask: false }` asks nobody. Work that isn't saved stays the previous study's,
  as its draft, written without a question where a draft keeps it; a save that is under way ends for that study.
- **Several calls:** the last one wins. The earlier promises reject with an `AbortError`, as they do when the session is closed,
  also one whose question the reader answered with "Stay" after the later call came.
- **The study that is open, or being opened, already:** nothing changes, and the promise is that opening's.
- **A study that can't be opened** rejects with the code that `opened` would have, and the page says why. The previous study isn't
  brought back. The session goes on, and the next `openStudy` works, with the same study too.
- A study that is taken back (`revoked`) ends the session, as it does after `mount`.
- The viewer never loads the host's page again by itself: with `storage` its "Open..." button is there only when the host
  gives `mount` an `onOpen`, and then calls that.

## 8. Layout and loading

```ts
session.layout.get(): LayoutState;
session.layout.set(state: LayoutState): Promise<LayoutState>;         // returns what was applied
session.layout.applyProtocol(id: string): Promise<LayoutState>;

interface LayoutState {
  screens: { screenId: string; rows: number; cols: number; panes: PaneState[] }[];
  active: { screenId: string; pane: number };
  protocol?: { id: string; name: string };
}
interface PaneState { study?: string; series?: string; sop?: string; frame?: number; view: string;
                      state: "empty" | "waiting" | "partial" | "ready" | "failed" }
```

| `session.on(...)` | When | With |
| --- | --- | --- |
| `study-opening` | A study was asked for | `study` |
| `study-laid-out` | Series and panes are on screen, pixels may not be, and priors may have yet to get their pane | `study` |
| `first-image` | The first pane shows its image | `study`, `ms` since `study-opening` |
| `layout-ready` | Every visible pane shows its image, in all windows | `study`, `ms` likewise, `priors[]`: the other studies that have a pane by then |
| `study-complete` | Every instance is readable, none failed | `study`, `instances` |
| `study-incomplete` | Loading ended with failures | `study`, `failed[]` |
| `study-changed` | Objects were added to a list that had been complete, or replaced, while open | `study`, `added`, `replaced`: how many |
| `layout-changed` | Layout, pane contents or active pane changed | `LayoutState` (as in `docs/viewer.md` "Layout") |
| `playback` | A pane's cine (also one of MPR or 3D through time) started, stopped, or began or ended buffering | `playing` (any pane), `panes` (how many), `started` (this pane plays), `study`, `series`, `sop`, `buffering` (this pane waits for decoded frames or its next volume); `fps` and `clock` while it plays |
| `protocols-changed` | 1.3: the reader's or the organisation's protocols are others now, wherever that was done | `source`: `"viewer"` or `"store"`, `protocols`: all of them, `added`, `updated`, `removed`: ids, `reordered` |
| `overlay-rules-changed` | The kept rules of the text on the images are others now (feature `overlay-rules`) | `scope`: `"org"` or `"personal"`, `source`: `"viewer"` or `"store"`, `set`: all of that scope, or `null` |
| `annotations-changed` | Measurements or annotations changed | `study`, `annotations`: all of them, as `annotations.list()` (§9.3) |
| `key-images-changed` | Key images changed | `study`, `keyImages`: all of them |
| `segmentations-changed` | A segmentation was read, hidden or changed (feature `segmentations`) | `study`, `segmentations`: all of them; `changes[]`: what was done since the last time, and `by` whom, `"reader"` or `"code"` |
| `active-segment-changed` | The reader draws another segment now, or none (feature `segmentations`) | `segmentation`, `segment`; the detail is `null` when there is none |
| `parametric-maps-changed` | A parametric map was read, made, shown, hidden or removed, or is drawn in another way (feature `parametric-maps`) | `study`, `parametricMaps`: all of them, as `parametricMaps.list()` (§9.3) |
| `objects-changed` | What the study has beside its images: one came, went, or was turned on or off (feature `study-objects`) | `study`, `objects`: all of them, as `objects.list()` (§9.3) |
| `tool-changed` | The left button has another tool in the active pane | `study`, `tool`: as `tools.current()` (§9.3) |
| `view-changed` | Another active pane, image, plane or look | `study`, `series` and the rest of `view.state()` (§9.3) |
| `closed` | The session ended | `reason` |

- `first-image` and `layout-ready` mean drawn, after the frame was presented, not merely decoded. With a storage that is the
  stored image; where a source of the host's own gives a rendered picture first, it is that picture.
- `annotations-changed`, `key-images-changed`, `segmentations-changed`, `active-segment-changed`, `parametric-maps-changed`, `objects-changed` and `view-changed` need no extension. A new listener is first told what there is once a
  study is open, and each next study is told likewise; then only what differs from what the listener was told last, once for a
  turn. Nothing comes after the session closed, or of a study once `openStudy` has left it.
- Each load event (`study-opening` to `study-changed`) also has `series`, how many are known so far, and `bytes`, the size of the files
  that are here; `study-opening` has neither, as nothing is known then.
- Each event of a study also says where the data came from: `{ prepared, source, waited }`, as counts. That's how the host can
  tell whether prefetching works. They count the frames made ready to show since the study was opened, each once for each
  `content`: `prepared` from a prepared asset, `source` decoded from the file, and `waited` those of either that were to be shown
  or were asked for before their bytes were there.
- `first-image` and `layout-ready` are told once for each opening; `layout-ready` not while a visible pane waits or can't show its
  image, nor while a window on another screen is still being opened and has yet to get its panes. A window that is blocked, closed
  or failed doesn't hold it back, nor one whose page, or which itself, hasn't come within 10 seconds (`openSurface()` that
  doesn't settle): the event is then told for the panes there are. A pane in a window that is minimized, or in a tab in the
  background, isn't visible. `study-complete` and `study-incomplete` are told again when that changes, and for priors too; a
  failure that is `retrying` hasn't ended.
- A listener runs by itself: one that throws or takes long changes nothing for the viewer or for other listeners. One that is
  added late first hears the latest of each event that still holds, but for `study-changed`, `layout-changed` and `protocols-changed`; listeners that
  are added together hear them in the order in which they happened.
- `playback` is for a host that works in the background (preparing, downloading the next studies): while `playing`, it SHOULD
  make way, as with the preparer's `setLimits` (§5.1), since a cine's frames are decoded on the same cores. A pane that
  closes, a study that is left and a session that is closed are told as stopped (the stop is the one event still told after
  `close()`). A playing pane that begins or ends waiting for decoded frames is told again with `started` true and its
  `buffering`; a host may use it to make way harder while a cine buffers. Of a study the latest is kept, so a listener that
  comes later hears whether one plays now. The viewer itself holds its own prefetch while one plays.
- The load events carry UIDs, counts and times only, errors UIDs and counts only, never names, IDs or descriptions.

### 8.1 Opening without flashes (`quiet-open`)

A study that the host opens (`mount` with a `storage`, `provider` or `source`, and `openStudy`) comes on the screen in one
step, the same in every window:
- A study whose images are here (its files are whole in the storage) comes as one picture: bars, layout, sidebar, every
  thumbnail that can be seen, the panes' first images and a prior's, in the same frame, and nothing is added after it. The
  viewer's element is its dark background until then: no more than 300 ms after the first pane could be shown, 1 s after the
  panes were laid out, and 1 s in all when they can't be laid out by then. While none of the panes' images is here, the viewer comes as soon as its panes are laid out, without them.
- The start screen is never shown; it is there only when the reader is to choose files, or to say that the study could not
  be opened. The viewer's element is its dark background from its first frame, and then the viewer with its bars.
- A pane is black while it waits, as it is behind an image: no grey grid, no text and no image yet. A pane that waits
  longer than 400 ms gets a thin moving line at its foot, fading in over 300 ms, which stays until its image comes; once
  there it stays 400 ms at least, fading out over the images' foot if they come sooner. A cover on another screen says
  what it waits for only after 1 s.
- Nothing says how far the study has come before its first images are there: no texts in the panes ("Image 1 of 5 has
  not arrived yet", "Series incomplete"), no counts in the status bar or the series list ("Study incomplete", "Loading 0
  of 7"), no count of studies before the list is there, and no placeholders ("(No description)", "Unknown date") for a
  study whose header hasn't come. A pane that the hanging protocol leaves empty (fewer series than panes, a screen with
  nothing to hang) is plain black: "Drag a series here" is shown only while the pointer is over it or a series is
  dragged onto it.
- The host's `branding.name` and `branding.logoUrl` are in the markup before it is drawn or loaded: the viewer's own logo
  is never shown, nor loaded, with a host's.
- The status row says nothing of the open unless it is still going after 1 s ("Opening the study..."). Nothing that
  comes and goes again within an open is shown.
- What needs the reader is shown at once: a host's files of more than one patient bring up the patient chooser, on the
  start screen, and the chosen patient's study opens as above.
- The panes of an opening come together, in one frame in every window: once every pane that is to show something shows it
  or says why it can't; at the latest 300 ms after the first of them could, then with what there is, and the others as they
  come; and once 2.5 s have passed since the panes were laid out, as soon as one of them can. Never while none can: panes
  laid out before the study's list of images has come (none has a series yet) stay black with their line. A pane that waits
  for a prior isn't waited for; a window on another screen that is still being opened is, within the 10 s of §7.
- A pane that waits is black with its line, and says nothing, for as long as the session lasts, not only while the study
  opens: one still waiting when the others come, one kept for a prior ("Looking for prior...", "The prior study has not
  arrived yet") or for a series that its protocol names, and one whose prior or series has come and whose image hasn't
  ("This image has not arrived yet", "Images of this slide are still arriving"). It stays so until it shows its image or
  until something has truly failed (an image that failed, a prior that the host refuses or that could not be looked up or
  opened), which is said at once. Only once it has waited 10 s does it say what it waits for, in one message that stays until that changes. A pane that showed its series
  isn't covered again for it (a frame scrolled to that hasn't come says so), and neither, once the open is over, is one
  that the reader filled.
- Nothing in a pane says how far the study or the series has come, before the first images or after them: no "Study
  incomplete", no "Series incomplete: 3 of 400", no "images so far". A pane whose series is still coming once its image is
  shown keeps a thin line at its foot, like the one while it waited (what it waits for is its tooltip), until every image
  of the series is there; images that failed are said in the pane, with their reason. A pane that the hanging protocol
  leaves empty, on the main screen or another one, is plain dark with no line and no text while the study loads.
- How far the study has come is said in the status row only, from 1 s after the first images on, in one line that stays the same
  while it comes ("Loading the study", "Loading the study. Some images failed."; the count in its tooltip, how much is
  there in a thin line under it) and goes once all of it is there, or becomes what failed ("3 of 400 images failed"). The
  series panel has the counts of the study and of each series.
- `first-image` and `layout-ready` are told when the images are on the screen, so not before they come together.
- The host's part: its page is dark from its first byte (`<meta name="color-scheme" content="dark">` and a dark background
  on `html` in the page itself, not in a style sheet that comes later), so that no white frame comes before the viewer's.

## 9. Customising

Three kinds, so that each need has one obvious place: **config** is data, **stores** are where things are kept, **extensions** are
the host's own code and UI.

### 9.1 Config

```ts
interface ViewerConfig {
  tools?:     { hide?: ToolId[]; mouse?: { left?: ToolId; middle?: ToolId; right?: ToolId; wheel?: ToolId } };
  shortcuts?: Record<CommandId, string | null>;               // null removes one
  windowPresets?: Record<Modality, { name: string; center: number; width: number }[]>;
  panels?:    { hide?: PanelId[]; open?: PanelId[] };
  patientBar?: PatientField[];                                // which, in this order; always the name (§7 rule 4)
  overlay?:   OverlaySet                                      // rules: docs/viewer.md "Text on the images"
              | { corner: "tl" | "tr" | "bl" | "br"; fields: OverlayField[] }[];
  dateFormat?: "YYYYMMDD" | "YYYY-MM-DD" | "MM/DD/YYYY" | "DD/MM/YYYY";
  language?:  string;                                         // BCP 47, e.g. "es-419"; English by default
  messages?:  Record<string, string | { one?: string; other: string }>;  // English text -> the host's translation
  theme?:     Record<ThemeToken, string>;                     // published tokens (colours, font), not selectors
  measurementReport?: boolean;                                // an SR of the measurements beside the presentation states (§10.1)
  overlayPlanes?: boolean;                                    // false: overlay planes off until the reader turns them on (feature overlay-planes)
  cadMarks?:  boolean;                                        // marks of CAD reports on from the start; else the reader turns them on
  segmentation?: { labels?: SegmentLabel[]; overlap?: "replace" | "allow"; encoding?: string; shown?: boolean };   // shown: the study's are on from the start
  notice?:    string | null;                                  // e.g. "Not for diagnostic use"
  allow?:     Partial<Record<"save" | "measure" | "keyImages" | "registrationStore" | "editOrgProtocols" | "editOverlays" | "editOrgOverlays" | "exportImage" | "exportMovie", boolean>>;
}
```

- `session.configure(partial)` changes it while running. An unknown key or ID is reported by name on the console and ignored, so a
  newer host config doesn't break an older viewer.
- `language` chooses the language of the viewer's words: the package's catalog of that tag, else of its language (`es-MX`
  -> `es-419`), else English. Only that catalog is loaded. `messages` are the host's own translations, keyed by the viewer's
  English text, before the catalog's; a missing one is English. Both are read when the viewer is mounted, and hold in the
  windows on other screens. The viewer never chooses a language by itself. Data, units, codes, what the host gives and what
  is written into saved objects are never translated ([docs/viewer.md](viewer.md#languages)).
- `allow` hides the feature, it doesn't grey it out. Each is true by default but `editOrgOverlays`, which a host turns on for those who may, and `recordUse`. It isn't access control: that's the host's, behind its sink and stores.
- Every ID (`ToolId`, `CommandId`, `PanelId`, ...) is listed in the package's types. Renaming one is a major contract change.

### 9.2 Stores

```ts
stores: {
  protocols?:     { accepts?: string[];                                                                   // features filled-panes, relevant-priors
                    list(): Promise<Protocol[]>; create(p); update(id, p, version); remove(id); reorder(scope, ids);
                    onChange?(listener: () => void): () => void },                                        // onChange: 1.3
  states?:        { list(studyUids: string[]): Promise<SavedState[]>; save(state); remove(id) },          // 1.3
  registrations?: { list(studyUids: string[]); put(r); remove(id, version?); storeToStudy?(id) },
  preferences?:   { load(): Promise<object>; save(partial): Promise<void>;
                    onChange?(listener: () => void): () => void },                                        // onChange: 1.4
  overlays?:      { load(): Promise<{ org?, personal? }>; save(scope, set, version): Promise<version>;    // feature overlay-rules
                    onChange?(listener: () => void): () => void },
  readings?:      { list(): Promise<{ id, version?, protocol }[]>; create(protocol); update(id, protocol, version); remove(id);
                    onChange?(listener: () => void): () => void },                                        // feature reading-protocols
  identity?:      { current(): { name: string; id?: string } | null },
}
```

- Protocols carry a scope (`builtin`, `org`, `personal`) and a schema version. The editor for them can be opened from the host too:
  `session.hanging.edit(id)`, `session.hanging.saveCurrentAs(...)`.
- A store MUST give a protocol back with all its members, also those it doesn't know.
- Feature `filled-panes`: a protocol may have `emptyPanes`, `"drop"` (as when it is absent) or `"keep"`: whether the panes of the main window
  that a study has nothing for go or stay. The viewer writes it only to a store whose `accepts` has `"emptyPanes"`, so a server
  that validates protocols by an older module is never sent one that it refuses. It hangs one that comes from the store either way.
- Feature `relevant-priors`: a protocol may have `priors`, which says which earlier studies count for its `{ prior }` rules and "prior" panes:
  `{ bodyPart?: "near" | "same" | "any", laterality?: "same" | "any", modality?: "same" | "any", unknown?: "show" | "hide", maxYears?: number }`,
  the first value being the default. The viewer writes it only to a store whose `accepts` has `"priors"`.
- 1.3: a store that others change too SHOULD have `onChange`: the host calls its listener after any change, and the viewer reads
  `list` again. `session.hanging.refresh()` does the same once, and rejects when the list can't be read. The viewer tells of every difference with `protocols-changed` (§8),
  and with `source` whether it was made here. It never hangs a study again because of one.
- 1.3: `studies` says which studies a protocol is for, one rule to four. A study has to have all the modalities of its rule (of
  `match`, any one). The panes' `study` names them in the rules' order: `"current"`, `"prior"`, `"third"`, `"fourth"`. A rule after
  the first is of modalities, body parts and descriptions, for another kind of study, the closest in date; or `{ prior: n }` (1 is the
  latest) or `{ prior: "oldest" }`, for an earlier study like the first. Any study that a rule of the first sort is for may be the
  open one, and whichever is older; all are the same patient's (§7 rule 4). The viewer picks such a protocol by itself only when
  all its studies are there. `fuse.study` is the study of an overlay that isn't the pane's own.
- 1.3: a host that downloads before it opens MUST choose what by `planOpen` with **all** the patient's studies as `candidates` (§6;
  summaries are enough), and take every study in `priors`. `selectPrior` knows only the latest prior of the same kind: with its
  answer alone a protocol for other studies is never chosen.
- 1.3: `states` keeps the screens of one patient as a reader left them. A state has the UIDs of its studies, series and images: it
  is patient data and belongs to the reader who made it. The host gives it its `id`, and gives the rest back unchanged. The viewer
  lists them in its Protocol menu and never applies one by itself. Without the store they are in the browser's storage, which doesn't
  know one reader from another: a host whose readers share a browser profile SHOULD have it, or use `persistence: "none"`.
- The headless module `dcmnorm-viewer/hanging` has the same rules without a viewer: `validate`, `describe`, `selectProtocol`,
  `selectPrior`, `priorRelevance`, `planOpen` (§6). A server MAY accept or refuse protocols by `validate`; it calls members that it doesn't know wrong, so
  it has to be at least of the viewer's version. It comes with its test vectors, since a host's server picks priors by the same rules.
- `preferences` holds the reader's own settings: `sidebarTab`, `readerName`, since 1.4 `segmentLook` and `brush`, and with the feature `overlay-planes` `overlayPlanes`, and with the feature `updates` `updates`, which are objects.
  Without it they're kept in the browser. Never patient data. A host MUST keep members that it doesn't know and give all of them back. `save(partial)`
  merges the top level only: a member replaces the stored one whole, also an object, and the viewer always sends it whole. The viewer
  calls `save` again only after the last call was answered, however late; after 10 s the reader is told that the settings are not saved yet. `save` SHOULD reject when the settings could not be
  kept (a browser's storage that is full, say): the reader is told. With `onChange` the viewer loads them again when they were changed elsewhere;
  of two windows that change the same member, the last save stands. What depends on the monitors is in the member `screen` alone (an object; `sidebarWidth`, in pixels, and `sidebarHidden`, `true` or absent, are in it):
  a host MAY keep that for each set of monitors, and gives the one for those of now; all other members are the reader's on any workstation. A host that keeps them in the browser keeps them on that computer: only a store at a
  server takes them to another workstation.

- `overlays` holds the rules of the text on the images, `{ set, version }` for `"org"` and for `"personal"`. `save` MUST reject with `status: 409` when
  the stored set isn't of the given version any more, and MUST refuse `"org"` for whoever may not change it: `allow` only hides the button. Rules are
  the same for every patient and hold no patient data. Without this store the reader's rules are the member `overlays` of `preferences`.

### 9.3 Extensions

```ts
interface ViewerExtension {
  id: string;
  activate(ctx: { session, signal: AbortSignal }): void;      // signal: the session ends
}
// in ctx.session:
commands.register({ id, title, icon?, shortcut?, when?, run });
toolbar.add({ command, group, order? });   paneMenu.add({ command, order? });
panels.add({ id, title, side: "left" | "right" | "top", mount(el), unmount(), resizable? });
badges.add({ target: "series" | "study" | "pane", text(ref): string | null });
overlay.add({ corner, text(pane): string | null });
view.state(pane?);     // active or that pane's study, series, image, frame, window, layout; view: how it is shown, to keep
view.open(reference, { onMissing? });  // show a saved reference: series, image, frame, window, measurement, view
view.capture(pane);    // what it shows, as an image; all three also session.view
annotations.list(); keyImages.list();     // annotations: kind, state, values and statistics with UCUM units, place
segmentations.list();  segmentations.setVisible(ref, visible);  segmentations.goTo(ref);   // also session.segmentations
segmentations.create({ on, title?, level?, keep? });  segmentations.add(id, { label, source }, mask?);  segmentations.update(ref, change);
segmentations.remove(ref);  segmentations.mask(ref, options?);  segmentations.setActive(ref);  segmentations.importObject(bytes);
parametricMaps.list();  parametricMaps.setVisible(id, visible);  parametricMaps.setStyle(id, change);  parametricMaps.goTo(id);   // also session.parametricMaps
parametricMaps.valueAt(id, { on, at });  parametricMaps.create({ on, name, unit, source, size, planes, ... });  parametricMaps.remove(id);
objects.list();  objects.setShown(sop, shown);   // what the study has beside its images; also session.objects
annotations.add(shape) -> id | null; annotations.update(id, change); annotations.remove(id);   // the extension's own: in no draft or save
tools.use(shapeName | null, { label? }); tools.current();   // what the reader draws with it is the extension's
tools.use("segment-brush" | ..., { label?, keep? });   // a tool that paints segments; keep: false: in no draft or save
images.list(); images.render({ sop, frame? } | { sop, region }, { maxSize?, format?, window?, signal? });   // a small picture of any image, or null
on("annotations-changed" | "key-images-changed" | "segmentations-changed" | "parametric-maps-changed" | "objects-changed" | "view-changed" | "tool-changed", listener): () => void;   // -> ends it
on("active-segment-changed", (ref | null) => void): () => void;
on("study-opened", ({ studyUid }) => void): () => void;   // the first study and each next one
before("close" | "change-study", async () => boolean | string);   // false or a reason: ask the reader
```

- A panel gets an element. The viewer keeps the layout and resizes panes round it. Panels are in the owner's window only; a station
  can't ask for them in a surface yet.
- Commands, lines and pane badges are in the surfaces too. `run({ window })` gets the window it was asked in, which is the one a
  browser lets open another.
- A host shortcut that clashes with another is refused when it's registered, naming both.
- An extension that throws is switched off and reported. It can't take the images with it. A rejected promise counts, and so does no
  answer to `before` within 5 seconds, and its `text`s and `when`s taking more
  than 50 ms together, three times running.
- `view.capture(place)` is a picture of that place, or null when the pane doesn't show it any more, or when one of its images
  changes, or may have changed, while it is made (3.2).
- Of a slide `view.state()` has `sop`, the instance of its largest level, which places and measurements are of, and `level`,
  the one that is drawn at this zoom: `{ sop, index, count, columns, rows }`. A header to show beside the picture is `level.sop`'s.
- `view.state(pane)` is of the pane that `view.capture(pane)` would take a picture of, and null where that gives none because the pane isn't
  there or shows something else.
- Where a series is listed as its sets, `set` is the one that is shown, `{ index, count, label, sop }`, in every place that names
  the series. `sop` is its first image, also when the place has no image of its own (a plane, a volume, a grid of tiles).
- `view.state().view` is plain JSON with a `version` of its own. A host may read version 1: `SavedView` in the types, and the table in
  [docs/viewer.md](viewer.md#saved-view-1). Taking a member away or giving it another meaning makes version 2; members may be added. With `view.open({ view })` the series and the image, the window,
  zoom, pan, rotation and flips, a plane with its slab, a 3D view with its camera, preset and crop, a slide's view, and the colour map
  and the series fused over it (which one, colour map, opacity, window) are there again, and the segmentations that were on (feature `study-objects`). A fused series that isn't here or isn't the
  same patient's is left out, and `"fusion"` is missing. Of a view of another `version` only the image is opened, and `"version"` is
  missing. What it is of is shown exactly or not at all: an image, series or study that isn't here, or that the reference names
  otherwise, opens nothing, so it never shows another study's or patient's images. Nor does a plane or camera whose series is in
  another frame of reference now, or from which nothing of the volume can be seen: `"plane"` or `"camera"` is missing then. How it was shown is restored part by part: an
  older or damaged one doesn't throw, and `onMissing(parts)` names what couldn't be.
- `annotations.list()` says where each is: `study`, `series`, `sop`, `frame`, `points` in image pixels and `patient` in mm. Each of its
  numbers is there twice: as measured, with a UCUM unit, and in `shown` as the label on the image has it, so that what a host
  writes is what the reader saw: `{ name: "length", value: 32.04, unit: "mm", shown: { text: "3.2 cm", value: 3.2, unit: "cm" } }`.
- `presentationState` of an annotation is the SOP Instance UID of the presentation state it is saved in now (on a slide, of the
  slide measurement SR), absent while it is unsaved (also after a change, until the next save). One in a plane has `view`, the view it was drawn in, for `view.open({ view })`;
  one on an image has `sop` and `frame`.
- `annotations.toDicom({ ids?, coordinates3d? })` gives measurements as SR content (Measurement Groups of TID 1500, in the DICOM JSON
  Model) for a report that the host writes itself, with the images they refer to. `trackingUid` of an annotation is the Tracking Unique
  Identifier it has there, and in what the viewer saves ([docs/viewer.md](viewer.md#measurements-for-a-report)).
- A number in `annotations.list()` is of the image that is here now. While it is waited for, or after it was withdrawn, replaced
  or failed, `state` says so and there is none; `value` stays the viewer's text. A replaced image goes from `"replaced"` to
  `"waiting"` to `"ready"`; `"withdrawn"` is only one that was taken away.
- A region's statistics have the number and unit that the viewer shows and saves: SUV by body weight where it can be worked out,
  else the stored unit, by the header of now. `approximate` (not of every pixel), `clipped` (part of the region is outside the image)
  and `atDetector` (a size that isn't the patient's) are said apart.
- `segmentations`: what a call makes or changes is one step of the reader's undo, and what is refused has changed nothing: the error's
  `code` is one of `DV_SEG_...` (§11). An extension changes only what it made itself. The page changes what no extension has: what it made itself and what the reader drew.
  Neither changes a locked segment, nor removes a segmentation with one. The reader can edit all of it but what is `readOnly`. When the extension ends, what it made is the reader's. A mask names its frames, by SOP Instance UID and frame, and has the
  size of its picture; the encodings are in [docs/viewer.md](viewer.md#masks-from-code).
- `parametricMaps`: a call that is refused has changed nothing, and the error's `code` is one of `DV_PM_...` (§11). Anybody may change how a map is shown; an extension removes
  only what it made itself, and the page what no extension has. The unit of a new map has to be given, `null` for none. It is saved with the reader's own work (kind `pm`) unless `keep` is `false`.
- `objects.setShown` turns a presentation state, key images or a document on in the active pane. Presentation states and key images go off in every pane; a document can't be
  turned off (`false`): something else is shown instead. The rest is on or off in all. It resolves with whether it is so now, and never rejects because of the study: `canShow` is false, with a `reason`, of what can't be shown. The objects are the study's: none can be added or removed here.
- `on` tells after what changed can be read, once for a turn, and only when it reads otherwise than before. It ends when the
  session closes and when the next study opens. A listener that throws is an error as any other.
- `"study-opened"` is told once for each study, the first one included, when its state can be read. It is the one subscription
  that a change of study doesn't end. The session's `study-changed` (§8) is something else: objects of the open study.
- `session.close()` resolves with false when the reader stays, and waits for the reader's answer; the reader is asked for an
  extension's objection and for work that no draft can keep (§10.1). `session.close({ ask: false })` asks nobody, and is what a
  host that closes for reasons of its own calls. `session.openStudy` (§7) likewise, with what was registered for
  `"change-study"`. `revoked` (§3.2) asks nobody.
- Extensions stay when the study changes: they are activated once, and their `signal` is the session's. Panels are unmounted with
  the study and mounted again with the next one.

## 10. Saving and persistent objects

Everything the reader makes is a DICOM object built by the viewer: measurements (GSPS), key images (KOS), registrations (REG), saved
images (SC), reports (SR, PDF). Where they go is the host's `StudySink`: its own storage first, its server, or a folder.

### 10.1 Storing

`store()` is `StudySink`'s, with one more outcome:

```ts
store(objects, opts): Promise<{ stored: string[]; queued: string[]; failed: { sopInstanceUid: string; error: string }[] }>;
onStatus?(listener: (s: { sopInstanceUid: string; state: "stored" | "failed"; error?: string }) => void): () => void;
```

- **`otherStudies: true` on the sink: `store()` takes a saved image (`sc`) of another study of the patient**, one that `related()`
  named, by the object's `studyUid`. The image then goes to the study with its modality, or the one the reader chooses in the
  Save menu ([docs/viewer.md](viewer.md#saving)). It stays in the open study's draft until it is settled, so a host with `onStatus`
  tells each new listener the state of these objects too, when the study they were saved from is open. A sink without it is given objects of the open study only.
- **`queued`: safe on this computer, not at the server yet.** The viewer shows "Saving...", also when the study is opened again, treats the work as kept (it doesn't offer
  to save it again), and settles on `onStatus`. Without this a lost connection means lost or doubtful work.
- Saved and queued objects appear in the study at once through `addObjects`. When storage later reports the same SOP Instance UID,
  it replaces the local one and isn't shown twice.
- A queued object that failed is unsaved again, with the reason; the reader can save it again, or discard what is no part of
  other work (an image, a registration). The viewer gives `store()` the same object again, with the same
  SOP Instance UID, so `store()` takes one that it has had before.
- A status may come before `store()` has answered, more than once, or for an object of an earlier session. `stored` is the last word.
- **With `onStatus`, only a status settles an object** in the session in which it was sent: storage may list one that isn't at the
  server yet. Without `onStatus`, storage listing the object settles it.
- **The host tells each new `onStatus` listener the current state of every object it still knows for the open study, `stored`
  included.** What arrived or failed while no viewer was open can't be known otherwise.
- Opened again, a queued object that storage lists, with no status, is shown as stored, without "Saving...". With `onStatus` its
  bytes stay in the draft and a later `failed` makes it unsaved again. They go on `stored`, when a later save has superseded the
  object, or after 7 days.
- What the host says doesn't depend on a clock: `failed` beats a draft's "queued", whatever the times, and only a later `store()` of the
  object is newer than its failure. A `failed` still counts in the session in which the 7 days ended.
- An object that has failed is never settled by a listing. Without `onStatus` the reader is told that storage has it, and decides.
- The objects are in the draft before `store()` is called, and `store()` gets copies of the bytes. An answer or a status that comes
  after the study was closed goes into the draft that is there. A failure of another user's object goes into that user's draft.
- **Which objects are in force** is said by the `supersedes` in the viewer's markers, never by a time. Two computers
  that saved without knowing of each other leave two objects in force. Of measurements both are shown, a mark changed in
  both as two versions, a mark that one of them deleted in neither, also where the other kept it unchanged (every object
  of a save carries what that save deleted, so a save stored in part deletes as much as the whole), and the next save
  replaces both with one object; of key images and registrations the newest is shown, the reader is told once, and the
  next save replaces all; of reports the reader is shown both texts and chooses before anything is saved. So a host must
  not leave out "older" objects of the viewer on its own: it lists what it has (§3.1).
- Closing with something unsaved that no draft can keep (§10.2: the sink keeps none, or writing it failed) asks first; what a
  draft keeps is written to it, and the viewer closes without a question. The draft is written, and waited for up to 5 s, before
  that is decided, while the study takes no more changes; a sink that doesn't answer by then counts as one that failed. From
  the moment the study is being left until it is, or the reader stays, the viewer's windows on other screens take no input and
  say "Keeping your work..."; the viewer's page does the same while the draft is written, and the question there is modal. What
  changed all the same while the question stood is written to the draft once the reader chose to leave, and the reader is asked
  again if that write fails. On
  `revoked` nobody is asked: the draft is written as the viewer goes, and work whose draft can't be written is lost. Closing with something queued doesn't have to ask.
  Opening another study is the same; the work stays the draft of the study that was left.

**When the host saves.** `await session.save()` does what the Save button does (measurements, key images, presentation states, the
report) and settles once everything is stored or queued, or it is known why not. For a host with a step of its own after which the
work has to be in the study:

```js
const { saved, message } = await session.save();
if (!saved) return tell(message); // "1 measurement not saved (...)"
finish(session);
```

- It never rejects. The answer is `{ saved, reason?, message?, stored, queued, failed, skipped, cancelled? }`. The four in the middle
  are lists, empty when there is nothing of it: `stored` and `queued` the SOP Instance UIDs that the sink has stored or queued,
  `failed` what was tried and not kept, `skipped` what can't be saved as it is (a distance measured in a reformatted plane, or
  on a slide when the sink takes no `"sr"`: a slide's measurements are saved as a Comprehensive SR, kind `"sr"`). What is in `failed` or `skipped` is work that isn't in the study. `cancelled` is `true` or not there.
- `saved` is `true` only with nothing in `failed` and `skipped` and not cancelled. Otherwise `reason` is one of `"failed"`,
  `"unsavable"`, `"reader"` (it needs the reader: no name was given, earlier unsaved work was brought in and has to be looked at, there are two
  reports to choose from), `"unavailable"` (no sink, or `allow.save` is off), `"not-open"` and `"changed"` (the reader goes on
  changing it), and `message` says it in a sentence.
- It waits for `session.opened` first. With nothing to save it settles at once. Calls at the same time are one save and get one
  answer; a change made meanwhile is saved too.
- It is about the reader's marks, key images, presentation states and report. A registration or a picture saved as DICOM is stored
  when it is made, and isn't in the answer.
- With measurements comes a measurement report, a Comprehensive SR (TID 1500) of all the reader's in the study, kind `"sr"`, when the sink takes `"sr"` and the
  host has no `reporting` of its own; `config.measurementReport` decides otherwise. A next one replaces it, as with the presentation states.
- `reason` may have more values in a later minor version: a host takes one it doesn't know as "not saved".
- It saves the open study and no other. `save({ study })` for a study that isn't open any more, or one that is left meanwhile, is
  `"not-open"`: that work is in its draft.
- What can't be saved stays with the reader, so a host that goes on all the same loses it or leaves it as a draft: ask the reader.

### 10.2 Drafts

`saveDraft` / `loadDraft`: work not yet saved, per user and study. The host treats a draft as opaque, so its format has a
version, and a newer viewer can read an older one. An older viewer leaves a newer draft alone.
With segments or parametric maps in it a draft has version 3, else 2: an older viewer that knows neither would write it again without them.

**Bytes beside the draft** (1.4). The pixels of drawn segments and the values of unsaved parametric maps don't fit in a draft. A sink with `saveDraftData(studyUid, key, bytes)` and
`loadDraftData(studyUid, key)` keeps them, and the draft names them by `key`, which holds digits, letters, dots and one slash and has
at most 100 characters.
- The bytes are stored before the draft that names them is written. A key is never given other bytes, so a write that is repeated changes nothing.
- `bytes: null` removes them: the viewer asks for it once the draft that it has written names them no more. A window that was closed at the
  wrong moment leaves some that nothing names; a host may drop what no draft of the study has named for a week.
- `loadDraftData` gives the bytes, or `null` where there are none. They are as opaque as the draft, and patient data as it is.
- Without the two methods segments and maps are in no draft, and leaving the study asks first. The viewer's own sinks have them (IndexedDB).
- They are written half a second after a stroke, and can't be as the page goes: `session.unsaved()` is `true` until they are stored.

Several viewers may have one draft open. Every unsaved change in it names the version it was made from, and a deletion
names the version it deleted, so what came after what is told without the clock: no edit is lost and no deletion undone,
and of two changes that don't know of each other both are kept. The viewer reads the draft, merges and writes: a store
that is shared between computers should give `loadDraft` what was last written. A draft may hold only what is remembered
of deletions (for 7 days): it isn't a sign of unsaved work. A report has no such deletion: one that was cleared in one window, while
another window's draft, or one kept beside the stored one, still has its text, may come back.

**What a draft was made from.** `saveDraft(studyUid, draft, { base, last })`: `base` is what the viewer had read or written before,
the very value that `loadDraft` gave or `saveDraft` was given (`null`: there was no draft; `undefined`: the viewer doesn't know what is
stored). Where something else is stored by now, a sink can refuse the write with the code `DV_DRAFT_CHANGED`; the viewer reads, merges
and writes again, up to five times. A sink that ignores the argument replaces what is there, also with an
older one: unsaved work that only the newer draft names is lost then, and with a viewer of an older version in another window that is all segments
and parametric maps in it (an older viewer leaves a newer draft alone only where it has read it). So where a study can be open in two windows, or on two
computers, compare `base` with what is stored, in one step with the write, and refuse a draft that was made from another one.

**The last draft.** A change is written 500 ms after it was made, and a write reads first; a page that goes has no time for that. A sink
that can send something as the page goes says up to which size with `lastDraftMaxBytes` (a `keepalive` request takes less than 64 KiB,
together with the others under way). On `pagehide`, and in a `session.close({ ask: false })` that the host calls in `beforeunload` or
`pagehide`, it is given what no draft has yet, with `last: true`, in that same turn: it sends it before it waits for anything. If
`base` isn't what is stored any more, another window has written meanwhile, and nobody is left to read and merge. The sink then
doesn't refuse it and doesn't replace what is stored, but keeps it beside that; until the next write `loadDraft` gives an array, the
stored draft first (`null`: none), then those kept beside it. The viewer merges them, and its next write, whose `base` is that array,
replaces them all. A `last` draft of `null` whose `base` isn't stored any more is dropped. The page may stay all the same, so an
ordinary write can follow.

A sink without `lastDraftMaxBytes` is never given a `last` draft, and a change of the last moment is lost there. A sink of a host whose
server numbers the states of a draft:

```js
const revisions = new WeakMap(); // a draft, as it was given to or by the viewer -> its revision at the server
const none = new Map(); // study UID -> the revision at which it had no draft
const sink = {
  // ...
  lastDraftMaxBytes: 60000,
  async loadDraft(studyUid) {
    const { revision, drafts } = await (await fetch(`/drafts/${studyUid}`, { cache: "no-store" })).json();
    const draft = drafts.length ? drafts : null; // [the stored one or null, ...those kept beside it]
    if (draft) revisions.set(draft, revision);
    else none.set(studyUid, revision);
    return draft;
  },
  async saveDraft(studyUid, draft, { base, last }) {
    const on = base === undefined ? "unknown" : base ? revisions.get(base) : none.get(studyUid);
    const res = await fetch(`/drafts/${studyUid}?on=${on}${last ? "&last" : ""}`, {
      method: "PUT", body: JSON.stringify(draft), keepalive: !!last,
    });
    if (res.status === 409) throw Object.assign(new Error("another draft is stored"), { code: "DV_DRAFT_CHANGED" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { revision } = await res.json();
    if (draft) revisions.set(draft, revision);
    else none.set(studyUid, revision);
  },
};
// The server, for a write on revision `on`: the one it has -> the draft replaces the stored one and those beside it; another one ->
// with `last` the draft is added beside the stored one, without it 409. Each write that changes something makes a new revision.
```

The sink serves several studies, one after another, so a revision belongs to its study: with the one of another study a write could
replace a draft that another window has stored.

A host's sink that extends one of the viewer's own (`DirectorySink`, `DownloadSink`) and overrides `saveDraft` passes the third
argument on: without it the write replaces whatever is stored.

A request to another origin needs its preflight answered first, which a page that goes doesn't wait for: there the last draft has
to be a simple request (no header or method that asks for one).

`session.unsaved()` says whether the page's end, now, would lose work, for a host's question in `beforeunload`: work that is neither
stored nor in a draft that the sink has confirmed nor one that it can take as the page goes, and a save that is under way. With
`lastDraftMaxBytes` a change of a moment ago brings no question, unless the draft is larger than that (it has the objects that are on
their way, too); without it, it does until its draft is written. Something deleted counts as a change: without a draft that knows of
it, it would be there again. A mark in a viewer without a sink is kept by nothing: while there is one,
`unsaved()` is `true` and `drafted()` `false`. The same goes for work that is only in the draft of a sink whose `draftsOutlivePage` is
`false` (its drafts go with the page, as those of `persistence: "none"`, §2). The browser's own store takes a last draft as long as the browser's storage can be reached. The host asks only when it is `true`:

```js
addEventListener("beforeunload", (event) => { if (session.unsaved()) event.preventDefault(); });
```

`await session.drafted()` writes at once what no draft has yet, also what an earlier write has failed for, and says when that is over:
`true` when all of it is stored or in a draft, `false` when a draft couldn't be written. After `close()` it is about the last write of
the study that was left, too, which it tries again if it has failed; until it has worked the answer is `false`. It waits for another
window's lock (at most 10 s) and for the sink, for ever if that never answers, so a host sets its own limit:

```js
const kept = await Promise.race([session.drafted(), new Promise((resolve) => setTimeout(resolve, 5000, false))]);
```

Until a queued object is settled the draft has it too (as long as §10.1 says). If no draft can be written, the save goes on and the
reader is told to keep the viewer open. `saveDraft` and `loadDraft` should settle: one that doesn't is waited for at most 5 seconds.
After `revoked` the unsaved work is in the draft, whose last write can come just after the event; the host decides whether drafts
outlive it.

### 10.3 Private data

The viewer writes and reads only its own private creator, ContentLabel and coding scheme, in every host. It knows no host's private
tags and there's no setting for them. A host stores the objects as they are and doesn't need to understand what's inside.

Measurements another application saved are shown the way any presentation state is: as graphics, read-only. If some of those were
replaced or deleted by that application's own rules, the host leaves them out of the snapshot (§3.1).

## 11. Packaging

```
dcmnorm-viewer            mount, types
dcmnorm-viewer/prepare    headless: plan, prepare, canDecode, load (§5)
dcmnorm-viewer/hanging    headless: protocols and priors (§6, §9.2)
dcmnorm-viewer/overlay-rules  headless: the rules of the text on the images (§9.1)
dcmnorm-viewer/surface    the page for a second screen (§7)
dcmnorm-viewer/testing    conformance kit
```

- On npm, released together with `dcmnorm-wasm` and `dcmnorm` under one version. The host pins one exact version.
- Ready-built: no bundler, no peer dependencies, no globals. A host that copies the package's folder to its own origin is done; all
  workers, wasm, styles, fonts and images are found relative to the module (`import.meta.url`).
- A second build without ES modules or `fetch`, for pages opened from disk (`file://`).
- It runs under a policy with no `unsafe-inline` or `unsafe-eval` for scripts (`wasm-unsafe-eval` is fine) and no other origins.
- It persists nothing itself when `storage` is given: no IndexedDB, no Cache API, no study data in `localStorage`.
- Baseline: Chromium 121 or later with `storage`, for read-only OPFS handles. Elsewhere `mount` fails with `DV_UNSUPPORTED` and a
  reason. Local files keep their wider support.
- Anything a host can reach is in the types; anything else may change in a patch release.

### Errors

| Code | Meaning |
| --- | --- |
| `DV_CONTRACT_MISMATCH` | Different contract major |
| `DV_UNSUPPORTED` | The browser or GPU lacks something required; `detail` names it |
| `DV_STUDY_NOT_FOUND`, `DV_ACCESS_DENIED` | Thrown by the host from `open`; shown as they are |
| `DV_STORAGE_FAILED` | The host's storage failed; may be retried |
| `DV_DATA_PENDING` | A read beyond `available`: wait, don't fail |
| `DV_DATA_DAMAGED` | Complete, but can't be read as DICOM |
| `DV_CODEC_UNSUPPORTED` | Readable, but no decoder for it; `detail` is the transfer syntax |
| `DV_LOAD_FAILED` | A script, the styles or the decoder of the viewer could not be loaded: `mount` rejects, or the preparer's functions throw (5.1); may be retried |
| `DV_WORKERS_UNAVAILABLE` | No decode worker could be started (opening, where the study has no prepared index; preparing, 5.1), or two failed at the same step of opening: not the host's storage's fault, may be retried |
| `DV_PLAN_MISMATCH` | The files are not what their headers said when the item was planned (5.1): plan again |
| `DV_ASSET_INVALID` | A prepared asset is cut short or damaged (5.1): drop it |
| `DV_SEG_GRID` | Of the calls that change segmentations (§9.3): the sizes, frames or images don't fit, or there is no such segment |
| `DV_SEG_ENCODING` | The same: the data isn't what its encoding says, or can't be read |
| `DV_SEG_LABEL` | The same: the label or the source of a segment can't be used |
| `DV_SEG_LOCKED` | The same: it is read-only, locked or another extension's, or the page holds another user's unsaved segments |
| `DV_SEG_LIMIT` | The same: there is no room in memory for more |
| `DV_PM_GRID` | Of the calls that make and show parametric maps (§9.3): the size, the frames or the images don't fit, or there is no such map |
| `DV_PM_VALUES` | The same: the values, or what is said of them, can't be used, or can't be read |
| `DV_PM_LOCKED` | The same: it is an object of the study, or another extension's, or the page holds another user's unsaved maps |
| `DV_PM_LIMIT` | The same: there is no room in memory for more |

### Conformance kit

An in-memory `StudyStorage` that can be told to deliver late, out of order, partially, with lost and repeated events, with
failures, and with a revision change in the middle; and a suite for a host's real storage. The viewer's CI runs the first, the
host's CI runs both. What a host doesn't have to have (a prepared store: 4 and 5) is told as not checked without it. At least:

1. Layout from headers alone, then images in any order of arrival.
2. Every event lost: the study still completes.
3. A multi-frame object shown while partial.
4. Prepared and unprepared opening draw identical pixels, for every supported transfer syntax.
5. An asset with an old format, `content` or `headerContent` is never used. So a host prepares again what a new version has another format of:
   since 0.64.0 that is everything. An `index/1` may say that a file with unknown VRs can't be read, and a `thumb/1`, `frames/1` or
   `volume/1` of JPEG Lossless or JPEG-LS images may have values that were cut off to BitsStored.
6. Objects added while open: panes and measurements stay.
7. `revoked` clears every window and releases every file.
8. Changing study never shows two patients, including when a surface is slow.
9. After `close()` no file handle is left open, and a second `mount` works.
10. `queued` objects survive a reload and are never shown twice.
11. Every key of `config`, every store method and every extension point, each with one test that uses it from outside.

## 12. Codecs

The host has no server-side fallback for images: **what the viewer can't decode, the user can't see.** What a host without a
server fallback can rely on:

| | State |
| --- | --- |
| Native, RLE, JPEG (8/12-bit, lossless), JPEG-LS, JPEG 2000, HTJ2K, JPEG XL | Works |
| JPEG 2000 speed | 576 ms per 8 MP 16-bit frame, 8 times HTJ2K (open, §13) |
| MPEG-2, H.264 | Works (open, §13) |
| HEVC | Works; what is refused is found when the stream is read ([cli.md](cli.md#video-transfer-syntaxes)) |
| Deflated transfer syntax | Works, read whole: it can't be shown while partial |
| Encapsulated PDF, structured reports | Works |
| **Registering a prior to the current study** | In the wasm build: `estimateTranslation` and `registerVolumes`, with the same results as the native build, and `writeSpatialRegistration` for the result; run in a worker of its own |

`DV_CODEC_UNSUPPORTED` is knowable from the header, so the host can act before anyone opens the study:
`canDecode(header, transferSyntax?): true | { code, detail }` in the headless library. The transfer syntax is the
`InstanceState`'s: a DICOM JSON header has no File Meta to say it.

## 13. Open points

Not part of the contract; work that may change numbers above, not shapes.

1. Is DICOM JSON per instance fast enough to turn into the viewer's model for a 5,000-instance study, or should `index` assets
   be the normal route and headers only the first-contact one? Both work; neither is measured at that size.
2. JPEG 2000 speed: no target agreed yet. To be set after measuring a SIMD build.
3. MPEG-2 and H.264: to be tried on a range of real GPUs and real device files.

Settled by the build: `frames` slabs hold up to 16 MiB, at least one frame each (§5.2); the preparer uses the viewer's own
decode workers (§5.1); the viewer's classic scripts run behind `mount` as they are; §9 fits the toolbar (extensions' buttons
go into "More tools" where there is no room).
