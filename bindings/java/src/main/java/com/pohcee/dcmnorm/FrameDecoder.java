package com.pohcee.dcmnorm;

import java.util.Objects;

/**
 * Decodes the frames of one source straight to stored samples ({@code "uint16"} / {@code
 * "int16"} grey, little-endian, masked to BitsStored and sign-extended) or {@code "rgba8"} - the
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
     *     handle (render those frames instead), or {@code codec} (a frame too large)
     */
    public FrameDecoder(PixelFacts pixel) throws FrameException {
        Objects.requireNonNull(pixel, "pixel");
        this.nativeHandle = Dcmnorm.nativeFrameDecoderNew(pixel.toJson());
        this.width = pixel.getColumns();
        this.height = pixel.getRows();
        this.sampleFormat = Dcmnorm.nativeFrameDecoderSampleFormat(nativeHandle);
        this.frameBytes = Dcmnorm.nativeFrameDecoderFrameBytes(nativeHandle);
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

    /** {@code width * height * (2 | 4)}: a decoded frame's length. */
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

    /** Frees the native decoder. Idempotent. */
    @Override
    public synchronized void close() {
        if (nativeHandle != 0) {
            Dcmnorm.nativeFrameDecoderFree(nativeHandle);
            nativeHandle = 0;
        }
    }
}
