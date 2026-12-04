package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import java.util.Map;

/**
 * The result of {@link Dcmnorm#renderWsi}: the stitched, encoded image plus which pyramid level
 * and region it came from.
 *
 * <p>Constructed directly from native code through this exact {@code (String, byte[])}
 * constructor - see {@link RenderedFrame}'s own doc for why.
 */
public final class RenderedWsi {
    private final String mimeType;
    private final int width;
    private final int height;
    private final byte[] data;
    private final WsiLevel level;
    private final Region region;
    private final Region levelRegion;
    private final int tilesDecoded;

    RenderedWsi(String metadataJson, byte[] data) {
        Map<String, Object> metadata = Json.asMap(Json.parse(metadataJson));
        this.mimeType = Json.asString(metadata.get("mimeType"));
        this.width = Json.asInt(metadata.get("width"));
        this.height = Json.asInt(metadata.get("height"));
        this.data = data;
        this.level = new WsiLevel(Json.asMap(metadata.get("level")));
        this.region = Region.fromMap(Json.asMap(metadata.get("region")));
        this.levelRegion = Region.fromMap(Json.asMap(metadata.get("levelRegion")));
        this.tilesDecoded = Json.asInt(metadata.get("tilesDecoded"));
    }

    /** {@code "image/jpeg"} or {@code "image/png"}. */
    public String getMimeType() {
        return mimeType;
    }

    public int getWidth() {
        return width;
    }

    public int getHeight() {
        return height;
    }

    /** The encoded image bytes. */
    public byte[] getData() {
        return data;
    }

    /** The pyramid level the pixels came from. */
    public WsiLevel getLevel() {
        return level;
    }

    /** The rendered region in base level pixels, after clamping to the total pixel matrix. */
    public Region getRegion() {
        return region;
    }

    /** The same region in the chosen level's pixels. */
    public Region getLevelRegion() {
        return levelRegion;
    }

    /** How many tiles (frames) were decoded. */
    public int getTilesDecoded() {
        return tilesDecoded;
    }
}
