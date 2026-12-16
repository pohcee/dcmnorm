package com.pohcee.dcmnorm;

import java.nio.file.Files;
import java.nio.file.Path;

/**
 * The release build's load check for a natives jar, on every platform (the Java counterpart of
 * bindings/node/load-check.js). Run with the API classes and exactly one natives jar on the
 * classpath and nothing on {@code java.library.path}, so the library must come out of the jar:
 *
 * <pre>
 * java -cp target/classes:target/test-classes:natives/target/dcmnorm-natives-*-linux-x86_64.jar \
 *   com.pohcee.dcmnorm.LoadCheck ../../test/files
 * </pre>
 *
 * Parses a DICOM fixture, round-trips it through MPEG-2 (built in, no FFmpeg needed) and back to
 * Explicit VR Little Endian, then decodes a small H.264 file. H.264 is decoded by the linked
 * FFmpeg, or else by an {@code ffmpeg} command on PATH, so check-natives.sh starts this class
 * with that command out of reach; only then does the decode prove FFmpeg is linked in.
 */
public final class LoadCheck {
    private static final String MPEG2_MP_ML = "1.2.840.10008.1.2.4.100";
    private static final String EXPLICIT_VR_LE = "1.2.840.10008.1.2.1";

    public static void main(String[] args) throws Exception {
        if (args.length != 1) {
            System.err.println("usage: LoadCheck <fixtures-dir>");
            System.exit(2);
        }
        String fixture = Path.of(args[0]).resolve("us.dcm").toString();
        if (Dcmnorm.readJson(fixture).isEmpty()) {
            throw new AssertionError("readJson returned nothing");
        }
        Path dir = Files.createTempDirectory("dcmnorm-load-check");
        String mpeg = dir.resolve("mpeg2.dcm").toString();
        String back = dir.resolve("back.dcm").toString();
        Dcmnorm.transcode(fixture, mpeg, MPEG2_MP_ML);
        Dcmnorm.transcode(mpeg, back, EXPLICIT_VR_LE);
        if (!Dcmnorm.readJson(back).contains("\"" + EXPLICIT_VR_LE + "\"")) {
            throw new AssertionError("MPEG-2 round trip did not come back as Explicit VR Little Endian");
        }
        String h264 = Path.of(args[0]).resolve("video").resolve("h264").resolve("h264_small.dcm").toString();
        String h264Back = dir.resolve("h264-back.dcm").toString();
        Dcmnorm.transcode(h264, h264Back, EXPLICIT_VR_LE);
        String json = Dcmnorm.readJson(h264Back);
        if (!json.contains("\"" + EXPLICIT_VR_LE + "\"")) {
            throw new AssertionError("H.264 did not decode to Explicit VR Little Endian");
        }
        if (!json.matches("(?s).*\"NumberOfFrames\"\\s*:\\s*\"?5\"?\\s*[,}].*")) {
            throw new AssertionError("h264_small should decode to its 5 frames: " + json);
        }
        System.out.println("ok: parse + MPEG-2 round trip (built in) + H.264 decode (linked FFmpeg)");
    }
}
