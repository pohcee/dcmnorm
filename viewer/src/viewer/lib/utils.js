// The viewer's shared helpers (plain globals, classic script; loaded after src/viewer/lib/html-escape.js, which has the escape helpers
// escapeHtml / escapeAttr). Only what the viewer calls: the query
// parameters, the GPU-path decision and display-quality helpers, and the permission check. A host's session, API,
// render-server, portal-state and form helpers are not part of this viewer.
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

// DICOM transfer syntaxes that discard pixel data at acquisition/storage time - lossy at the
// SOURCE, independent of how faithfully any downstream pipeline (GPU texture or server-side
// JPEG) transports what's left. Not exhaustive of every registered UID (deliberately - this
// drives a compact HUD indicator, not a legal/regulatory classification), but covers the
// transfer syntaxes actually seen in clinical DICOM: JPEG Baseline/Extended, JPEG-LS near-
// lossless, JPEG 2000 lossy variants, the MPEG-2/MPEG-4/HEVC video codecs, and lossy HTJ2K.
// Everything NOT in this set (uncompressed VR, RLE, JPEG Lossless, JPEG-LS Lossless, JPEG 2000
// Lossless, lossless HTJ2K) is treated as lossless by omission.
var LOSSY_TRANSFER_SYNTAX_UIDS = new Set([
  "1.2.840.10008.1.2.4.50", // JPEG Baseline (Process 1)
  "1.2.840.10008.1.2.4.51", // JPEG Extended (Process 2 & 4)
  "1.2.840.10008.1.2.4.81", // JPEG-LS Near-lossless
  "1.2.840.10008.1.2.4.91", // JPEG 2000 (lossy)
  "1.2.840.10008.1.2.4.93", // JPEG 2000 Part 2 Multi-component (lossy)
  "1.2.840.10008.1.2.4.100", // MPEG2 Main Profile / Main Level
  "1.2.840.10008.1.2.4.101", // MPEG2 Main Profile / High Level
  "1.2.840.10008.1.2.4.102", // MPEG-4 AVC/H.264 High Profile
  "1.2.840.10008.1.2.4.103", // MPEG-4 AVC/H.264 BD-compatible High Profile
  "1.2.840.10008.1.2.4.104", // MPEG-4 AVC/H.264 High Profile for 2D Video
  "1.2.840.10008.1.2.4.105", // MPEG-4 AVC/H.264 High Profile for 3D Video
  "1.2.840.10008.1.2.4.106", // MPEG-4 AVC/H.264 Stereo High Profile
  "1.2.840.10008.1.2.4.107", // HEVC/H.265 Main Profile
  "1.2.840.10008.1.2.4.108", // HEVC/H.265 Main 10 Profile
  "1.2.840.10008.1.2.4.203", // High-Throughput JPEG 2000 (lossy)
]);

function isLossyTransferSyntax(transferSyntaxUid) {
  return LOSSY_TRANSFER_SYNTAX_UIDS.has(String(transferSyntaxUid || "").trim());
}

// The one lossy transfer syntax a browser can decode natively (a single JPEG fragment per frame,
// no temporal/inter-frame prediction) - the server can serve its original bytes untouched instead
// of decoding and re-encoding a fresh JPEG (see study-service.js's renderInstance passthrough
// path). Every other lossy transfer syntax below still needs a real decode somewhere.
var JPEG_BASELINE_TRANSFER_SYNTAX_UID = "1.2.840.10008.1.2.4.50";

// Tooltip-only human-readable names for LOSSY_TRANSFER_SYNTAX_UIDS above, copied from that set's
// own inline comments - NOT a general DICOM UID dictionary (dcmnorm-dictionary/src/uids.rs has
// one, but it's Rust-only and not worth a new client/server round trip just for HUD text). Keep
// this in sync with LOSSY_TRANSFER_SYNTAX_UIDS by hand - both live in the same file/section.
var LOSSY_TRANSFER_SYNTAX_DESCRIPTIONS = {
  "1.2.840.10008.1.2.4.50": "JPEG Baseline (Process 1)",
  "1.2.840.10008.1.2.4.51": "JPEG Extended (Process 2 & 4)",
  "1.2.840.10008.1.2.4.81": "JPEG-LS Near-lossless",
  "1.2.840.10008.1.2.4.91": "JPEG 2000 (lossy)",
  "1.2.840.10008.1.2.4.93": "JPEG 2000 Part 2 Multi-component (lossy)",
  "1.2.840.10008.1.2.4.100": "MPEG2 Main Profile / Main Level",
  "1.2.840.10008.1.2.4.101": "MPEG2 Main Profile / High Level",
  "1.2.840.10008.1.2.4.102": "MPEG-4 AVC/H.264 High Profile",
  "1.2.840.10008.1.2.4.103": "MPEG-4 AVC/H.264 BD-compatible High Profile",
  "1.2.840.10008.1.2.4.104": "MPEG-4 AVC/H.264 High Profile for 2D Video",
  "1.2.840.10008.1.2.4.105": "MPEG-4 AVC/H.264 High Profile for 3D Video",
  "1.2.840.10008.1.2.4.106": "MPEG-4 AVC/H.264 Stereo High Profile",
  "1.2.840.10008.1.2.4.107": "HEVC/H.265 Main Profile",
  "1.2.840.10008.1.2.4.108": "HEVC/H.265 Main 10 Profile",
  "1.2.840.10008.1.2.4.203": "High-Throughput JPEG 2000 (lossy)",
};

function describeTransferSyntax(uid) {
  const normalized = String(uid || "").trim();
  return LOSSY_TRANSFER_SYNTAX_DESCRIPTIONS[normalized] || normalized || "unknown";
}

// Combines every lossy/lossless signal the viewer has into the one compact HUD status a
// radiologist actually needs (see decision #10) - checked in priority order, most-lossy first,
// since e.g. a lossy SOURCE stays lossy regardless of how faithfully the texture pipeline
// transports what's left of it. `mode` is "client" (GPU texture path) or "server" (fallback
// per-frame JPEG path, always lossy/8-bit by construction - see studies.mprReformat/
// studies.render). Returns { label, detail, className, title } for direct HUD rendering.
// Badge text is intentionally a small fixed set of short, constant-length-ish tokens (not
// free-form prose) so the HUD badge can use a fixed CSS width - it sits in a right-anchored
// corner, and text-length-driven resizing was visibly distracting during rapid updates (e.g.
// scrolling through a slice stack). The pipeline prefix (GPU/SRV) disambiguates the one case
// where quality alone doesn't say which path rendered it: a lossy-source image reads "LOSSY" on
// both pipelines, since neither can recover detail already discarded at the source.
function classifyDisplayQuality({ mode, lossless, downsampled, sourceIsLossy, sourceTransferSyntaxUid, passthrough }) {
  // const pipeline = mode === "server" ? "SRV" : "GPU";
  // Normalized/carried through on every returned object below - lets a caller (e.g.
  // ViewportController.isWindowLevelToolAvailable, which gates interactive W/L on NOT being
  // server mode - a per-tick studies.render round trip is too slow to drag) branch on the same
  // mode this function itself already resolved, instead of re-deriving it or matching display text.
  const resolvedMode = mode === "server" ? "server" : "client";
  // Checked BEFORE the mode branch (unlike before, when mode==="server" returned unconditionally
  // without ever looking at sourceIsLossy) - a lossy SOURCE stays lossy no matter which pipeline
  // rendered it, so both the server-JPEG path and the GPU-texture path must show the same "can
  // never be better" badge instead of the server path always claiming a generic reducible
  // "8-BIT" quality that a lossless-source image would eventually still upgrade past.
  if (sourceIsLossy) {
    return {
      text: `LOSSY (SRC)`,
      className: "hud-quality-lossy",
      title: passthrough
        ? `Native ${describeTransferSyntax(sourceTransferSyntaxUid)} - delivered unmodified at full source resolution, no server-side decode/re-encode`
        : `Source transfer syntax: ${describeTransferSyntax(sourceTransferSyntaxUid)} (lossy)`,
      mode: resolvedMode,
      // finalQuality (all branches): nothing better will ever replace what's on screen - viewer
      // metrics' "first lossless" milestone. A lossy source is final once it's shown without a
      // server re-encode (GPU texture or byte-for-byte passthrough).
      finalQuality: resolvedMode === "client" || !!passthrough,
    };
  }
  if (mode === "server") {
    return {
      text: `LOSSY (8-BIT)`,
      className: "hud-quality-lossy",
      title: "8-bit windowed JPEG",
      mode: resolvedMode,
      finalQuality: false,
    };
  }
  if (!lossless) {
    return {
      text: `LOSSY (QUANT)`,
      className: "hud-quality-lossy",
      title: "Bounded-error quantization (non-integer source values)",
      mode: resolvedMode,
      finalQuality: true,
    };
  }
  if (downsampled) {
    return {
      text: `LOSSLESS (LO-RES)`,
      className: "hud-quality-lossless",
      title: "Lossless, reduced resolution (progressive load or capability-clamped)",
      mode: resolvedMode,
      finalQuality: false,
    };
  }
  return {
    text: `LOSSLESS`,
    className: "hud-quality-lossless",
    title: "Lossless, full resolution",
    mode: resolvedMode,
    finalQuality: true,
  };
}

// ---- Permissions ----
// The client config's `Permissions` are the user's permission ids (viewer-main.js: the viewer's own config, view only,
// unless a host passes its own). They only hide what the user cannot do. A config with no `Permissions`, only `Admin`:
// an admin holds everything, anyone else the legacy non-admin set below.
var LEGACY_NON_ADMIN_PERMISSIONS = [
  "study.view", "study.download", "study.share", "study.send", "study.upload",
  "worklist.claim", "worklist.mark_read", "worklist.hold", "worklist.notes",
  "peer.review", "report.view", "ops.edge_status",
];

// `cfg` defaults to the page's global `clientConfig` (pages that keep it in a local pass it).
function hasPerm(perm, cfg) {
  var c = cfg !== undefined ? cfg : typeof window !== "undefined" ? DV.clientConfig : undefined;
  if (!c || typeof perm !== "string") return false;
  if (Array.isArray(c.Permissions)) return c.Permissions.indexOf(perm) >= 0;
  if (c.Admin) return true;
  return LEGACY_NON_ADMIN_PERMISSIONS.indexOf(perm) >= 0;
}

// Node tests load this file for the helpers.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { hasPerm: hasPerm, getUrlParameters: getUrlParameters, classifyDisplayQuality: classifyDisplayQuality, isLossyTransferSyntax: isLossyTransferSyntax };
}

// What other files use.
Object.assign(DV, { getUrlParameters, probeGpuTextureCapabilities, getGpuRenderModeOverride, resolveGpuRenderMode,
  isLossyTransferSyntax, JPEG_BASELINE_TRANSFER_SYNTAX_UID, classifyDisplayQuality, hasPerm });
})((globalThis.DV = globalThis.DV || {}));
