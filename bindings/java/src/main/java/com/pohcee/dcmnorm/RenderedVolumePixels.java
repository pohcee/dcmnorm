package com.pohcee.dcmnorm;

import java.awt.image.BufferedImage;

/**
 * A volume rendering as raw 8-bit pixels, from {@link DicomVolumeHandle#renderVolumePixels}:
 * {@code width * height * samplesPerPixel} bytes, rows top to bottom, no row padding. One sample
 * per pixel (gray) for the {@code mip}/{@code minip}/{@code average} projections; four
 * (interleaved R,G,B,A with straight, non-premultiplied alpha - transparent where rays miss the
 * volume) for {@code composite}. {@link #getPixels()} returns the array itself, not a copy.
 */
public final class RenderedVolumePixels {
    private final int width;
    private final int height;
    private final int samplesPerPixel;
    private final byte[] pixels;

    /** Constructed by native code ({@code nativeVolumeRenderVolumePixels}). */
    RenderedVolumePixels(int width, int height, int samplesPerPixel, byte[] pixels) {
        this.width = width;
        this.height = height;
        this.samplesPerPixel = samplesPerPixel;
        this.pixels = pixels;
    }

    public int getWidth() {
        return width;
    }

    public int getHeight() {
        return height;
    }

    /** 1 (gray, the projection modes) or 4 (straight-alpha RGBA, composite). */
    public int getSamplesPerPixel() {
        return samplesPerPixel;
    }

    /** The pixels themselves - shared, not copied. */
    public byte[] getPixels() {
        return pixels;
    }

    /**
     * A copy of the pixels as a {@link BufferedImage}: {@code TYPE_BYTE_GRAY} for one sample,
     * {@code TYPE_INT_ARGB} for RGBA. Works with {@code ImageIO.write} (PNG keeps the alpha).
     */
    public BufferedImage toBufferedImage() {
        if (samplesPerPixel == 1) {
            BufferedImage image = new BufferedImage(width, height, BufferedImage.TYPE_BYTE_GRAY);
            image.getRaster().setDataElements(0, 0, width, height, pixels.clone());
            return image;
        }
        BufferedImage image = new BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB);
        int[] argb = new int[width * height];
        for (int i = 0; i < argb.length; i++) {
            int r = pixels[i * 4] & 0xFF;
            int g = pixels[i * 4 + 1] & 0xFF;
            int b = pixels[i * 4 + 2] & 0xFF;
            int a = pixels[i * 4 + 3] & 0xFF;
            argb[i] = (a << 24) | (r << 16) | (g << 8) | b;
        }
        image.setRGB(0, 0, width, height, argb, 0, width);
        return image;
    }
}
