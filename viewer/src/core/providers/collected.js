// What the three built-in providers share: their candidates come from the import engine's `collect` (src/core/import/
// scan.js), which walks a folder, lists a File[] and opens archives (one level inside a folder or a list too), spooling
// archive entries that need decompressing. Spooled entries are kept IN MEMORY (memorySpool): the viewer writes nothing.
//
// list() collects once; later calls list the same entries. list(signal, {progress}) also reports collect's progress
// ({phase: "list" | "read", files, ...}), as the import engine does, while a large folder or archive is walked. `notes` holds what collect skipped (by kind) and its warnings
// (by code), for the index pass's summary: an extension of StudyFileProvider that a host's provider need not have.

import { collect } from "../import/scan.js";

/** The import engine's spool, in memory: archive entries become Blobs. */
export function memorySpool() {
  return {
    writer: async () => {
      const parts = [];
      return {
        write: (bytes) => parts.push(Uint8Array.from(bytes)),
        close: async () => new Blob(parts),
        abort: async () => {
          parts.length = 0;
        },
      };
    },
  };
}

function counter(map) {
  return {
    add(key, n = 1) {
      map[key] = (map[key] || 0) + n;
    },
  };
}

function abortError() {
  const error = new Error("listing aborted");
  error.name = "AbortError";
  return error;
}

export class CollectedProvider {
  /** kind; source: what `collect` takes (a directory handle, a File[], [one archive File]); opts: {paths?, spool?}. */
  constructor(kind, source, opts = {}) {
    this.kind = kind;
    this._source = source;
    this._paths = opts.paths;
    this._spool = opts.spool || memorySpool();
    this._entries = null; // [{entry, readable}]
    this.notes = { skipped: {}, warnings: {} };
  }

  async _collect(progress) {
    if (this._entries) return this._entries;
    const notes = { skipped: {}, warnings: {} };
    const { items } = await collect({ source: this._source, paths: this._paths }, { spool: this._spool, progress: progress || (() => {}) }, counter(notes.skipped), counter(notes.warnings));
    const entries = [];
    for (const item of items) {
      try {
        const file = item.blob || (await item.handle.getFile());
        entries.push({
          entry: { id: String(entries.length), path: item.path, size: file.size, lastModified: Number(file.lastModified) || 0 },
          readable: { kind: "file", file },
        });
      } catch {
        counter(notes.warnings).add("unreadable");
      }
    }
    this.notes = notes;
    this._entries = entries;
    return entries;
  }

  async *list(signal, { progress } = {}) {
    if (signal && signal.aborted) throw abortError();
    const entries = await this._collect(progress);
    for (const { entry } of entries) {
      if (signal && signal.aborted) throw abortError();
      yield { ...entry };
    }
  }

  readable(id) {
    const hit = this._entries && this._entries[Number(id)];
    if (!hit || hit.entry.id !== String(id)) throw new Error(`no such file in this ${this.kind} provider: ${id}`);
    return hit.readable;
  }
}
