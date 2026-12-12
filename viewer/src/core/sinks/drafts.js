// Drafts in localStorage: unsaved annotation work, per study. Only a safe UID makes a key.
import { safeUidSegment } from "./path.js";

export const DRAFT_PREFIX = "dv-draft-v1:";
export const MAX_DRAFT_CHARS = 2000000;

/** {saveDraft(studyUid, draft), loadDraft(studyUid)} over a Storage (default localStorage). saveDraft(uid, null) removes. */
export function localDrafts(storage = globalThis.localStorage) {
  return {
    async saveDraft(studyUid, draft) {
      const uid = safeUidSegment(studyUid);
      if (uid === null || !storage) return;
      const key = DRAFT_PREFIX + uid;
      if (draft === null || draft === undefined) {
        storage.removeItem(key);
        return;
      }
      const json = JSON.stringify(draft);
      if (json.length > MAX_DRAFT_CHARS) {
        throw Object.assign(new Error("draft is too large to keep"), { code: "DV_DRAFT_TOO_LARGE" });
      }
      storage.setItem(key, json);
    },
    async loadDraft(studyUid) {
      const uid = safeUidSegment(studyUid);
      if (uid === null || !storage) return null;
      const raw = storage.getItem(DRAFT_PREFIX + uid);
      if (raw === null || raw === undefined) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },
  };
}
