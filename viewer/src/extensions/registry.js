// A host's extensions (docs/viewer-host-contract.md section 9.3) without a page: what each one has added, and what
// happens when one fails. src/extensions/page.js puts them on the screen.
//
// Every thing added is an item { kind, extension, ... } with the id of the extension that added it, so that all of an
// extension's goes at once: when the session ends, and when the extension is switched off. It is switched off by any
// failure of its code that the viewer sees: a throw or a rejected promise of anything the viewer called, a text that is
// no text, no answer to `before` in time. From then on it adds nothing and is told nothing.
//
//   createRegistry({ view, viewerKey, warn, onFail, onChange, onRemove, beforeMs }) -> registry
//     view       { state, open, capture, annotations, keyImages }: what ctx.session asks the viewer
//     viewerKey  (key) -> the viewer's own command with that key, or null
//     warn       (text): for the host, what was left out
//     onFail     (id, what, error): the extension `id` was switched off
//     onChange   (): items came or went
//     onRemove   (item): that one went, its extension closed or switched off
//   registry.start(extensions)      activates them, each with a ctx of its own
//   registry.list(kind)             "command", "toolbar", "menu", "panel", "badge", "overlay", "before"; by `order`
//   registry.call(item, what, fn)   runs a function of the item's extension -> { ok, value }
//   registry.text(item, ref), enabled(command), run(command)
//   registry.keys, registry.rebind()   key -> command; rebind when the viewer's own keys have changed
//   registry.asks(moment), registry.ask(moment)   -> Promise<[{ extension, reason }]>, the objections
//   registry.close()
import { CORNERS, readKey } from "../config/schema.js";

/** How long an extension has for its answer to `before`. */
export const BEFORE_MS = 5000;
export const SIDES = Object.freeze(["left", "right", "top"]);
export const TARGETS = Object.freeze(["series", "study", "pane"]);
export const MOMENTS = Object.freeze(["close", "change-study"]);

const nothing = () => {};
const isText = (value) => typeof value === "string" && value.trim() !== "";
const asError = (error) => (error instanceof Error ? error : new Error(String(error)));
const copy = (value) => (value === undefined || value === null ? null : structuredClone(value));

// What is wrong with what an extension gives is an error of the extension's, thrown where it gives it.
function need(right, what) {
  if (!right) throw new TypeError(what);
}
const needFunction = (fn, what) => need(typeof fn === "function", `${what} must be a function`);
const needOne = (value, list, what) => need(list.includes(value), `${what} must be one of ${list.join(", ")}`);
const needId = (value, what) => need(isText(value), `${what} must be text`);

const orderOf = (value) => (Number.isFinite(value) ? value : 0);

export function createRegistry({
  view,
  viewerKey = () => null,
  warn = nothing,
  onFail = nothing,
  onChange = nothing,
  onRemove = nothing,
  beforeMs = BEFORE_MS,
}) {
  let owners = []; // { id, end: AbortController }, those that are on
  let items = [];
  let keys = new Map();
  let refused = new Set(); // shortcuts that were named already

  const isOn = (owner) => owners.includes(owner);

  function add(owner, kind, given) {
    if (!isOn(owner)) return null;
    const item = Object.freeze({ kind, extension: owner.id, owner, order: 0, ...given });
    items.push(item);
    if (kind === "command") rebind();
    onChange();
    return item;
  }

  function drop(owner) {
    if (!isOn(owner)) return false;
    owners = owners.filter((o) => o !== owner);
    const gone = items.filter((item) => item.owner === owner);
    items = items.filter((item) => item.owner !== owner);
    rebind();
    owner.end.abort();
    gone.forEach(onRemove);
    onChange();
    return true;
  }

  function fail(owner, what, error) {
    if (drop(owner)) onFail(owner.id, what, asError(error));
  }

  // Never throws, and never waits: a promise that is rejected later switches the extension off then.
  function guard(owner, what, fn) {
    try {
      const value = fn();
      if (value && typeof value.then === "function") {
        Promise.resolve(value).catch((error) => fail(owner, what, error));
      }
      return { ok: isOn(owner), value };
    } catch (error) {
      fail(owner, what, error);
      return { ok: false, value: undefined };
    }
  }

  // ---- keys ----

  function rebind() {
    const bound = new Map();
    const named = new Set();
    for (const command of items) {
      if (command.kind !== "command" || !command.shortcut) continue;
      const key = readKey(command.shortcut);
      const own = key && viewerKey(key);
      const other = key && bound.get(key);
      if (key && !own && !other) {
        bound.set(key, command);
        continue;
      }
      const holder = own ? `the viewer's "${own}"` : other && `"${other.key}"`;
      const why = key ? `${key} is the key of ${holder}` : `"${command.shortcut}" is no key`;
      const text = `extensions: the shortcut of "${command.key}" is left out: ${why}`;
      named.add(text);
      if (!refused.has(text)) warn(text);
    }
    refused = named;
    keys = bound;
  }

  // ---- what an extension gets ----

  function sessionOf(owner) {
    const commandOf = (id, what) => {
      const found = items.find((item) => item.kind === "command" && item.owner === owner && item.id === id);
      need(found, `${what}: there is no command "${id}" of this extension`);
      return found;
    };
    // The viewer's own errors are no fault of the extension.
    const told = (none, ask) => {
      if (!isOn(owner)) return none;
      try {
        return copy(ask()) ?? none;
      } catch (error) {
        warn(`extension "${owner.id}": ${asError(error).message}`);
        return none;
      }
    };
    const asked = async (none, ask) => {
      if (!isOn(owner)) return none;
      let got = none;
      try {
        got = await ask();
      } catch (error) {
        warn(`extension "${owner.id}": ${asError(error).message}`);
      }
      return isOn(owner) ? got : none;
    };
    const adds = (read) => (given) => {
      if (!isOn(owner)) return;
      need(given && typeof given === "object", "an object must be given");
      read(given);
    };
    const parts = {
      commands: {
        register: adds((given) => {
          const { id, title, icon, shortcut, when } = given;
          needId(id, "a command's id");
          need(isText(title), `command "${id}": title must be text`);
          needFunction(given.run, `command "${id}": run`);
          if (when !== undefined) needFunction(when, `command "${id}": when`);
          need(icon === undefined || /^[a-z][a-z-]*$/.test(icon), `command "${id}": icon must be the name of a Glyphicon`);
          const there = items.some((item) => item.kind === "command" && item.owner === owner && item.id === id);
          need(!there, `command "${id}" is there already`);
          const own = { when: when && (() => given.when()), run: () => given.run() };
          add(owner, "command", { id, key: `${owner.id}/${id}`, title, icon, shortcut, ...own });
        }),
      },
      toolbar: {
        add: adds(({ command, group, order }) => {
          needId(group, "toolbar: group");
          add(owner, "toolbar", { command: commandOf(command, "toolbar"), group, order: orderOf(order) });
        }),
      },
      paneMenu: {
        add: adds(({ command, order }) => {
          add(owner, "menu", { command: commandOf(command, "paneMenu"), order: orderOf(order) });
        }),
      },
      panels: {
        add: adds((given) => {
          const { id, title, side, resizable } = given;
          needId(id, "a panel's id");
          need(isText(title), `panel "${id}": title must be text`);
          needOne(side, SIDES, `panel "${id}": side`);
          needFunction(given.mount, `panel "${id}": mount`);
          needFunction(given.unmount, `panel "${id}": unmount`);
          const there = items.some((item) => item.kind === "panel" && item.owner === owner && item.id === id);
          need(!there, `panel "${id}" is there already`);
          const mount = (el) => given.mount(el);
          const unmount = () => given.unmount();
          add(owner, "panel", { id, title, side, resizable: !!resizable, mount, unmount });
        }),
      },
      badges: {
        add: adds((given) => {
          const { target } = given;
          needOne(target, TARGETS, "a badge's target");
          needFunction(given.text, "a badge's text");
          add(owner, "badge", { target, text: (ref) => given.text(ref) });
        }),
      },
      overlay: {
        add: adds((given) => {
          const { corner } = given;
          needOne(corner, CORNERS, "an overlay's corner");
          needFunction(given.text, "an overlay's text");
          add(owner, "overlay", { corner, text: (pane) => given.text(pane) });
        }),
      },
      view: {
        state: () => told(null, () => view.state()),
        open: (reference) => asked(false, () => view.open(reference)),
        capture: (pane) => asked(null, () => view.capture(pane)),
      },
      annotations: { list: () => told([], () => view.annotations()) },
      keyImages: { list: () => told([], () => view.keyImages()) },
      before: (moment, answer) => {
        if (!isOn(owner)) return;
        needOne(moment, MOMENTS, "before");
        needFunction(answer, `before "${moment}"`);
        add(owner, "before", { moment, answer });
      },
    };
    return Object.freeze(Object.fromEntries(Object.entries(parts).map(([name, part]) => [name, Object.freeze(part)])));
  }

  // ---- what the viewer asks of them ----

  const list = (kind) => items.filter((item) => item.kind === kind).sort((a, b) => a.order - b.order);
  const call = (item, what, fn) => (isOn(item.owner) ? guard(item.owner, what, fn) : { ok: false, value: undefined });

  function enabled(command) {
    if (!isOn(command.owner)) return false;
    if (!command.when) return true;
    const { ok, value } = call(command, `when of command "${command.id}"`, () => command.when());
    return ok && !!value;
  }

  // An objection, or null.
  function answerOf(item) {
    const { owner, moment } = item;
    return new Promise((resolve) => {
      if (!isOn(owner)) return resolve(null);
      const what = `before "${moment}"`;
      const late = new Error(`no answer within ${beforeMs} ms`);
      const timer = setTimeout(() => fail(owner, what, late), beforeMs);
      const done = (objection) => {
        clearTimeout(timer);
        resolve(objection);
      };
      owner.end.signal.addEventListener("abort", () => done(null), { once: true });
      const { ok, value } = guard(owner, what, () => item.answer());
      if (!ok) return done(null);
      return Promise.resolve(value).then(
        (said) => done(said === false || typeof said === "string" ? { extension: owner.id, reason: said || "" } : null),
        () => done(null), // guard has seen it
      );
    });
  }

  return {
    start(extensions) {
      if (extensions === undefined || extensions === null) return;
      if (!Array.isArray(extensions)) return void warn("extensions: must be a list");
      extensions.forEach((extension, i) => {
        let id;
        let activate;
        try {
          ({ id } = extension);
          needId(id, "id");
          needFunction(extension.activate, "activate");
          need(!owners.some((o) => o.id === id), `there is one with the id "${id}" already`);
          activate = (ctx) => extension.activate(ctx);
        } catch (error) {
          return void warn(`extensions[${i}] is left out: ${asError(error).message}`);
        }
        const owner = { id, end: new AbortController() };
        owners.push(owner);
        const ctx = Object.freeze({ session: sessionOf(owner), signal: owner.end.signal });
        return void guard(owner, "activate", () => activate(ctx));
      });
    },
    list,
    call,
    enabled,
    /** -> Promise, kept when the command is done or has failed. */
    run(command) {
      if (!enabled(command)) return Promise.resolve();
      const { value } = call(command, `command "${command.id}"`, () => command.run());
      return Promise.resolve(value).then(nothing, nothing);
    },
    /** The text of a badge or an overlay for `ref`; "" for none. */
    text(item, ref) {
      const what = item.kind === "badge" ? `badge of a ${item.target}` : `overlay "${item.corner}"`;
      const { ok, value } = call(item, what, () => {
        const said = item.text(copy(ref));
        if (said === null || said === undefined || typeof said === "string") return said || "";
        if (typeof said.then === "function") Promise.resolve(said).catch(nothing);
        throw new TypeError("text must give text or null");
      });
      return ok ? value : "";
    },
    get keys() {
      return keys;
    },
    rebind,
    asks: (moment) => items.some((item) => item.kind === "before" && item.moment === moment),
    async ask(moment) {
      const asked = list("before").filter((item) => item.moment === moment);
      return (await Promise.all(asked.map(answerOf))).filter(Boolean);
    },
    close() {
      for (const owner of [...owners]) drop(owner);
    },
  };
}
