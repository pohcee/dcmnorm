// Makes a sample's files (index.js asks), off the page's thread: it takes a second or two.
import * as wasm from "../vendor/dcmnorm-wasm/dcmnorm_wasm.js";
import { makeBody } from "./body.js";
import { makeSlide } from "./slide.js";

self.onmessage = async ({ data: id }) => {
  try {
    await wasm.default();
    const files = id === "slide" ? makeSlide(wasm) : makeBody(wasm, id);
    self.postMessage({ files }, files.map((file) => file.bytes.buffer));
  } catch (error) {
    self.postMessage({ error: String((error && error.message) || error) });
  }
};
