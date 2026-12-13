// An in-memory FileSystemDirectoryHandle for the sink tests. Not a *.test.js, so it is not run as a test.
// opts: {permission?: "granted"|"denied"|"prompt" (adds queryPermission/requestPermission), requestAnswer?, failWrite?: Set of file names}
function notFound(name) {
  return Object.assign(new Error(`${name} not found`), { name: "NotFoundError" });
}

class FakeFile {
  constructor(name, root) {
    this.kind = "file";
    this.name = name;
    this.root = root;
    this.bytes = new Uint8Array(0); // like the real thing: creating a file makes an empty one at once
  }

  async getFile() {
    return { size: this.bytes.length, arrayBuffer: async () => this.bytes.buffer };
  }

  async createWritable() {
    const self = this;
    let data = null;
    return {
      async write(b) {
        if (self.root.failWrite.has(self.name)) throw new Error(`write failed: ${self.name}`);
        data = new Uint8Array(b);
      },
      async close() {
        self.bytes = data || new Uint8Array(0);
      },
      async abort() {},
    };
  }
}

class FakeDir {
  constructor(name, root) {
    this.kind = "directory";
    this.name = name;
    this.root = root || this;
    this.children = new Map();
  }

  async getDirectoryHandle(name, { create } = {}) {
    let c = this.children.get(name);
    if (!c) {
      if (!create) throw notFound(name);
      c = new FakeDir(name, this.root);
      this.children.set(name, c);
    }
    return c;
  }

  async getFileHandle(name, { create } = {}) {
    let c = this.children.get(name);
    if (!c) {
      if (!create) throw notFound(name);
      c = new FakeFile(name, this.root);
      this.children.set(name, c);
    }
    return c;
  }

  async removeEntry(name) {
    if (!this.children.delete(name)) throw notFound(name);
  }

  /** {"a/b/c.dcm": Uint8Array}: every written file under this directory. */
  tree(prefix = "") {
    const out = {};
    for (const [n, c] of this.children) {
      if (c instanceof FakeDir) Object.assign(out, c.tree(`${prefix}${n}/`));
      else out[prefix + n] = c.bytes;
    }
    return out;
  }
}

function fakeDirectory({ permission, requestAnswer, failWrite } = {}) {
  const dir = new FakeDir("root");
  dir.failWrite = new Set(failWrite || []);
  dir.calls = { query: 0, request: 0 };
  if (permission !== undefined) {
    dir.queryPermission = async () => {
      dir.calls.query += 1;
      return permission;
    };
    dir.requestPermission = async () => {
      dir.calls.request += 1;
      return requestAnswer || permission;
    };
  }
  return dir;
}

module.exports = { fakeDirectory };
