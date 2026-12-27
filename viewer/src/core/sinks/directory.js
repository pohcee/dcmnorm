// DirectorySink (spec section 5.3): writes <opened folder>/dcmnorm-viewer/<series>/<sop>.dcm, never overwriting.
import { checkedObjectPath } from "./path.js";
import { localDrafts } from "./drafts.js";

export const SINK_CAPABILITIES = ["gsps", "kos", "reg", "sr", "sc", "pdf", "seg", "rtstruct", "ann", "surface", "pm", "draft"];

const notFound = (e) => e && (e.name === "NotFoundError" || e.code === 8);

export class DirectorySink {
  /** handle: FileSystemDirectoryHandle; opts: {drafts?}. */
  constructor(handle, { drafts } = {}) {
    this.kind = "directory";
    this.handle = handle;
    this.capabilities = new Set(SINK_CAPABILITIES);
    this.otherStudies = true; // which study an object is of is in its file
    this.drafts = drafts || localDrafts();
    this._permission = null; // true once granted
    this._request = null; // {used, promise}: the permission request a store() has not used yet
  }

  get lastDraftMaxBytes() {
    return this.drafts.lastDraftMaxBytes;
  }

  /** False when the drafts go with the page (memoryDrafts). */
  get draftsOutlivePage() {
    return this.drafts.draftsOutlivePage !== false;
  }

  saveDraft(studyUid, draft, hint) {
    return this.drafts.saveDraft(studyUid, draft, hint);
  }

  loadDraft(studyUid) {
    return this.drafts.loadDraft(studyUid);
  }

  async saveDraftData(studyUid, key, bytes) {
    return this.drafts.saveDraftData(studyUid, key, bytes);
  }

  async loadDraftData(studyUid, key) {
    return this.drafts.loadDraftData(studyUid, key);
  }

  // A grant is kept for the sink's life; a refusal or a failed request (a dismissed prompt, an expired user activation:
  // SecurityError) never is, so the next save asks again. A handle without the methods counts as granted.
  async _ask() {
    const h = this.handle;
    try {
      if (typeof h.queryPermission !== "function" && typeof h.requestPermission !== "function") return true;
      const opts = { mode: "readwrite" };
      if (typeof h.queryPermission === "function" && (await h.queryPermission(opts)) === "granted") return true;
      if (typeof h.requestPermission !== "function") return false;
      return (await h.requestPermission(opts)) === "granted";
    } catch {
      return false;
    }
  }

  /**
   * Asks for write permission now: call it synchronously in the click that saves (before any await), so the browser's
   * prompt counts it as the user's gesture. The answer is what the next store() uses (a refusal once; a grant for good).
   * A refusal no store() used (the click's save stopped before storing, e.g. the name dialog was cancelled) is not handed
   * to a later click: that click asks again. -> Promise<boolean>
   */
  requestWritePermission() {
    if (this._permission === true) return Promise.resolve(true);
    const req = this._request;
    if (!req || req.used || req.refused) this._newRequest();
    return this._request.promise;
  }

  _newRequest() {
    const req = { used: false, refused: false, promise: null };
    req.promise = this._ask().then((ok) => {
      if (ok) this._permission = true;
      else req.refused = true;
      return ok;
    });
    this._request = req;
    return req;
  }

  // store()'s permission: granted for good, else the answer of the request made for this save (the click's, refused or
  // not), else asked now. A later call of the same save (sameSave) has its first call's answer: never asked again.
  async _granted(sameSave) {
    if (this._permission === true) return true;
    if (sameSave && this._request) return this._request.promise;
    const req = !this._request || this._request.used ? this._newRequest() : this._request;
    req.used = true;
    return req.promise;
  }

  /** @returns {Promise<{stored: string[], failed: {sopInstanceUid: string, error: string}[]}>} never rejects. */
  async store(objects, { signal, sameSave } = {}) {
    const stored = [];
    const failed = [];
    const list = Array.from(objects || []);
    const granted = list.length ? await this._granted(!!sameSave) : true;
    for (const obj of list) {
      const sop = obj && obj.sopInstanceUid;
      const fail = (error) => failed.push({ sopInstanceUid: sop, error });
      if (!granted) {
        fail("permission");
        continue;
      }
      if (signal && signal.aborted) {
        fail("aborted");
        continue;
      }
      const p = checkedObjectPath(obj || {});
      if (p.error) {
        fail(p.error);
        continue;
      }
      try {
        let dir = this.handle;
        for (const part of p.dir) dir = await dir.getDirectoryHandle(part, { create: true });
        // A zero-byte file is not a DICOM (a failed earlier write leaves one): it is replaceable, not "exists" (and left in
        // place if this write fails: only a file this call created is cleaned up).
        let created = false;
        try {
          const f = await (await dir.getFileHandle(p.name)).getFile();
          if (f.size > 0) {
            fail("exists");
            continue;
          }
        } catch (e) {
          if (!notFound(e)) throw e;
          created = true;
        }
        const file = await dir.getFileHandle(p.name, { create: true });
        try {
          const w = await file.createWritable();
          try {
            await w.write(obj.bytes);
            await w.close();
          } catch (e) {
            if (typeof w.abort === "function") await w.abort().catch(() => {});
            throw e;
          }
        } catch (e) {
          // This call created the file: drop it if it is still empty, so a retry can write it. A file
          // that became non-empty meanwhile (someone else's write) is left alone.
          if (created) {
            const still = await file.getFile().then((f) => f.size === 0, () => false);
            if (still) await dir.removeEntry(p.name).catch(() => {});
          }
          throw e;
        }
        stored.push(sop);
      } catch (e) {
        fail(String((e && e.message) || e));
      }
    }
    return { stored, failed };
  }
}
