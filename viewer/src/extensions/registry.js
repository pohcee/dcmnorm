// A host's extensions (docs/viewer-host-contract.md section 9.3) without a page: what each one has added, and what
// happens when one fails. src/extensions/page.js puts them on the screen.
//
// Every thing added is an item { kind, extension, ... } with the id of the extension that added it, so that all of an
// extension's goes at once: when the session ends, and when the extension is switched off. It is switched off by any
// failure of its code that the viewer sees: a throw or a rejected promise of anything the viewer called, a text that is
// no text, no answer to `before` in time, a `text` or `when` that is slow again and again. From then on, and once
// the registry is closed, it adds nothing, is told nothing, and what it had asked for isn't done.
//
//   createRegistry({ view, viewerKey, warn, onFail, onLate, onChange, onRemove, onHear, beforeMs,
//                  now }) -> registry
//     view       { state, open, capture, annotations, annotationContent, keyImages, segmentations, objects, showObject, showSegment, goToSegment, segments, parametricMaps, maps, annotate, change, remove,
//                use, tool, images, render }: what ctx.session asks the viewer; the ids of an extension go with what it changes;
//                open(reference, signal, onMissing): the signal says that the one who asked is gone; onMissing(parts):
//                what of a saved view couldn't be restored
//     viewerKey  (key) -> the viewer's own command with that key, or null
//     warn       (text): for the host, what was left out
//     onFail     (id, what, error): the extension `id` was switched off
//     onLate     (id, what, error): a failure of one that is off already
//     onChange   (): items came or went
//     onRemove   (item): that one went, its extension closed or switched off
//     onHear     (event): somebody listens to it from now on
//   registry.start(extensions)      activates them, each with a ctx of its own
//   registry.list(kind)             "command", "toolbar", "menu", "panel", "badge", "overlay", "before"; by `order`
//   registry.call(item, what, fn)   runs a function of the item's extension -> { ok, value }
//   registry.text(item, ref), enabled(command)
//   registry.run(command, window)   `window`: where the reader asked for it
//   registry.pass(which, fn)        the texts and `when`s that fn asks for are one pass, timed together; `which` is an
//                                   object, the same one for the passes that ask for the same things
//   registry.keys, registry.rebind()   key -> command; rebind when the viewer's own keys have changed
//   registry.asks(moment), registry.ask(moment)   -> Promise<[{ extension, reason }]>, the objections
//   registry.hears(event), registry.tell(event, detail?)   whether one listens (session.on); tells all who do
//   registry.deafen()               the study is left: nobody listens to anything any more but to "study-opened"
//   registry.close()
import { CORNERS, MEASURE_TOOLS, SEGMENT_TOOLS, readKey } from "../config/schema.js";
import { readAnnotation, readChange, readLabel } from "./own-annotations.js";
import { mapCalls } from "./parametric-maps.js";
import { segmentCalls } from "./segmentations.js";

/** How long an extension has for its answer to `before`. */
export const BEFORE_MS = 5000;
/** How long an extension's `text`s and `when`s may take in one pass, and how often running they may take longer. */
export const SLOW_MS = 50;
export const SLOW_TIMES = 3;
export const SIDES = Object.freeze(["left", "right", "top"]);
export const TARGETS = Object.freeze(["series", "study", "pane"]);
export const MOMENTS = Object.freeze(["close", "change-study"]);
/**
 * What session.on tells of: that the list, or what view.state() says, is another one now; and, with { studyUid }, that a
 * study is open. Only who listens to the last one still does in the next study.
 */
export const OPENED = "study-opened";
export const EVENTS = Object.freeze(["annotations-changed", "key-images-changed", "segmentations-changed", "active-segment-changed", "parametric-maps-changed", "objects-changed", "view-changed", "tool-changed", OPENED]);
/** What tools.use takes: the measuring tools but the text, which is typed, and the count, which has classes of its own. */
export const DRAWING_TOOLS = Object.freeze(MEASURE_TOOLS.filter((name) => name !== "text" && name !== "count"));
/** And those that draw segments, by the IDs that config.tools has for them. */
export const SEGMENT_DRAWING_TOOLS = Object.freeze(SEGMENT_TOOLS.map((name) => `segment-${name}`));

const nothing = () => {};
const isText = (value) => typeof value === "string" && value.trim() !== "";
// Anything can be thrown, also what can't be made text.
function asError(error) {
  try {
    if (error instanceof Error && typeof error.message === "string") return error;
    return new Error(String(error));
  } catch {
    return new Error("something was thrown that can't be shown as text");
  }
}
// The browser's own keys in a text.
const EDITING = { C: "copy", X: "cut", V: "paste", A: "select all" };
const editing = (key) => (/^(?:Ctrl|Meta)\+(?:Shift\+)?([CXVA])$/.exec(key) || [])[1];
const copy = (value) => (value === undefined || value === null ? null : structuredClone(value));

// What is wrong with what an extension gives is an error of the extension's, thrown where it gives it.
function need(right, what) {
  if (!right) throw new TypeError(what);
}
const needFunction = (fn, what) => need(typeof fn === "function", `${what} must be a function`);
const needOne = (value, list, what) => need(list.includes(value), `${what} must be one of ${list.join(", ")}`);
const needId = (value, what) => need(isText(value), `${what} must be text`);

function readRender(options) {
  const { maxSize = 1024, format = "jpeg", window = null } = options || {};
  need(Number.isFinite(maxSize) && maxSize >= 64 && maxSize <= 4096, "images.render: maxSize must be 64 to 4096");
  needOne(format, ["jpeg", "png"], "images.render: format");
  const isWindow = window === null || (Number.isFinite(window.center) && window.width > 0);
  need(isWindow, "images.render: window must be { center, width }");
  return { maxSize, format, window: window && { center: window.center, width: window.width } };
}
function readPicture(reference) {
  const { region, focalPlane = 0, opticalPath = 0 } = reference || {};
  if (region === undefined || region === null) return reference;
  need(Array.isArray(region) && region.length === 4 && region.every(Number.isFinite) && region[2] > 0 && region[3] > 0, "images.render: region must be [x, y, width, height]");
  need([focalPlane, opticalPath].every((n) => Number.isInteger(n) && n >= 0), "images.render: focalPlane and opticalPath count from 0");
  return { ...reference, focalPlane, opticalPath };
}
const withSignal = (signal, options) => (options && options.signal ? AbortSignal.any([signal, options.signal]) : signal);

const orderOf = (value) => (Number.isFinite(value) ? value : 0);

export function createRegistry({
  view,
  viewerKey = () => null,
  warn = nothing,
  onFail = nothing,
  onLate = nothing,
  onChange = nothing,
  onRemove = nothing,
  onHear = nothing,
  beforeMs = BEFORE_MS,
  now = () => performance.now(),
}) {
  let owners = []; // { id, end: AbortController }, those that are on
  let items = [];
  let keys = new Map();
  let refused = new Set(); // shortcuts that were named already
  let closed = false;
  const over = new WeakMap(); // which pass -> Map(owner -> how often running it took too long)
  // While in a pass: { which, of: Map(owner -> { took, worst, what, slow: Map(item -> answers over the time), lists }) }
  let passing = null;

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
    // With the viewer it is still there: its unsaved work is its own again the next time.
    if (view.segments && !closed) view.segments.release(owner.id);
    if (view.maps && !closed) view.maps.release(owner.id);
    onChange();
    return true;
  }

  function fail(owner, what, error) {
    const said = asError(error);
    if (drop(owner)) onFail(owner.id, what, said);
    // What was given up because its signal ended is no failure.
    else if (said.name !== "AbortError") onLate(owner.id, what, said);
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

  const tooSlow = (owner, what, took, where) =>
    fail(owner, what, new Error(`too slow: ${Math.round(took)} ms${where}, over ${SLOW_MS} ms ${SLOW_TIMES} times running`));

  // What has to answer at once is timed for an extension and a whole pass: many that are quick alone can be slow
  // together, and one that is slow for one pane is, whatever it says of the others. One slow pass is no reason: a
  // cold start.
  function pass(which, fn) {
    if (passing) return fn();
    const { of } = (passing = { which, of: new Map() });
    try {
      return fn();
    } finally {
      passing = null;
      const before = over.get(which) || new Map();
      const times = new Map([...of].map(([o, { took }]) => [o, took > SLOW_MS ? (before.get(o) || 0) + 1 : 0]));
      over.set(which, times);
      for (const [owner, n] of times) {
        const { took, what } = of.get(owner);
        if (n >= SLOW_TIMES && isOn(owner)) tooSlow(owner, what, took, " in one pass");
      }
    }
  }

  function inPass(owner) {
    const { of } = passing;
    if (!of.has(owner)) of.set(owner, { took: 0, worst: -1, what: "", slow: new Map(), lists: new Map() });
    return of.get(owner);
  }

  function quick(item, what, fn) {
    const { owner } = item;
    if (!passing) {
      const alone = pass(item, () => quick(item, what, fn));
      return isOn(owner) ? alone : { ok: false, value: undefined };
    }
    const from = now();
    const got = call(item, what, fn);
    const took = now() - from;
    if (!got.ok) return got;
    const all = inPass(owner);
    all.took += took;
    if (took > all.worst) Object.assign(all, { worst: took, what });
    if (took <= SLOW_MS) return got;
    // In a list of a hundred series the end of the pass is far. But the first time an extension is asked, the computer
    // may be busy with everything else.
    const times = (all.slow.get(item) || 0) + 1;
    all.slow.set(item, times);
    const asked = over.get(passing.which);
    if (times < SLOW_TIMES || !asked || !asked.has(owner)) return got;
    tooSlow(owner, what, took, "");
    return { ok: false, value: undefined };
  }

  // ---- keys ----

  function rebind() {
    const bound = new Map();
    const named = new Set();
    for (const command of items) {
      if (command.kind !== "command" || !command.shortcut) continue;
      const key = readKey(command.shortcut);
      const browser = key && EDITING[editing(key)];
      const own = key && (browser || viewerKey(key));
      const other = key && bound.get(key);
      if (key && !own && !other) {
        bound.set(key, command);
        continue;
      }
      const holder = own ? `the ${browser ? "browser" : "viewer"}'s "${own}"` : other && `"${other.key}"`;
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
    // Copying a list takes its time, which a `text` for every series would pay again and again: once in a pass.
    const listed = (name) => {
      const lists = isOn(owner) && passing && inPass(owner).lists;
      if (lists && lists.has(name)) return lists.get(name);
      const list = told([], () => view[name]());
      if (lists) lists.set(name, list);
      return list;
    };
    const asked = async (none, ask) => {
      if (!isOn(owner)) return none;
      let got = none;
      try {
        got = await ask(owner.end.signal);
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
          const isIcon = icon === undefined || (typeof icon === "string" && /^[a-z][a-z-]*$/.test(icon));
          need(isIcon, `command "${id}": icon must be the name of a Glyphicon`);
          const noKey = shortcut !== undefined && shortcut !== null && typeof shortcut !== "string";
          need(!noKey, `command "${id}": shortcut must be text`);
          const there = items.some((item) => item.kind === "command" && item.owner === owner && item.id === id);
          need(!there, `command "${id}" is there already`);
          const own = { when: when && (() => given.when()), run: (from) => given.run(from) };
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
        state: (pane) => told(null, () => view.state(copy(pane))),
        open: (reference, options) => {
          const { onMissing } = options || {};
          if (onMissing !== undefined) needFunction(onMissing, "view.open: onMissing");
          const told = (parts) => onMissing && isOn(owner) && guard(owner, "onMissing of view.open", () => onMissing(copy(parts)));
          return asked(false, (signal) => view.open(copy(reference), signal, told));
        },
        capture: (pane) => asked(null, () => view.capture(copy(pane))),
      },
      annotations: {
        list: () => listed("annotations"),
        toDicom: (options) => {
          const { ids, coordinates3d = false } = copy(options) || {};
          need(ids === undefined || (Array.isArray(ids) && ids.every(isText)), "annotations.toDicom: ids must be a list of annotations' ids");
          need(typeof coordinates3d === "boolean", "annotations.toDicom: coordinates3d must be true or false");
          return told(null, () => view.annotationContent({ ids, coordinates3d }));
        },
        // What is wrong with the annotation is the extension's mistake; that its image isn't here is not: null, or false.
        add: (given) => (isOn(owner) ? told(null, ((read) => () => view.annotate(owner.id, read))(readAnnotation(copy(given)))) : null),
        update: (id, given) => (isOn(owner) ? told(false, ((read) => () => view.change(owner.id, id, read))(readChange(copy(given)))) : false),
        remove: (id) => told(false, () => view.remove(owner.id, id)),
      },
      tools: {
        use: (tool, options) => {
          if (!isOn(owner)) return false;
          if (tool !== null) needOne(tool, [...DRAWING_TOOLS, ...SEGMENT_DRAWING_TOOLS], "tools.use: the tool");
          if (SEGMENT_DRAWING_TOOLS.includes(tool)) {
            const { label, keep = true } = options || {};
            need(typeof keep === "boolean", "tools.use: keep must be true or false");
            const read = label === undefined || label === null ? null : view.segments.labelOf(copy(label));
            return told(false, () => view.use(owner.id, tool, read, { keep }));
          }
          const label = tool === null ? null : readLabel(copy((options || {}).label));
          return told(false, () => view.use(owner.id, tool, label));
        },
        current: () => told(null, () => view.tool()),
      },
      images: {
        list: () => listed("images"),
        render: (reference, options) => asked(null, (signal) => view.render(readPicture(copy(reference)), readRender(options), withSignal(signal, options))),
      },
      keyImages: { list: () => listed("keyImages") },
      objects: {
        list: () => listed("objects"),
        setShown: (sop, shown) => asked(false, () => view.showObject(copy(sop), copy(shown))),
      },
      segmentations: {
        list: () => listed("segmentations"),
        setVisible: (ref, visible) => void told(null, () => view.showSegment(copy(ref), !!visible)),
        goTo: (ref) => asked(false, () => view.goToSegment(copy(ref))),
        // What is refused is the extension's to hear: an error with a code.
        ...segmentCalls(async (fn) => {
          need(isOn(owner), "the extension is switched off");
          return fn(view.segments, owner.id);
        }),
        setActive: (ref) => {
          need(isOn(owner), "the extension is switched off");
          view.segments.setActive(owner.id, copy(ref));
        },
      },
      parametricMaps: {
        list: () => listed("parametricMaps"),
        ...mapCalls(async (fn) => {
          need(isOn(owner), "the extension is switched off");
          return fn(view.maps, owner.id);
        }),
      },
      on: (event, listener) => {
        if (!isOn(owner)) return nothing;
        needOne(event, EVENTS, "on");
        needFunction(listener, `on "${event}"`);
        const item = Object.freeze({ kind: "listener", extension: owner.id, owner, order: 0, event, hear: (...detail) => listener(...detail) });
        items.push(item);
        onHear(event);
        return () => {
          items = items.filter((other) => other !== item);
        };
      },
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
    const { ok, value } = quick(command, `when of command "${command.id}"`, () => command.when());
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
        if (closed) return; // one of them closed the viewer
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
    pass,
    enabled,
    /** -> Promise, kept when the command is done or has failed. */
    run(command, from) {
      if (!enabled(command)) return Promise.resolve();
      const { value } = call(command, `command "${command.id}"`, () => command.run(Object.freeze({ window: from })));
      return Promise.resolve(value).then(nothing, nothing);
    },
    /** The text of a badge or an overlay for `ref`; "" for none. */
    text(item, ref) {
      const what = item.kind === "badge" ? `badge of a ${item.target}` : `overlay "${item.corner}"`;
      const { ok, value } = quick(item, what, () => {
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
    hears: (event) => items.some((item) => item.kind === "listener" && item.event === event),
    // detail: what is told with it, an object of plain values: each gets its own.
    tell(event, detail) {
      for (const item of list("listener")) {
        // One before it may have ended it.
        if (item.event === event && items.includes(item)) call(item, `on "${event}"`, () => (detail ? item.hear({ ...detail }) : item.hear()));
      }
    },
    deafen() {
      items = items.filter((item) => item.kind !== "listener" || item.event === OPENED);
    },
    asks: (moment) => items.some((item) => item.kind === "before" && item.moment === moment),
    async ask(moment) {
      const asked = list("before").filter((item) => item.moment === moment);
      return (await Promise.all(asked.map(answerOf))).filter(Boolean);
    },
    close() {
      closed = true;
      for (const owner of [...owners]) drop(owner);
    },
  };
}
