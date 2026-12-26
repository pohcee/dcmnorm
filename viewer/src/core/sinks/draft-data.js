// What of a draft doesn't fit in it: drawn segments, as bytes, by study and key (types/contract.d.ts StudySink saveDraftData, loadDraftData).
// In IndexedDB, in a database of its own. The draft names the keys; a key is written once and never with other bytes, so that a draft that was
// written before still finds what it names.
import { idbBackend, memoryBackend } from "../index/frame-index-cache.js";

export const DRAFT_DATA_DB = "dcmnorm-viewer-drafts";
const UNNAMED_MS = 7 * 24 * 3600 * 1000;

const isQuota = (e) => !!e && (e.name === "QuotaExceededError" || e.code === 22);
const coded = (error) =>
  Object.assign(new Error(isQuota(error) ? "browser storage is full; the draft was not kept" : `drafts are unavailable: ${(error && error.message) || error}`), {
    code: isQuota(error) ? "DV_DRAFT_QUOTA" : "DV_DRAFTS_UNAVAILABLE",
  });

/**
 * `isNamed(studyUid, key)`: whether the study's draft names the key. What none has named for a week is dropped, once a page: a window that was
 * closed between its two writes leaves such.
 */
export function draftData(open, isNamed = () => true, now = () => Date.now()) {
  let backend = null;
  let cleaning = null;
  const keyOf = (studyUid, key) => `${studyUid} ${key}`;
  const store = () => (backend = backend || open());

  async function clean() {
    const old = (await store().keys()).filter((full) => {
      const at = String(full).indexOf(" ");
      return !isNamed(full.slice(0, at), full.slice(at + 1));
    });
    for (const full of old) {
      const value = await store().get(full);
      if (value && now() - Number(value.usedAt) > UNNAMED_MS) await store().delete(full);
    }
  }

  return {
    /** `null` removes it. */
    async saveDraftData(studyUid, key, bytes) {
      try {
        if (bytes === null) await store().delete(keyOf(studyUid, key));
        else await store().put(keyOf(studyUid, key), { bytes, usedAt: now() });
      } catch (error) {
        throw coded(error);
      }
      if (!cleaning) cleaning = clean().catch(() => {});
    },
    /** The bytes, or null: there are none. It rejects when they can't be read. */
    async loadDraftData(studyUid, key) {
      try {
        const value = await store().get(keyOf(studyUid, key));
        return (value && value.bytes) || null;
      } catch (error) {
        throw coded(error);
      }
    },
  };
}

export const localDraftData = (isNamed) => draftData(() => idbBackend({ dbName: DRAFT_DATA_DB, store: "data", metaStore: "meta" }), isNamed);
export const memoryDraftData = () => draftData(memoryBackend);
