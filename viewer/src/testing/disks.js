// Where the fake storage keeps its files: things with FileSystemFileHandles, as the origin private file system has them.
//   disk: {write(name, bytes) -> Promise<handle>, remove(name) -> Promise (rejects while a file is open), openHandles()
//   (how many access handles are open; null where that can't be known), clear() -> Promise}

/** In memory, for tests without a browser: its handles can't be posted to a real worker. */
export function memoryDisk() {
  const files = new Map(); // name -> {name, bytes, open}
  const handleOf = (file) => ({
    kind: "file",
    name: file.name,
    isSameEntry: async (other) => other.file === file,
    file,
    async getFile() {
      if (files.get(file.name) !== file) throw Object.assign(new Error("the file is not there"), { name: "NotFoundError" });
      return new Blob([file.bytes]);
    },
    async createSyncAccessHandle() {
      if (files.get(file.name) !== file) throw Object.assign(new Error("the file is not there"), { name: "NotFoundError" });
      file.open += 1;
      let open = true;
      return {
        getSize: () => file.bytes.length,
        read(out, { at = 0 } = {}) {
          if (!open) throw new Error("the access handle is closed");
          const part = file.bytes.subarray(at, at + out.length);
          out.set(part);
          return part.length;
        },
        close() {
          if (open) file.open -= 1;
          open = false;
        },
      };
    },
  });
  const openHandles = () => [...files.values()].reduce((n, f) => n + f.open, 0);
  return {
    async write(name, bytes) {
      const file = { name, bytes: bytes.slice(), open: 0 };
      files.set(name, file);
      return handleOf(file);
    },
    async remove(name) {
      const file = files.get(name);
      if (file && file.open) throw Object.assign(new Error(`${name} is open`), { name: "NoModificationAllowedError" });
      files.delete(name);
    },
    openHandles,
    async clear() {
      for (const name of [...files.keys()]) await this.remove(name);
    },
  };
}

/** In the page's origin private file system, in a directory of its own: what real workers read. */
export function opfsDisk(directory = `dcmnorm-viewer-testing-${Math.random().toString(36).slice(2)}`) {
  const root = () => navigator.storage.getDirectory();
  const dir = async () => (await root()).getDirectoryHandle(directory, { create: true });
  return {
    async write(name, bytes) {
      const handle = await (await dir()).getFileHandle(name, { create: true });
      const stream = await handle.createWritable();
      await stream.write(bytes);
      await stream.close();
      return handle;
    },
    async remove(name) {
      await (await dir()).removeEntry(name).catch((error) => {
        if (error.name !== "NotFoundError") throw error;
      });
    },
    openHandles: () => null,
    // A file with an open access handle can't be removed: this rejects while a worker has one.
    async clear() {
      await (await root()).removeEntry(directory, { recursive: true }).catch((error) => {
        if (error.name !== "NotFoundError") throw error;
      });
    },
  };
}
