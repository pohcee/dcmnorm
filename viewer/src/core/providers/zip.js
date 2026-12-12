// ZipProvider (spec section 5.1): one archive File (.zip; also .tar and .tgz / .tar.gz, which the same import engine
// reads), through the import engine's archive spooling (src/core/import/scan.js collect, sources.js): a stored zip entry is
// a slice of the archive, a deflated or tar entry is spooled in memory.
import { CollectedProvider } from "./collected.js";
import { archiveKind } from "../import/sources.js";

export class ZipProvider extends CollectedProvider {
  /** file: one archive File (its name says which kind; a name without one is read as a .zip); opts: {spool?}. */
  constructor(file, opts = {}) {
    const name = String((file && file.name) || "");
    // collect tells an archive by its name.
    const named = archiveKind(name) ? file : new File([file], `${name || "archive"}.zip`, { lastModified: file && file.lastModified });
    super("zip", [named], opts);
    this.file = file;
  }
}
