package com.pohcee.dcmnorm;

import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

import com.pohcee.dcmnorm.internal.Json;

/**
 * Tests of the frame APIs (indexFrames, decodeFrame, FrameDecoder, frameDecoderSupport,
 * singleFrameObject) against {@code test/frames/expected.json} - the wasm build's index and
 * decoded bytes for the same fixtures, which {@code bindings/wasm/test/frames-parity.mjs} keeps
 * equal to the Node binding's - of describeWsiLayout against {@code test/wsi_layout/expected.json}
 * (the wasm build's describeWsiLayout, which {@code bindings/wasm/test/wsi-layout-parity.mjs}
 * keeps honest), and of writeSpatialRegistration / readSpatialRegistration. Each expected.json is a
 * regression snapshot of dcmnorm's own output: it shows the bindings agree and
 * don't drift, not that the samples match another reader (see frames-parity.mjs). Plain
 * {@code main()} like the other test classes here; {@link Smoke} runs it, and it runs alone with
 * the same classpath and {@code -Djava.library.path}: {@code java ... com.pohcee.dcmnorm.FramesTest
 * <test/files>}.
 */
public final class FramesTest {
    private static Path fixtures;

    private static void check(boolean condition, String message) {
        if (!condition) {
            throw new AssertionError(message);
        }
    }

    private static void checkEquals(Object expected, Object actual, String message) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError(message + ": expected <" + expected + "> but was <" + actual + ">");
        }
    }

    private interface Call {
        void run() throws Exception;
    }

    private static FrameException expectCode(String code, Call call) throws Exception {
        try {
            call.run();
        } catch (FrameException error) {
            checkEquals(code, error.getCode(), "FrameException code (" + error.getMessage() + ")");
            return error;
        }
        throw new AssertionError("expected FrameException " + code);
    }

    private static String sha256(byte[] data) throws Exception {
        StringBuilder hex = new StringBuilder();
        for (byte b : MessageDigest.getInstance("SHA-256").digest(data)) {
            hex.append(String.format("%02x", b));
        }
        return hex.toString();
    }

    public static void main(String[] args) throws Exception {
        if (args.length < 1) {
            System.err.println("usage: FramesTest <fixtures-dir>");
            System.exit(2);
        }
        run(Path.of(args[0]));
    }

    static void run(Path fixturesDir) throws Exception {
        fixtures = fixturesDir;
        testExpectedFiles();
        testOptionsAndValues();
        testErrors();
        testLimits();
        testSingleFrameObject();
        testWarnings();
        testSpatialRegistration();
        testSegmentations();
        testParametricMaps();
        testCadReports();
        testStructureSets();
        testSlideAnnotations();
        testSurfaceSegmentations();
        testDescribeWsiLayout();
        System.out.println("frame, registration, segmentation, parametric map and WSI layout tests passed");
    }

    /** A whole frame, one without most of its image data, and one that lacks only its end marker: all are decoded. */
    private static void testWarnings() throws Exception {
        Path file = fixture("jpeg2000_missing_data.dcm");
        String[] wanted = {null, "image_data_missing", "end_marker_missing"};
        FrameIndex index = Dcmnorm.indexFrames(file);
        byte[] data = Files.readAllBytes(file);
        try (FrameDecoder decoder = new FrameDecoder(index.getPixel())) {
            check(decoder.getWarning() == null, "no warning before a frame");
            for (int frame = 0; frame < wanted.length; frame++) {
                int offset = (int) index.getSpanOffset(frame);
                decoder.decode(java.util.Arrays.copyOfRange(data, offset, offset + (int) index.getSpanLength(frame)));
                check(java.util.Objects.equals(wanted[frame], decoder.getWarning()), "warning of frame " + frame);
                check(java.util.Objects.equals(wanted[frame], Dcmnorm.decodeFrame(file, frame, index).getWarning()),
                    "decodeFrame's warning of frame " + frame);
            }
        }
        TextureExportResult stack = Dcmnorm.exportFrameStackTexture(
            List.of(new FrameStackSource(file.toString(), List.of(0, 1, 2))));
        check("image_data_missing".equals(stack.getWarning()), "the stack's worst warning");
        check(java.util.Arrays.asList(wanted).equals(stack.getLayerWarnings()), "each layer's warning");
        for (int frame = 0; frame < wanted.length; frame++) {
            RenderedFrame rendered = Dcmnorm.renderFrame(file.toString(), new RenderFrameOptions().frameIndex(frame));
            check(java.util.Objects.equals(wanted[frame], rendered.getWarning()), "renderFrame's warning of frame " + frame);
        }
        for (List<FrameWarning> listed : List.of(Dcmnorm.frameWarnings(file), Dcmnorm.frameWarnings(data),
            Dcmnorm.frameWarnings(new java.io.ByteArrayInputStream(data)))) {
            check("[FrameWarning(1, image_data_missing), FrameWarning(2, end_marker_missing)]".equals(listed.toString()),
                "frameWarnings: " + listed);
        }
        check(Dcmnorm.frameWarnings(Dcmnorm.transcode(data, "1.2.840.10008.1.2.1")).isEmpty(), "a new file looks whole");
    }

    /**
     * describeWsiLayout against {@code test/wsi_layout/expected.json}, the wasm build's result for
     * the same cases ({@code bindings/wasm/test/wsi-layout-parity.mjs} keeps it honest). Parsed
     * JSON, not text: numbers are doubles on both sides.
     */
    @SuppressWarnings("unchecked")
    private static void testDescribeWsiLayout() throws Exception {
        List<Object> cases = (List<Object>) ((Map<String, Object>) Json.parse(Files.readString(fixtures.resolve("../wsi_layout/expected.json")))).get("cases");
        check(cases.size() >= 8, "expected.json has the WSI layout cases");
        for (Object c : cases) {
            Map<String, Object> entry = (Map<String, Object>) c;
            List<String> paths = ((List<Object>) entry.get("files")).stream().map(f -> fixtures.resolve((String) f).toString()).collect(Collectors.toList());
            WsiLayout layout = Dcmnorm.describeWsiLayout(paths);
            checkEquals(entry.get("layout"), layout.raw(), "describeWsiLayout " + entry.get("name"));
            Map<String, Object> want = (Map<String, Object>) entry.get("layout");
            checkEquals(want.get("levels"), layout.levels(), "levels " + entry.get("name"));
            checkEquals(want.get("extras"), layout.extras(), "extras " + entry.get("name"));
            checkEquals(want.get("skipped"), layout.skipped(), "skipped " + entry.get("name"));
            checkEquals(want.get("opticalPaths"), layout.opticalPaths(), "opticalPaths " + entry.get("name"));
        }
        try {
            Dcmnorm.describeWsiLayout(List.of(fixture("does-not-exist.dcm").toString()));
            throw new AssertionError("expected DcmnormException");
        } catch (DcmnormException expected) {
            // a missing file is an error, as for describeWsi
        }
    }

    /** Against {@code test/files/seg/expected.json}: pydicom's reading of the files there. */
    private static void testSegmentations() throws Exception {
        Map<String, Object> expected = Json.asMap(Json.parse(Files.readString(fixture("seg/expected.json"))));
        check(expected.size() >= 9, "expected.json has the segmentations");
        for (Map.Entry<String, Object> entry : expected.entrySet()) {
            String name = entry.getKey();
            Path file = fixture("seg/" + name + ".dcm");
            Map<String, Object> want = Json.asMap(entry.getValue());
            Map<String, Object> description = Json.asMap(Json.parse(Dcmnorm.readSegmentation(file)));
            checkEquals(want.get("type"), description.get("type"), name + ": type");
            checkEquals(want.get("sopInstanceUid"), description.get("sopInstanceUid"), name + ": SOP Instance UID");
            List<Object> frames = Json.asList(want.get("frames"));
            checkEquals(frames.size(), Json.asInt(description.get("numberOfFrames")), name + ": frames");
            int[] order = new int[frames.size()];
            for (int i = 0; i < order.length; i++) {
                order[i] = order.length - 1 - i;
            }
            byte[] pixels = Dcmnorm.readSegmentationFrames(file, order);
            int size = pixels.length / order.length;
            for (int i = 0; i < order.length; i++) {
                checkEquals(Json.asMap(frames.get(order[i])).get("sha256"),
                    sha256(Arrays.copyOfRange(pixels, i * size, (i + 1) * size)), name + ": frame " + order[i]);
            }
            // Written from its description, and read again.
            Arrays.sort(order);
            pixels = Dcmnorm.readSegmentationFrames(file, order);
            WrittenObject written = Dcmnorm.writeSegmentation(Dcmnorm.readSegmentation(file), List.of(), pixels);
            checkEquals(want.get("sopInstanceUid"), written.getSopInstanceUid(), name + ": written UID");
            Path out = Files.createTempFile("dcmnorm-seg", ".dcm");
            Files.write(out, written.getData());
            check(Arrays.equals(pixels, Dcmnorm.readSegmentationFrames(out, order)), name + ": written pixels");
            Files.delete(out);
        }
        String spec = "{\"type\":\"binary\",\"layout\":\"planes\",\"segments\":[{\"number\":1,\"label\":\"Lesion\"}],"
            + "\"planes\":[{\"source\":0}],\"frames\":{\"segment\":[1],\"plane\":[0]}}";
        List<String> image = List.of(fixture("mr_small.dcm").toString());
        Path file = Files.createTempFile("dcmnorm-seg", ".dcm");
        WrittenObject toFile = Dcmnorm.writeSegmentation(spec, image, new byte[64 * 64], file.toString());
        check(toFile.getData() == null, "written to a file");
        check(Dcmnorm.readSegmentation(file).contains(toFile.getSeriesInstanceUid()), "the file's series");
        Files.delete(file);
        try {
            Dcmnorm.writeSegmentation(spec, image, new byte[3]);
            throw new AssertionError("expected DcmnormException");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("3 bytes"), error.getMessage());
        }
        for (int frame : new int[] {99, -1}) {
            try {
                Dcmnorm.readSegmentationFrames(fixture("seg/binary.dcm"), frame);
                throw new AssertionError("expected DcmnormException");
            } catch (DcmnormException error) {
                check(error.getMessage().contains("there is no frame " + frame), error.getMessage());
            }
        }
        try {
            Dcmnorm.readSegmentation(fixture("ct.dcm"));
            throw new AssertionError("a CT image is not a segmentation");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("not a segmentation"), error.getMessage());
        }
    }

    /** Against {@code test/files/pm/expected.json}: pydicom's reading of the files there. */
    private static void testParametricMaps() throws Exception {
        Map<String, Object> expected = Json.asMap(Json.parse(Files.readString(fixture("pm/expected.json"))));
        for (String name : new String[] {"integer", "table"}) {
            List<Object> frames = Json.asList(Json.asMap(expected.get(name)).get("frames"));
            Path file = fixture("pm/" + name + ".dcm");
            int[] order = new int[frames.size()];
            for (int i = 0; i < order.length; i++) {
                order[i] = order.length - 1 - i;
            }
            float[] values = Dcmnorm.readParametricMapFrames(file, 0, order);
            int size = values.length / order.length;
            for (int i = 0; i < values.length; i++) {
                Object want = Json.asList(Json.asList(frames.get(order[i / size])).get(0)).get(i % size);
                float value = want == null ? Float.NaN : ((Number) want).floatValue();
                check(Float.compare(value, values[i]) == 0, name + ": value " + i);
            }
        }
        String description = Dcmnorm.readParametricMap(fixture("pm/two.dcm"));
        List<Object> maps = Json.asList(Json.asMap(Json.parse(description)).get("maps"));
        checkEquals("T1 Map", Json.asMap(maps.get(1)).get("name"), "the second map");

        String spec = "{\"layout\":\"planes\",\"planes\":[{\"source\":0}],\"frames\":{\"plane\":[0]},"
            + "\"maps\":[{\"name\":\"Fat fraction\"}]}";
        List<String> image = List.of(fixture("mr_small.dcm").toString());
        float[] values = new float[64 * 64];
        for (int i = 0; i < values.length; i++) {
            values[i] = i / 8f - 3;
        }
        values[7] = Float.NaN;
        Path file = Files.createTempFile("dcmnorm-pm", ".dcm");
        WrittenObject written = Dcmnorm.writeParametricMap(spec, image, values, file.toString());
        check(Dcmnorm.readParametricMap(file).contains(written.getSopInstanceUid()), "the file's UID");
        check(Arrays.equals(values, Dcmnorm.readParametricMapFrames(file, 0, 0)), "written values");
        Files.delete(file);
        String[] words = {"3 values", "no map 1", "no map -1", "no frame -1", "not a parametric map"};
        for (int i = 0; i < words.length; i++) {
            try {
                if (i == 0) {
                    Dcmnorm.writeParametricMap(spec, image, new double[3], null);
                } else if (i == 4) {
                    Dcmnorm.readParametricMap(fixture("ct.dcm"));
                } else {
                    int map = i == 1 ? 1 : i == 2 ? -1 : 0;
                    Dcmnorm.readParametricMapFrames(fixture("pm/table.dcm"), map, i == 3 ? -1 : 0);
                }
                throw new AssertionError("expected DcmnormException: " + words[i]);
            } catch (DcmnormException error) {
                check(error.getMessage().contains(words[i]), error.getMessage());
            }
        }
    }

    private static void testCadReports() throws Exception {
        String density = "{\"codeValue\":\"129793001\",\"codingSchemeDesignator\":\"SCT\","
            + "\"codeMeaning\":\"Mammography breast density\"}";
        String spec = "{\"algorithm\":{\"name\":\"Finder\",\"version\":\"1.0\"},\"detections\":[{\"finding\":"
            + density + "}],\"findings\":[{\"finding\":" + density + ",\"image\":0,\"center\":[10,20]}]}";
        List<String> image = List.of(fixture("dx.dcm").toString());
        Path file = Files.createTempFile("dcmnorm-cad", ".dcm");
        WrittenObject written = Dcmnorm.writeCadReport(spec, image, file.toString());
        String text = Dcmnorm.readCadReport(file);
        Files.delete(file);
        Map<String, Object> report = Json.asMap(Json.parse(text));
        checkEquals(written.getSopInstanceUid(), report.get("sopInstanceUid"), "the report's UID");
        checkEquals(1, Json.asList(report.get("findings")).size(), "findings");
        check(Dcmnorm.writeCadReport(text, List.of(), null).getData().length > 132, "written again");
        try {
            Dcmnorm.readCadReport(fixture("ct.dcm"));
            throw new AssertionError("expected DcmnormException");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("not a Mammography CAD SR"), error.getMessage());
        }
    }

    private static void testStructureSets() throws Exception {
        PointObject set = Dcmnorm.readStructureSet(fixture("rtstruct.dcm"));
        int[] offsets = set.getOffsets();
        checkEquals(6, offsets.length, "contours");
        checkEquals(3 * offsets[5], set.getPoints().length, "points");
        WrittenObject written = Dcmnorm.writeStructureSet(set.getJson(), List.of(), set.getPoints(), offsets, null);
        Path file = Files.createTempFile("dcmnorm-set", ".dcm");
        Files.write(file, written.getData());
        PointObject again = Dcmnorm.readStructureSet(file);
        Files.delete(file);
        // The file repeats the first point of its three closed lines at their end.
        checkEquals(offsets[5] - 3, again.getOffsets()[5], "points of the copy");
        checkEquals(Json.asMap(Json.parse(set.getJson())).get("contours"),
            Json.asMap(Json.parse(again.getJson())).get("contours"), "contours of the copy");
        try {
            Dcmnorm.writeStructureSet(set.getJson(), List.of(), set.getPoints(), new int[] {0, -1}, null);
            throw new AssertionError("expected DcmnormException");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("offsets"), error.getMessage());
        }
    }

    private static void testSlideAnnotations() throws Exception {
        List<String> slide = List.of(fixture("wsi_synth/pyramid_l0_jpeg.dcm").toString());
        for (String name : new String[] {"flat.dcm", "space.dcm"}) {
            PointObject found = Dcmnorm.readAnnotations(fixture("ann/" + name));
            Path file = Files.createTempFile("dcmnorm-ann", ".dcm");
            Dcmnorm.writeAnnotations(found.getJson(), slide, found.getPoints(), found.getOffsets(), file.toString());
            PointObject again = Dcmnorm.readAnnotations(file);
            Files.delete(file);
            check(java.util.Arrays.equals(found.getPoints(), again.getPoints()), "points of " + name);
            check(java.util.Arrays.equals(found.getOffsets(), again.getOffsets()), "offsets of " + name);
            checkEquals(Json.asMap(Json.parse(found.getJson())).get("groups"),
                Json.asMap(Json.parse(again.getJson())).get("groups"), "groups of " + name);
        }
        try {
            Dcmnorm.readAnnotations(fixture("ct.dcm"));
            throw new AssertionError("expected DcmnormException");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("not slide annotations"), error.getMessage());
        }
    }

    private static void testSurfaceSegmentations() throws Exception {
        String spec = "{\"segments\":[{\"number\":1,\"label\":\"Body\"}],"
            + "\"surfaces\":[{\"segment\":1,\"points\":4,\"triangles\":4}]}";
        float[] points = {0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10};
        int[] triangles = {0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3};
        List<String> image = List.of(fixture("mr_small.dcm").toString());
        Path file = Files.createTempFile("dcmnorm-surface", ".dcm");
        Dcmnorm.writeSurfaceSegmentation(spec, image, points, triangles, file.toString());
        SurfaceObject found = Dcmnorm.readSurfaceSegmentation(file);
        Files.delete(file);
        check(java.util.Arrays.equals(points, found.getPoints()), "points of the surface");
        check(java.util.Arrays.equals(triangles, found.getTriangles()), "triangles of the surface");
        check(found.getJson().contains("\"finiteVolume\":\"YES\""), found.getJson());
        try {
            Dcmnorm.writeSurfaceSegmentation(spec, image, points, new int[] {0, 1, 2}, null);
            throw new AssertionError("expected DcmnormException");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("triangles"), error.getMessage());
        }
    }

    private static Path fixture(String name) {
        return fixtures.resolve(name);
    }

    /** The index in expected.json's shape (numbers as doubles, as Json.parse gives them). */
    private static void checkIndex(Map<String, Object> want, FrameIndex index, String name) throws Exception {
        checkEquals(want.get("method"), index.getMethod(), name + ": method");
        checkEquals(want.get("complete"), index.isComplete(), name + ": complete");
        checkEquals(Json.asInt(want.get("fragments")), index.getFragments(), name + ": fragments");
        checkEquals(want.get("unsupported"), index.getUnsupported(), name + ": unsupported");
        checkEquals(Json.asLong(want.get("pixelDataOffset")), index.getPixelDataOffset(), name + ": pixelDataOffset");
        checkEquals(Json.asLong(want.get("valueOffset")), index.getValueOffset(), name + ": valueOffset");
        checkEquals(Json.asLong(want.get("valueLength")), index.getValueLength(), name + ": valueLength");
        if (want.get("pixel") == null) {
            check(index.getPixel() == null, name + ": no pixel facts");
        } else {
            checkEquals(new PixelFacts(Json.asMap(want.get("pixel"))), index.getPixel(), name + ": pixel");
        }
        if (want.get("spans") == null) {
            check(index.getSpans() == null, name + ": no spans");
        } else {
            List<Object> spans = Json.asList(want.get("spans"));
            long[] expected = new long[spans.size()];
            for (int i = 0; i < expected.length; i++) {
                expected[i] = Json.asLong(spans.get(i));
            }
            check(Arrays.equals(expected, index.getSpans()), name + ": spans");
        }
    }

    private static void testExpectedFiles() throws Exception {
        Map<String, Object> expected = Json.asMap(Json.parse(
            Files.readString(fixtures.getParent().resolve("frames").resolve("expected.json"))));
        List<Object> files = Json.asList(expected.get("files"));
        check(files.size() >= 10, "expected.json lists the fixtures");
        for (Object item : files) {
            Map<String, Object> entry = Json.asMap(item);
            String name = Json.asString(entry.get("file"));
            byte[] data = Files.readAllBytes(fixture(name));
            FrameIndex index = Dcmnorm.indexFrames(fixture(name));
            checkIndex(entry, index, name);
            checkIndex(entry, Dcmnorm.indexFrames(data), name + " (bytes)");
            checkEquals(1, index.getVersion(), name + ": version");
            checkEquals(Json.asString(entry.get("headerSha256")), sha256(index.getHeader()), name + ": header");
            String decoderName = Json.asString(entry.get("decoder"));
            if (entry.get("frames") == null) {
                checkEquals(decoderName, "unsupported:" + Dcmnorm.frameDecoderSupport(index.getPixel()), name);
                expectCode(decoderName, () -> new FrameDecoder(index.getPixel()).close());
                expectCode(decoderName, () -> Dcmnorm.decodeFrame(fixture(name), 0));
                continue;
            }
            check(Dcmnorm.frameDecoderSupport(index.getPixel()) == null, name + ": supported");
            try (FrameDecoder decoder = new FrameDecoder(index.getPixel())) {
                checkEquals(decoderName, decoder.getSampleFormat(), name + ": sampleFormat");
                checkEquals(index.getPixel().getColumns(), decoder.getWidth(), name + ": width");
                checkEquals(decoder.getWidth() * decoder.getHeight() * ("rgba8".equals(decoderName) ? 4 : 2),
                    decoder.getFrameBytes(), name + ": frameBytes");
                for (Object frameItem : Json.asList(entry.get("frames"))) {
                    Map<String, Object> want = Json.asMap(frameItem);
                    int frame = Json.asInt(want.get("frame"));
                    String hash = Json.asString(want.get("sha256"));
                    int offset = (int) index.getSpanOffset(frame);
                    byte[] span = Arrays.copyOfRange(data, offset, offset + (int) index.getSpanLength(frame));
                    checkEquals(hash, sha256(decoder.decode(span)), name + ": decode " + frame);
                    byte[] out = new byte[decoder.getFrameBytes()];
                    decoder.decodeInto(span, out);
                    checkEquals(hash, sha256(out), name + ": decodeInto " + frame);
                    DecodedFrame fromPath = Dcmnorm.decodeFrame(fixture(name), frame, index);
                    checkEquals(hash, sha256(fromPath.getData()), name + ": decodeFrame(path) " + frame);
                    checkEquals(decoderName, fromPath.getSampleFormat(), name + ": decodeFrame format");
                    DecodedFrame fromBytes = Dcmnorm.decodeFrame(data, frame, null);
                    checkEquals(hash, sha256(fromBytes.getData()), name + ": decodeFrame(bytes) " + frame);
                }
            }
        }
    }

    private static void testOptionsAndValues() throws Exception {
        FrameIndex bot = Dcmnorm.indexFrames(fixture("ct.dcm"));
        FrameIndex scan = Dcmnorm.indexFrames(fixture("ct.dcm"), new IndexFramesOptions().useOffsetTables(false).window(4096));
        checkEquals("bot", bot.getMethod(), "ct method");
        checkEquals("scan", scan.getMethod(), "ct scan method");
        check(Arrays.equals(bot.getSpans(), scan.getSpans()), "scan finds the BOT's spans");
        expectCode("DV_FRAME_ARGUMENT", () -> Dcmnorm.indexFrames(fixture("ct.dcm"), new IndexFramesOptions().window(0)));
        checkEquals(-1000.0, bot.getValues().getIntercept()[0], "ct intercept");
        FrameIndex us2 = Dcmnorm.indexFrames(fixture("us2.dcm"));
        checkEquals(227, us2.getFrameCount(), "us2 frames");
        checkEquals(227, us2.getValues().getSlope().length, "us2 slopes");
        check(Dcmnorm.indexFrames(fixture("sc_jpeg_baseline.dcm")).getValues() == null, "colour has no values");
        FrameIndex sr = Dcmnorm.indexFrames(fixture("sr.dcm"));
        check(sr.getPixel() == null && sr.getSpans() == null && sr.getPixelDataOffset() == -1, "sr has no pixels");
        checkEquals("no_pixel_data", sr.getUnsupported(), "sr unsupported");
        expectCode("unsupported:no_pixel_data", () -> Dcmnorm.decodeFrame(fixture("sr.dcm"), 0));
        // A window absent from the file is NaN.
        FrameIndex mr = Dcmnorm.indexFrames(fixture("mr_small.dcm"));
        check(mr.getValues().getWindowCenter().length == 1, "mr_small window entries");
        PixelFacts facts = PixelFacts.fromJson(us2.getPixel().toJson());
        checkEquals(us2.getPixel(), facts, "PixelFacts JSON round trip");
    }

    private static void testErrors() throws Exception {
        FrameException invalid = expectCode("DV_FRAMES_INVALID", () -> Dcmnorm.indexFrames(fixture("notdicom.txt")));
        checkEquals(DcmnormException.Kind.INVALID_DICOM, invalid.getKind(), "kind");
        expectCode("DV_FRAMES_INVALID", () -> Dcmnorm.indexFrames(fixture("deflated.dcm")));
        expectCode("DV_FRAMES_IMPOSSIBLE", () -> Dcmnorm.indexFrames(fixture("nested_private_sq.dcm")));
        expectCode("DV_FRAMES_IO", () -> Dcmnorm.indexFrames(fixture("does-not-exist.dcm")));
        expectCode("DV_FRAME_ARGUMENT", () -> Dcmnorm.decodeFrame(fixture("us2.dcm"), 227));
        expectCode("DV_FRAME_ARGUMENT", () -> Dcmnorm.decodeFrame(fixture("us2.dcm"), -1));

        FrameIndex index = Dcmnorm.indexFrames(fixture("sc_jpeg_baseline.dcm"));
        byte[] data = Files.readAllBytes(fixture("sc_jpeg_baseline.dcm"));
        int offset = (int) index.getSpanOffset(0);
        byte[] span = Arrays.copyOfRange(data, offset, offset + (int) index.getSpanLength(0));
        try (FrameDecoder decoder = new FrameDecoder(index.getPixel())) {
            expectCode("output_size", () -> decoder.decodeInto(span, new byte[decoder.getFrameBytes() - 1]));
            expectCode("bad_span", () -> decoder.decode("not a fragment item".getBytes("US-ASCII")));
            byte[] broken = span.clone();
            Arrays.fill(broken, 10, broken.length, (byte) 0x55);
            expectCode("codec", () -> decoder.decode(broken));
            decoder.close();
            try {
                decoder.decode(span);
                throw new AssertionError("a closed decoder must refuse");
            } catch (IllegalStateException expected) {
                // closed
            }
        }
        String json = index.getPixel().toJson().replace("1.2.840.10008.1.2.4.50", "1.2.3.4");
        PixelFacts other = PixelFacts.fromJson(json);
        expectCode("unsupported:transfer_syntax", () -> new FrameDecoder(other));
        checkEquals("transfer_syntax", Dcmnorm.frameDecoderSupport(other), "support reason");
        expectCode("DV_FRAME_ARGUMENT", () -> Dcmnorm.frameDecoderSupport(PixelFacts.fromJson(
            index.getPixel().toJson().replace("\"rows\":100", "\"rows\":70000"))));
    }

    private static void testLimits() throws Exception {
        // A header can claim 65535 x 65535 RGB (17 GB of RGBA): refused before allocating, and
        // never truncated to an int.
        FrameIndex index = Dcmnorm.indexFrames(fixture("sc_jpeg_baseline.dcm"));
        PixelFacts huge = PixelFacts.fromJson(index.getPixel().toJson()
            .replaceAll("\"rows\":\\d+", "\"rows\":65535")
            .replaceAll("\"columns\":\\d+", "\"columns\":65535"));
        checkEquals(65535, huge.getRows(), "crafted rows");
        check(Dcmnorm.frameDecoderSupport(huge) == null, "the layout itself is supported");
        FrameException tooLarge = expectCode("codec", () -> new FrameDecoder(huge));
        check(tooLarge.getMessage().contains("frame too large"), tooLarge.getMessage());
        // 16-bit grey just under the limit is fine to construct (nothing is allocated yet).
        try (FrameDecoder grey = new FrameDecoder(Dcmnorm.indexFrames(fixture("ct.dcm")).getPixel())) {
            check(grey.getFrameBytes() > 0, "frameBytes is positive");
        }

        // The JVM's array limit, Integer.MAX_VALUE - 8: 55245 x 9718 RGBA is MAX_VALUE - 7 bytes
        // (refused), 36291 x 29587 16-bit grey is MAX_VALUE - 13 (accepted; nothing is
        // allocated until a decode).
        PixelFacts justOver = PixelFacts.fromJson(index.getPixel().toJson()
            .replaceAll("\"rows\":\\d+", "\"rows\":55245")
            .replaceAll("\"columns\":\\d+", "\"columns\":9718"));
        FrameException over = expectCode("codec", () -> new FrameDecoder(justOver));
        check(over.getMessage().contains("frame too large"), over.getMessage());
        PixelFacts justUnder = PixelFacts.fromJson(Dcmnorm.indexFrames(fixture("ct.dcm")).getPixel().toJson()
            .replaceAll("\"rows\":\\d+", "\"rows\":36291")
            .replaceAll("\"columns\":\\d+", "\"columns\":29587"));
        try (FrameDecoder under = new FrameDecoder(justUnder)) {
            checkEquals(Integer.MAX_VALUE - 13, under.getFrameBytes(), "frameBytes just under the limit");
        }

        // A span a byte[] can't hold is its own terminal error, not bad_span (re-indexing
        // wouldn't help). A sparse file stands in for a 3 GiB one.
        Path dir = Files.createTempDirectory("dcmnorm-frames-");
        Path big = dir.resolve("sparse.bin");
        try (java.io.RandomAccessFile file = new java.io.RandomAccessFile(big.toFile(), "rw")) {
            file.setLength(3L << 30);
        }
        try {
            FrameException span = expectCode("codec", () -> Dcmnorm.readSpan(big, null, 0, (3L << 30) - 16));
            check(span.getMessage().contains("too large"), span.getMessage());
            expectCode("bad_span", () -> Dcmnorm.readSpan(big, null, 3L << 30, 16));
        } finally {
            Files.delete(big);
            Files.delete(dir);
        }

        // String path overloads.
        String path = fixture("sc_jpeg_baseline.dcm").toString();
        byte[] viaString = Dcmnorm.decodeFrame(path, 0).getData();
        byte[] viaIndex = Dcmnorm.decodeFrame(path, 0, index).getData();
        check(Arrays.equals(viaString, Dcmnorm.decodeFrame(fixture("sc_jpeg_baseline.dcm"), 0).getData()),
            "decodeFrame(String)");
        check(Arrays.equals(viaString, viaIndex), "decodeFrame(String, int, FrameIndex)");
    }

    private static void testSingleFrameObject() throws Exception {
        FrameIndex index = Dcmnorm.indexFrames(fixture("us2.dcm"));
        byte[] data = Files.readAllBytes(fixture("us2.dcm"));
        int offset = (int) index.getSpanOffset(100);
        byte[] span = Arrays.copyOfRange(data, offset, offset + (int) index.getSpanLength(100));
        byte[] single = Dcmnorm.singleFrameObject(index.getHeader(), 100, span, index.getPixel());
        checkEquals(1L, Dcmnorm.indexFrames(single).getPixel().getNumberOfFrames(), "one frame");
        byte[] alone = Dcmnorm.decodeFrame(single, 0, null).getData();
        byte[] inPlace = Dcmnorm.decodeFrame(fixture("us2.dcm"), 100, index).getData();
        check(Arrays.equals(alone, inPlace), "the single-frame object decodes to the same frame");
        expectCode("bad_span", () -> Dcmnorm.singleFrameObject("junk".getBytes("US-ASCII"), 0, span, index.getPixel()));
    }

    private static String registrationSpec(String movingFrameOfReference, String uids) {
        double c = Math.cos(0.1);
        double s = Math.sin(0.1);
        return "{\"matrix\":[" + c + "," + (-s) + ",0,12.5," + s + "," + c + ",0,-3.25,0,0,1,7,0,0,0,1],"
            + "\"registrationType\":\"manual\"," + uids
            + "\"fixed\":{\"frameOfReferenceUid\":\"2.25.111111111111111111111111111111111111\","
            + "\"studyInstanceUid\":\"2.25.3001\",\"seriesInstanceUid\":\"2.25.5001\","
            + "\"instances\":[{\"sopClassUid\":\"1.2.840.10008.5.1.4.1.1.2\",\"sopInstanceUid\":\"2.25.5001001\"}]},"
            + "\"moving\":{\"frameOfReferenceUid\":\"" + movingFrameOfReference + "\","
            + "\"studyInstanceUid\":\"2.25.3001\",\"seriesInstanceUid\":\"2.25.6001\","
            + "\"instances\":[{\"sopClassUid\":\"1.2.840.10008.5.1.4.1.1.2\",\"sopInstanceUid\":\"2.25.6001001\"}]},"
            + "\"patient\":{\"patientName\":\"SYNTHETIC^PATIENT\",\"patientId\":\"SYN-REG-JAVA\"}}";
    }

    private static void testSpatialRegistration() throws Exception {
        String moving = "2.25.222222222222222222222222222222222222";
        WrittenSpatialRegistration written = Dcmnorm.writeSpatialRegistration(registrationSpec(moving, ""));
        check(written.getSopInstanceUid().startsWith("2.25."), "generated SOP Instance UID");
        check(written.getData() != null && written.getData().length > 132, "the Part 10 bytes");
        checkEquals("DICM", new String(written.getData(), 128, 4, "US-ASCII"), "DICM prefix");
        Map<String, Object> dataset = Json.asMap(Json.parse(written.getDataset()));
        checkEquals("1.2.840.10008.5.1.4.1.1.66.1",
            Json.asList(Json.asMap(dataset.get("00080016")).get("Value")).get(0), "SOP Class");
        Map<String, Object> reg = Json.asMap(Json.parse(written.getJson()));
        List<Object> items = Json.asList(reg.get("registrations"));
        checkEquals(2, items.size(), "two registration items");
        checkEquals(moving, Json.asMap(items.get(1)).get("frameOfReferenceUid"), "moving frame");

        Path dir = Files.createTempDirectory("dcmnorm-java-reg-");
        Path out = dir.resolve("reg.dcm");
        WrittenSpatialRegistration toFile = Dcmnorm.writeSpatialRegistration(
            registrationSpec(moving, "\"sopInstanceUid\":\"2.25.7001\",\"seriesInstanceUid\":\"2.25.7002\","),
            out.toString());
        check(toFile.getData() == null, "no bytes when written to a file");
        checkEquals("2.25.7001", toFile.getSopInstanceUid(), "given SOP Instance UID");
        Map<String, Object> read = Json.asMap(Json.parse(Dcmnorm.readSpatialRegistration(out.toString())));
        checkEquals("2.25.7001", read.get("sopInstanceUid"), "read back");
        checkEquals(Dcmnorm.readSpatialRegistration(out.toString()), Dcmnorm.readSpatialRegistration(out),
            "readSpatialRegistration(Path)");
        Files.delete(out);
        Files.delete(dir);

        try {
            Dcmnorm.writeSpatialRegistration(registrationSpec("2.25.111111111111111111111111111111111111", ""));
            throw new AssertionError("same Frame of Reference must be refused");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("already registered"), error.getMessage());
        }
        try {
            Dcmnorm.readSpatialRegistration(fixture("mr.dcm").toString());
            throw new AssertionError("a CT/MR image is not a registration");
        } catch (DcmnormException expected) {
            // refused
        }
    }
}
