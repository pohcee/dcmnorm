package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;

/**
 * Options for {@link DicomVolumeHandle#renderVolume} / {@link DicomVolumeHandle#renderVolumePixels}:
 * 3D volume rendering by CPU ray casting. Every option is optional - the defaults render a
 * composite (color) anterior view framing the whole volume at native resolution. They map
 * one-to-one onto the {@code dcmnorm --vr} CLI flags and the other bindings, and validate the
 * same way (e.g. a transfer function with {@code mode("mip")} is an error).
 */
public final class VolumeRenderOptions {
    private String mode;
    private String view;
    private double[] rotationDeg;
    private Double orbitDeg;
    private double[] center;
    private Double spacingMm;
    private Double zoom;
    private Integer outputWidth;
    private Integer outputHeight;
    private Integer maxDim;
    private Double stepMm;
    private String preset;
    private String transferFunction;
    private Boolean shading;
    private Double perspectiveFovDeg;
    private double[] cropVoxels;
    private double[] cropMm;
    private Double windowCenter;
    private Double windowWidth;
    private String background;
    private String interpolation;
    private String format;
    private Integer jpegQuality;

    /** {@code "composite"} (default: color direct volume rendering through a transfer function),
     * {@code "mip"}, {@code "minip"} or {@code "average"} (grayscale whole-volume projections). */
    public VolumeRenderOptions mode(String mode) {
        this.mode = mode;
        return this;
    }

    /** Where the viewer stands: {@code "anterior"} (default; patient's right on the image left,
     * head up), {@code "posterior"}, {@code "left"}, {@code "right"}, {@code "superior"} or
     * {@code "inferior"} ({@code "coronal"}, {@code "sagittal"} and {@code "axial"} are aliases,
     * as in MPR). */
    public VolumeRenderOptions view(String view) {
        this.view = view;
        return this;
    }

    /** Extra rotation from {@link #view}, degrees about the patient Z/X/Y axes (the {@code --mpr
     * YAW,PITCH,ROLL} convention). */
    public VolumeRenderOptions rotationDeg(double yaw, double pitch, double roll) {
        this.rotationDeg = new double[] {yaw, pitch, roll};
        return this;
    }

    /** Turntable angle: orbits the camera about the screen-vertical axis, degrees. */
    public VolumeRenderOptions orbitDeg(double orbitDeg) {
        this.orbitDeg = orbitDeg;
        return this;
    }

    /** Camera target in patient LPS mm (defaults to the crop box's center, else the volume's
     * center). */
    public VolumeRenderOptions center(double x, double y, double z) {
        this.center = new double[] {x, y, z};
        return this;
    }

    /** Output pixel size in mm (default: the volume's smallest voxel spacing). */
    public VolumeRenderOptions spacingMm(double spacingMm) {
        this.spacingMm = spacingMm;
        return this;
    }

    /** Magnification: divides the pixel size, keeps the output size (default 1). */
    public VolumeRenderOptions zoom(double zoom) {
        this.zoom = zoom;
        return this;
    }

    /** Output size (default: large enough to frame the whole, possibly cropped, volume). */
    public VolumeRenderOptions outputSize(int outputWidth, int outputHeight) {
        this.outputWidth = outputWidth;
        this.outputHeight = outputHeight;
        return this;
    }

    /** Caps the longer default output side (ignored when a size or spacing is given). */
    public VolumeRenderOptions maxDim(int maxDim) {
        this.maxDim = maxDim;
        return this;
    }

    /** Sample distance along each ray, mm (default half the smallest voxel spacing). */
    public VolumeRenderOptions stepMm(double stepMm) {
        this.stepMm = stepMm;
        return this;
    }

    /** Composite only: {@code "ct-bone"}, {@code "ct-soft-tissue"}, {@code "ct-lung"}, {@code
     * "ct-angio"} or {@code "mr-default"} (default ct-bone for CT, mr-default otherwise). */
    public VolumeRenderOptions preset(String preset) {
        this.preset = preset;
        return this;
    }

    /** Composite only: a custom transfer function {@code "VALUE:R,G,B,A;..."} - VALUE in
     * modality units (HU for CT) or a percentage of the value range ({@code "40%"}), R,G,B 0-255,
     * A opacity 0-1 per mm. */
    public VolumeRenderOptions transferFunction(String transferFunction) {
        this.transferFunction = transferFunction;
        return this;
    }

    /** Composite only: gradient (headlight) shading (default true). */
    public VolumeRenderOptions shading(boolean shading) {
        this.shading = shading;
        return this;
    }

    /** Perspective camera with this vertical field of view in degrees (default orthographic). */
    public VolumeRenderOptions perspectiveFovDeg(double perspectiveFovDeg) {
        this.perspectiveFovDeg = perspectiveFovDeg;
        return this;
    }

    /** Clip to inclusive voxel-index ranges (columns, rows, slices in spatial order). */
    public VolumeRenderOptions cropVoxels(double colMin, double colMax, double rowMin, double rowMax,
        double sliceMin, double sliceMax) {
        this.cropVoxels = new double[] {colMin, colMax, rowMin, rowMax, sliceMin, sliceMax};
        return this;
    }

    /** Clip to an axis-aligned box in patient LPS mm. */
    public VolumeRenderOptions cropMm(double xMin, double xMax, double yMin, double yMax, double zMin,
        double zMax) {
        this.cropMm = new double[] {xMin, xMax, yMin, yMax, zMin, zMax};
        return this;
    }

    /** mip/minip/average only. */
    public VolumeRenderOptions windowCenter(double windowCenter) {
        this.windowCenter = windowCenter;
        return this;
    }

    /** mip/minip/average only. */
    public VolumeRenderOptions windowWidth(double windowWidth) {
        this.windowWidth = windowWidth;
        return this;
    }

    /** Composite only: background color for encoded output, {@code "#RRGGBB"} or {@code
     * "R,G,B"} (default black). */
    public VolumeRenderOptions background(String background) {
        this.background = background;
        return this;
    }

    /** {@code "trilinear"} (default) or {@code "nearest"}. */
    public VolumeRenderOptions interpolation(String interpolation) {
        this.interpolation = interpolation;
        return this;
    }

    /** {@code "jpeg"} (default), {@code "png"} or {@code "raw"} (renderVolume only). */
    public VolumeRenderOptions format(String format) {
        this.format = format;
        return this;
    }

    public VolumeRenderOptions jpegQuality(int jpegQuality) {
        this.jpegQuality = jpegQuality;
        return this;
    }

    String toJson() {
        return Json.object().put("mode", mode).put("view", view).putDoubles("rotationDeg", rotationDeg)
            .put("orbitDeg", orbitDeg).putDoubles("center", center).put("spacingMm", spacingMm).put("zoom", zoom)
            .put("outputWidth", outputWidth).put("outputHeight", outputHeight).put("maxDim", maxDim)
            .put("stepMm", stepMm).put("preset", preset).put("transferFunction", transferFunction)
            .put("shading", shading).put("perspectiveFovDeg", perspectiveFovDeg).putDoubles("cropVoxels", cropVoxels)
            .putDoubles("cropMm", cropMm).put("windowCenter", windowCenter).put("windowWidth", windowWidth)
            .put("background", background).put("interpolation", interpolation).put("format", format)
            .put("jpegQuality", jpegQuality).build();
    }
}
