package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import java.util.Map;
import java.util.Objects;

/**
 * The pixel layout a frame decoder needs, from the header: {@link FrameIndex#getPixel()}. Pass
 * it to {@link FrameDecoder}, {@link Dcmnorm#frameDecoderSupport} and {@link
 * Dcmnorm#singleFrameObject}. {@link #toJson()} / {@link #fromJson(String)} give it in the same
 * camelCase JSON shape the other bindings use ({@code transferSyntaxUid}, {@code rows}, ...).
 */
public final class PixelFacts {
    private final String transferSyntaxUid;
    private final int rows;
    private final int columns;
    private final int samplesPerPixel;
    private final int bitsAllocated;
    private final int bitsStored;
    private final int highBit;
    private final int pixelRepresentation;
    private final String photometricInterpretation;
    private final int planarConfiguration;
    private final long numberOfFrames;
    private final boolean encapsulated;
    private final boolean hasIccProfile;
    private final boolean hasModalityLutSequence;
    private final boolean byteSwapped;
    private final boolean overlayInPixels;

    PixelFacts(Map<String, Object> m) {
        this.transferSyntaxUid = Json.asString(m.get("transferSyntaxUid"));
        this.rows = Json.asInt(m.get("rows"));
        this.columns = Json.asInt(m.get("columns"));
        this.samplesPerPixel = Json.asInt(m.get("samplesPerPixel"));
        this.bitsAllocated = Json.asInt(m.get("bitsAllocated"));
        this.bitsStored = Json.asInt(m.get("bitsStored"));
        this.highBit = Json.asInt(m.get("highBit"));
        this.pixelRepresentation = Json.asInt(m.get("pixelRepresentation"));
        this.photometricInterpretation = Json.asString(m.get("photometricInterpretation"));
        this.planarConfiguration = Json.asInt(m.get("planarConfiguration"));
        this.numberOfFrames = Json.asLong(m.get("numberOfFrames"));
        this.encapsulated = Json.asBoolean(m.get("encapsulated"));
        this.hasIccProfile = Json.asBoolean(m.get("hasIccProfile"));
        this.hasModalityLutSequence = Json.asBoolean(m.get("hasModalityLutSequence"));
        Object swapped = m.get("byteSwapped");
        this.byteSwapped = swapped != null && Json.asBoolean(swapped);
        Object overlay = m.get("overlayInPixels");
        this.overlayInPixels = overlay != null && Json.asBoolean(overlay);
    }

    /** Facts from their JSON form (as {@link #toJson()} writes it, or another binding's). */
    public static PixelFacts fromJson(String json) {
        return new PixelFacts(Json.asMap(Json.parse(Objects.requireNonNull(json, "json"))));
    }

    /** The facts as JSON, camelCase keys. */
    public String toJson() {
        Json.ObjectBuilder json = Json.object().put("transferSyntaxUid", transferSyntaxUid).put("rows", rows).put("columns", columns)
            .put("samplesPerPixel", samplesPerPixel).put("bitsAllocated", bitsAllocated)
            .put("bitsStored", bitsStored).put("highBit", highBit).put("pixelRepresentation", pixelRepresentation)
            .put("photometricInterpretation", photometricInterpretation)
            .put("planarConfiguration", planarConfiguration).put("numberOfFrames", numberOfFrames)
            .put("encapsulated", encapsulated).put("hasIccProfile", hasIccProfile)
            .put("hasModalityLutSequence", hasModalityLutSequence).put("byteSwapped", byteSwapped);
        return (overlayInPixels ? json.put("overlayInPixels", true) : json).build();
    }

    public String getTransferSyntaxUid() {
        return transferSyntaxUid;
    }

    public int getRows() {
        return rows;
    }

    public int getColumns() {
        return columns;
    }

    public int getSamplesPerPixel() {
        return samplesPerPixel;
    }

    public int getBitsAllocated() {
        return bitsAllocated;
    }

    public int getBitsStored() {
        return bitsStored;
    }

    public int getHighBit() {
        return highBit;
    }

    /** 0 unsigned, 1 signed. */
    public int getPixelRepresentation() {
        return pixelRepresentation;
    }

    public String getPhotometricInterpretation() {
        return photometricInterpretation;
    }

    public int getPlanarConfiguration() {
        return planarConfiguration;
    }

    public long getNumberOfFrames() {
        return numberOfFrames;
    }

    /** Encapsulated (compressed) Pixel Data. */
    public boolean isEncapsulated() {
        return encapsulated;
    }

    public boolean hasIccProfile() {
        return hasIccProfile;
    }

    public boolean hasModalityLutSequence() {
        return hasModalityLutSequence;
    }

    /** Native 8-bit OW in Explicit VR Big Endian: bytes swapped within 16-bit words. */
    public boolean isByteSwapped() {
        return byteSwapped;
    }

    /** An overlay lies in the bits of each sample above Bits Stored. */
    public boolean hasOverlayInPixels() {
        return overlayInPixels;
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof PixelFacts && toJson().equals(((PixelFacts) other).toJson());
    }

    @Override
    public int hashCode() {
        return toJson().hashCode();
    }

    @Override
    public String toString() {
        return "PixelFacts" + toJson();
    }
}
