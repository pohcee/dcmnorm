package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** What {@link Dcmnorm#editWsi} changes. */
public final class EditWsiOptions {
    private final List<String> regions = new ArrayList<>();
    private String redactColor;
    private List<String> drop;
    private Map<String, String> set;
    private List<String> remove;
    private Boolean removePrivateTags;

    /** Adds a region to paint over on every magnification level that shows it, in pixels of the
     * base level (the largest). A negative {@code x} or {@code y} counts from the right end or the
     * bottom. */
    public EditWsiOptions redact(int x, int y, int width, int height) {
        return redact(x, y, Integer.toString(width), Integer.toString(height), false);
    }

    /** {@link #redact(int, int, int, int)} with the width and height as percentages of the base
     * level, such as {@code 25} for a quarter. */
    public EditWsiOptions redactPercent(int x, int y, double widthPercent, double heightPercent) {
        return redact(x, y, widthPercent + "%", heightPercent + "%", true);
    }

    private EditWsiOptions redact(int x, int y, String width, String height, boolean text) {
        regions.add("{\"x\":" + x + ",\"y\":" + y
            + ",\"width\":" + (text ? Json.encodeString(width) : width)
            + ",\"height\":" + (text ? Json.encodeString(height) : height) + "}");
        return this;
    }

    /** The paint, {@code "#RRGGBB"} or {@code "R,G,B"}. Defaults to black. */
    public EditWsiOptions redactColor(String redactColor) {
        this.redactColor = redactColor;
        return this;
    }

    /** Images to leave out, by the third value of their Image Type: {@code "LABEL"}, {@code
     * "OVERVIEW"}, {@code "THUMBNAIL"}. */
    public EditWsiOptions drop(List<String> kinds) {
        this.drop = kinds;
        return this;
    }

    /** Attributes to set in every file: keyword, tag or path into sequences ({@code
     * SpecimenDescriptionSequence.SpecimenIdentifier} for every item, {@code Seq[0].Keyword} for
     * one) to value. An empty value empties the attribute, a sequence too. */
    public EditWsiOptions set(Map<String, String> set) {
        this.set = set;
        return this;
    }

    /** Attributes to remove from every file: keywords, tags or paths into sequences. */
    public EditWsiOptions remove(List<String> remove) {
        this.remove = remove;
        return this;
    }

    /** Remove all private attributes at the top level. */
    public EditWsiOptions removePrivateTags(boolean removePrivateTags) {
        this.removePrivateTags = removePrivateTags;
        return this;
    }

    String toJson() {
        return Json.object()
            .putRawJson("redact", "[" + String.join(",", regions) + "]")
            .put("redactColor", redactColor)
            .putStrings("drop", drop)
            .putStringMap("set", set)
            .putStrings("remove", remove)
            .put("removePrivateTags", removePrivateTags)
            .build();
    }
}
