// Times the wasm frame path in Node: indexFrames, then FrameDecoder.decodeInto on single frames.
//
//   node bench/frame-node.mjs [--frames <n>] <wasm dir> <file.dcm>...
//   node bench/frame-node.mjs --dump <out dir> <wasm dir> <file.dcm>...
//
// <wasm dir> holds wasm-bindgen --target web output (dcmnorm_wasm.js, dcmnorm_wasm_bg.wasm), e.g.
// app/vendor/dcmnorm-wasm or bindings/wasm/pkg. Prints one JSON line per file:
//   {file, ts, indexMs, decodes, frames, fileFrames, decodeMs: {mean, p50, p95}, outSha256, wasmBytes, wasmGzipBytes}
// decodeMs covers decodeInto alone (n decodes, default 5, of frames 1..n after a warm-up on frame 0;
// a file with fewer frames wraps, so `frames` records how many distinct frames were timed);
// reading the span is not timed. outSha256 hashes the timed frames' decoded bytes in order (untimed),
// so two bundles' outputs can be compared byte for byte. --dump writes each file's frame-0
// codestream (fragment item headers removed) to <out dir>/<basename>.f0.bin and times nothing.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

let RUNS = 5;

function usage() {
  console.error("usage: node bench/frame-node.mjs [--frames <n> | --dump <out dir>] <wasm dir> <file.dcm>...");
  process.exit(2);
}

/** A random-access source over an open file: indexFrames reads the header and bounded windows. */
function fileSource(fd, size) {
  return {
    size,
    read(offset, length) {
      const out = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
      let done = 0;
      while (done < out.length) {
        const n = fs.readSync(fd, out, done, out.length - done, offset + done);
        if (n === 0) break;
        done += n;
      }
      return out.subarray(0, done);
    },
  };
}

function readSpan(source, index, k) {
  return source.read(index.spans[2 * k], index.spans[2 * k + 1]);
}

/** The codestream of an encapsulated span: its fragments' values, item headers removed. */
export function codestreamOf(span, encapsulated) {
  if (!encapsulated) return span;
  const view = new DataView(span.buffer, span.byteOffset, span.byteLength);
  const parts = [];
  let at = 0;
  while (at + 8 <= span.length) {
    const group = view.getUint16(at, true);
    const element = view.getUint16(at + 2, true);
    const length = view.getUint32(at + 4, true);
    if (group !== 0xfffe || element !== 0xe000) throw new Error(`not an item at span offset ${at}`);
    parts.push(span.subarray(at + 8, at + 8 + length));
    at += 8 + length;
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function quantile(sorted, q) {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}

const round = (x) => Math.round(x * 10) / 10;

async function main() {
  const args = process.argv.slice(2);
  let dumpDir = null;
  if (args[0] === "--dump") {
    dumpDir = args[1];
    args.splice(0, 2);
  } else if (args[0] === "--frames") {
    RUNS = Number(args[1]);
    if (!Number.isInteger(RUNS) || RUNS < 1) usage();
    args.splice(0, 2);
  }
  if (args.length < 2) usage();
  const [wasmDir, ...files] = args;
  const wasmPath = path.resolve(wasmDir, "dcmnorm_wasm_bg.wasm");
  const wasmBytes = fs.readFileSync(wasmPath);
  const wasm = await import(pathToFileURL(path.resolve(wasmDir, "dcmnorm_wasm.js")).href);
  wasm.initSync({ module: wasmBytes });
  const wasmGzipBytes = zlib.gzipSync(wasmBytes, { level: 9 }).length;
  if (dumpDir) fs.mkdirSync(dumpDir, { recursive: true });

  for (const file of files) {
    const fd = fs.openSync(file, "r");
    try {
      const source = fileSource(fd, fs.fstatSync(fd).size);
      const t0 = performance.now();
      const index = wasm.indexFrames(source);
      const indexMs = performance.now() - t0;
      if (!index.spans) throw new Error(`${file}: no spans (${index.unsupported})`);
      const pixel = index.pixel;
      if (dumpDir) {
        const out = path.join(dumpDir, `${path.basename(file, path.extname(file))}.f0.bin`);
        fs.writeFileSync(out, codestreamOf(readSpan(source, index, 0), pixel.encapsulated));
        console.log(JSON.stringify({ file, ts: pixel.transferSyntaxUid, dumped: out }));
        continue;
      }
      const frames = index.spans.length / 2;
      const decoder = new wasm.FrameDecoder(pixel);
      try {
        const out = new Uint8Array(decoder.frameBytes);
        decoder.decodeInto(readSpan(source, index, 0), out); // warm-up
        const times = [];
        const hash = crypto.createHash("sha256");
        for (let i = 0; i < RUNS; i++) {
          const span = readSpan(source, index, (1 + i) % frames);
          const t = performance.now();
          decoder.decodeInto(span, out);
          times.push(performance.now() - t);
          hash.update(out);
        }
        const sorted = [...times].sort((a, b) => a - b);
        const mean = times.reduce((a, b) => a + b, 0) / times.length;
        console.log(
          JSON.stringify({
            file,
            ts: pixel.transferSyntaxUid,
            indexMs: round(indexMs),
            // decodes timed; when the file has fewer frames than that, the runs wrap and repeat frames
            decodes: RUNS,
            frames: Math.min(RUNS, frames),
            fileFrames: frames,
            decodeMs: { mean: round(mean), p50: round(quantile(sorted, 0.5)), p95: round(quantile(sorted, 0.95)) },
            outSha256: hash.digest("hex"),
            wasmBytes: wasmBytes.length,
            wasmGzipBytes,
          }),
        );
      } finally {
        decoder.free();
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
