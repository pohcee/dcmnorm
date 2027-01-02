package com.pohcee.dcmnorm;

import java.util.Objects;

/**
 * Decodes the frames of one source straight to stored samples ({@code "uint16"} / {@code
 * "int16"} grey, little-endian, masked to BitsStored and sign-extended (JPEG 2000: to the depth of the codestream if that is greater)) or {@code "rgba8"} - the
 * decoder of the Node, Python and WebAssembly bindings. A span is the bytes of one {@link
 * FrameIndex} span, read from the source. Keeps a scratch buffer between frames.
 *
 * <p>Holds native memory: <strong>close it</strong> ({@link #close()}, ideally via
 * try-with-resources), as {@link DicomVolumeHandle}. Calls on one decoder are serialized; use one
 * decoder per thread to decode in parallel.
 */
public final class FrameDecoder implements AutoCloseable {
    private long nativeHandle;
    private final int width;
    private final int height;
    private final String sampleFormat;
    private final int frameBytes;

    /**
     * @throws FrameException {@code unsupported:<reason>} for a layout this decoder doesn't
     *     handle (render those frames instead), or {@code codec}, "frame too large": a frame
     *     decodes to at most {@code Integer.MAX_VALUE - 8} bytes (the longest {@code byte[]}), so
     *     a header claiming more is
     *     refused before anything is allocated
     */
    public FrameDecoder(PixelFacts pixel) throws FrameException {
        Objects.requireNonNull(pixel, "pixel");
        long handle = Dcmnorm.nativeFrameDecoderNew(pixel.toJson());
        try {
            this.sampleFormat = Dcmnorm.nativeFrameDecoderSampleFormat(handle);
            this.frameBytes = Dcmnorm.nativeFrameDecoderFrameBytes(handle);
        } catch (Throwable error) {
            Dcmnorm.nativeFrameDecoderFree(handle);
            throw error;
        }
        this.nativeHandle = handle;
        this.width = pixel.getColumns();
        this.height = pixel.getRows();
    }

    private long checkOpen() {
        if (nativeHandle == 0) {
            throw new IllegalStateException("FrameDecoder is already closed");
        }
        return nativeHandle;
    }

    public int getWidth() {
        return width;
    }

    public int getHeight() {
        return height;
    }

    /** {@code "uint16"}, {@code "int16"} or {@code "rgba8"}. */
    public String getSampleFormat() {
        return sampleFormat;
    }

    /** {@code width * height * (2 | 4)}: a decoded frame's length (at most {@code
     * Integer.MAX_VALUE - 8}). */
    public int getFrameBytes() {
        return frameBytes;
    }

    /**
     * One frame's {@code span} decoded into a new array of {@link #getFrameBytes()}.
     *
     * @throws FrameException {@code bad_span} (not one frame's bytes: re-index with {@link
     *     IndexFramesOptions#useOffsetTables useOffsetTables(false)} once), {@code
     *     unsupported:codestream_mismatch} or {@code codec}
     */
    public synchronized byte[] decode(byte[] span) throws FrameException {
        return Dcmnorm.nativeFrameDecoderDecode(checkOpen(), Objects.requireNonNull(span, "span"));
    }

    /** {@link #decode} into {@code out}, which must be {@link #getFrameBytes()} long (else
     * {@code output_size}). */
    public synchronized void decodeInto(byte[] span, byte[] out) throws FrameException {
        Dcmnorm.nativeFrameDecoderDecodeInto(checkOpen(), Objects.requireNonNull(span, "span"),
            Objects.requireNonNull(out, "out"));
    }

    /**
     * What was wrong with the last frame decoded, which was decoded nevertheless; null if nothing.
     * {@code "end_marker_missing"}: its JPEG 2000 codestream lacks only the end marker (EOC), and
     * its samples are right. {@code "bit_depth_uncertain"}: its JPEG 2000, JPEG or JPEG-LS samples are deeper than
     * BitsStored says, and some need that; they are given as the codestream has them, but the window of
     * the header may be about other values. {@code "color_order_uncertain"}: the header says RGB, and its
     * JPEG 2000 codestream packs the colors into one 24-bit component; red and blue may be swapped.
     * {@code "completeness_unknown"}: it can't be told whether part of its
     * JPEG 2000 image data is missing. {@code "image_data_missing"}: part of its JPEG 2000 image data isn't
     * there, so it has less detail than it should or blank parts. Say so wherever it is shown.
     */
    public synchronized String getWarning() {
        return Dcmnorm.nativeFrameDecoderWarning(checkOpen());
    }

    /** Frees the native decoder. Idempotent. */
    @Override
    public synchronized void close() {
        if (nativeHandle != 0) {
            Dcmnorm.nativeFrameDecoderFree(nativeHandle);
            nativeHandle = 0;
        }
    }
}
