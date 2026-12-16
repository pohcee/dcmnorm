// Loads the Node addon for the parity scripts. process.dlopen reads the built library where it
// is, so no .node file is ever copied into the repository.
//
// The addon is DCMNORM_NODE_ADDON if set, else the cargo release build's output under
// target/release (built with the same codec features as the wasm build, see frames-parity.mjs).
// With { optional: true } a missing addon gives null instead of an error.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "..", "..", "..");

export function loadNodeAddon({ optional = false } = {}) {
  const candidates = process.env.DCMNORM_NODE_ADDON
    ? [process.env.DCMNORM_NODE_ADDON]
    : ["libdcmnorm_node.so", "libdcmnorm_node.dylib", "dcmnorm_node.dll"].map((name) =>
        path.join(repoRoot, "target", "release", name),
      );
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    if (optional) return null;
    throw new Error(
      `Node addon not found (tried ${candidates.join(", ")}): build it with ` +
        "cargo build --release -p dcmnorm-node --no-default-features " +
        "--features jpeg-ls-codec,jpeg-xl-codec,jpeg2000-openjpeg-encode,video-codec,video-h264, or set DCMNORM_NODE_ADDON",
    );
  }
  const module = { exports: {} };
  process.dlopen(module, found);
  return module.exports;
}
