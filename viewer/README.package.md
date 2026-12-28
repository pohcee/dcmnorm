# dcmnorm-viewer

A DICOM viewer for the browser, on [dcmnorm](https://github.com/pohcee/dcmnorm) compiled to WebAssembly. It shows 2D
series, MPR and 3D, fusion, slides (DICOM, or the scanners' own SVS, NDPI, TIFF, OME-TIFF, SCN and BIF files), videos and PDFs,
with measurements, hanging protocols and saving as DICOM. Files are
read and decoded in the page's own workers; the viewer itself sends nothing anywhere: what is saved goes to the `sink` you
give it, or to the person's own disk.

It is **not for diagnostic use**.

It speaks English, or Spanish (Latin America) with `mount(element, { config: { language: "es-419" } })`; a host can give its
own translations too ([Languages](https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md#languages)).

```html
<div id="viewer" style="height: 100vh"></div>
<script type="module">
  import { mount } from "./vendor/dcmnorm-viewer/index.js"; // this folder, as it is
  const session = await mount(document.querySelector("#viewer"));
</script>
```

There is nothing to build and nothing else to install. Copy the folder to your own origin, anywhere on it: every file it
needs is found relative to its modules.

**Keep it out of your bundle.** A bundler moves the modules away from the files they ask for (scripts, styles, workers,
the WebAssembly), so import `index.js`, `prepare.js` and `labeling.js` from the address the folder is served at, with an import map or
an import that your bundler leaves alone (`external`). Only `dcmnorm-viewer/hanging` asks for nothing: it can be bundled.

The names are:

| | |
| --- | --- |
| `dcmnorm-viewer` (`index.js`) | `mount`: the viewer in an element of your page |
| `dcmnorm-viewer/prepare` (`prepare.js`) | makes what a study needs before anyone opens it, without a viewer |
| `dcmnorm-viewer/labeling` (`labeling.js`) | the viewer for labelers: a task with instructions, labels and questions, and the result as JSON |
| `dcmnorm-viewer/model` (`model.js`) | small copies of many images to a model of yours, and its answers |
| `dcmnorm-viewer/hanging` (`hanging.js`) | hanging protocols and priors without a viewer, in Node too |
| `dcmnorm-viewer/surface` (`surface.js`, `surface/index.html`) | the page for a window on another screen, which your `station` opens: loading it makes the document a surface |
| `dcmnorm-viewer/testing` (`testing.js`) | for your tests: a storage to play the host with, and a suite to run over your own |
| `classic/` | the viewer as a plain script, for a page opened from disk (`file://`) |

Anything that isn't in the types (`*.d.ts`) may change in any release. Pin one exact version.

- [How to embed it](https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md#embedding-the-host-api)
- [Labeling](https://github.com/pohcee/dcmnorm/blob/main/docs/viewer.md#labeling), and its [demo](https://pohcee.github.io/dcmnorm/labeling/)
- [The contract between the viewer and its host](https://github.com/pohcee/dcmnorm/blob/main/docs/viewer-host-contract.md)

Apache-2.0. What else it contains, and under which licences: [NOTICE](NOTICE).
