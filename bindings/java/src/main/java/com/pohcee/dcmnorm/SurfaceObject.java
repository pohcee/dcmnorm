package com.pohcee.dcmnorm;

/** Surfaces of triangles: their description, and all points and triangles in one list each. */
public final class SurfaceObject {
    private final String json;
    private final float[] points;
    private final int[] triangles;

    /** Constructed by native code (src/objects.rs). */
    SurfaceObject(String json, float[] points, int[] triangles) {
        this.json = json;
        this.points = points;
        this.triangles = triangles;
    }

    /** The description. */
    public String getJson() {
        return json;
    }

    /** x, y and z of every point (not a copy). */
    public float[] getPoints() {
        return points;
    }

    /** Three points for each triangle, counted from 0 (not a copy). */
    public int[] getTriangles() {
        return triangles;
    }
}
