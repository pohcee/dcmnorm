// Parts of large files, kept in the browser's private file system while a study is open: the viewer's workers read them there (contract 3.4). Each open study
// has a folder of its own, and holds a lock of the folder's name: what a page left behind that is gone (its lock is free) is removed by the next one.
const ROOT = "dv-ranges";

const locksHeld = async () => new Set(((await navigator.locks.query()).held || []).map(({ name }) => name));

async function clean(root) {
  const held = await locksHeld();
  for await (const name of root.keys()) if (!held.has(`${ROOT}/${name}`)) await root.removeEntry(name, { recursive: true }).catch(() => {});
}

/** -> {keep(blob) -> FileSystemFileHandle, close()} */
export async function rangeFiles() {
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT, { create: true });
  const name = crypto.randomUUID();
  let release;
  await new Promise((resolve, reject) => {
    navigator.locks.request(`${ROOT}/${name}`, () => new Promise((free) => {
      release = free;
      resolve();
    })).catch(reject);
  });
  clean(root).catch(() => {});
  const folder = await root.getDirectoryHandle(name, { create: true });
  let count = 0;
  return {
    async keep(blob) {
      const handle = await folder.getFileHandle(String((count += 1)), { create: true });
      const out = await handle.createWritable();
      await out.write(blob);
      await out.close();
      return handle;
    },
    // The viewer's workers may have files of it open for a moment yet (contract 3.2: 2 s).
    async close() {
      for (let n = 0; n < 5; n += 1) {
        try {
          await root.removeEntry(name, { recursive: true });
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
      release();
    },
  };
}
