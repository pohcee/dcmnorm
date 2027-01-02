// What the page asks the viewer to do in a pane, as the reader would with the toolbar and the keys: session.playback and
// session.commands (docs/viewer.md "Control from the page").
//
//   createPaneControl({ DV, gridOf, extensionCommand }) -> { activate(pane), playback: { start, stop, state }, commands: { run } }
//     gridOf  () -> the panes of the study that is open, or null
//     pane    a pane's number (view.state().pane), the main window's first, then the other windows'; without one the active pane of all
//     extensionCommand  ("<extension>/<command>") -> a function that runs it -> whether it could; null: there is no such command
import { COMMAND_IDS } from "../config/schema.js";

const isPane = (pane) => pane === undefined || (Number.isInteger(pane) && pane >= 0);
const isRate = (fps) => fps === undefined || (Number.isFinite(fps) && fps > 0 && fps <= 120);

export function createPaneControl({ DV, gridOf, extensionCommand = () => null }) {
  const checked = (pane, what) => {
    if (!isPane(pane)) throw new TypeError(`${what}: pane is a pane's number`);
    return pane;
  };
  const controllerOf = (pane) => {
    const grid = gridOf();
    const controller = grid && (pane === undefined ? grid.activeController : grid.controllers[pane]);
    return controller && !controller.destroyed ? controller : null;
  };
  const canPlay = (c) => c.isImageSelectionActive() && (!!(c.time && c.time.plays) || c.getSelectedImageFrameCount() > 1);

  /** Makes it the active pane. -> whether there is such a pane. */
  function activate(pane) {
    if (!controllerOf(pane)) return false;
    if (pane !== undefined) gridOf().setActiveIndex(pane);
    return true;
  }

  const playback = Object.freeze({
    start({ pane, fps } = {}) {
      checked(pane, "playback.start");
      if (!isRate(fps)) throw new TypeError("playback.start: fps is a number above 0, up to 120");
      const c = controllerOf(pane);
      if (!c || !canPlay(c)) return false;
      if (c.playbackTimer && (fps === undefined || fps === c.playbackFps)) return true;
      if (fps !== undefined) c.playbackFps = fps;
      c.startMultiframePlayback();
      return !!c.playbackTimer;
    },
    stop({ pane } = {}) {
      checked(pane, "playback.stop");
      const grid = gridOf();
      for (const c of pane === undefined ? (grid ? grid.controllers : []) : [controllerOf(pane)]) if (c && c.playbackTimer) c.stopMultiframePlayback();
    },
    state(pane) {
      const c = controllerOf(checked(pane, "playback.state"));
      if (!c) return null;
      const scan = c.time && c.time.plays ? c.time.scan : null;
      const at = scan ? c.time.place(scan) : null;
      const count = scan ? scan.points.length : c.getSelectedImageFrameCount();
      return { playing: !!c.playbackTimer, canPlay: canPlay(c), of: scan ? "time" : "frames", index: scan ? (at ? at.t : 0) : c.selectedFrameIndex || 0, count, fps: c.playbackFps || null };
    },
  });

  const commands = Object.freeze({
    run(id, { pane } = {}) {
      const own = COMMAND_IDS.includes(id) ? null : extensionCommand(id);
      if (!own && !COMMAND_IDS.includes(id)) throw new TypeError(`commands.run: there is no command "${id}"`);
      checked(pane, "commands.run");
      const grid = gridOf();
      return !!grid && activate(pane) && (own ? own() : grid.runCommand(id));
    },
  });

  return { activate, playback, commands };
}
