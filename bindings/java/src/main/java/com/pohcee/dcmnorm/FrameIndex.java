package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import java.util.List;
import java.util.Map;

/**
 * Where every frame of a file is: {@link Dcmnorm#indexFrames}. Offsets are absolute byte offsets
 * into the source. A native (uncompressed) span is the frame's raw bytes; an encapsulated one
 * runs from the first fragment's item tag (FFFE,E000) through the end of its last fragment's
 * value - exactly what {@link FrameDecoder#decode} takes.
 */
public final class FrameIndex {
    private final int version;
    private final PixelFacts pixel;
    private final long pixelDataOffset;
    private final long valueOffset;
    private final long valueLength;
    private final boolean complete;
    private final String method;
    private final long[] spans;
    private final int fragments;
    private final String unsupported;
    private final FrameValues values;
    private final byte[] header;

    /** Constructed by native code (src/frames.rs) from the index's JSON and its header. */
    FrameIndex(String metaJson, byte[] header) {
        Map<String, Object> m = Json.asMap(Json.parse(metaJson));
        this.version = Json.asInt(m.get("version"));
        this.pixel = m.get("pixel") == null ? null : new PixelFacts(Json.asMap(m.get("pixel")));
        this.pixelDataOffset = Json.asLong(m.get("pixelDataOffset"));
        this.valueOffset = Json.asLong(m.get("valueOffset"));
        this.valueLength = Json.asLong(m.get("valueLength"));
        this.complete = Json.asBoolean(m.get("complete"));
        this.method = (String) m.get("method");
        if (m.get("spans") == null) {
            this.spans = null;
        } else {
            List<Object> list = Json.asList(m.get("spans"));
            this.spans = new long[list.size()];
            for (int i = 0; i < spans.length; i++) {
                spans[i] = Json.asLong(list.get(i));
            }
        }
        this.fragments = Json.asInt(m.get("fragments"));
        this.unsupported = (String) m.get("unsupported");
        this.values = m.get("values") == null ? null : new FrameValues(Json.asMap(m.get("values")));
        this.header = header;
    }

    /** Always 1. */
    public int getVersion() {
        return version;
    }

    /** The pixel layout, or {@code null} without Pixel Data. */
    public PixelFacts getPixel() {
        return pixel;
    }

    /** Offset of the (7FE0,0010) element header; -1 without Pixel Data. */
    public long getPixelDataOffset() {
        return pixelDataOffset;
    }

    /** First byte of Pixel Data's value. */
    public long getValueOffset() {
        return valueOffset;
    }

    /** Native: the declared length; encapsulated: through the end of the delimiter item. */
    public long getValueLength() {
        return valueLength;
    }

    /** {@code false}: the source ends inside Pixel Data. */
    public boolean isComplete() {
        return complete;
    }

    /** {@code "native"}, {@code "eot"}, {@code "bot"}, {@code "scan"}, or {@code null} without
     * spans. */
    public String getMethod() {
        return method;
    }

    /** {@code [offset0, length0, offset1, length1, ...]}, or {@code null} (see {@link
     * #getUnsupported()}). */
    public long[] getSpans() {
        return spans == null ? null : spans.clone();
    }

    /** How many frames have a span (0 without spans). */
    public int getFrameCount() {
        return spans == null ? 0 : spans.length / 2;
    }

    /** Frame {@code frame}'s span offset. */
    public long getSpanOffset(int frame) {
        return spans[frame * 2];
    }

    /** Frame {@code frame}'s span length. */
    public long getSpanLength(int frame) {
        return spans[frame * 2 + 1];
    }

    /** Encapsulated fragments (excluding the Basic Offset Table item); 0 native. */
    public int getFragments() {
        return fragments;
    }

    /** Why there are no spans: {@code "bitpacked"}, {@code "byteswapped"}, {@code
     * "fragments_ambiguous"} or {@code "no_pixel_data"}; else {@code null}. */
    public String getUnsupported() {
        return unsupported;
    }

    /** Per-frame rescale and window values (grey only), or {@code null} for colour. */
    public FrameValues getValues() {
        return values;
    }

    /** The source bytes before Pixel Data: the compact header ({@link
     * Dcmnorm#singleFrameObject} takes it); empty without Pixel Data. */
    public byte[] getHeader() {
        return header.clone();
    }

    @Override
    public String toString() {
        return "FrameIndex{method=" + method + ", frames=" + getFrameCount() + ", complete=" + complete
            + ", unsupported=" + unsupported + "}";
    }
}
