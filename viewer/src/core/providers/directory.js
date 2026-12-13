// DirectoryProvider (spec section 5.1): a folder opened with showDirectoryPicker or dropped (a FileSystemDirectoryHandle),
// walked depth first with names sorted. Its handle is the write seam's sibling location (directoryHandle).
import { CollectedProvider } from "./collected.js";

export class DirectoryProvider extends CollectedProvider {
  /** handle: FileSystemDirectoryHandle; opts: {spool?}. */
  constructor(handle, opts = {}) {
    super("directory", handle, opts);
    this.directoryHandle = handle;
  }
}
