// Drafts in localStorage: unsaved annotation work, per study. Only a safe UID makes a key.
// Errors carry a `code`: DV_DRAFT_TOO_LARGE (over MAX_DRAFT_CHARS), DV_DRAFT_QUOTA (the browser's storage is full),
// DV_DRAFTS_UNAVAILABLE (storage is blocked or missing). loadDraft never rejects: it gives null when it cannot read.
import { safeUidSegment } from "./path.js";

// Per-user drafts ({v: 2, users}) have their own key, so an older viewer tab (which reads and writes only v1 drafts, and
// clears its key after a save) never replaces or removes them. A v1 draft is still read: alone, as it is; next to a v2
// one, folded in as its user's entry when that user has none, else handed along as `legacy` (the viewer merges it). A v2
// write removes the v1 key (its work is in the v2 draft).
export const DRAFT_PREFIX = "dv-draft-v2:";
export const DRAFT_PREFIX_V1 = "dv-draft-v1:";
export const MAX_DRAFT_CHARS = 2000000;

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

/** {saveDraft(studyUid, draft), loadDraft(studyUid)} over a Storage (default: localStorage, looked up on use). saveDraft(uid, null) removes. */
export function localDrafts(storage) {
  return {
    async saveDraft(studyUid, draft) {
      const uid = safeUidSegment(studyUid);
      if (uid === null) return;
      const key = DRAFT_PREFIX + uid;
      const keyV1 = DRAFT_PREFIX_V1 + uid;
      const json = draft === null || draft === undefined ? null : JSON.stringify(draft);
      if (json !== null && json.length > MAX_DRAFT_CHARS) throw fail("DV_DRAFT_TOO_LARGE", "draft is too large to keep");
      const s = resolve(storage);
      if (!s) throw fail("DV_DRAFTS_UNAVAILABLE", "drafts are unavailable: browser storage is blocked");
      try {
        if (json === null) s.removeItem(key);
        else s.setItem(key, json);
        s.removeItem(keyV1);
      } catch (e) {
        if (isQuota(e)) throw fail("DV_DRAFT_QUOTA", "browser storage is full; the draft was not kept");
        throw fail("DV_DRAFTS_UNAVAILABLE", "drafts are unavailable: browser storage is blocked");
      }
    },
    async loadDraft(studyUid) {
      const uid = safeUidSegment(studyUid);
      if (uid === null) return null;
      try {
        const s = resolve(storage);
        if (!s) return null;
        const read = (key) => {
          try {
            const raw = s.getItem(key);
            return raw === null || raw === undefined ? null : JSON.parse(raw);
          } catch {
            return null;
          }
        };
        const draft = read(DRAFT_PREFIX + uid);
        const old = read(DRAFT_PREFIX_V1 + uid);
        if (!old) return draft;
        if (!draft) return old;
        const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
        if (!isObj(draft.users) || old.v !== 1 || !isObj(old.parts)) return draft;
        const user = typeof old.user === "string" ? old.user.toLowerCase() : "";
        if (draft.users[user]) return { ...draft, legacy: old }; // merged into that user's entry by the viewer
        return { ...draft, users: { ...draft.users, [user]: { parts: old.parts, ...(old.downloaded ? { downloaded: true } : {}) } } };
      } catch {
        return null;
      }
    },
  };
}
