// The sinks module bridge: registers globalThis.DVSinks for the classic scripts.
// The sink contract (spec section 5.3; docs/viewer.md "Sinks"): store(objects, {signal?, supersedes?, sameSave?}) never
// rejects and gives {stored, queued?, failed}: queued is safe on this computer and not at the server yet, and settles by
// onStatus?(listener({sopInstanceUid, state: "stored" | "failed", error?})) -> off, or by the storage listing it.
// sameSave: a later call of one save (reuse the first call's permission answer). `supersedes` is the union of every object's
// marker supersedes in that call (study-save.js); a sink that acts on it must apply it only for the objects it actually
// stored. The sinks here write files and ignore it: the markers inside the objects carry it.
import { DirectorySink } from "./directory.js";
import { DownloadSink } from "./download.js";
import { localDrafts, memoryDrafts } from "./drafts.js";
import { safeUidSegment } from "./path.js";

/**
 * A DirectorySink when the provider has a directory handle and the window can write files, else a DownloadSink.
 * persistence: "none" keeps their drafts in this page's memory (memoryDrafts), not in localStorage.
 */
export function defaultSinkFor(provider, win = globalThis, { persistence } = {}) {
  const canWrite = !!(win && win.FileSystemFileHandle && win.FileSystemFileHandle.prototype && win.FileSystemFileHandle.prototype.createWritable);
  const drafts = persistence === "none" ? memoryDrafts() : undefined;
  if (provider && provider.directoryHandle && canWrite) return new DirectorySink(provider.directoryHandle, { drafts });
  return new DownloadSink({ doc: win && win.document, drafts });
}

globalThis.DVSinks = { DirectorySink, DownloadSink, localDrafts, memoryDrafts, defaultSinkFor, safeUidSegment };

export { DirectorySink, DownloadSink, localDrafts, memoryDrafts, safeUidSegment };
