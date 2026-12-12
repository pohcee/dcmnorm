// viewer-core: the source of truth (spec section 10), first ported from the generated ES module copy (see PORTED_FROM.md).
// A host's server may load it back.
import __study_metadata from "./study-metadata.js";
import __texture_rules from "./texture-rules.js";

const module = { exports: {} };
const require = (name) => {
  if (name === "./study-metadata.js") return __study_metadata;
  if (name === "./texture-rules.js") return __texture_rules;
  throw new Error(`viewer-core: ${name} is not available in the browser copy`);
};

(function (module, exports, require) {
// viewer-core: the rendering decisions render-server and the browser viewer share (study metadata shape,
// default window, texture rules). Pure and isomorphic; see study-metadata.js and texture-rules.js.
const studyMetadata = require("./study-metadata.js");
const textureRules = require("./texture-rules.js");

module.exports = { ...studyMetadata, ...textureRules };
})(module, module.exports, require);

export default module.exports;
export const { buildStudyMetadata, indexInstancesBySop, normalizeUid, getInstanceSopClassUid, isPdfInstance, isRenderableImageInstance, JPEG_BASELINE_TRANSFER_SYNTAX_UID, MIN_TEXTURE_MAX_DIM, MAX_TEXTURE_MAX_DIM, DEFAULT_MAX_FRAME_STACK_BYTES, MAX_FRAME_STACK_BYTES_CEILING, DEFAULT_STACK_SLAB_TARGET_BYTES, STACK_SLAB_MAX_FACTOR, isColorInstance, hasOverlayPlane, isColorPassthroughEligible, parseOptionalFiniteNumber, resolveTextureMaxDim, resolveDefaultWindowOptions, resolveMaxStackBytes, estimateFrameStackSize, imageViewLabel, singleImageTargetsForSeries, isFrameStackEligibleSeries, resolveSlabRange, checkSlabRange, slabFramesFor, createGpuVolumeTooLargeError, createSlabRequestError, frameStackTooLargeError } = module.exports;
