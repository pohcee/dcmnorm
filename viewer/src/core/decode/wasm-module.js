// The one place the viewer's dcmnorm-wasm is named, from a file of this folder: a bump is this line (or `wasmModuleUrl`
// in a decode worker's init message).
export const DCMNORM_WASM_MODULE = "../../../app/vendor/dcmnorm-wasm/dcmnorm_wasm.js";

/** That dcmnorm-wasm, loaded (once per page: a module that is already initialised stays as it is). */
export async function loadWasmModule() {
  const wasm = await import(DCMNORM_WASM_MODULE);
  await wasm.default();
  return wasm;
}

// The name of the registration's worker (module-worker.js). decode-worker.js runs its message loop in every other
// module worker; registration-worker.js, which uses decode-worker.js for its frames, only in this one.
export const REGISTRATION_WORKER = "dcmnorm-registration";
