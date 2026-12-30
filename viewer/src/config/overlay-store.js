// The rules of the text on the images (src/overlay-rules/), where they are kept: the organisation's and the reader's at the host
// (stores.overlays), or the reader's alone among the settings (settings.js), without that store.
//
//   overlayStore({ host, storage, given, allowed, warn, deadlines, onChange }) ->
//     { sets(), own(scope), whyNot(scope), save(scope, edited, opened, { insist }), reload(), refresh(), isLoaded(scope), close() }
//   given(): the config's { org, personal }. The config's rules of a scope count instead of the kept ones.
//   storage(): where the settings are. onChange({ scope, source: "viewer" | "store", set }): the kept rules of a scope are others now.
import { readSet } from "../overlay-rules/check.js";
import { mergeSets, same } from "../overlay-rules/merge.js";
import { SETTINGS } from "./settings.js";
import { DEADLINES, LATE, within } from "./within.js";

const SCOPES = ["org", "personal"];
const TRIES = 3;
const EMPTY = Object.freeze({ version: 1, rules: Object.freeze([]) });
const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const why = (error) => (error && error.message ? error.message : String(error));
const coded = (code, message, more) => Object.assign(new Error(message), { code, ...more });

// Whose a rule is, its place says; only the organisation can lock one.
const asKept = (scope, { rules, ...set }) => ({
  ...set,
  rules: rules.map(({ scope: _, locked, ...rule }) => (scope === "org" && locked ? { ...rule, locked } : rule)),
});

export function overlayStore({ host = null, storage, given, allowed, warn, deadlines, onChange }) {
  const { answer } = { ...DEADLINES, ...(deadlines || {}) };
  let held = {}; // of the host's store: scope -> { set, version, isUnread: what is there now can't be read }
  let isLoaded = !host;
  let closed = false;
  let asked = 0;
  let saving = Promise.resolve(); // one save after the other

  const read = (scope, stored) => {
    if (stored === undefined || stored === null) return { set: null, version: undefined };
    if (!isObject(stored)) throw new Error(`${scope}: must be { set, version }`);
    if (stored.set === undefined || stored.set === null) return { set: null, version: stored.version };
    const { set, problems } = readSet(stored.set);
    problems.forEach((text) => warn(`stores.overlays, ${scope}: ${text}`));
    // Rules of a version that this viewer doesn't know are not written over.
    if (!set) throw new Error(`the rules of ${scope} can't be used`);
    return { set: asKept(scope, set), version: stored.version };
  };
  const take = (next, source) => {
    const before = held;
    held = next;
    for (const scope of SCOPES) {
      const [was, now] = [(before[scope] || {}).set || null, next[scope].set];
      if (!same(was, now)) onChange({ scope, source, set: now });
    }
  };
  // The newest load() counts. -> the stored sets, also of one that a newer one has overtaken.
  const load = async () => {
    const mine = ++asked;
    const got = await host.load();
    if (got !== undefined && got !== null && !isObject(got)) throw new Error("load() must give { org, personal }");
    const readOr = (scope) => {
      try {
        return read(scope, (got || {})[scope]);
      } catch (error) {
        // The other scope counts all the same; of this one what was there before, and nothing is saved over it.
        if (!closed) warn(`stores.overlays.load() failed: ${why(error)}`);
        return { set: null, ...held[scope], isUnread: true };
      }
    };
    const next = Object.fromEntries(SCOPES.map((scope) => [scope, readOr(scope)]));
    if (mine === asked && !closed) {
      isLoaded = true;
      take(next, "store");
    }
    return next;
  };
  const inTime = async (name, run) => {
    const got = await within(answer, run);
    if (got === LATE) throw coded("late", `stores.overlays.${name}() did not answer`);
    return got;
  };
  const reload = async () => {
    if (!host || closed) return;
    try {
      await inTime("load", load); // however late it comes, the rules are followed then
    } catch (error) {
      if (!closed) warn(`stores.overlays.load() failed: ${why(error)}`);
    }
  };

  let unfollow = null;
  if (host && typeof host.onChange === "function") {
    try {
      unfollow = host.onChange(() => void reload());
    } catch (error) {
      warn(`stores.overlays.onChange() failed: ${why(error)}`);
    }
  }

  // Without the host's store: the reader's, as a setting.
  let parsed = { text: null, set: null, isForeign: false };
  const kept = () => {
    let text = null;
    try {
      text = storage().getItem(SETTINGS.overlays.key);
    } catch {
      /* storage is blocked: none */
    }
    if (parsed.text !== text) {
      let [set, isForeign] = [null, false];
      try {
        const value = JSON.parse(text);
        [set, isForeign] = [SETTINGS.overlays.read(value), SETTINGS.overlays.isForeign(value)];
      } catch {
        /* no rules */
      }
      parsed = { text, set, isForeign };
    }
    return parsed;
  };
  const setting = () => kept().set;
  let told = host ? null : setting(); // the setting that onChange has been told of

  const own = (scope) => (host ? (held[scope] || {}).set || null : scope === "personal" ? setting() : null);

  /** Whether what is kept of `scope` is there and can be read. */
  const isRead = (scope) => (host ? isLoaded && !(held[scope] || {}).isUnread : scope !== "personal" || !kept().isForeign);

  /** Why rules of `scope` can't be saved: "off", "config" (the config has them), "no-store", "not-loaded" (or not to be read); "" when they can. */
  const whyNot = (scope) => {
    if (!allowed(scope === "org" ? "editOrgOverlays" : "editOverlays") || !allowed("editOverlays")) return "off";
    if (given()[scope]) return "config";
    if (scope === "org" && !host) return "no-store";
    return isRead(scope) ? "" : "not-loaded";
  };

  const merged = (scope, edited, opened, stored, insist) => {
    const { set, conflicts } = mergeSets(opened, asKept(scope, edited), stored);
    if (conflicts.length && !insist) throw coded("changed", "these rules were changed elsewhere meanwhile", { rules: conflicts, current: stored || EMPTY });
    const { problems } = readSet(set);
    if (problems.length) throw coded("not-valid", problems[0], { problems });
    return set;
  };

  async function saveNow(scope, edited, opened, { insist = false } = {}) {
    const refused = whyNot(scope);
    if (refused || closed) throw coded("not-allowed", "these rules can't be saved here", { reason: refused || "closed" });
    if (!host) {
      const set = merged(scope, edited, opened, setting(), insist);
      storage().setItem(SETTINGS.overlays.key, JSON.stringify(set));
      told = set;
      onChange({ scope, source: "viewer", set });
      return set;
    }
    for (let i = 1; ; i += 1) {
      // Another window, or another person, may have saved since.
      const mine = asked + 1; // load()'s
      const stored = (await inTime("load", load))[scope];
      if (stored.isUnread) throw coded("not-allowed", "these rules can't be saved here", { reason: "not-loaded" });
      const set = merged(scope, edited, opened, stored.set, insist);
      try {
        const version = await inTime("save", () => host.save(scope, set, stored.version));
        const isOvertaken = asked !== mine; // someone's change was asked for meanwhile
        asked += 1; // what was asked for before this doesn't have it
        if (!closed) take({ ...held, [scope]: { set, version: version ?? stored.version } }, "viewer");
        if (isOvertaken) void reload();
        return set;
      } catch (error) {
        if (!error || error.status !== 409 || i === TRIES) throw error;
      }
    }
  }

  const loading = reload();
  return {
    loading,
    reload,
    own,
    whyNot,
    isLoaded: isRead,
    /** The settings came anew: tells of rules that are others now. */
    refresh() {
      if (host || closed) return;
      const set = setting();
      if (same(told, set)) return;
      told = set;
      onChange({ scope: "personal", source: "store", set });
    },
    /** What counts: { org, personal }, each a set or null. */
    sets() {
      const { org, personal } = given();
      return { org: org || own("org"), personal: allowed("editOverlays") ? personal || own("personal") : null };
    },
    /**
     * Saves what the reader made (`edited`) of the rules that they found (`opened`) -> Promise of the set as it is kept now. Rejects with the code
     * "changed" ({ rules, current }) when the same rule was changed elsewhere: `insist` writes over it. Others: "not-allowed", "not-valid", "late".
     */
    save(scope, edited, opened, options) {
      const run = saving.then(() => saveNow(scope, edited, opened, options));
      saving = run.catch(() => {});
      return run;
    },
    close() {
      closed = true;
      try {
        if (typeof unfollow === "function") unfollow();
      } catch (error) {
        warn(`stores.overlays.onChange(): ${why(error)}`);
      }
    },
  };
}
