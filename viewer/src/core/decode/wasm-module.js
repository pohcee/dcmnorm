// The one place the viewer's dcmnorm-wasm is named, from a file of this folder: a bump is this line (or `wasmModuleUrl`
// in a decode worker's init message).
export const DCMNORM_WASM_MODULE = "../../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js";

/** That dcmnorm-wasm, loaded (once per page: a module that is already initialised stays as it is). */
export async function loadWasmModule() {
  const wasm = await import(DCMNORM_WASM_MODULE);
  await wasm.default();
  return wasm;
}
