// Drafts in localStorage: unsaved annotation work, per study. Only a UID of digits and dots makes a key.
// Errors carry a `code`: DV_DRAFT_TOO_LARGE (over MAX_DRAFT_CHARS), DV_DRAFT_QUOTA (the browser's storage is full),
// DV_DRAFT_CHANGED (another one is stored than the write was made from), DV_DRAFTS_UNAVAILABLE (storage is blocked or
// missing, or the study's UID makes no key), DV_DRAFT_NEWER (a newer viewer's
// draft is there: it is neither replaced nor removed). loadDraft never rejects: it gives
// null when it cannot read.
import { localDraftData, memoryDraftData } from "./draft-data.js";

// Per-user drafts ({v: 2 or 3, users}) have their own key, so an older viewer tab (which reads and writes only v1 drafts, and
// clears its key after a save) never replaces or removes them. A v1 draft is still read: alone, as it is; next to a v2
// one, folded in as its user's entry when that user has none, else handed along as `legacy` (the viewer merges it). A v2
// write removes the v1 key (its work is in the v2 draft) when it still holds what the last read gave.
export const DRAFT_PREFIX = "dv-draft-v2:";
export const DRAFT_PREFIX_V1 = "dv-draft-v1:";
// What a window handed over as its page went (`last`) and another draft was stored by then: a list of drafts, kept beside that one
// until a write that was made from both.
export const DRAFT_PREFIX_LAST = "dv-draft-last-v2:";
export const MAX_DRAFT_CHARS = 2000000;
export const DRAFT_VERSION = 3; // the latest that is read. 3: with segments or parametric maps in it (study-save.js)

// Whether a stored draft is one of a later version than this viewer writes.
function isNewer(storage, key) {
  try {
    const raw = storage.getItem(key);
    if (!raw || /^\{"v":[23],/.test(raw)) return false;
    return JSON.parse(raw).v > DRAFT_VERSION;
  } catch {
    return false; // no draft, or none that can be read: the write says what is wrong
  }
}

// A draft's key is a localStorage key, not a path: the UID rule it has always had (digits and dots, 1-64 characters, not "."
// or ".."), so a draft written under it stays readable. Path segments have the stricter rule (path.js safeUidSegment).
const KEY_UID = /^[0-9.]{1,64}$/;
const draftUid = (uid) => (typeof uid === "string" && KEY_UID.test(uid) && uid !== "." && uid !== ".." ? uid : null);

const fail = (code, message) => Object.assign(new Error(message), { code });
const isQuota = (e) => !!e && (e.name === "QuotaExceededError" || e.name === "NS_ERROR_DOM_QUOTA_REACHED" || e.code === 22 || e.code === 1014);

// Reading globalThis.localStorage itself throws where storage is blocked, so it is looked up lazily and guarded.
function resolve(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

/** A Storage of this page's memory: gone with the page, never in the browser's storage. */
export function memoryStorage() {
  const kept = new Map();
  return {
    getItem: (key) => (kept.has(key) ? kept.get(key) : null),
    setItem: (key, value) => void kept.set(String(key), String(value)),
    removeItem: (key) => void kept.delete(String(key)),
    clear: () => kept.clear(),
    key: (n) => [...kept.keys()][n] ?? null,
    get length() {
      return kept.size;
    },
  };
}

/**
 * localDrafts over memoryStorage(): the drafts of a session that keeps nothing in the browser (mount's persistence "none").
 * They go with the page: `draftsOutlivePage` is false, so work in them counts as lost when the page or the study is left,
 * and no `last` draft is handed over (lastDraftMaxBytes 0).
 */
export function memoryDrafts() {
  const drafts = localDrafts(memoryStorage(), memoryDraftData());
  return Object.defineProperties(drafts, {
    lastDraftMaxBytes: { value: 0, enumerable: true },
    draftsOutlivePage: { value: false, enumerable: true },
  });
}

/**
 * {saveDraft(studyUid, draft, {base, last}), loadDraft(studyUid), lastDraftMaxBytes, and draft-data.js} over a Storage (default: localStorage, looked up
 * on use), the draft part of a sink (types/contract.d.ts StudySink). saveDraft(uid, null) removes; without `base` it replaces
 * whatever is there. Both do all of their work before they return.
 */
export function localDrafts(storage, data) {
  // Whether a stored draft of the study names a key of its data.
  const isNamed = (uid, key) => {
    const s = resolve(storage);
    return !s || [DRAFT_PREFIX, DRAFT_PREFIX_LAST].some((prefix) => String(s.getItem(prefix + uid) || "").includes(key));
  };
  const { saveDraftData, loadDraftData } = data || localDraftData(isNamed);
  // The v1 draft each study's last loadDraft read (its raw text): a v2 write removes the v1 key only while it still holds
  // that, so what an older tab wrote after the read is never removed unread.
  const v1Read = new Map();
  // What was stored (textOf) as a draft was read or written here, by that draft; for "none" by the UID.
  const seen = new WeakMap();
  const seenNone = new Map();
  const isObject = (v) => !!v && typeof v === "object";
  const textOf = (s, uid) => JSON.stringify([DRAFT_PREFIX, DRAFT_PREFIX_LAST].map((prefix) => s.getItem(prefix + uid) ?? null));
  const note = (s, uid, draft) => void (isObject(draft) ? seen.set(draft, textOf(s, uid)) : seenNone.set(uid, textOf(s, uid)));
  const NONE = JSON.stringify([null, null]);
  const seenOf = (uid, base) => (isObject(base) ? seen.get(base) : (seenNone.get(uid) ?? NONE));
  const isStill = (s, uid, base) => base !== undefined && seenOf(uid, base) === textOf(s, uid);
  return {
    saveDraftData,
    loadDraftData,
    /** 0 while the browser's storage can't be reached: nothing can be handed over then. */
    get lastDraftMaxBytes() {
      return resolve(storage) ? MAX_DRAFT_CHARS : 0;
    },
    async saveDraft(studyUid, draft, hint) {
      const uid = draftUid(studyUid);
      // Not kept (never a silent no-op: a caller that hears "written" would let the work go).
      if (uid === null) throw fail("DV_DRAFTS_UNAVAILABLE", "drafts are unavailable for this study (its UID can't make a key)");
      const key = DRAFT_PREFIX + uid;
      const keyV1 = DRAFT_PREFIX_V1 + uid;
      const json = draft === null || draft === undefined ? null : JSON.stringify(draft);
      if (json !== null && json.length > MAX_DRAFT_CHARS) throw fail("DV_DRAFT_TOO_LARGE", "draft is too large to keep");
      const s = resolve(storage);
      if (!s) throw fail("DV_DRAFTS_UNAVAILABLE", "drafts are unavailable: browser storage is blocked");
      try {
        if (isNewer(s, key)) throw fail("DV_DRAFT_NEWER", "the draft is of a newer version of the viewer");
        if (hint && !isStill(s, uid, hint.base)) {
          if (!hint.last) throw fail("DV_DRAFT_CHANGED", "another draft was stored meanwhile");
          if (json !== null) s.setItem(DRAFT_PREFIX_LAST + uid, JSON.stringify([...besides(s, uid), draft]));
          return;
        }
        if (json === null) s.removeItem(key);
        else s.setItem(key, json);
        if (hint) s.removeItem(DRAFT_PREFIX_LAST + uid); // in `base`, which this one was made from
        note(s, uid, draft);
        const v1 = s.getItem(keyV1);
        if (v1 !== null && v1 !== undefined && v1 === v1Read.get(uid)) s.removeItem(keyV1);
      } catch (e) {
        if (e && /^DV_DRAFT_(NEWER|CHANGED)$/.test(e.code)) throw e;
        if (isQuota(e)) throw fail("DV_DRAFT_QUOTA", "browser storage is full; the draft was not kept");
        throw fail("DV_DRAFTS_UNAVAILABLE", "drafts are unavailable: browser storage is blocked");
      }
    },
    /** The stored draft, or a list of it (null: none) and of those that were kept beside it. */
    async loadDraft(studyUid) {
      const uid = draftUid(studyUid);
      if (uid === null) return null;
      try {
        const s = resolve(storage);
        if (!s) return null;
        const stored = readStored(s, uid);
        const others = isObject(stored) && stored.v > DRAFT_VERSION ? [] : besides(s, uid);
        const draft = others.length ? [stored, ...others] : stored;
        note(s, uid, draft);
        return draft;
      } catch {
        return null;
      }
    },
  };

  // The drafts kept beside the stored one.
  function besides(s, uid) {
    try {
      const list = JSON.parse(s.getItem(DRAFT_PREFIX_LAST + uid));
      return Array.isArray(list) ? list.filter(isObject) : [];
    } catch {
      return [];
    }
  }

  // The stored draft with what an older viewer wrote.
  function readStored(s, uid) {
    const read = (key) => {
      try {
        const raw = s.getItem(key);
        return raw === null || raw === undefined ? null : JSON.parse(raw);
      } catch {
        return null;
      }
    };
    const draft = read(DRAFT_PREFIX + uid);
    let rawV1 = null;
    try {
      rawV1 = s.getItem(DRAFT_PREFIX_V1 + uid);
    } catch {
      rawV1 = null;
    }
    v1Read.set(uid, rawV1);
    const old = read(DRAFT_PREFIX_V1 + uid);
    if (!old) return draft;
    if (!draft) return old;
    const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
    if (draft.v > DRAFT_VERSION || !isObj(draft.users) || old.v !== 1 || !isObj(old.parts)) return draft;
    const user = typeof old.user === "string" ? old.user.toLowerCase() : "";
    if (draft.users[user]) return { ...draft, legacy: old }; // merged into that user's entry by the viewer
    return { ...draft, users: { ...draft.users, [user]: { parts: old.parts, ...(old.downloaded ? { downloaded: true } : {}) } } };
  }
}
