// Which decoder takes a frame (spec section 5.2), decided in the decode worker from the frame index's pixel facts:
//   "browser-jpeg"  8-bit unsigned JPEG baseline/extended the browser decodes as DICOM means it (ImageDecoder, else
//                   createImageBitmap: browser-jpeg.js);
//   "wasm"          dcmnorm-wasm's FrameDecoder, straight to stored u16/i16 or RGBA8;
//   "legacy"        the texture export over a 1-frame object (singleFrameObject), for what FrameDecoder doesn't cover.
// Pure functions, no wasm: the worker passes frameDecoderSupport's answer in as `support`.

export const BROWSER_JPEG_TS = new Set(["1.2.840.10008.1.2.4.50", "1.2.840.10008.1.2.4.51"]);

function spanError(message) {
  const error = new Error(`bad frame span: ${message}`);
  error.code = "FRAME_SPAN_INVALID";
  return error;
}

/**
 * "browser-jpeg" | "wasm" | "legacy" for one frame. opts: {icc ("apply" | "ignore"), targetMaxDim?, codestream? (the
 * frame's JPEG codestream: colour needs it, see jpegColourSafe), support? (wasm.frameDecoderSupport(pixel); taken as
 * supported when absent)}.
 */
export function chooseRoute(pixel, { icc = "apply", targetMaxDim, codestream, support } = {}) {
  if (support && support.supported === false) return "legacy";
  if (icc === "apply" && pixel.hasIccProfile && pixel.samplesPerPixel === 3) return "legacy";
  if (pixel.hasModalityLutSequence) return "legacy";
  if (targetMaxDim != null && targetMaxDim < Math.max(pixel.rows, pixel.columns)) return "legacy";
  if (
    BROWSER_JPEG_TS.has(pixel.transferSyntaxUid) &&
    pixel.bitsAllocated === 8 &&
    pixel.pixelRepresentation === 0 &&
    (pixel.samplesPerPixel === 1 || (pixel.samplesPerPixel === 3 && !!codestream && jpegColourSafe(codestream, pixel.photometricInterpretation)))
  ) {
    return "browser-jpeg";
  }
  return "wasm";
}

// A codestream's marker segments up to SOS: {sof: {marker, precision, factors: [{h, v}]}, adobeTransform} or null when
// it isn't a well-formed JPEG header (no SOI, cut short, no SOF, two SOFs, no SOS).
function scanJpeg(b) {
  if (!b || b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let adobeTransform = null;
  let sof = null;
  let at = 2;
  while (at < b.length) {
    if (b[at] !== 0xff) return null;
    // Fill bytes: a run of 0xFF before the marker.
    while (at < b.length && b[at] === 0xff) at += 1;
    if (at >= b.length) return null;
    const marker = b[at];
    at += 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // no length
    if (marker === 0xd9) return null; // EOI before SOS
    if (at + 2 > b.length) return null;
    const length = (b[at] << 8) | b[at + 1];
    if (length < 2 || at + length > b.length) return null;
    const body = at + 2;
    if (marker === 0xda) return sof ? { sof, adobeTransform } : null;
    if (marker === 0xee && length >= 14 && b[body] === 0x41 && b[body + 1] === 0x64 && b[body + 2] === 0x6f && b[body + 3] === 0x62 && b[body + 4] === 0x65) {
      adobeTransform = b[body + 11];
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (sof !== null) return null;
      const count = length >= 8 ? b[body + 5] : 0;
      if (length < 8 + 3 * count) return null;
      const factors = [];
      for (let c = 0; c < count; c += 1) factors.push({ h: b[body + 7 + 3 * c] >> 4, v: b[body + 7 + 3 * c] & 15 });
      sof = { marker, precision: b[body], factors };
    }
    at += length;
  }
  return null; // no SOS
}

/**
 * Whether the browser's JPEG decoder gives a colour codestream the colours DICOM means: an 8-bit SOF0/SOF1/SOF2, and
 * for RGB an Adobe APP14 segment saying "no transform" (without it a browser converts from YCbCr); for YBR_FULL and
 * YBR_FULL_422 anything but that marker. Markers are scanned up to SOS.
 */
export function jpegColourSafe(codestream, photometric) {
  const scan = scanJpeg(codestream);
  if (!scan) return false;
  const { sof, adobeTransform } = scan;
  if (sof.precision !== 8 || (sof.marker !== 0xc0 && sof.marker !== 0xc1 && sof.marker !== 0xc2)) return false;
  if (photometric === "RGB") return adobeTransform === 0;
  if (photometric === "YBR_FULL" || photometric === "YBR_FULL_422") return adobeTransform !== 0;
  return false;
}

/**
 * Whether a colour codestream's components differ in vertical sampling (4:2:0 and the like: Chromium's ImageDecoder
 * gives those as I420 frames whose conversion to RGB isn't libjpeg's upsampling, so browser-jpeg.js decodes them with
 * createImageBitmap instead). False for one component, 4:4:4 and 4:2:2, and for anything scanJpeg can't read.
 */
export function jpegVerticalChromaSubsampled(codestream) {
  const scan = scanJpeg(codestream);
  if (!scan || scan.sof.factors.length < 2) return false;
  const v = scan.sof.factors.map((f) => f.v);
  return Math.max(...v) !== Math.min(...v);
}

/**
 * A frame span's codestream. Native: the span itself. Encapsulated: the span is one or more items (FFFE,E000) with
 * nothing between or after them; one item gives a view of its value (no copy), several are joined. Anything else
 * throws {code: "FRAME_SPAN_INVALID"}.
 */
export function codestreamOf(span, encapsulated) {
  if (!encapsulated) return span;
  const parts = [];
  let total = 0;
  let at = 0;
  const view = new DataView(span.buffer, span.byteOffset, span.byteLength);
  while (at < span.length) {
    if (at + 8 > span.length) throw spanError(`${span.length - at} bytes after the last item`);
    if (view.getUint16(at, true) !== 0xfffe || view.getUint16(at + 2, true) !== 0xe000) throw spanError(`no item tag at ${at}`);
    const length = view.getUint32(at + 4, true);
    if (length === 0xffffffff || at + 8 + length > span.length) throw spanError(`item at ${at} runs past the span`);
    parts.push(span.subarray(at + 8, at + 8 + length));
    total += length;
    at += 8 + length;
  }
  if (parts.length === 0) throw spanError("empty");
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let to = 0;
  for (const part of parts) {
    out.set(part, to);
    to += part.length;
  }
  return out;
}
