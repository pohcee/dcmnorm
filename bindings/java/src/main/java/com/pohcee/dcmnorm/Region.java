package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import java.util.Map;

/**
 * A rectangle of an image in source pixel coordinates - the region of interest for {@link
 * RenderFrameOptions#region}, {@link RenderMovieOptions#region}, {@link RenderParams#region},
 * {@link ReformatParams#region} and {@link RenderWsiOptions#region}.
 *
 * <p>The region is cropped after the frame is rendered and BEFORE output scaling, so a region
 * plus {@code outputWidth}/{@code scaleMaxSize} scales just that part. A region partly outside
 * the image is clamped to it; an empty one, or one entirely outside, raises. For a reformat it is
 * a sub-rectangle of the plane's {@code outputWidth x outputHeight} grid; for a whole slide image
 * it is in base-level total pixel matrix coordinates. Immutable.
 */
public final class Region {
    private final long x;
    private final long y;
    private final int width;
    private final int height;

    /**
     * @param x left edge (0-based column; may be negative)
     * @param y top edge (0-based row; may be negative)
     * @param width width in pixels, greater than 0
     * @param height height in pixels, greater than 0
     */
    public Region(long x, long y, int width, int height) {
        if (width <= 0 || height <= 0) {
            throw new IllegalArgumentException("region width and height must be greater than 0");
        }
        this.x = x;
        this.y = y;
        this.width = width;
        this.height = height;
    }

    public static Region of(long x, long y, int width, int height) {
        return new Region(x, y, width, height);
    }

    static Region fromMap(Map<String, Object> map) {
        return new Region(Json.asLong(map.get("x")), Json.asLong(map.get("y")), Json.asInt(map.get("width")),
            Json.asInt(map.get("height")));
    }

    public long getX() {
        return x;
    }

    public long getY() {
        return y;
    }

    public int getWidth() {
        return width;
    }

    public int getHeight() {
        return height;
    }

    String toJson() {
        return Json.object().put("x", x).put("y", y).put("width", width).put("height", height).build();
    }

    @Override
    public boolean equals(Object other) {
        if (!(other instanceof Region)) {
            return false;
        }
        Region region = (Region) other;
        return x == region.x && y == region.y && width == region.width && height == region.height;
    }

    @Override
    public int hashCode() {
        return Long.hashCode(x) * 31 * 31 * 31 + Long.hashCode(y) * 31 * 31 + width * 31 + height;
    }

    @Override
    public String toString() {
        return "Region(" + x + ", " + y + ", " + width + "x" + height + ")";
    }
}
