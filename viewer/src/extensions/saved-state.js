// One patient's screens exactly as they are, to come back to: the panes' grids, how each pane showed what it showed
// (saved-view.js: a slice, a plane, a 3D camera, a place on a slide, the fusion), the link groups and the active pane.
// Registers DV.createSavedStates for the viewer's scripts (src/viewer/viewer-main.js, one for a session). Where the states are
// kept is `store`'s: saved-states-client.js, or the host's (stores.states).
//
//   createSavedStates({ grid, layoutState, hanging, store, live, onChange }) -> {
//     list()        those of the open study, as they were last read, the newest first
//     load()        reads them; never rejects
//     save(name)    what is on screen -> the state; rejects when nothing is, or as the store does
//     remove(id)
//     capture()     the same without keeping it, or null
//     open(state)   -> { panes: [numbers of the panes that aren't as they were], screens: how many had no window }, or null
//                   when something else was hung meanwhile. A protocol that is in force ends, as with session.layout.set }
//
// A state: { id, version: 1, name, savedAt, studies: [uid], screens: [{ rows, cols, panes: [pane or null] }],
//   active: { screen, pane }, link, links: { crosshair, scroll, window, zoomPan, linesFromEveryPane } }; a pane: { view: a SavedView, linked: { group, window?, zoomPan? } }.
// It shows studies that the reader can open here, no others: those of the open patient in the study list.
import { createView, placeIn } from "./view.js";

const DV = (globalThis.DV = globalThis.DV || {});
export const VERSION = 1;
const RELATED_MS = 10000; // how long another study of the state is waited for while the related studies are looked up
const LOOK_MS = 100;
// What linked panes share, as the Link panel has it: the name in a state -> the member of PaneLinkController.
const LINKS = {
  crosshair: "linkCrosshair",
  scroll: "linkScroll",
  window: "linkWindowLevel",
  zoomPan: "linkZoomPan",
  linesFromEveryPane: "linesFromEveryPane",
};

const isObject = (value) => !!value && typeof value === "object";
const viewIn = (pane) => (isObject(pane) && isObject(pane.view) ? pane.view : null);

export function createSavedStates({ grid, layoutState, hanging, store, live, onChange = () => {} }) {
  const viewer = createView({ DV, placeOf: (controller) => placeIn(DV, controller), live });
  let list = [];
  const windows = () => layoutState.windows().map((win) => ({ ...win, panes: grid.surfaceControllers(win.id) }));
  const isHere = (uid) => uid === hanging.entry.studyInstanceUID || grid.seriesPanel.panels.has(uid);

  async function load() {
    try {
      const given = await store.list([hanging.entry.studyInstanceUID]);
      if (!live()) return;
      list = globalThis.DVSavedStates.cleanStates(given) || [];
      onChange();
    } catch (error) {
      console.warn("[viewer] the saved states could not be read:", error && error.message ? error.message : error);
    }
  }

  function capture() {
    const { paneLink } = grid;
    const shown = layoutState.get();
    const studies = new Set([hanging.entry.studyInstanceUID]);
    let some = false;
    const screens = windows().map((win, s) => ({
      rows: shown.screens[s].rows,
      cols: shown.screens[s].cols,
      panes: win.panes.map((controller) => {
        const state = placeIn(DV, controller) && viewer.state(grid.controllers.indexOf(controller));
        if (!state || !state.view) return null;
        some = true;
        studies.add(state.view.study);
        const { overlay } = state.view.fusion || {};
        if (overlay) studies.add(overlay.study);
        return { view: state.view, linked: DV.hangingLook.linkedOf(paneLink, controller) };
      }),
    }));
    if (!some) return null;
    const active = shown.screens.findIndex((screen) => screen.screenId === shown.active.screenId);
    return {
      version: VERSION,
      savedAt: new Date().toISOString(),
      studies: [...studies],
      screens,
      active: { screen: Math.max(0, active), pane: shown.active.pane },
      link: paneLink.enabled,
      links: Object.fromEntries(Object.entries(LINKS).map(([name, aspect]) => [name, paneLink[aspect]])),
    };
  }

  async function save(name) {
    const state = capture();
    if (!state) throw new Error("there is no series on screen to save");
    const saved = await store.save({ ...state, name });
    await load();
    return saved;
  }

  async function remove(id) {
    await store.remove(id);
    list = list.filter((state) => state.id !== id);
    onChange();
  }

  // The other studies are in the study list once the related ones are known.
  async function studiesCome(state, isOver) {
    const until = Date.now() + RELATED_MS;
    while (!isOver() && hanging.relatedState === "searching" && !state.studies.every(isHere) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
    }
  }

  let turn = 0;
  async function open(state) {
    const mine = ++turn;
    const { hungAs } = layoutState;
    let { asked } = layoutState;
    const isOver = () => !live() || mine !== turn || layoutState.hungAs !== hungAs || layoutState.asked !== asked;
    // What a pane still waits for goes nowhere once something else is laid out.
    const signal = {
      get aborted() {
        return isOver();
      },
    };
    await studiesCome(state, isOver);
    if (isOver()) return null;
    const here = windows();
    const screens = state.screens.slice(0, here.length);
    const { paneLink } = grid;
    const canShow = (pane) => !!viewIn(pane) && isHere(pane.view.study);
    // Linked, a pane that takes its place would move the others.
    const wasLinked = paneLink.enabled;
    const leave = () => {
      // Another layout.set() came in between: Link is as it was. A protocol, or another state, sees to it itself.
      if (live() && mine === turn && layoutState.hungAs === hungAs) grid.setLinkEnabled(wasLinked);
      return null;
    };
    grid.setLinkEnabled(false);
    paneLink.resetPaneLinks();
    asked += 1;
    await layoutState.set({
      screens: screens.map((screen, s) => ({
        screenId: here[s].screenId,
        rows: screen.rows,
        cols: screen.cols,
        panes: screen.panes.map((pane) => {
          if (!canShow(pane)) return null;
          const { study, series, sop, slide } = pane.view;
          return { study, series, ...(sop && !slide ? { sop } : {}) };
        }),
      })),
    });
    if (isOver()) return leave();
    const lacking = [];
    let number = 0;
    const now = windows();
    for (const [s, screen] of screens.entries()) {
      for (const [i, pane] of screen.panes.entries()) {
        number += 1;
        if (!viewIn(pane)) continue;
        const controller = now[s] && now[s].panes[i];
        if (!controller || !canShow(pane)) {
          lacking.push(number);
          continue;
        }
        grid.setActiveIndex(grid.controllers.indexOf(controller));
        // The tiles are opened below: view.open only says that it doesn't.
        const { tiles, ...view } = pane.view;
        let isWhole = true;
        const isShown = await viewer.open({ view: { ...view, tiles: null } }, signal, () => (isWhole = false)).catch((error) => {
          console.warn("[viewer] a pane of the saved state could not be shown:", error && error.message ? error.message : error);
          return false;
        });
        if (isOver()) return leave();
        if (isShown && tiles && !controller.setTileGrid(tiles)) isWhole = false;
        if (!isShown || !isWhole) lacking.push(number);
        if (isObject(pane.linked)) DV.hangingLook.applyLinked(paneLink, controller, pane.linked);
      }
    }
    const at = isObject(state.active) ? now[state.active.screen] && now[state.active.screen].panes[state.active.pane] : null;
    if (at) grid.setActiveIndex(grid.controllers.indexOf(at));
    if (isObject(state.links)) grid.setLinkAspects(Object.fromEntries(Object.entries(LINKS).map(([name, aspect]) => [aspect, state.links[name]])));
    grid.setLinkEnabled(!!state.link);
    return { panes: lacking, screens: Math.max(0, state.screens.length - here.length) };
  }

  return { list: () => list.slice(), load, save, remove, open, capture };
}

DV.createSavedStates = createSavedStates;
