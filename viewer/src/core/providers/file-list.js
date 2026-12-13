// FileListProvider (spec section 5.1): files the user picked (<input type=file>, showOpenFilePicker, a drop, a launch).
// Paths are the files' webkitRelativePath (a folder input), else `opts.paths` (a dropped folder's, parallel), else their
// names. An archive among them is opened one level, as the import engine does.
import { CollectedProvider } from "./collected.js";

export class FileListProvider extends CollectedProvider {
  /** files: File[]; opts: {paths?: string[], spool?}. */
  constructor(files, opts = {}) {
    super("files", Array.from(files || []), opts);
  }
}
