# SafeBridge reader hand-off: reading what the dcmnorm Viewer writes

This note is for the SafeBridge repository. Nothing in SafeBridge is changed from here: the patch below is applied there,
by hand, when SafeBridge takes it. It is written against SafeBridge commit `b7e3ed3dd339`, the commit the viewer was
ported from ([`viewer/PORTED_FROM.md`](../viewer/PORTED_FROM.md)). Paths are under SafeBridge's `src/web/sb-website/`.

The second half describes what SafeBridge gives the viewer when it hosts it: a sink, an identity and its own hook
listeners ([`viewer.md`](viewer.md), "Embedding: the host API").

## What differs today

The viewer saves measurements the way SafeBridge does, with three names changed:

| | SafeBridge | dcmnorm Viewer |
| --- | --- | --- |
| Private creator | `SAFEBRIDGE` at `(0099,0020)` | `DCMNORM VIEWER` at `(0099,0020)` |
| Measurement records (UT JSON) | `(0099,2010)` | `(0099,2010)` |
| Supersede marker (UT JSON) | `(0099,2011)` | `(0099,2011)` |
| GSPS ContentLabel | `SB_MEASURE` | `DV_MEASURE` |

The record JSON (`{v: 1, saveId, savedAt, by, series, measurements[]}`) and the marker (`{v: 1, user, set, supersedes,
savedAt, empty?}`) are SafeBridge's schemas, unchanged.

SafeBridge's reader checks the ContentLabel for `SB_MEASURE` only, so it does not read the viewer's GSPS as measurements
(they show only as presentation states), and its supersede logic does not take a `DV_MEASURE` object's owner from its
records when the object has no marker.

**Why the patch is small.** The viewer writes its creator at `(0099,0020)`, the slot SafeBridge uses, so its records and
marker sit at exactly the tags SafeBridge's reader already looks at. Only the label check has to change. The patch also
makes the reader find the block through the creator rather than by slot (DICOM PS3.5 7.8.1), as the viewer's reader does;
that keeps it right for an object whose creator was moved to another slot by some other tool.

## The patch

### 1. Add `js/viewer/private-tags.js`

Copy the viewer's `viewer/src/viewer/private-tags.js` with two edits:
- the global is `SBPrivateTags` (it is `DVPrivateTags` in the viewer);
- `CREATORS` lists SafeBridge's creator first: `["SAFEBRIDGE", "DCMNORM VIEWER"]`.

It is a classic script with a `module.exports` guard, like the others in `js/viewer/`. Load it before `study-store.js` in
every page that loads that script (`local/index.html`, `portal/index.html`, `portal/viewer.html`):

```html
<script src="../js/viewer/private-tags.js"></script>
<script src="../js/viewer/study-store.js"></script>
```

What it gives the two readers below: `privateText(dataset, element)` (the text of element `element` of the first listed
creator's block, or `null`), `ELEMENT_RECORDS` (`0x10`) and `ELEMENT_MARKER` (`0x11`).

**Caution: SafeBridge's other `SAFEBRIDGE` block.** SafeBridge's QIDO study rows carry a `SAFEBRIDGE` creator at
`(0099,0010)` too, with server fields at `(0099,10xx)` (`studies/qido.js`; `reading.js` reads `(0099,1010)` as the reading
state). The creator lookup takes the lowest block of the first listed creator, so a dataset holding `SAFEBRIDGE` at both
`(0099,0010)` and `(0099,0020)` would be read at `(0099,1010)` / `(0099,1011)`: the reading state, not the records and the
marker. The rows are study-level and the GSPS instances carry only `(0099,0020)`, so the readers below are right as long as
they get instance metadata only. Never pass them a study row, or an instance merged with its study row. When porting, run
the ported test and one real SafeBridge instance-metadata response through `recordsFromMetadata` to confirm it.

### 2. `js/viewer/measurement-save.js`

```diff
 (function (root, factory) {
-  if (typeof module === "object" && module.exports) module.exports = factory(require("./measurements"), require("./study-store").supersededSopUids);
-  else root.SBMeasurementSave = factory(root.SBMeasurements, root.supersededSopUids);
-})(typeof globalThis !== "undefined" ? globalThis : this, function (Measurements, supersededSopUids) {
+  if (typeof module === "object" && module.exports) module.exports = factory(require("./measurements"), require("./study-store").supersededSopUids, require("./private-tags"));
+  else root.SBMeasurementSave = factory(root.SBMeasurements, root.supersededSopUids, root.SBPrivateTags);
+})(typeof globalThis !== "undefined" ? globalThis : this, function (Measurements, supersededSopUids, PrivateTags) {
   "use strict";

-  const CONTENT_LABEL = "SB_MEASURE";
-  const JSON_TAG = "00992010";
+  const CONTENT_LABEL = "SB_MEASURE"; // what SafeBridge writes
+  const CONTENT_LABELS = [CONTENT_LABEL, "DV_MEASURE"]; // what it reads: its own and the dcmnorm Viewer's
+  const JSON_TAG = "00992010"; // kept for compatibility (exported); the records are read through the creator (private-tags.js)
```

```diff
   function parseStored(inst) {
-    if (!isObj(inst) || firstString(inst.ContentLabel) !== CONTENT_LABEL) return null;
-    const el = inst[JSON_TAG];
-    const raw = isObj(el) ? el.Value : el;
-    const text = Array.isArray(raw) ? raw[0] : raw;
+    if (!isObj(inst) || !CONTENT_LABELS.includes(firstString(inst.ContentLabel))) return null;
+    const text = PrivateTags.privateText(inst, PrivateTags.ELEMENT_RECORDS);
     if (typeof text !== "string") return null;
```

`CONTENT_LABEL` and `JSON_TAG` stay, and stay exported, for compatibility with code that imports them. The reader no
longer uses `JSON_TAG` (it finds the records through the creator), and SafeBridge's writer never did: the server builds
its GSPS itself.

### 3. `js/viewer/study-store.js`

```diff
-const WORKSPACE_MARKER_TAG = "00992011";
+// The marker is element 0x11 of the creator's block ((0099,2011) as SafeBridge writes it), found through the creator.
+const MEASURE_LABELS = ["SB_MEASURE", "DV_MEASURE"];
+// private-tags.js: the global in the page, the module under node.
+const _privateTags = typeof SBPrivateTags !== "undefined" ? SBPrivateTags : typeof require === "function" ? require("./private-tags.js") : null;

-function privateJson(inst, tag) {
-  const el = inst ? inst[tag] : null;
-  const raw = el && typeof el === "object" && !Array.isArray(el) ? el.Value : el;
-  const text = Array.isArray(raw) ? raw[0] : raw;
+function privateJson(inst, element) {
+  const text = inst ? _privateTags.privateText(inst, element) : null;
   if (typeof text !== "string") return null;
```

```diff
 function workspaceMarkerOf(inst) {
-  const m = privateJson(inst, WORKSPACE_MARKER_TAG);
+  const m = privateJson(inst, _privateTags.ELEMENT_MARKER);
   return m && m.v === 1 && Array.isArray(m.supersedes) ? m : null;
 }
```

```diff
-      } else if (String(Array.isArray(inst.ContentLabel) ? inst.ContentLabel[0] : inst.ContentLabel || "").trim() === "SB_MEASURE") {
-        const stored = privateJson(inst, "00992010");
+      } else if (MEASURE_LABELS.includes(String(Array.isArray(inst.ContentLabel) ? inst.ContentLabel[0] : inst.ContentLabel || "").trim())) {
+        const stored = privateJson(inst, _privateTags.ELEMENT_RECORDS);
         if (stored && stored.by) owners.set(sop, String(stored.by).toLowerCase());
```

Also update the comment above it ("a `SB_MEASURE` GSPS of that user") to name both labels.

### 4. The test to port

Port the viewer's `viewer/test/compat.test.js` in reverse, as `test/compat-dcmnorm-viewer.test.js`:
- a `DV_MEASURE` GSPS with creator `DCMNORM VIEWER` at `(0099,0020)` reads through `recordsFromMetadata`, with its owner;
- a creator in another slot (`(0099,0010)`, records at `(0099,1010)`) reads too, for either creator;
- a GSPS of another creator is ignored;
- a marker at `(0099,2011)` of either creator supersedes the same user's object of either creator
  (`supersededSopUids`, and `recordsFromMetadata` keeps only the newer one);
- the `SB_MEASURE` / `SAFEBRIDGE` cases still pass unchanged (`test/measurement-save.test.js`,
  `test/virtual-series.test.js`).

The viewer's test builds each GSPS as `writeJson` writes it and `readJson` reads it back (the flat metadata form); the
same works with SafeBridge's vendored dcmnorm-wasm.

## Hosting the viewer: the sink, the identity and the hooks

When SafeBridge runs the dcmnorm Viewer, it starts it with its own source and plugs in the three pieces below
(`DcmnormViewer.start({ source, sink, plugins: { identity, ... } })`).

### A "server" StudySink

The viewer builds every object (DICOM Part 10 bytes) in the browser; the sink only stores bytes. A SafeBridge sink:

```js
const serverSink = {
  kind: "server",
  capabilities: new Set(["gsps", "kos", "sc", "reg", "sr", "pdf"]), // what the server accepts; leave out what it doesn't
  async store(objects, { supersedes = [], signal } = {}) {
    // objects: [{kind, sopInstanceUid, studyUid, seriesUid, bytes, suggestedPath}]
    // POST the bytes to a STOW-like route (or keep the JSON route at first); never reject:
    // -> { stored: [sopInstanceUid], failed: [{ sopInstanceUid, error }] }
  },
  // saveDraft / loadDraft: optional. Left out, the viewer keeps no draft (SafeBridge's working sets can take that role).
};
```

- `capabilities` is a `Set`, tested with `capabilities.has(kind)`. A kind left out hides its UI in the viewer.
- `store()` never rejects: each object is in `stored` or in `failed`, with a reason the viewer's status line shows.
- `supersedes` is passed through: the union of the marker supersede lists of the objects in that call. The markers are
  inside the objects already, so the server may ignore it; if it acts on it (hides old objects), it must do so only for
  objects it actually stored.
- Saved objects show at once when the source can `addObjects`; a remote source without it shows them on the next open.

### The identity plugin

```js
plugins: {
  identity: {
    current: () => ({ name: user.displayName, id: user.username }), // or a Promise of it
  },
}
```

The viewer's key for a user is `(id || name).toLowerCase()`: the marker's `user` and the records' `by`. Mapping the
SafeBridge user id to `id` makes it the same lower-cased user id SafeBridge's own markers and records carry, so a user's
objects are theirs on both sides and supersession works across them. The display name goes into the objects and the
"Saving as" line. Without `set()` the viewer offers no "Change…" for the name.

### Its own listeners: `DVHooks.add`

The viewer hands the user's measurements and key images over on every change:

```js
const off = DVHooks.add("onMeasurementsChanged", (records) => { /* e.g. the working set */ });
DVHooks.add("onKeyImagesChanged", (list) => { /* ... */ });
```

Use `DVHooks.add` (and `DVHooks.call` to run them), not an assignment read back and called: a direct call of an assigned
hook skips the listeners added with `add()`.

## Not needed for reading

- The report's private concept codes differ: the viewer uses scheme `99DV` / `DV-*`, SafeBridge `99SB` / `SB-*`, for the
  same measurements. Nothing reads them, so the patch leaves them alone.
- The viewer's KOS, SR, Secondary Capture, Encapsulated PDF and REG objects are standard DICOM and show as such. Their
  markers are at `(0099,2011)`, the tag SafeBridge already reads, so it already hides the ones a newer save of the same
  user supersedes; with the patch it finds the marker through the creator.
