// Loads the viewer's scripts, once per page: SCRIPTS in this order (classic scripts, which share the globalThis.DV
// object and their own DV* names), from addresses relative to this module, and the ES modules they use (they register
// DV* names too).
import "../core/viewer-core/register.js"; // DVSeriesParts, which study-store.js needs
import "../core/providers/index.js";
import "../core/decode/wasm-source.js";
import "../core/storage/storage-source.js";
import "../core/objects/index.js";
import "../core/sinks/index.js";
import "../core/movie/movie-encoder.js";
import "../config/apply.js"; // DV.viewerConfig, which the scripts ask
import "../extensions/page.js"; // DV.viewerExtensions, the same
import "../extensions/saved-state.js"; // DV.createSavedStates
import "../reading/session.js"; // DV.createReading
import "../use-recording/recorder.js"; // DV.createUseRecording
import { $ } from "./jquery-private.js";
import { watchSilence } from "../core/waiting.js";
import { loadFailed, nameOf, preload } from "./loading.js";

const SCRIPTS = [
  "../viewer/lib/page.js",
  "../viewer/lib/html-escape.js",
  "../viewer/lib/utils.js",
  "../viewer/lib/cache-manager.js",
  "../viewer/private-tags.js",
  "../viewer/study-source.js",
  "../viewer/study-views.js",
  "../viewer/shown-picture.js",
  "../viewer/session-source.js",
  "../viewer/gpu-volume-renderer.js",
  "../viewer/tile-layer.js",
  "../viewer/slide-model.js",
  "../viewer/slide-link.js",
  "../viewer/slide-viewport.js",
  "../viewer/slide-hud.js",
  "../viewer/slide-tray-model.js",
  "../viewer/slide-tray.js",
  "../viewer/tile-grid.js",
  "../viewer/tile-mode.js",
  "../viewer/gpu-fusion.js",
  "../viewer/pane-video.js",
  "../viewer/study-store.js",
  "../viewer/diagnostics.js",
  "../viewer/study-patient-box.js",
  "../viewer/object-list.js",
  "../viewer/series-panel.js",
  "../viewer/sidebar-width.js",
  "../viewer/load-status.js",
  "../viewer/study-arrival.js",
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
  "../viewer/time-points.js",
  "../viewer/pixel-probe.js",
  "../viewer/fusion.js",
  "../viewer/colour-state.js",
  "../viewer/histogram-panel.js",
  "../viewer/view-state.js",
  "../viewer/measurements.js",
  "../viewer/cad-marks.js",
  "../viewer/overlay-planes.js",
  "../viewer/study-objects.js",
  "../viewer/segmentation-model.js",
  "../viewer/segmentation-contours.js",
  "../viewer/segmentation-mask.js",
  "../viewer/segmentation-space.js",
  "../viewer/segmentation-values.js",
  "../viewer/segmentation-slide.js",
  "../viewer/segmentation-shapes.js",
  "../viewer/segmentation-surfaces.js",
  "../viewer/segmentation-store.js",
  "../viewer/segmentation-edit.js",
  "../viewer/segmentation-shapes-draw.js",
  "../viewer/value-blocks.js",
  "../viewer/parametric-map-store.js",
  "../viewer/parametric-map-layer.js",
  "../viewer/segmentation-layer.js",
  "../viewer/gpu-segments.js",
  "../viewer/gpu-maps.js",
  "../viewer/gpu-surfaces.js",
  "../viewer/segmentation-volume.js",
  "../viewer/segmentation-shapes-tool.js",
  "../viewer/segmentation-tools.js",
  "../viewer/display-geometry.js",
  "../viewer/hooks.js",
  "../viewer/identity.js",
  "../viewer/record-versions.js",
  "../viewer/measurement-save.js",
  "../viewer/pdf-document.js",
  "../viewer/date-format.js",
  "../viewer/documents-window.js",
  "../viewer/wheel-series.js",
  "../viewer/touch-input.js",
  "../viewer/time-curve.js",
  "../viewer/time-volumes.js",
  "../viewer/time-browse.js",
  "../viewer/viewport-controller.js",
  "../viewer/movie-save.js",
  "../viewer/viewport-grid.js",
  "../viewer/viewport-context-menu.js",
  "../viewer/viewport-kinds.js",
  "../viewer/key-images.js",
  "../viewer/findings-panel.js",
  "../viewer/segmentation-codes.js",
  "../viewer/segmentation-panel.js",
  "../viewer/parametric-map-panel.js",
  "../viewer/study-outbox.js",
  "../viewer/draft-merge.js",
  "../viewer/measurement-report-part.js",
  "../viewer/measurement-part.js",
  "../viewer/key-image-part.js",
  "../viewer/report-part.js",
  "../viewer/segmentation-pack.js",
  "../viewer/segmentation-part.js",
  "../viewer/parametric-map-own.js",
  "../viewer/study-save.js",
  "../viewer/report-tab.js",
  "../viewer/body-parts.js",
  "../viewer/hanging-protocol.js",
  "../viewer/hanging-save.js",
  "../viewer/hanging-look.js",
  "../viewer/hanging-protocol-client.js",
  "../viewer/protocol-changes.js",
  "../viewer/saved-states-client.js",
  "../viewer/hanging-files.js",
  "../viewer/hanging-dialogs.js",
  "../viewer/settings-file.js",
  "../viewer/toolbar-overflow.js",
  "../viewer/toolbar-mirror.js",
  "../viewer/host-station.js",
  "../viewer/surface-manager.js",
  "../viewer/hanging-controller.js",
  "../viewer/layout-state.js",
  "../viewer/session-events.js",
  "../viewer/load-events.js",
  "../viewer/branding.js",
  "../viewer/open-shell.js",
  "../viewer/viewer-main.js",
  "../start.js",
];

// The loading under way, or done: {promise, hosts, host, holder, move, isRunning}. hosts: the element of each who
// waits. holder: what is on the page meanwhile is in it, in `host`, one of them. move: an AbortController, ends the
// requests.
let loading = null;
let mustReload = null; // the Error of scripts that are on the page and can still run
let ran = 0; // how many of SCRIPTS have run, each after all before it

// A script whose element is on the page runs whenever it comes, also when nobody waits for it any more, over a viewer
// that is open by then; taken off the page it runs all the same. So the files are loaded first, which can be ended, and
// only when all of them are there do they run. `script-src` covers both.
async function loadAndRun(mine) {
  const urls = SCRIPTS.slice(ran).map((path) => new URL(path, import.meta.url).href);
  let addresses = null;
  while (!addresses) {
    const { signal } = mine.move;
    mine.host.append(mine.holder);
    try {
      addresses = await preload(urls, "script", mine.holder, { signal });
    } catch (error) {
      // Off the page with its host, and there is another.
      if (!signal.aborted || !mine.hosts.size) throw error;
    }
  }
  mine.isRunning = true;
  await run(addresses, mine.holder);
}

// They are there, and run one after the other.
function run(addresses, holder) {
  const first = ran;
  return new Promise((resolve, reject) => {
    // The browser let go of one and asks for it again, and nothing comes: it and those after it can still run.
    const onSilent = () => {
      mustReload = loadFailed("the viewer's scripts stopped half way: the page has to be reloaded");
      reject(mustReload);
    };
    const watch = watchSilence({ onSilent });
    let bad = null;
    addresses.forEach((src, i) => {
      const answered = (isLoaded) => () => {
        watch.heard();
        if (!isLoaded) bad = bad || loadFailed(`the viewer's ${nameOf(src)} could not be loaded`);
        else if (!bad) ran = first + i + 1;
        if (i < addresses.length - 1) return;
        watch.stop();
        if (bad) reject(bad);
        else resolve();
      };
      const script = document.createElement("script");
      script.async = false; // in order
      holder.append(Object.assign(script, { src, onload: answered(true), onerror: answered(false) }));
    });
  });
}

// One who waits has gone, or its element has.
function moveOn(mine) {
  if (mine.isRunning || (mine.hosts.has(mine.host) && mine.holder.isConnected)) return;
  const [next] = [...mine.hosts].reverse();
  if (next) mine.host = next;
  else if (loading === mine) loading = null;
  const { move } = mine;
  mine.move = new AbortController();
  move.abort();
}

/**
 * Loads the viewer's scripts, once. host: an element for what is on the page meanwhile. signal: whoever gave it doesn't
 * wait any more; when nobody does, the loading ends.
 * @returns {Promise<void>} once every script has run. Rejects (DV_LOAD_FAILED, loading.js) when one can't be loaded;
 * the next call tries again.
 */
export function loadScripts(host, signal = null) {
  if (mustReload) return Promise.reject(mustReload);
  if (loading && loading.isRunning) return loading.promise;
  if (loading) {
    loading.hosts.add(host);
    moveOn(loading);
  } else {
    // The local viewer unless the page says otherwise: no server, no session, memory only.
    if (globalThis.DV_MODE === undefined) globalThis.DV_MODE = "local";
    globalThis.DV.$ = $;
    const holder = document.createElement("div");
    const mine = { hosts: new Set([host]), host, holder, move: new AbortController(), isRunning: false };
    loading = mine;
    const end = () => {
      holder.remove();
      mine.hosts.clear();
      mine.host = mine.holder = null; // `loading` stays
    };
    mine.promise = loadAndRun(mine).finally(end);
    mine.promise.catch(() => {
      if (loading === mine) loading = null;
    });
  }
  const mine = loading;
  const leave = () => {
    mine.hosts.delete(host);
    moveOn(mine);
  };
  if (signal) signal.addEventListener("abort", leave, { once: true });
  return mine.promise;
}
