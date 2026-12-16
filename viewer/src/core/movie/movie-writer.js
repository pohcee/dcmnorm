// The one place that knows dcmnorm-wasm's MovieWriter (bindings/wasm/src/movie.rs):
//   new MovieWriter(width, height, frameRate, "mp4" | "mov"), addRgba(Uint8ClampedArray), finish() -> {mimeType, data}, free()

/** {add(rgba), finish() -> Uint8Array} of a movie with frames of width x height. */
export function openMovie(wasm, { width, height, frameRate, format = "mp4" }) {
  // A host may serve a dcmnorm-wasm of its own that is older than the viewer.
  if (typeof wasm.MovieWriter !== "function") throw new Error("This page's dcmnorm-wasm is too old to write movies.");
  const writer = new wasm.MovieWriter(width, height, frameRate, format);
  return {
    add: (rgba) => writer.addRgba(rgba),
    finish: () => writer.finish().data, // takes the writer: there is nothing left to free
  };
}
