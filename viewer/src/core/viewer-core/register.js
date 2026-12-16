// What the viewer's page scripts (src/viewer/) use of viewer-core, as a global: they are plain scripts and can't import
// it. The page loads this module with them, so it has run before a study opens.
import * as seriesParts from "./series-parts.js";

globalThis.DVSeriesParts = seriesParts;
