package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;

/** Optional arguments for {@link Dcmnorm#renderMovie}. */
public final class RenderMovieOptions {
    private Integer outputWidth;
    private Integer outputHeight;
    private Double windowCenter;
    private Double windowWidth;
    private Double fps;
    private Region region;

    public RenderMovieOptions outputWidth(int outputWidth) {
        this.outputWidth = outputWidth;
        return this;
    }

    public RenderMovieOptions outputHeight(int outputHeight) {
        this.outputHeight = outputHeight;
        return this;
    }

    public RenderMovieOptions windowCenter(double windowCenter) {
        this.windowCenter = windowCenter;
        return this;
    }

    public RenderMovieOptions windowWidth(double windowWidth) {
        this.windowWidth = windowWidth;
        return this;
    }

    /** Defaults to 24. */
    public RenderMovieOptions fps(double fps) {
        this.fps = fps;
        return this;
    }

    /** Crop every frame to this rectangle (source pixels), before output scaling. See {@link Region}. */
    public RenderMovieOptions region(Region region) {
        this.region = region;
        return this;
    }

    /** Same as {@code region(new Region(x, y, width, height))}. */
    public RenderMovieOptions region(long x, long y, int width, int height) {
        return region(new Region(x, y, width, height));
    }

    String toJson() {
        return Json.object().put("outputWidth", outputWidth).put("outputHeight", outputHeight)
            .put("windowCenter", windowCenter).put("windowWidth", windowWidth).put("fps", fps)
            .putRawJson("region", region == null ? null : region.toJson()).build();
    }
}
