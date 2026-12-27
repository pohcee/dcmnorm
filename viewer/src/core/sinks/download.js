// DownloadSink: the fallback where no writable folder exists. One object downloads as <sop>.dcm, several as one zip.
import { checkedObjectPath } from "./path.js";
import { localDrafts } from "./drafts.js";
import { writeZip } from "./zip-writer.js";
import { SINK_CAPABILITIES } from "./directory.js";

const pad = (n) => String(n).padStart(2, "0");
const stamp = (d) =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

export class DownloadSink {
  /** opts: {doc?, drafts?, now?: () => Date}. */
  constructor({ doc, drafts, now } = {}) {
    this.kind = "download";
    this.doc = doc || globalThis.document;
    this.capabilities = new Set(SINK_CAPABILITIES);
    this.otherStudies = true; // which study an object is of is in its file
    this.drafts = drafts || localDrafts();
    this._now = now || (() => new Date());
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

  _download(name, bytes, type) {
    const doc = this.doc;
    const urlApi = (doc.defaultView && doc.defaultView.URL) || globalThis.URL;
    const url = urlApi.createObjectURL(new Blob([bytes], { type }));
    const a = doc.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => urlApi.revokeObjectURL(url), 30000);
  }

  /** @returns {Promise<{stored: string[], failed: {sopInstanceUid: string, error: string}[]}>} never rejects. */
  async store(objects, { signal } = {}) {
    const failed = [];
    const ok = [];
    const seen = new Set();
    for (const obj of Array.from(objects || [])) {
      const p = checkedObjectPath(obj || {});
      if (p.error) failed.push({ sopInstanceUid: obj && obj.sopInstanceUid, error: p.error });
      else if (seen.has(p.path)) failed.push({ sopInstanceUid: obj.sopInstanceUid, error: "exists" });
      else {
        seen.add(p.path);
        ok.push({ obj, p });
      }
    }
    const all = () => {
      for (const { obj } of ok) failed.push({ sopInstanceUid: obj.sopInstanceUid, error: "aborted" });
      return { stored: [], failed };
    };
    if (!ok.length) return { stored: [], failed };
    if (signal && signal.aborted) return all();
    try {
      if (ok.length === 1) {
        this._download(ok[0].p.name, ok[0].obj.bytes, "application/dicom");
      } else {
        const zip = writeZip(ok.map(({ obj, p }) => ({ path: p.path, bytes: obj.bytes })), this._now());
        this._download(`dcmnorm-viewer-${stamp(this._now())}.zip`, zip, "application/zip");
      }
    } catch (e) {
      const error = String((e && e.message) || e);
      for (const { obj } of ok) failed.push({ sopInstanceUid: obj.sopInstanceUid, error });
      return { stored: [], failed };
    }
    return { stored: ok.map(({ obj }) => obj.sopInstanceUid), failed };
  }
}
