package com.pohcee.dcmnorm;

/** A new object, such as a segmentation, written by {@link Dcmnorm#writeSegmentation}. */
public final class WrittenObject {
    private final String sopInstanceUid;
    private final String seriesInstanceUid;
    private final byte[] data;

    /** Constructed by native code (src/objects.rs). */
    WrittenObject(String sopInstanceUid, String seriesInstanceUid, byte[] data) {
        this.sopInstanceUid = sopInstanceUid;
        this.seriesInstanceUid = seriesInstanceUid;
        this.data = data;
    }

    public String getSopInstanceUid() {
        return sopInstanceUid;
    }

    public String getSeriesInstanceUid() {
        return seriesInstanceUid;
    }

    /** The Part 10 file's bytes when no output path was given, else {@code null} (not a copy). */
    public byte[] getData() {
        return data;
    }
}
