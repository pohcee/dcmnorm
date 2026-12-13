package com.pohcee.dcmnorm;

/**
 * Raised by the frame APIs ({@link Dcmnorm#indexFrames}, {@link Dcmnorm#decodeFrame}, {@link
 * FrameDecoder}, {@link Dcmnorm#frameDecoderSupport}, {@link Dcmnorm#singleFrameObject}) with a
 * machine-readable {@link #getCode() code}, the same codes the Node, Python and WebAssembly
 * bindings use:
 *
 * <ul>
 *   <li>{@code DV_FRAMES_IMPOSSIBLE}: a NumberOfFrames the Pixel Data can't hold;
 *   <li>{@code DV_FRAMES_IO}: reading the file failed;
 *   <li>{@code DV_FRAMES_INVALID}: not a readable Part 10 file (or a deflated one);
 *   <li>{@code DV_FRAME_ARGUMENT}: a bad argument (facts, options, frame number);
 *   <li>{@code unsupported:<reason>}: a layout the decoder leaves to {@link Dcmnorm#renderFrame}
 *       (e.g. {@code unsupported:bits_allocated} for 32-bit RT Dose, or {@code
 *       unsupported:codestream_mismatch});
 *   <li>{@code bad_span}: the bytes are not one frame's (re-index with {@link
 *       IndexFramesOptions#useOffsetTables useOffsetTables(false)});
 *   <li>{@code output_size}: {@code decodeInto}'s {@code out} is not {@link
 *       FrameDecoder#getFrameBytes()} long;
 *   <li>{@code codec}: the codec failed.
 * </ul>
 */
public class FrameException extends DcmnormException {
    private static final long serialVersionUID = 1L;

    private final String code;

    /** Constructed by native code (src/frames.rs, {@code throw_coded}) and {@link Dcmnorm}. */
    FrameException(String message, String code) {
        super(message, kindOf(code), null, null, -1);
        this.code = code;
    }

    private static Kind kindOf(String code) {
        if (code == null) {
            return Kind.OTHER;
        }
        switch (code) {
            case "DV_FRAMES_IO":
                return Kind.IO;
            case "DV_FRAMES_INVALID":
            case "DV_FRAMES_IMPOSSIBLE":
                return Kind.INVALID_DICOM;
            case "DV_FRAME_ARGUMENT":
            case "output_size":
                return Kind.INVALID_ARGUMENT;
            case "bad_span":
            case "codec":
                return Kind.DECODE;
            default:
                return Kind.OTHER;
        }
    }

    /** The failure's code (see the class doc). */
    public String getCode() {
        return code;
    }
}
