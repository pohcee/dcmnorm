# Task 3 report: wasm indexFrames, FrameDecoder, singleFrameObject

Status: DONE. RED: all wasm-frames tests failed (no export). GREEN: 11/11 new tests; full `npm test` 87/87.

- bindings/wasm/src/frames.rs (new, own module; lib.rs only gains `mod frames;`).
- viewer/test/wasm-frames.test.js, viewer/test/fixtures.mjs (transcodedMultiframe, repoFile, virtualEncapsulated; the last also exposes `.prefix`).
- src/dicom_io/frame_decoder.rs: doc line on single_frame_part10 (header failure = bad_span).

Error `code` (Error with `.code`): indexFrames DV_FRAMES_IMPOSSIBLE / DV_FRAMES_IO (source read threw or non-EOF I/O) / DV_FRAMES_INVALID; DV_FRAME_ARGUMENT for bad facts/options; decoder: `unsupported:<reason>` (including `unsupported:codestream_mismatch`), `bad_span`, `output_size`, `codec`. Routing documented in the FrameDecoder doc comment (codec = terminal; unsupported:* = legacy route).

Notes:
- RLE (.1.2.5) cannot be produced with wasm.transcode (no RLE encoder in the wasm build), so that case uses repo file mr_rle.dcm (1 frame, int16), not the 3-frame MR.
- codestream_mismatch is only raised for component count / precision vs facts (not dimensions); test uses bitsStored 8 on a 12-bit J2K.
- Test reads the BOT as method "bot" for the transcodes (not "eot").
- renderFrame result field is `data` (not `bytes`).
