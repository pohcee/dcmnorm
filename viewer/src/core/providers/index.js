// The read seam's providers (spec section 5.1). An ES module; it also registers globalThis.DVProviders for the classic
// scripts (src/viewer/open-shell.js's pickers).
//
//   interface FileEntry { id: string; path: string; size: number; lastModified: number }
//   interface StudyFileProvider {
//     kind: string;                                   // "files" | "directory" | "opfs" | "zip" | host-defined
//     list(signal?: AbortSignal): AsyncIterable<FileEntry>;
//     readable(id: string): WorkerReadable | Promise<WorkerReadable>;   // worker-readable.js
//     directoryHandle?: FileSystemDirectoryHandle;
//   }
import { FileListProvider } from "./file-list.js";
import { DirectoryProvider } from "./directory.js";
import { ZipProvider } from "./zip.js";
import { memorySpool } from "./collected.js";
import { archiveKind } from "../import/sources.js";

export { FileListProvider, DirectoryProvider, ZipProvider, memorySpool };

/** Is `value` a StudyFileProvider (anything with list() and readable())? */
export function isProvider(value) {
  return !!value && typeof value === "object" && typeof value.list === "function" && typeof value.readable === "function";
}

/**
 * The provider for what was opened: a provider as it is; a FileSystemDirectoryHandle -> DirectoryProvider; one archive
 * File -> ZipProvider; a File[] -> FileListProvider. opts: {paths?, spool?}.
 */
export function providerFor(input, opts = {}) {
  if (isProvider(input)) return input;
  if (input && typeof input === "object" && input.kind === "directory" && typeof input.entries === "function") return new DirectoryProvider(input, opts);
  const files = Array.isArray(input) ? input : input ? Array.from(input.length !== undefined ? input : [input]) : [];
  if (files.length === 1 && archiveKind(files[0].name || "")) return new ZipProvider(files[0], opts);
  return new FileListProvider(files, opts);
}

if (typeof globalThis !== "undefined") {
  globalThis.DVProviders = Object.freeze({ FileListProvider, DirectoryProvider, ZipProvider, providerFor, isProvider });
}
