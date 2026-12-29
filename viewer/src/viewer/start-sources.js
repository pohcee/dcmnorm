// What the start screen offers (mount's `startScreen.sources`, docs/viewer.md "The start screen's sources"): the viewer's own "folder", "files" and "drop", and
// sources of the page, each a button that opens the source's panel. The two kinds are apart: first the one that is
// listed first, large, and under it the other in a quiet row. open-shell.js has the screen itself. A classic script; Node tests load it through the
// module.exports guard below.
//
//   DVStartSources.open({ sources, onOpen(pick) -> Promise<session>, onPanel(isOpen), onError(error) })
//       -> { has(id), isOpen, show(on), close() }
//     has(id): whether it is offered. isOpen: a panel is. show(on): the buttons, or the panel that is open. close(): the panel ends, and the buttons made here go.
(function (root) {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const BUILT_IN = Object.freeze({ folder: "local-btn-folder", files: "local-btn-files", drop: "local-drop" });
  const DEFAULT = Object.freeze(["folder", "files", "drop"]);

  // Why the list can't be used, "" when it can.
  function problem(sources) {
    if (sources === undefined) return "";
    if (!Array.isArray(sources) || !sources.length) return 'startScreen.sources is a list of "folder", "files", "drop" and sources of the page';
    const seen = new Set();
    for (const source of sources) {
      const isOwn = typeof source === "string";
      const id = isOwn ? source : source && source.id;
      if (isOwn && !Object.hasOwn(BUILT_IN, source)) return `startScreen.sources: there is no source ${JSON.stringify(source)}`;
      if (!isOwn) {
        if (typeof id !== "string" || !id || Object.hasOwn(BUILT_IN, id)) return "startScreen.sources: a source of the page needs an id of its own";
        if (typeof source.label !== "string" || !source.label) return `startScreen.sources: the source "${id}" needs a label`;
        if (typeof source.render !== "function") return `startScreen.sources: the source "${id}" needs render(panel, ctx)`;
      }
      if (seen.has(id)) return `startScreen.sources: "${id}" is there twice`;
      seen.add(id);
    }
    return "";
  }

  // Why it can't be opened, "" when it can.
  function pickProblem(pick) {
    if (!pick || typeof pick !== "object" || !pick.storage === !pick.provider) return "open() takes a storage with its studyUid, or a provider";
    if (pick.storage && (typeof pick.studyUid !== "string" || !pick.studyUid)) return "open() with a storage needs the studyUid";
    if (pick.credit !== undefined && !(pick.credit && pick.credit.nodeType === 1)) return "open()'s credit is an element";
    return "";
  }

  function open({ sources = DEFAULT, onOpen, onPanel, onError }) {
    const byId = (id) => DV.byId(id);
    const doc = byId("local-start").ownerDocument;
    const choose = byId("local-start-choose");
    const own = byId("local-start-own");
    const ownActions = byId("local-btn-folder").parentElement;
    const others = byId("local-start-others");
    const or = byId("local-start-or");
    const made = [];
    let panel = null; // { stop, off, button }

    const ids = sources.map((source) => (typeof source === "string" ? source : source.id));
    const isOwn = (source) => typeof source === "string";
    const buttons = sources.filter((source) => source !== "drop").map((source) => (isOwn(source) ? byId(BUILT_IN[source]) : buttonOf(source)));
    const hasBoth = sources.some(isOwn) && !sources.every(isOwn);
    const isOwnFirst = isOwn(sources[0]);
    buttons.forEach((button, i) => {
      const isMade = made.includes(button);
      const isFirst = !hasBoth || isMade !== isOwnFirst;
      button.classList.toggle("btn-primary", i === 0);
      button.classList.toggle("btn-default", i > 0);
      button.classList.toggle("btn-lg", isFirst);
      (isMade ? others : ownActions).append(button);
    });
    own.hidden = !sources.some(isOwn);
    others.hidden = !made.length;
    or.hidden = !hasBoth;
    or.textContent = isOwnFirst ? t("Or open from") : t("Or from this computer");
    choose.prepend(...(isOwnFirst ? [own, or, others] : [others, or, own]));
    // Only what isn't offered: the page's branding may have hidden one that is (an empty text).
    const notOffered = Object.keys(BUILT_IN).filter((id) => !ids.includes(id)).map((id) => byId(BUILT_IN[id])).filter((element) => !element.hidden);
    for (const element of notOffered) element.hidden = true;

    function buttonOf(source) {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "btn";
      button.dataset.source = source.id;
      const icon = doc.createElement("span");
      icon.className = `glyphicon glyphicon-${/^[a-z-]+$/.test(source.icon || "") ? source.icon : "cloud"}`;
      const label = doc.createElement("span");
      label.textContent = source.label;
      button.append(icon, " ", label);
      button.addEventListener("click", () => openPanel(source, button));
      made.push(button);
      return button;
    }

    const show = (on) => {
      byId("local-source-panel").hidden = !(on && panel);
      byId("local-start-choose").hidden = !(on && !panel);
      byId("local-start").classList.toggle("has-source", !!panel);
    };

    function openPanel(source, button) {
      closePanel();
      const stop = new AbortController();
      const mine = (panel = { stop, off: null, button });
      byId("local-source-title").textContent = source.title || source.label;
      onPanel(true);
      show(true);
      byId("local-source-back").focus(); // render() may put it elsewhere
      const body = byId("local-source-body");
      const ctx = Object.freeze({
        language: typeof DVI18n !== "undefined" ? DVI18n.language() : "en",
        signal: stop.signal,
        close: () => panel === mine && back(),
        open(pick) {
          const wrong = pickProblem(pick);
          if (wrong) return Promise.reject(new TypeError(wrong));
          if (panel !== mine) return Promise.reject(Object.assign(new Error("the source was closed"), { name: "AbortError" }));
          return onOpen(pick);
        },
      });
      try {
        const off = source.render(body, ctx);
        if (panel !== mine) {
          if (typeof off === "function") off(); // it closed itself
        } else mine.off = off;
      } catch (error) {
        if (panel === mine) back();
        onError(error);
      }
    }

    function closePanel() {
      if (!panel) return;
      const { stop, off } = panel;
      panel = null;
      stop.abort(Object.assign(new Error("the source was closed"), { name: "AbortError" }));
      try {
        if (typeof off === "function") off();
      } catch (error) {
        console.error("[viewer] a source of the start screen did not close cleanly:", error);
      }
      byId("local-source-body").replaceChildren();
    }

    // To the buttons.
    function back() {
      const { button } = panel;
      closePanel();
      onPanel(false);
      show(true);
      button.focus();
    }
    const onBack = () => panel && back();
    byId("local-source-back").addEventListener("click", onBack);

    return {
      has: (id) => ids.includes(id),
      get isOpen() {
        return !!panel;
      },
      show,
      close() {
        closePanel();
        byId("local-source-back").removeEventListener("click", onBack);
        byId("local-source-panel").hidden = true;
        byId("local-start").classList.remove("has-source");
        for (const button of made.splice(0)) button.remove();
        for (const element of notOffered) element.hidden = false;
        own.hidden = false;
        or.hidden = others.hidden = true;
      },
    };
  }

  // Whether there is a source that isn't this computer.
  const hasOthers = (sources) => Array.isArray(sources) && sources.some((source) => typeof source !== "string");

  const api = { DEFAULT, hasOthers, problem, pickProblem, open };
  root.DVStartSources = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
