package com.pohcee.dcmnorm;

/**
 * One frame from {@link Dcmnorm#decodeFrame}: stored samples ({@code "uint16"} / {@code "int16"}
 * grey, little-endian, masked to BitsStored and sign-extended (JPEG 2000: to the depth of the codestream if that is greater); no rescale or window applied) or
 * {@code "rgba8"} (R, G, B, 255 per pixel).
 */
public final class DecodedFrame {
    private final int width;
    private final int height;
    private final String sampleFormat;
    private final byte[] data;
    private final String warning;

    DecodedFrame(int width, int height, String sampleFormat, byte[] data, String warning) {
        this.width = width;
        this.height = height;
        this.sampleFormat = sampleFormat;
        this.data = data;
        this.warning = warning;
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

    /** {@code width * height * (2 | 4)} bytes (not a copy). */
    public byte[] getData() {
        return data;
    }

    /** As {@link FrameDecoder#getWarning()}: what was wrong with the frame, which was decoded nevertheless;
     * null if nothing. */
    public String getWarning() {
        return warning;
    }
}
