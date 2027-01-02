package com.pohcee.dcmnorm;

/** A frame whose stored bytes have something wrong with them, from {@link Dcmnorm#frameWarnings}. */
public final class FrameWarning {
    private final int frameIndex;
    private final String warning;

    FrameWarning(int frameIndex, String warning) {
        this.frameIndex = frameIndex;
        this.warning = warning;
    }

    /** From 0. */
    public int getFrameIndex() {
        return frameIndex;
    }

    /** {@code "image_data_missing"}, {@code "completeness_unknown"}, {@code "color_order_uncertain"}, {@code "bit_depth_uncertain"} or {@code "end_marker_missing"}, as {@link
     * FrameDecoder#getWarning()}. */
    public String getWarning() {
        return warning;
    }

    @Override
    public String toString() {
        return "FrameWarning(" + frameIndex + ", " + warning + ")";
    }
}
