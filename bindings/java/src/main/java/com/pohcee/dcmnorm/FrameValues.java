package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import java.util.List;
import java.util.Map;

/** Per-frame grey values of a {@link FrameIndex}: one entry per frame; NaN = absent. */
public final class FrameValues {
    private final double[] slope;
    private final double[] intercept;
    private final double[] windowCenter;
    private final double[] windowWidth;
    private final boolean invert;

    FrameValues(Map<String, Object> m) {
        this.slope = numbers(m.get("slope"));
        this.intercept = numbers(m.get("intercept"));
        this.windowCenter = numbers(m.get("windowCenter"));
        this.windowWidth = numbers(m.get("windowWidth"));
        this.invert = Json.asBoolean(m.get("invert"));
    }

    /** null (an absent value crosses JNI as JSON null) is NaN. */
    private static double[] numbers(Object value) {
        List<Object> list = Json.asList(value);
        double[] result = new double[list.size()];
        for (int i = 0; i < result.length; i++) {
            Object item = list.get(i);
            result[i] = item == null ? Double.NaN : Json.asDouble(item);
        }
        return result;
    }

    public double[] getSlope() {
        return slope.clone();
    }

    public double[] getIntercept() {
        return intercept.clone();
    }

    public double[] getWindowCenter() {
        return windowCenter.clone();
    }

    public double[] getWindowWidth() {
        return windowWidth.clone();
    }

    /** MONOCHROME1 (or a presentation LUT shape INVERSE): display inverted. */
    public boolean isInvert() {
        return invert;
    }
}
