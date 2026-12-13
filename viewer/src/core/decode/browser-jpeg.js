// The browser's own JPEG decoder, for the frames frame-route.js sends it ("browser-jpeg": 8-bit unsigned baseline or
// extended, colour only where the browser reads the colour as DICOM means it). WebCodecs ImageDecoder first, else
// createImageBitmap (Firefox, Safari), found by feature detection. No colour-space conversion: an ICC profile that
// must be applied sends the frame to the legacy route before it gets here.

import { jpegVerticalChromaSubsampled } from "./frame-route.js";

function sizeError(width, height, want) {
  const error = new Error(`browser JPEG decode gave ${width}x${height}, the header says ${want.width}x${want.height}`);
  error.code = "BROWSER_JPEG_SIZE";
  return error;
}

// 4:2:0 chroma: Chromium's VideoFrame-to-RGB conversion upsamples it differently from libjpeg's (and dcmnorm's) fancy
// upsampling, up to ~74 levels apart at colour edges (sc_jpeg_dcmtk_ybr_n1/np); createImageBitmap decodes those within 2.
// Such codestreams are found from their SOF before decoding (jpegVerticalChromaSubsampled); the frame format check
// stays as a safety net.
const UNFAITHFUL_FRAME_FORMATS = new Set(["I420", "I420A"]);

// RGBA of an image source (VideoFrame or ImageBitmap) through a 2D canvas.
function rgbaViaCanvas(image, width, height) {
  const canvas = new OffscreenCanvas(width, height); // eslint-disable-line no-undef
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(image, 0, 0);
  const data = ctx.getImageData(0, 0, width, height).data;
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

// The RGBA, or null when this decoder's frame would not be faithful (UNFAITHFUL_FRAME_FORMATS): the caller tries
// createImageBitmap.
async function viaImageDecoder(codestream, want) {
  const decoder = new ImageDecoder({ data: codestream, type: "image/jpeg", colorSpaceConversion: "none", preferAnimation: false }); // eslint-disable-line no-undef
  let frame = null;
  try {
    frame = (await decoder.decode({ frameIndex: 0 })).image;
    const width = frame.displayWidth;
    const height = frame.displayHeight;
    if (width !== want.width || height !== want.height) throw sizeError(width, height, want);
    if (UNFAITHFUL_FRAME_FORMATS.has(frame.format)) return null;
    let rgba = null;
    try {
      // VideoFrame.copyTo converts to RGBA itself where the browser supports it (with the frame's own colour space).
      const options = { format: "RGBA", colorSpace: "srgb" };
      const out = new Uint8Array(frame.allocationSize(options));
      await frame.copyTo(out, options);
      if (out.length === width * height * 4) rgba = out;
    } catch {
      rgba = null;
    }
    return rgba || rgbaViaCanvas(frame, width, height);
  } finally {
    if (frame) frame.close();
    decoder.close();
  }
}

async function viaBitmap(codestream, want) {
  const bitmap = await createImageBitmap(new Blob([codestream], { type: "image/jpeg" }), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  try {
    if (bitmap.width !== want.width || bitmap.height !== want.height) throw sizeError(bitmap.width, bitmap.height, want);
    return rgbaViaCanvas(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

/** Whether this scope can decode JPEG itself (ImageDecoder, or createImageBitmap with OffscreenCanvas). */
export function browserJpegAvailable(scope = globalThis) {
  return typeof scope.ImageDecoder === "function" || (typeof scope.createImageBitmap === "function" && typeof scope.OffscreenCanvas === "function");
}

/**
 * One JPEG codestream to RGBA8 (alpha 255): {rgba: Uint8Array (width * height * 4), route: "imagedecoder" | "bitmap"}.
 * Throws on a decode failure or when the image isn't `width` x `height` (the caller falls back to wasm).
 */
export async function decodeJpegRgba(codestream, { width, height }) {
  const want = { width, height };
  const imageDecoderFaithful = !jpegVerticalChromaSubsampled(codestream);
  if (imageDecoderFaithful && typeof ImageDecoder === "function") { // eslint-disable-line no-undef
    let supported = true;
    try {
      supported = typeof ImageDecoder.isTypeSupported !== "function" || (await ImageDecoder.isTypeSupported("image/jpeg")); // eslint-disable-line no-undef
    } catch {
      supported = true;
    }
    if (supported) {
      const rgba = await viaImageDecoder(codestream, want);
      if (rgba) return { rgba, route: "imagedecoder" };
    }
  }
  if (typeof createImageBitmap === "function" && typeof OffscreenCanvas === "function") { // eslint-disable-line no-undef
    return { rgba: await viaBitmap(codestream, want), route: "bitmap" };
  }
  throw new Error("no browser JPEG decoder in this scope");
}
