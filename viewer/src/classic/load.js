// shell/load.js for the build without ES modules (scripts/build-package.mjs): the viewer's scripts are in this same
// one, as dvClassic.scripts(). What is large is in scripts of its own beside it, loaded when it's needed:
// dcmnorm-wasm.js (the module, deflated, as base64) and pdf.js (pdf.js, the text of its worker and its files). The page can
// give them other names, with data-wasm and data-pdf on the viewer's script element.
import { $ } from "../shell/jquery-private.js";
import { loadAll, loadFailed, nameOf } from "../shell/loading.js";
import { useWasmModule } from "./wasm.js";

const DV = globalThis.DV;
const ADDRESSES = { "dcmnorm-wasm": "wasm", pdf: "pdf" }; // part -> its data- attribute
const parts = (DV.classicParts = {}); // what those scripts leave, by name

// One script can be megabytes, and nothing says how much of it has come, so this is no limit of a silence but of all.
const PART_LIMIT_MS = 10 * 60 * 1000;

async function loadPart(name, host) {
  const url = dvClassic.addressOf(ADDRESSES[name], `${name}.js`);
  const make = (src) => host.appendChild(Object.assign(document.createElement("script"), { src }));
  const [script] = await loadAll([url], make, { limitMs: PART_LIMIT_MS });
  script.remove();
  const part = parts[name];
  delete parts[name];
  if (part === undefined) throw loadFailed(`the viewer's ${nameOf(url)} could not be loaded`);
  return part;
}

// What build-package.mjs's packed() made of a file.
async function unpack(base64) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const inflated = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Response(inflated).arrayBuffer();
}

const compileWasm = async (base64) => WebAssembly.compile(await unpack(base64));

// pdf-document.js's DV_PDFJS_LOADER: pdf.js's getDocument, with a worker from this same script for each document, which
// ends with it (pdf.js's one GlobalWorkerOptions.workerPort takes no document while another is on its way out). The files
// that it asks for, its JBIG2 and JPEG 2000 decoders and two fonts, are in the script too.
async function loadPdf() {
  const { library, worker, files } = await loadPart("pdf", DV.root);
  // pdf.js names itself on the window: what the page had there is put back.
  const names = ["pdfjsLib", "_pdfjsTestingUtils"];
  const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const pdf = library();
  names.forEach((name, i) => {
    delete globalThis[name];
    if (before[i]) Object.defineProperty(globalThis, name, before[i]);
  });
  const url = URL.createObjectURL(new Blob([worker], { type: "text/javascript" }));
  class BinaryDataFactory {
    async fetch({ filename }) {
      if (!Object.hasOwn(files, filename)) throw new Error(`pdf.js has no ${filename} here`);
      return new Uint8Array(await unpack(files[filename]));
    }
  }
  return {
    getDocument(options) {
      const port = new Worker(url);
      const ours = new pdf.PDFWorker({ port });
      const task = pdf.getDocument({ ...options, BinaryDataFactory, worker: ours });
      const destroy = task.destroy.bind(task);
      // The document's own destroy() calls this one too.
      task.destroy = () =>
        destroy().finally(() => {
          ours.destroy();
          port.terminate();
        });
      return task;
    },
  };
}

let loading = null;

/**
 * @returns {Promise<void>} once every script has run; `host` is the element the <script> is in meanwhile. Rejects with
 * DV_LOAD_FAILED; the next call tries again. What was asked for has no viewer in it, so it may come at any time.
 */
export function loadScripts(host) {
  if (loading) return loading;
  if (globalThis.DV_MODE === undefined) globalThis.DV_MODE = "local";
  if (globalThis.DV_PDFJS_LOADER === undefined) globalThis.DV_PDFJS_LOADER = loadPdf;
  DV.$ = $;
  loading = loadPart("dcmnorm-wasm", host)
    .then(compileWasm)
    .then((module) => {
      useWasmModule(module);
      dvClassic.scripts();
    })
    .catch((error) => {
      loading = null; // the next mount tries again
      throw error;
    });
  return loading;
}
