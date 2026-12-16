// Loads the viewer's scripts, once per page: SCRIPTS in this order (classic scripts, which share the globalThis.DV
// object and their own DV* names), from addresses relative to this module, and the ES modules they use (they register
// DV* names too).
import "../core/viewer-core/register.js"; // DVSeriesParts, which study-store.js needs
import "../core/providers/index.js";
import "../core/decode/wasm-source.js";
import "../core/objects/index.js";
import "../core/sinks/index.js";
import "../core/movie/movie-encoder.js";
import "../config/apply.js"; // DV.viewerConfig, which the scripts ask
import "../extensions/page.js"; // DV.viewerExtensions, the same
import { $ } from "./jquery-private.js";

const SCRIPTS = [
  "../viewer/lib/page.js",
  "../viewer/lib/html-escape.js",
  "../viewer/lib/utils.js",
  "../viewer/lib/cache-manager.js",
  "../viewer/private-tags.js",
  "../viewer/study-source.js",
  "../viewer/session-source.js",
  "../viewer/gpu-volume-renderer.js",
  "../viewer/tile-layer.js",
  "../viewer/slide-model.js",
  "../viewer/slide-viewport.js",
  "../viewer/slide-hud.js",
  "../viewer/tile-grid.js",
  "../viewer/tile-mode.js",
  "../viewer/gpu-fusion.js",
  "../viewer/pane-video.js",
  "../viewer/study-store.js",
  "../viewer/series-panel.js",
  "../viewer/orientation-cube.js",
  "../viewer/transfer-functions.js",
  "../viewer/volume-view.js",
  "../viewer/volume-panel.js",
  "../viewer/colormaps.js",
  "../viewer/suv.js",
  "../viewer/mpr-controller.js",
  "../viewer/frame-registry.js",
  "../viewer/pane-link-geometry.js",
  "../viewer/registration-controller.js",
  "../viewer/pane-link-controller.js",
  "../viewer/pixel-probe.js",
  "../viewer/fusion.js",
  "../viewer/histogram-panel.js",
  "../viewer/view-state.js",
  "../viewer/measurements.js",
  "../viewer/display-geometry.js",
  "../viewer/hooks.js",
  "../viewer/identity.js",
  "../viewer/measurement-save.js",
  "../viewer/pdf-document.js",
  "../viewer/date-format.js",
  "../viewer/documents-window.js",
  "../viewer/wheel-series.js",
  "../viewer/viewport-controller.js",
  "../viewer/movie-save.js",
  "../viewer/viewport-grid.js",
  "../viewer/viewport-context-menu.js",
  "../viewer/viewport-kinds.js",
  "../viewer/key-images.js",
  "../viewer/findings-panel.js",
  "../viewer/study-save.js",
  "../viewer/report-tab.js",
  "../viewer/hanging-protocol.js",
  "../viewer/hanging-protocol-client.js",
  "../viewer/hanging-dialogs.js",
  "../viewer/toolbar-overflow.js",
  "../viewer/toolbar-mirror.js",
  "../viewer/host-station.js",
  "../viewer/surface-manager.js",
  "../viewer/hanging-controller.js",
  "../viewer/layout-state.js",
  "../viewer/session-events.js",
  "../viewer/branding.js",
  "../viewer/open-shell.js",
  "../viewer/viewer-main.js",
  "../start.js",
];

let loading = null;

/** @returns {Promise<void>} once every script has run; `host` is the element the <script> elements are in meanwhile. */
export function loadScripts(host) {
  if (loading) return loading;
  // The local viewer unless the page says otherwise: no server, no session, memory only.
  if (globalThis.DV_MODE === undefined) globalThis.DV_MODE = "local";
  globalThis.DV.$ = $;
  const elements = [];
  loading = Promise.all(
    SCRIPTS.map(
      (path) =>
        new Promise((resolve, reject) => {
          const script = document.createElement("script");
          script.async = false; // in order
          script.onload = resolve;
          script.onerror = () => reject(new Error(`the viewer's ${path} could not be loaded`));
          script.src = new URL(path, import.meta.url).href;
          elements.push(script);
          host.appendChild(script);
        }),
    ),
  ).then(
    () => elements.forEach((script) => script.remove()),
    (error) => {
      elements.forEach((script) => script.remove());
      loading = null; // the next mount tries again
      throw error;
    },
  );
  return loading;
}
