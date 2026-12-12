// The sinks module bridge: registers globalThis.DVSinks for the classic scripts.
import { DirectorySink } from "./directory.js";
import { DownloadSink } from "./download.js";
import { localDrafts } from "./drafts.js";
import { safeUidSegment } from "./path.js";

/** A DirectorySink when the provider has a directory handle and the window can write files, else a DownloadSink. */
export function defaultSinkFor(provider, win = globalThis) {
  const canWrite = !!(win && win.FileSystemFileHandle && win.FileSystemFileHandle.prototype && win.FileSystemFileHandle.prototype.createWritable);
  if (provider && provider.directoryHandle && canWrite) return new DirectorySink(provider.directoryHandle);
  return new DownloadSink({ doc: win && win.document });
}

globalThis.DVSinks = { DirectorySink, DownloadSink, localDrafts, defaultSinkFor, safeUidSegment };

export { DirectorySink, DownloadSink, localDrafts, safeUidSegment };
