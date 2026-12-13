// Drafts in localStorage: unsaved annotation work, per study. Only a safe UID makes a key.
// Errors carry a `code`: DV_DRAFT_TOO_LARGE (over MAX_DRAFT_CHARS), DV_DRAFT_QUOTA (the browser's storage is full),
// DV_DRAFTS_UNAVAILABLE (storage is blocked or missing). loadDraft never rejects: it gives null when it cannot read.
import { safeUidSegment } from "./path.js";

export const DRAFT_PREFIX = "dv-draft-v1:";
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
      const json = draft === null || draft === undefined ? null : JSON.stringify(draft);
      if (json !== null && json.length > MAX_DRAFT_CHARS) throw fail("DV_DRAFT_TOO_LARGE", "draft is too large to keep");
      const s = resolve(storage);
      if (!s) throw fail("DV_DRAFTS_UNAVAILABLE", "drafts are unavailable: browser storage is blocked");
      try {
        if (json === null) s.removeItem(key);
        else s.setItem(key, json);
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
        const raw = s ? s.getItem(DRAFT_PREFIX + uid) : null;
        return raw === null || raw === undefined ? null : JSON.parse(raw);
      } catch {
        return null;
      }
    },
  };
}
