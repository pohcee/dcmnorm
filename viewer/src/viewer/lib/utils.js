// The viewer's shared helpers (plain globals, classic script; loaded after src/viewer/lib/html-escape.js, which has the escape helpers
// escapeHtml / escapeAttr). Only what the viewer calls: the query
// parameters, the GPU-path decision and display-quality helpers, and the permission check.
(function (DV) {

// The page's query parameters (?coldstart, ?render=client|server, ...): name -> decoded value (undefined for a bare name).
function getUrlParameters() {
  var vars = [],
    hash;
  var hashes = window.location.href.slice(window.location.href.indexOf("?") + 1).split("&");
  for (var i = 0; i < hashes.length; i++) {
    hash = hashes[i].split("=");
    // Decode URL-encoded parameter values
    vars[hash[0]] = hash[1] ? decodeURIComponent(hash[1]) : hash[1];
  }
  return vars;
}

// WebGL2's spec floor for MAX_3D_TEXTURE_SIZE is 256 - a real device could report exactly that
// and technically "work", but a volume clamped to 256 voxels/axis is barely useful for MPR, so
// this is a sanity floor for probeGpuTextureCapabilities' `eligible` flag, not a quality target.
var MIN_USABLE_3D_TEXTURE_SIZE = 256;

var _gpuTextureCapabilitiesCache = null;

// Probes whether this browser/device can drive the client-side GPU MPR volume-rendering path
// (src/viewer/gpu-volume-renderer.js) - WebGL2 plus a 3D texture size ceiling large enough to be
// worth using. Memoized (a WebGL context is real, if cheap, browser state - no need to probe more
// than once per page load) and follows this file's existing graceful-fallback idiom (try/catch,
// return a safe "unsupported" shape, never throw) - callers (mpr-controller.js) fall back to the
// existing server-side per-frame reformat pipeline when `eligible` is false.
function probeGpuTextureCapabilities() {
  if (_gpuTextureCapabilitiesCache) return _gpuTextureCapabilitiesCache;

  var result = { webgl2: false, maxTextureSize: null, max3DTextureSize: null, eligible: false, renderer: "", colorBufferFloat: false, colorBufferHalfFloat: false, volumeFloatRender: false };
  try {
    var canvas = document.createElement("canvas");
    var gl = canvas.getContext("webgl2");
    if (gl) {
      result.webgl2 = true;
      result.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      result.max3DTextureSize = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE);
      result.eligible = result.max3DTextureSize >= MIN_USABLE_3D_TEXTURE_SIZE;
      // The GPU's own name, for this workstation's frame stack limit (study-store.js's
      // classifyGpuRenderer / gpuMaxStackBytes). Unmasked where the browser allows it.
      var debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
      result.renderer = String((debugInfo && gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || "");
      // The R16F MPR volume: either extension makes R16F color-renderable, so the volume
      // is converted on the GPU and read back as FLOAT; without both it is converted in JS (still
      // eligible - gpu-volume-renderer.js has a fallback for each step).
      var supported = gl.getSupportedExtensions() || [];
      result.colorBufferFloat = supported.indexOf("EXT_color_buffer_float") >= 0;
      result.colorBufferHalfFloat = supported.indexOf("EXT_color_buffer_half_float") >= 0;
      result.volumeFloatRender = result.colorBufferFloat || result.colorBufferHalfFloat;

      var loseContext = gl.getExtension("WEBGL_lose_context");
      if (loseContext) loseContext.loseContext();
    }
  } catch (e) {
    console.warn("GPU texture capability probe failed:", e);
    result = { webgl2: false, maxTextureSize: null, max3DTextureSize: null, eligible: false, renderer: "", colorBufferFloat: false, colorBufferHalfFloat: false, volumeFloatRender: false };
  }

  _gpuTextureCapabilitiesCache = result;
  return result;
}

// Debug override for the GPU-vs-server-side-fallback render path decision (see
// probeGpuTextureCapabilities), mirroring the existing nocache/purgecache query-param
// convention: `?render=server` forces the existing server-side pipeline even on a GPU-eligible
// client, `?render=client` forces the GPU path even if the capability probe would otherwise say
// no (useful for QA on a machine whose own capability report is itself in question). Any other
// value (or omitted) defers entirely to the real capability probe - returns `null` in that case,
// not a boolean, so callers can tell "no override" apart from "override says use fallback".
// Shared by every 2D/3D GPU-path decision in the viewer (MPR and the large-2D-image path) - see
// decision #9's "one consistent choice per session": both must read this SAME function, not
// invent their own query-param handling.
function getGpuRenderModeOverride() {
  var value = (getUrlParameters()["render"] || "").toLowerCase();
  if (value === "server") return false;
  if (value === "client") return true;
  return null;
}

// The one function every GPU-vs-server-side-fallback decision in the viewer should call (MPR
// AND the 2D large-image path) - combines the debug override with the real capability probe, so
// neither call site reimplements that precedence independently. See decision #9: this is a
// single consistent choice per client session, not something decided per-pane or per-image-kind.
function resolveGpuRenderMode() {
  var override = getGpuRenderModeOverride();
  if (override != null) return override;
  return probeGpuTextureCapabilities().eligible;
}

// Transfer syntaxes by what they say of loss (PS3.5 Table A-1, PS3.6 Annex A). Lossy by their process: JPEG Baseline and
// Extended and the other DCT processes (retired ones too), JPEG-LS near-lossless, the MPEG-2, MPEG-4 AVC and HEVC video
// codecs (their fragmentable forms too), and JPEG XL recompression of a JPEG. Lossless or lossy, which only Lossy Image Compression (0028,2110) tells:
// JPEG 2000 (.91, .93), JPEG XL (.112), High-Throughput JPEG 2000 (.203) and their JPIP references. Every other syntax
// (uncompressed, deflated, RLE, JPEG Lossless, JPEG-LS lossless, the lossless-only JPEG 2000, JPEG XL and HTJ2K ones)
// is lossless. Keep LOSSY_TS in src/core/import/dicom.js equal to the first set (test/lossy-syntax.test.js).
var LOSSY_TRANSFER_SYNTAX_UIDS = new Set([
  "1.2.840.10008.1.2.4.50", // JPEG Baseline (Process 1)
  "1.2.840.10008.1.2.4.51", // JPEG Extended (Process 2 & 4)
  "1.2.840.10008.1.2.4.52", // JPEG Extended (Process 3 & 5), retired
  "1.2.840.10008.1.2.4.53", // JPEG Spectral Selection, Non-Hierarchical (Process 6 & 8), retired
  "1.2.840.10008.1.2.4.54", // JPEG Spectral Selection, Non-Hierarchical (Process 7 & 9), retired
  "1.2.840.10008.1.2.4.55", // JPEG Full Progression, Non-Hierarchical (Process 10 & 12), retired
  "1.2.840.10008.1.2.4.56", // JPEG Full Progression, Non-Hierarchical (Process 11 & 13), retired
  "1.2.840.10008.1.2.4.59", // JPEG Extended, Hierarchical (Process 16 & 18), retired
  "1.2.840.10008.1.2.4.60", // JPEG Extended, Hierarchical (Process 17 & 19), retired
  "1.2.840.10008.1.2.4.61", // JPEG Spectral Selection, Hierarchical (Process 20 & 22), retired
  "1.2.840.10008.1.2.4.62", // JPEG Spectral Selection, Hierarchical (Process 21 & 23), retired
  "1.2.840.10008.1.2.4.63", // JPEG Full Progression, Hierarchical (Process 24 & 26), retired
  "1.2.840.10008.1.2.4.64", // JPEG Full Progression, Hierarchical (Process 25 & 27), retired
  "1.2.840.10008.1.2.4.81", // JPEG-LS Near-lossless
  "1.2.840.10008.1.2.4.100", // MPEG2 Main Profile / Main Level
  "1.2.840.10008.1.2.4.101", // MPEG2 Main Profile / High Level
  "1.2.840.10008.1.2.4.102", // MPEG-4 AVC/H.264 High Profile
  "1.2.840.10008.1.2.4.103", // MPEG-4 AVC/H.264 BD-compatible High Profile
  "1.2.840.10008.1.2.4.104", // MPEG-4 AVC/H.264 High Profile for 2D Video
  "1.2.840.10008.1.2.4.105", // MPEG-4 AVC/H.264 High Profile for 3D Video
  "1.2.840.10008.1.2.4.106", // MPEG-4 AVC/H.264 Stereo High Profile
  "1.2.840.10008.1.2.4.107", // HEVC/H.265 Main Profile
  "1.2.840.10008.1.2.4.108", // HEVC/H.265 Main 10 Profile
  "1.2.840.10008.1.2.4.100.1", // Fragmentable MPEG2 Main Profile / Main Level
  "1.2.840.10008.1.2.4.101.1", // Fragmentable MPEG2 Main Profile / High Level
  "1.2.840.10008.1.2.4.102.1", // Fragmentable MPEG-4 AVC/H.264 High Profile
  "1.2.840.10008.1.2.4.103.1", // Fragmentable MPEG-4 AVC/H.264 BD-compatible High Profile
  "1.2.840.10008.1.2.4.104.1", // Fragmentable MPEG-4 AVC/H.264 High Profile for 2D Video
  "1.2.840.10008.1.2.4.105.1", // Fragmentable MPEG-4 AVC/H.264 High Profile for 3D Video
  "1.2.840.10008.1.2.4.106.1", // Fragmentable MPEG-4 AVC/H.264 Stereo High Profile
  "1.2.840.10008.1.2.4.111", // JPEG XL JPEG Recompression (of a lossy JPEG)
]);
var EITHER_TRANSFER_SYNTAX_UIDS = new Set([
  "1.2.840.10008.1.2.4.91", // JPEG 2000
  "1.2.840.10008.1.2.4.93", // JPEG 2000 Part 2 Multi-component
  "1.2.840.10008.1.2.4.94", // JPIP Referenced
  "1.2.840.10008.1.2.4.95", // JPIP Referenced Deflate
  "1.2.840.10008.1.2.4.112", // JPEG XL
  "1.2.840.10008.1.2.4.203", // High-Throughput JPEG 2000
  "1.2.840.10008.1.2.4.204", // JPIP HTJ2K Referenced
  "1.2.840.10008.1.2.4.205", // JPIP HTJ2K Referenced Deflate
]);

// Lossy by its syntax alone.
function isLossyTransferSyntax(transferSyntaxUid) {
  return LOSSY_TRANSFER_SYNTAX_UIDS.has(String(transferSyntaxUid || "").trim());
}

const saysLossy = (metadata) => String(metadata.LossyImageCompression || "").trim() === "01";

// The transfer syntax of a file stored with loss (lossy by its syntax, or one that may be either and the header says
// "01"), else null: the image-quality HUD's "compressed", which is about the stored file, not the image's history.
function lossySourceSyntax(metadata) {
  if (!metadata) return null;
  const ts = String(metadata.TransferSyntaxUID || "").trim();
  if (LOSSY_TRANSFER_SYNTAX_UIDS.has(ts) || (EITHER_TRANSFER_SYNTAX_UIDS.has(ts) && saysLossy(metadata))) return ts;
  return null;
}

// Whether the image lost something to compression once, by its header (DICOM JSON by keyword): it says so (Lossy Image Compression
// "01", which stays when the file is decompressed later), or its file is stored with loss.
function isLossyImage(metadata) {
  if (!metadata) return false;
  return saysLossy(metadata) || isLossyTransferSyntax(metadata.TransferSyntaxUID);
}

// The one lossy transfer syntax a browser can decode natively (a single JPEG fragment per frame,
// no temporal/inter-frame prediction) - the server can serve its original bytes untouched instead
// of decoding and re-encoding a fresh JPEG (see viewer-core's
// isColorPassthroughEligible). Every other lossy transfer syntax below still needs a real decode somewhere.
var JPEG_BASELINE_TRANSFER_SYNTAX_UID = "1.2.840.10008.1.2.4.50";

// What kind of picture a pane shows: {picture, mode, finalQuality}. Nothing of it is written on the image; the pane has
// `picture` as an attribute (ViewportController.updateQualityHud):
//   "compressed"  the source itself lost something when it was compressed, whichever way it is drawn
//   "rendered"    an 8-bit windowed JPEG that the source made (mode "server")
//   "rounded"     pixel values that were quantized within a bound (non-integer source values)
//   "reduced"     every value as stored, in a lower resolution (a progressive load, or what the GPU takes)
//   "full"        every value as stored, in full resolution
// mode: "server" or "client" (drawn from a GPU texture), which ViewportController.isWindowLevelToolAvailable goes by.
// finalQuality: nothing better will replace what is on the screen (a host's metrics).
function classifyDisplayQuality({ mode, lossless, downsampled, sourceIsLossy, passthrough }) {
  const isServer = mode === "server";
  const told = (picture, finalQuality) => ({ picture, mode: isServer ? "server" : "client", finalQuality });
  if (sourceIsLossy) return told("compressed", !isServer || !!passthrough);
  if (isServer) return told("rendered", false);
  if (!lossless) return told("rounded", true);
  return downsampled ? told("reduced", false) : told("full", true);
}

// ---- Permissions ----
// The client config's `Permissions` are the user's permission ids (viewer-main.js: the viewer's own config, view only,
// unless a host passes its own). They only hide what the user cannot do. A config with no `Permissions`, only `Admin`:
// an admin holds everything, anyone else nothing.

// `cfg` defaults to the page's global `clientConfig` (pages that keep it in a local pass it).
function hasPerm(perm, cfg) {
  var c = cfg !== undefined ? cfg : typeof window !== "undefined" ? DV.clientConfig : undefined;
  if (!c || typeof perm !== "string") return false;
  if (Array.isArray(c.Permissions)) return c.Permissions.indexOf(perm) >= 0;
  return !!c.Admin;
}

// Node tests load this file for the helpers.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { hasPerm: hasPerm, getUrlParameters: getUrlParameters, classifyDisplayQuality: classifyDisplayQuality, isLossyTransferSyntax: isLossyTransferSyntax, isLossyImage: isLossyImage, lossySourceSyntax: lossySourceSyntax };
}

// What other files use.
Object.assign(DV, { getUrlParameters, probeGpuTextureCapabilities, getGpuRenderModeOverride, resolveGpuRenderMode,
  isLossyTransferSyntax, isLossyImage, lossySourceSyntax, JPEG_BASELINE_TRANSFER_SYNTAX_UID, classifyDisplayQuality, hasPerm });
})((globalThis.DV = globalThis.DV || {}));
