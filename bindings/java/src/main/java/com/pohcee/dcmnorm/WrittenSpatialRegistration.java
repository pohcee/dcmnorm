package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import java.util.Map;

/** A Spatial Registration object built by {@link Dcmnorm#writeSpatialRegistration}. */
public final class WrittenSpatialRegistration {
    private final String json;
    private final String dataset;
    private final String sopInstanceUid;
    private final String seriesInstanceUid;
    private final byte[] data;

    /** Constructed by native code (src/frames.rs). */
    WrittenSpatialRegistration(String metaJson, byte[] data) {
        Map<String, Object> m = Json.asMap(Json.parse(metaJson));
        this.json = Json.asString(m.get("json"));
        this.dataset = Json.asString(m.get("dataset"));
        this.sopInstanceUid = Json.asString(m.get("sopInstanceUid"));
        this.seriesInstanceUid = Json.asString(m.get("seriesInstanceUid"));
        this.data = data;
    }

    /** The written object in {@link Dcmnorm#readSpatialRegistration}'s JSON form. */
    public String getJson() {
        return json;
    }

    /** The written object as standard PS3.18 DICOM JSON (hex tag keys). */
    public String getDataset() {
        return dataset;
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
