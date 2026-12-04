package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import java.util.Collections;
import java.util.List;
import java.util.Map;

/** One pyramid level (one VL Whole Slide Microscopy instance) of a slide, described from its
 * header alone - see {@link Dcmnorm#describeWsi} and {@link RenderedWsi#getLevel()}. */
public final class WsiLevel {
    private final int index;
    private final int inputIndex;
    private final long totalColumns;
    private final long totalRows;
    private final int tileColumns;
    private final int tileRows;
    private final int numberOfFrames;
    private final String dimensionOrganization;
    private final int focalPlanes;
    private final int opticalPaths;
    private final int samplesPerPixel;
    private final String photometricInterpretation;
    private final String transferSyntaxUid;
    private final List<String> imageType;
    private final String sopInstanceUid;
    private final String seriesInstanceUid;
    private final double[] pixelSpacingMm;
    private final double downsample;

    WsiLevel(Map<String, Object> map) {
        this.index = Json.asInt(map.get("index"));
        this.inputIndex = Json.asInt(map.get("inputIndex"));
        this.totalColumns = Json.asLong(map.get("totalColumns"));
        this.totalRows = Json.asLong(map.get("totalRows"));
        this.tileColumns = Json.asInt(map.get("tileColumns"));
        this.tileRows = Json.asInt(map.get("tileRows"));
        this.numberOfFrames = Json.asInt(map.get("numberOfFrames"));
        this.dimensionOrganization = Json.asString(map.get("dimensionOrganization"));
        this.focalPlanes = Json.asInt(map.get("focalPlanes"));
        this.opticalPaths = Json.asInt(map.get("opticalPaths"));
        this.samplesPerPixel = Json.asInt(map.get("samplesPerPixel"));
        this.photometricInterpretation = Json.asString(map.get("photometricInterpretation"));
        this.transferSyntaxUid = Json.asString(map.get("transferSyntaxUid"));
        this.imageType = Collections.unmodifiableList(Json.asStringList(map.get("imageType")));
        this.sopInstanceUid = (String) map.get("sopInstanceUid");
        this.seriesInstanceUid = (String) map.get("seriesInstanceUid");
        Object spacing = map.get("pixelSpacingMm");
        this.pixelSpacingMm = spacing == null ? null : Json.asDoubleArray(spacing);
        this.downsample = Json.asDouble(map.get("downsample"));
    }

    /** Position in the pyramid: 0 is the base (largest) level. */
    public int getIndex() {
        return index;
    }

    /** Position of this instance in the file list passed in. */
    public int getInputIndex() {
        return inputIndex;
    }

    /** TotalPixelMatrixColumns. */
    public long getTotalColumns() {
        return totalColumns;
    }

    /** TotalPixelMatrixRows. */
    public long getTotalRows() {
        return totalRows;
    }

    /** Tile width (the instance's Columns). */
    public int getTileColumns() {
        return tileColumns;
    }

    /** Tile height (the instance's Rows). */
    public int getTileRows() {
        return tileRows;
    }

    public int getNumberOfFrames() {
        return numberOfFrames;
    }

    /** {@code "TILED_FULL"} or {@code "TILED_SPARSE"}. */
    public String getDimensionOrganization() {
        return dimensionOrganization;
    }

    public int getFocalPlanes() {
        return focalPlanes;
    }

    public int getOpticalPaths() {
        return opticalPaths;
    }

    public int getSamplesPerPixel() {
        return samplesPerPixel;
    }

    public String getPhotometricInterpretation() {
        return photometricInterpretation;
    }

    public String getTransferSyntaxUid() {
        return transferSyntaxUid;
    }

    /** ImageType values, e.g. {@code [ORIGINAL, PRIMARY, VOLUME, NONE]}. */
    public List<String> getImageType() {
        return imageType;
    }

    /** May be {@code null}. */
    public String getSopInstanceUid() {
        return sopInstanceUid;
    }

    /** May be {@code null}. */
    public String getSeriesInstanceUid() {
        return seriesInstanceUid;
    }

    /** PixelSpacing (row spacing, column spacing) in mm from the shared functional groups, or
     * {@code null}. */
    public double[] getPixelSpacingMm() {
        return pixelSpacingMm == null ? null : pixelSpacingMm.clone();
    }

    /** Base level columns / this level's columns (1.0 for the base level). */
    public double getDownsample() {
        return downsample;
    }
}
