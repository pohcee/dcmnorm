package com.pohcee.dcmnorm;

/** An object made of points, such as an RT Structure Set: its description and all points in one list. */
public final class PointObject {
    private final String json;
    private final double[] points;
    private final int[] offsets;

    /** Constructed by native code (src/objects.rs). */
    PointObject(String json, double[] points, int[] offsets) {
        this.json = json;
        this.points = points;
        this.offsets = offsets;
    }

    /** The description. */
    public String getJson() {
        return json;
    }

    /** The coordinates of every point, one after the other (not a copy). */
    public double[] getPoints() {
        return points;
    }

    /** Where each line begins, counted in points, and where the last one ends (not a copy). */
    public int[] getOffsets() {
        return offsets;
    }
}
