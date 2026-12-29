// What the start screen offers (mount's `startScreen.sources`, docs/viewer.md "The start screen's sources"): the viewer's own "folder", "files" and "drop", and
// sources of the page, each a button that opens the source's panel. Several of the page's beside a button of the viewer's own are in one menu, where the first
// of them is listed. open-shell.js has the screen itself. A classic script; Node tests load it through the
// module.exports guard below.
//
//   DVStartSources.open({ sources, onOpen(pick) -> Promise<session>, onPanel(isOpen), onError(error) })
//       -> { has(id), isOpen, show(on), close() }
//     has(id): whether it is offered. isOpen: a panel is. show(on): the buttons, or the panel that is open. close(): the panel ends, and the buttons made here go.
(function (root) {
  "use strict";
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
    const actions = byId("local-btn-folder").parentElement;
    const made = [];
    let panel = null; // { stop, off, button }

    const ids = sources.map((source) => (typeof source === "string" ? source : source.id));
    const others = byId("local-start-others");
    const menu = others.querySelector("ul");
    const theirs = sources.filter((source) => typeof source !== "string");
    const hasMenu = theirs.length > 1 && (ids.includes("folder") || ids.includes("files"));
    const buttons = sources.filter((source) => source !== "drop" && !(hasMenu && theirs.indexOf(source) > 0))
      .map((source) => (typeof source === "string" ? byId(BUILT_IN[source]) : hasMenu ? byId("local-btn-others") : buttonOf(source)));
    if (hasMenu) menu.append(...theirs.map(itemOf));
    others.hidden = !hasMenu;
    actions.classList.toggle("has-menu", hasMenu);
    buttons.forEach((button, i) => {
      button.classList.toggle("btn-primary", i === 0);
      button.classList.toggle("btn-default", i > 0);
      actions.append(button.parentElement === others ? others : button);
    });
    // Only what isn't offered: the page's branding may have hidden one that is (an empty text).
    const notOffered = Object.keys(BUILT_IN).filter((id) => !ids.includes(id)).map((id) => byId(BUILT_IN[id])).filter((element) => !element.hidden);
    for (const element of notOffered) element.hidden = true;
    actions.hidden = !buttons.length;

    function buttonOf(source) {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "btn btn-lg";
      button.dataset.source = source.id;
      button.append(iconOf(source), " ", textOf(source.label));
      button.addEventListener("click", () => openPanel(source, button));
      made.push(button);
      return button;
    }

    function iconOf({ icon }) {
      const element = doc.createElement("span");
      element.className = `glyphicon glyphicon-${/^[a-z-]+$/.test(icon || "") ? icon : "cloud"}`;
      return element;
    }
    function textOf(text, className = "") {
      const element = doc.createElement("span");
      element.className = className;
      element.textContent = text;
      return element;
    }

    // A line of the menu: a link, as the viewer's other menus have them.
    function itemOf(source) {
      const item = doc.createElement("li");
      item.setAttribute("role", "presentation");
      const link = doc.createElement("a");
      link.href = "#";
      link.setAttribute("role", "menuitem");
      link.dataset.source = source.id;
      const text = textOf("");
      text.append(textOf(source.label, "local-start-other"), ...(source.about ? [textOf(source.about, "local-start-about")] : []));
      link.append(iconOf(source), text);
      link.addEventListener("click", (event) => {
        event.preventDefault();
        openPanel(source, byId("local-btn-others"));
      });
      item.append(link);
      return item;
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
        menu.replaceChildren();
        others.hidden = true;
        for (const element of notOffered) element.hidden = false;
      },
    };
  }

  // Whether there is a source that isn't this computer.
  const hasOthers = (sources) => Array.isArray(sources) && sources.some((source) => typeof source !== "string");

  const api = { DEFAULT, hasOthers, problem, pickProblem, open };
  root.DVStartSources = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
