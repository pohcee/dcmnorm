// The build without ES modules, for a page opened from disk (scripts/build-package.mjs, docs/viewer.md "A page opened
// from disk"): what src/index.js exports, as the global DcmnormViewer.
import { CONTRACT, load, mount } from "../index.js";

globalThis.DcmnormViewer = Object.freeze({ CONTRACT, load, mount });
