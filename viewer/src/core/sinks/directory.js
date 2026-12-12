// DirectorySink (spec section 5.3): writes <opened folder>/dcmnorm-viewer/<series>/<sop>.dcm, never overwriting.
import { checkedObjectPath } from "./path.js";
import { localDrafts } from "./drafts.js";

export const SINK_CAPABILITIES = ["gsps", "kos", "reg", "sr", "sc", "pdf", "draft"];

const notFound = (e) => e && (e.name === "NotFoundError" || e.code === 8);

export class DirectorySink {
  /** handle: FileSystemDirectoryHandle; opts: {drafts?}. */
  constructor(handle, { drafts } = {}) {
    this.kind = "directory";
    this.handle = handle;
    this.capabilities = new Set(SINK_CAPABILITIES);
    this.drafts = drafts || localDrafts();
    this._permission = null;
  }

  saveDraft(studyUid, draft) {
    return this.drafts.saveDraft(studyUid, draft);
  }

  loadDraft(studyUid) {
    return this.drafts.loadDraft(studyUid);
  }

  // Asked once per sink; a handle without the methods counts as granted.
  _granted() {
    if (!this._permission) {
      this._permission = (async () => {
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
      })();
    }
    return this._permission;
  }

  /** @returns {Promise<{stored: string[], failed: {sopInstanceUid: string, error: string}[]}>} never rejects. */
  async store(objects, { signal } = {}) {
    const stored = [];
    const failed = [];
    const list = Array.from(objects || []);
    const granted = list.length ? await this._granted() : true;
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
