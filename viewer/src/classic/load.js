// shell/load.js for the build without ES modules (scripts/build-package.mjs): the viewer's scripts are in this same
// one, as dvClassic.scripts(). What is large is in scripts of its own beside it, loaded when it's needed:
// dcmnorm-wasm.js (the module, deflated, as base64) and pdf.js (pdf.js and the text of its worker).
import { $ } from "../shell/jquery-private.js";
import { useWasmModule } from "./wasm.js";

const DV = globalThis.DV;
const parts = (DV.classicParts = {}); // what those scripts leave, by name

function loadPart(name, host) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const failed = () => {
      script.remove();
      reject(new Error(`the viewer's ${name}.js could not be loaded`));
    };
    script.onerror = failed;
    script.onload = () => {
      const part = parts[name];
      delete parts[name];
      if (part === undefined) return failed();
      script.remove();
      return resolve(part);
    };
    script.src = new URL(`${name}.js`, dvClassic.base).href;
    host.appendChild(script);
  });
}

async function compileWasm(base64) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const inflated = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return WebAssembly.compile(await new Response(inflated).arrayBuffer());
}

// pdf-document.js's DV_PDFJS_LOADER: pdf.js's getDocument, with a worker from this same script for each document, which
// ends with it (pdf.js's one GlobalWorkerOptions.workerPort takes no document while another is on its way out). It has
// no files of its own here (the standard fonts, its own JBIG2 and JPEG 2000 decoders, ICC profiles).
async function loadPdf() {
  const { library, worker } = await loadPart("pdf", DV.root);
  // pdf.js names itself on the window: what the page had there is put back.
  const names = ["pdfjsLib", "_pdfjsTestingUtils"];
  const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const pdf = library();
  names.forEach((name, i) => {
    delete globalThis[name];
    if (before[i]) Object.defineProperty(globalThis, name, before[i]);
  });
  const url = URL.createObjectURL(new Blob([worker], { type: "text/javascript" }));
  return {
    getDocument(options) {
      const port = new Worker(url);
      const ours = new pdf.PDFWorker({ port });
      const task = pdf.getDocument({ ...options, worker: ours });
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

/** @returns {Promise<void>} once every script has run; `host` is the element the <script> elements are in meanwhile. */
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
