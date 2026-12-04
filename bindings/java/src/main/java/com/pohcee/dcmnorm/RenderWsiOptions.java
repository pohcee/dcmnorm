package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;

/** Optional arguments for {@link Dcmnorm#renderWsi}. */
public final class RenderWsiOptions {
    private String format;
    private Integer jpegQuality;
    private Region region;
    private Integer outputWidth;
    private Integer outputHeight;
    private Integer scaleMaxSize;
    private String backgroundColor;
    private Integer level;
    private Integer focalPlane;
    private Integer opticalPath;
    private Long maxOutputPixels;
    private Double windowCenter;
    private Double windowWidth;

    /** {@code "jpeg"} (default) or {@code "png"}. */
    public RenderWsiOptions format(String format) {
        this.format = format;
        return this;
    }

    /** 1-100. Defaults to 90. */
    public RenderWsiOptions jpegQuality(int jpegQuality) {
        this.jpegQuality = jpegQuality;
        return this;
    }

    /** The part of the slide to render, in BASE level (largest) total pixel matrix pixels -
     * whichever pyramid level renders it. Defaults to the whole slide; clamped to the matrix. */
    public RenderWsiOptions region(Region region) {
        this.region = region;
        return this;
    }

    /** Same as {@code region(new Region(x, y, width, height))}. */
    public RenderWsiOptions region(long x, long y, int width, int height) {
        return region(new Region(x, y, width, height));
    }

    /** Output width; alone, the height follows the region's aspect ratio. */
    public RenderWsiOptions outputWidth(int outputWidth) {
        this.outputWidth = outputWidth;
        return this;
    }

    /** Output height; alone, the width follows the region's aspect ratio. */
    public RenderWsiOptions outputHeight(int outputHeight) {
        this.outputHeight = outputHeight;
        return this;
    }

    /** Scale so the longer side is this many pixels. Not combinable with {@link #outputWidth} /
     * {@link #outputHeight}. */
    public RenderWsiOptions scaleMaxSize(int scaleMaxSize) {
        this.scaleMaxSize = scaleMaxSize;
        return this;
    }

    /** Fill for TILED_SPARSE positions no tile covers, {@code "R,G,B"} or {@code "#RRGGBB"}.
     * Defaults to white. */
    public RenderWsiOptions backgroundColor(String backgroundColor) {
        this.backgroundColor = backgroundColor;
        return this;
    }

    /** Force a pyramid level (by {@link WsiLevel#getIndex()}, 0 = base) instead of choosing the
     * coarsest one that still covers the output resolution. */
    public RenderWsiOptions level(int level) {
        this.level = level;
        return this;
    }

    /** 0-based focal plane. Defaults to 0. */
    public RenderWsiOptions focalPlane(int focalPlane) {
        this.focalPlane = focalPlane;
        return this;
    }

    /** 0-based optical path, in OpticalPathSequence order. Defaults to 0. */
    public RenderWsiOptions opticalPath(int opticalPath) {
        this.opticalPath = opticalPath;
        return this;
    }

    /** Refuse outputs over this many pixels (width x height). Defaults to 100,000,000. */
    public RenderWsiOptions maxOutputPixels(long maxOutputPixels) {
        this.maxOutputPixels = maxOutputPixels;
        return this;
    }

    /** Monochrome slides only: an explicit VOI window (default: the data set's, else the full
     * BitsStored range - one mapping for every tile). */
    public RenderWsiOptions windowCenter(double windowCenter) {
        this.windowCenter = windowCenter;
        return this;
    }

    public RenderWsiOptions windowWidth(double windowWidth) {
        this.windowWidth = windowWidth;
        return this;
    }

    String toJson() {
        return Json.object().put("format", format).put("jpegQuality", jpegQuality)
            .putRawJson("region", region == null ? null : region.toJson()).put("outputWidth", outputWidth)
            .put("outputHeight", outputHeight).put("scaleMaxSize", scaleMaxSize)
            .put("backgroundColor", backgroundColor).put("level", level).put("focalPlane", focalPlane)
            .put("opticalPath", opticalPath).put("maxOutputPixels", maxOutputPixels)
            .put("windowCenter", windowCenter).put("windowWidth", windowWidth).build();
    }
}
