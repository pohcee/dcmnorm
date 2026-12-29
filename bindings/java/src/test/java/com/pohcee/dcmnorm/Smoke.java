package com.pohcee.dcmnorm;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;

import com.pohcee.dcmnorm.internal.Json;

/**
 * Core / render / MPR / texture-export / DIMSE smoke test - the Java counterpart of
 * bindings/node/test/smoke.js and bindings/python/test/smoke.py (plus a slice of
 * bindings/python/test/smoke_dimse.py, run against {@code dcmtalk storescp} as the SCP side
 * since this binding does not implement its own {@code start_dicom_server} equivalent - see the
 * README's scope note). Run via {@code ./build.sh test} (or by hand - see that script for the
 * exact classpath/java.library.path/arguments it uses).
 *
 * <p>Takes the repository's {@code test/files} directory as {@code args[0]} and the {@code
 * dcmtalk} binary's path as {@code args[1]}, rather than deriving either from {@code
 * System.getProperty("user.dir")} - Java has no {@code __file__}-relative path convenience, so
 * resolving them unambiguously is build.sh's job, not this class's.
 */
public final class Smoke {
    private static Path fixtures;
    private static Path dcmtalkBinary;

    private static void check(boolean condition, String message) {
        if (!condition) {
            throw new AssertionError(message);
        }
    }

    /** What the boxes of an MP4 file say about its one track. */
    private static void checkMovie(RenderedMovie movie, int frames, int width, int height, double rate) {
        byte[] file = movie.getData();
        check(at(file, "stsz", 12) == frames, "movie frames: " + at(file, "stsz", 12));
        check(at(file, "tkhd", 80) == width << 16, "movie width: " + at(file, "tkhd", 80) / 65536.0);
        check(at(file, "tkhd", 84) == height << 16, "movie height: " + at(file, "tkhd", 84) / 65536.0);
        double held = (double) at(file, "mdhd", 16) / at(file, "stts", 16);
        check(held == rate, "movie rate: " + held);
    }

    private static int at(byte[] file, String box, int offset) {
        int start = new String(file, StandardCharsets.ISO_8859_1).indexOf(box);
        check(start >= 0, "the movie has no " + box);
        return java.nio.ByteBuffer.wrap(file).getInt(start + offset);
    }

    public static void main(String[] args) throws Exception {
        if (args.length < 2) {
            System.err.println("usage: Smoke <fixtures-dir> <dcmtalk-binary>");
            System.exit(2);
        }
        fixtures = Path.of(args[0]);
        dcmtalkBinary = Path.of(args[1]);

        testCore();
        DatasetTest.run(fixtures);
        FramesTest.run(fixtures);
        testRendering();
        testRegionAndWsi();
        Path tempDir = Files.createTempDirectory("dcmnorm-java-smoke-");
        testMpr(tempDir);
        testDicomdir(tempDir);
        testDimse(tempDir);
        testFindMatches();

        System.out.println("smoke test passed");
    }

    // -------------------------------------------------------------------------------------------

    private static void testCore() throws Exception {
        String fixture = fixtures.resolve("us.dcm").toString();

        check(Dcmnorm.checkDicom(fixture), "checkDicom should be true for a real DICOM file");
        check(!Dcmnorm.checkDicom(fixtures.resolve("notdicom.txt").toString()), "checkDicom should be false for a non-DICOM file");

        Map<String, Object> tags = Json.asMap(Json.parse(Dcmnorm.readTags(fixture, List.of("StudyInstanceUID", "SOPInstanceUID"))));
        check(tags.containsKey("0020000D"), "expected StudyInstanceUID (0020000D) in filtered readTags output");
        check(tags.containsKey("00080018"), "expected SOPInstanceUID (00080018) in filtered readTags output");
        check(!tags.containsKey("00080060"), "Modality (00080060) was not requested and should be filtered out");

        String fullJson = Dcmnorm.readJson(fixture);
        Map<String, Object> full = Json.asMap(Json.parse(fullJson));
        check(full.size() > tags.size(), "full readJson should have more keys than the filtered readTags");
        Map<String, Object> pixelData = Json.asMap(full.get("PixelData"));
        check(pixelData.get("BulkDataURI") instanceof String && !pixelData.containsKey("InlineBinary"),
            "readJson's default bulkData mode should be 'uri' (matching the CLI), not inline-embed PixelData");
        check(fullJson.length() < 5000, "readJson output for a filtered non-bulk fixture should stay small (was " + fullJson.length() + " bytes)");

        Map<String, Object> standard = Json.asMap(Json.parse(Dcmnorm.readJson(fixture, new ReadJsonOptions().format("standard").keyStyle("hex"))));
        check(Json.asMap(standard.get("00080018")).containsKey("Keyword"), "standard readJson should keep Keyword by default");
        Map<String, Object> bare = Json.asMap(Json.parse(Dcmnorm.readJson(fixture, new ReadJsonOptions().format("standard").keyStyle("hex").omitKeywordVm(true))));
        Map<String, Object> bareSop = Json.asMap(bare.get("00080018"));
        check(!bareSop.containsKey("Keyword") && !bareSop.containsKey("VM"), "omitKeywordVm should drop Keyword and VM");

        Map<String, Object> inline = Json.asMap(Json.parse(Dcmnorm.readJson(fixture, new ReadJsonOptions().bulkData("inline"))));
        Map<String, Object> inlinePixelData = Json.asMap(inline.get("PixelData"));
        check(inlinePixelData.get("InlineBinary") instanceof String && ((String) inlinePixelData.get("InlineBinary")).length() > 1000,
            "readJson with bulkData=inline should base64-embed PixelData");

        Path tempDir = Files.createTempDirectory("dcmnorm-java-core-smoke-");
        Path edited = tempDir.resolve("edited.dcm");
        Dcmnorm.editTags(fixture, new EditTagsOptions().outputPath(edited.toString())
            .set(Map.of("PatientName", "SMOKE^TEST")).removePrivateTags(true));
        Map<String, Object> editedTags = Json.asMap(Json.parse(Dcmnorm.readTags(edited.toString(), List.of("PatientName"))));
        check("SMOKE^TEST".equals(editedTags.get("00100010")), "editTags should have set PatientName");
        Dcmnorm.editTags(fixture, new EditTagsOptions().outputPath(edited.toString()).set(Map.of("SamplesPerPixel", "3")));
        editedTags = Json.asMap(Json.parse(Dcmnorm.readTags(edited.toString(), List.of("SamplesPerPixel"))));
        check(((Number) editedTags.get("00280002")).intValue() == 3, "editTags should write a US value as a number");
        Path refused = tempDir.resolve("refused.dcm");
        for (String[] edit : new String[][] {
            {"Rows", "abc", "Rows (0028,0010)"}, {"IconImageSequence[0].Rows", "1", "IconImageSequence is not in"}}) {
            String message = null;
            try {
                Dcmnorm.editTags(fixture, new EditTagsOptions().outputPath(refused.toString()).set(Map.of(edit[0], edit[1])));
            } catch (DcmnormException error) {
                message = error.getMessage();
            }
            check(message != null && message.contains(edit[2]), "editTags should say what is wrong with " + edit[0] + ": " + message);
        }
        check(!Files.exists(refused), "a refused edit should write nothing");

        Path transcoded = tempDir.resolve("transcoded.dcm");
        Dcmnorm.transcode(fixture, transcoded.toString(), "1.2.840.10008.1.2.1");
        check(Dcmnorm.checkDicom(transcoded.toString()), "transcoded output should still be valid DICOM");

        try {
            Dcmnorm.readTags(fixture, List.of("NotARealKeyword"));
            throw new AssertionError("readTags with an invalid tag keyword should raise");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("invalid --filter key"), "unexpected error message: " + error.getMessage());
        }

        // videoFrameCountNote: nothing for a healthy video or a file that is no video, the numbers
        // for a video whose NumberOfFrames is wrong (made here by editing it)
        String clip = fixtures.resolve("video/mpeg2/ipb_closed.dcm").toString();
        check(Dcmnorm.videoFrameCountNote(clip) == null, "a healthy video has no note");
        check(Dcmnorm.videoFrameCountNote(fixture) == null, "a DICOM file that is no video has no note");
        check(Dcmnorm.videoFrameCountNote(fixtures.resolve("ct.dcm").toString()) == null, "a CT image has no note");
        Object held = Json.asMap(Json.parse(Dcmnorm.readTags(clip, List.of("NumberOfFrames")))).get("00280008");
        Path wrongCount = tempDir.resolve("wrong_count.dcm");
        Dcmnorm.editTags(clip, new EditTagsOptions().outputPath(wrongCount.toString()).set(Map.of("NumberOfFrames", "999")));
        String note = Dcmnorm.videoFrameCountNote(wrongCount.toString());
        check(note != null, "a wrong NumberOfFrames should give a note");
        check(note.contains("999") && note.contains(String.valueOf(held)), "the note should name both counts: " + note);
        for (String codec : List.of("h264", "hevc")) {
            String small = fixtures.resolve("video/" + codec + "/" + codec + "_small.dcm").toString();
            check(Dcmnorm.videoFrameCountNote(small) == null, "a healthy " + codec + " video has no note");
            Object smallHeld = Json.asMap(Json.parse(Dcmnorm.readTags(small, List.of("NumberOfFrames")))).get("00280008");
            Path smallWrong = tempDir.resolve(codec + "_wrong_count.dcm");
            Dcmnorm.editTags(small, new EditTagsOptions().outputPath(smallWrong.toString()).set(Map.of("NumberOfFrames", "999")));
            String smallNote = Dcmnorm.videoFrameCountNote(smallWrong.toString());
            check(smallNote != null && smallNote.contains("999") && smallNote.contains(String.valueOf(smallHeld)), codec + " note: " + smallNote);
        }
        try {
            Dcmnorm.videoFrameCountNote(tempDir.resolve("missing.dcm").toString());
            throw new AssertionError("videoFrameCountNote should raise for an unreadable file");
        } catch (DcmnormException expected) {
            // an unreadable file is an error, as for the other functions
        }

        // videoConversionNote: what H.264 makes of grey video
        String h264Uid = "1.2.840.10008.1.2.4.102";
        String grey = fixtures.resolve("us2.dcm").toString();
        String lost = Dcmnorm.videoConversionNote(grey, h264Uid);
        check(lost.contains("in colour for good") && lost.contains("window of the file fixed in"), "note: " + lost);
        Path badWindow = tempDir.resolve("bad_window.dcm");
        Dcmnorm.editTags(grey, new EditTagsOptions().outputPath(badWindow.toString())
            .set(Map.of("WindowCenter", "240", "WindowWidth", "20")));
        lost = Dcmnorm.videoConversionNote(badWindow.toString(), h264Uid);
        check(lost.contains("window of the file was ignored"), "note: " + lost);
        check(Dcmnorm.videoConversionNote(grey, "1.2.840.10008.1.2.4.100") == null, "MPEG-2 keeps grey");
        check(Dcmnorm.videoConversionNote(fixture, h264Uid) == null, "colour of even size stays as it is");

        System.out.println("core: OK");
    }

    // -------------------------------------------------------------------------------------------

    /** writeDicomdir over a small File-set: two CT images in one series, an MR (by path) and a US
     * (by readJson's JSON), then read the DICOMDIR back and walk its records. */
    private static void testDicomdir(Path tempDir) throws Exception {
        Path root = tempDir.resolve("fileset");
        List<String> ct1 = List.of("DICOM", "ST000001", "SE000001", "IM000001");
        List<String> ct2 = List.of("DICOM", "ST000001", "SE000001", "IM000002");
        List<String> mr = List.of("DICOM", "ST000002", "SE000001", "IM000001");
        List<String> us = List.of("DICOM", "ST000003", "SE000001", "IM000001");
        String ctFixture = fixtures.resolve("ct.dcm").toString();

        Dcmnorm.editTags(ctFixture, new EditTagsOptions().outputPath(place(root, ct1)));
        Dcmnorm.editTags(ctFixture, new EditTagsOptions().outputPath(place(root, ct2)).set(Map.of("SOPInstanceUID", "2.25.1234567890")));
        Dcmnorm.editTags(fixtures.resolve("mr.dcm").toString(), new EditTagsOptions().outputPath(place(root, mr)));
        Dcmnorm.editTags(fixtures.resolve("us.dcm").toString(), new EditTagsOptions().outputPath(place(root, us)));

        String output = root.resolve("DICOMDIR").toString();
        WriteDicomdirResult result = Dcmnorm.writeDicomdir(
            List.of(
                DicomdirEntry.fromFile(ct1, filePath(root, ct1)),
                DicomdirEntry.fromFile(ct2, filePath(root, ct2)),
                DicomdirEntry.fromFile(mr, filePath(root, mr)),
                DicomdirEntry.fromJson(us, Dcmnorm.readJson(filePath(root, us)))),
            output,
            new WriteDicomdirOptions().fileSetId("SMOKE_TEST").sopInstanceUid("2.25.42"));
        Map<String, Integer> counts = result.getRecordCounts();
        check(counts.get("IMAGE") == 4, "expected 4 IMAGE records, got " + counts);
        check(counts.get("STUDY") == 3 && counts.get("SERIES") == 3, "expected 3 studies/series, got " + counts);
        check(result.getRecords() == counts.values().stream().mapToInt(Integer::intValue).sum(), "records should be the sum of recordTypes");
        check(List.of("PATIENT", "STUDY", "SERIES", "IMAGE").equals(
            result.getRecordTypes().subList(0, 4).stream().map(DicomdirRecordCount::getRecordType).collect(java.util.stream.Collectors.toList())),
            "record types should come in first-seen order");
        for (DicomdirSynthesized synthesized : result.getSynthesized()) {
            check(synthesized.getAttribute() != null && !synthesized.getAttribute().isEmpty(), "synthesized entries should carry an attribute keyword");
        }
        check(result.getWarnings() != null, "warnings should be a list");

        Map<String, Object> dicomdir = Json.asMap(Json.parse(Dcmnorm.readJson(output)));
        check("1.2.840.10008.1.3.10".equals(dicomdir.get("MediaStorageSOPClassUID")), "Media Storage Directory Storage");
        check("2.25.42".equals(dicomdir.get("MediaStorageSOPInstanceUID")), "sopInstanceUid should be used");
        check("SMOKE_TEST".equals(dicomdir.get("FileSetID")), "fileSetId should be written");
        List<Object> records = Json.asList(dicomdir.get("DirectoryRecordSequence"));
        check(records.size() == result.getRecords(), "DirectoryRecordSequence should hold every record");

        // Records are written depth-first: each IMAGE sits under the last SERIES, STUDY and PATIENT.
        List<String> levels = List.of("PATIENT", "STUDY", "SERIES", "IMAGE");
        Map<String, Object>[] path = newPath();
        Map<String, String[]> placed = new java.util.HashMap<>();
        for (Object item : records) {
            Map<String, Object> record = Json.asMap(item);
            int level = levels.indexOf(Json.asString(record.get("DirectoryRecordType")));
            check(level >= 0, "unexpected record type " + record.get("DirectoryRecordType"));
            for (int i = 0; i < level; i++) {
                check(path[i] != null, record.get("DirectoryRecordType") + " record outside its parent");
            }
            int lower = Json.asInt(record.get("OffsetOfReferencedLowerLevelDirectoryEntity"));
            if (level < 3) {
                path[level] = record;
                for (int i = level + 1; i < 3; i++) {
                    path[i] = null;
                }
                check(lower > 0, "a non-leaf record should point to its children");
            } else {
                check(lower == 0, "an IMAGE record has no children");
                placed.put(Json.asString(record.get("ReferencedFileID")), new String[] {
                    Json.asString(path[1].get("StudyInstanceUID")), Json.asString(path[2].get("SeriesInstanceUID")),
                    Json.asString(record.get("ReferencedSOPInstanceUIDInFile"))});
            }
        }
        for (List<String> fileId : List.of(ct1, ct2, mr, us)) {
            String key = String.join("\\", fileId);
            check(placed.containsKey(key), "no IMAGE record for " + key);
            Map<String, Object> tags = Json.asMap(Json.parse(Dcmnorm.readTags(filePath(root, fileId),
                List.of("StudyInstanceUID", "SeriesInstanceUID", "SOPInstanceUID"))));
            String[] where = placed.get(key);
            check(where[0].equals(tags.get("0020000D")) && where[1].equals(tags.get("0020000E")), key + " is under the wrong study/series");
            check(where[2].equals(tags.get("00080018")), key + " references the wrong instance");
        }
        check(placed.get(String.join("\\", ct1))[1].equals(placed.get(String.join("\\", ct2))[1]), "both CT images should share one series");

        String bad = tempDir.resolve("BAD_DICOMDIR").toString();
        expectDicomdirError(List.of(DicomdirEntry.fromFile(List.of("dicom", "im1.dcm"), ctFixture)), bad, "File ID");
        expectDicomdirError(List.of(DicomdirEntry.fromFile(ct1, ctFixture), DicomdirEntry.fromFile(ct2, ctFixture)), bad, "SOP Instance UID");
        expectDicomdirError(List.of(DicomdirEntry.fromJson(ct1, "{\"PatientName\":")), bad, "JSON");

        System.out.println("dicomdir: OK");
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object>[] newPath() {
        return (Map<String, Object>[]) new Map[3];
    }

    private static String filePath(Path root, List<String> fileId) {
        return root.resolve(String.join("/", fileId)).toString();
    }

    private static String place(Path root, List<String> fileId) throws IOException {
        Path target = root.resolve(String.join("/", fileId));
        Files.createDirectories(target.getParent());
        return target.toString();
    }

    private static void expectDicomdirError(List<DicomdirEntry> entries, String output, String needle) {
        try {
            Dcmnorm.writeDicomdir(entries, output);
            throw new AssertionError("writeDicomdir should raise for " + entries);
        } catch (DcmnormException error) {
            check(error.getMessage().contains(needle), "unexpected error message: " + error.getMessage());
        }
    }

    // -------------------------------------------------------------------------------------------

    private static void testRendering() throws Exception {
        String overlayFixture = fixtures.resolve("overlay.dcm").toString();
        String overlayMultiFixture = fixtures.resolve("overlay_multi.dcm").toString();
        String overlayEmbeddedFixture = fixtures.resolve("overlay_embedded.dcm").toString();
        String wsiFixture = fixtures.resolve("wsi.dcm").toString();

        RenderedFrame withOverlay = Dcmnorm.renderFrame(overlayFixture, new RenderFrameOptions().format("png"));
        check(withOverlay.getOverlays().size() == 1, "overlay.dcm should report exactly one overlay plane");
        check(withOverlay.getSelectedOverlayIndex() != null && withOverlay.getSelectedOverlayIndex() == 0,
            "the first overlay should render by default");

        RenderedFrame withoutOverlay = Dcmnorm.renderFrame(overlayFixture, new RenderFrameOptions().format("png").showOverlays(false));
        check(withoutOverlay.getSelectedOverlayIndex() == null, "showOverlays=false should render no overlay");
        check(!java.util.Arrays.equals(withOverlay.getData(), withoutOverlay.getData()),
            "rendering with and without the overlay should differ");

        RenderedFrame redOverlay = Dcmnorm.renderFrame(overlayFixture, new RenderFrameOptions().format("png").overlayColor("255,0,0"));
        check(!java.util.Arrays.equals(withOverlay.getData(), redOverlay.getData()), "a different overlayColor should change the rendered bytes");

        try {
            Dcmnorm.renderFrame(overlayFixture, new RenderFrameOptions().format("png").overlayIndex(5));
            throw new AssertionError("an out-of-range overlayIndex should raise");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("overlay index"), "unexpected error message: " + error.getMessage());
        }

        RenderedFrame multiFirst = Dcmnorm.renderFrame(overlayMultiFixture, new RenderFrameOptions().format("png"));
        check(multiFirst.getOverlays().size() == 2, "overlay_multi.dcm should report two overlay planes");
        check(multiFirst.getSelectedOverlayIndex() == 0, "first overlay should be selected");
        RenderedFrame multiSecond = Dcmnorm.renderFrame(overlayMultiFixture, new RenderFrameOptions().format("png").overlayIndex(1));
        check(multiSecond.getSelectedOverlayIndex() == 1, "second overlay should be selected");
        check(!java.util.Arrays.equals(multiFirst.getData(), multiSecond.getData()), "selecting a different overlay index should change the bytes");

        RenderedFrame embedded = Dcmnorm.renderFrame(overlayEmbeddedFixture, new RenderFrameOptions().format("png"));
        check(embedded.getOverlays().size() == 1, "overlay_embedded.dcm should report one overlay plane");
        check(embedded.getSelectedOverlayIndex() == 0, "embedded overlay should be selected");

        // wsi.dcm is JPEG Baseline - exercises the in-house dcmnorm-jpeg decoder rather than an
        // uncompressed or JPEG2000/openjpeg-sys path.
        RenderedFrame wsiFrame = Dcmnorm.renderFrame(wsiFixture, new RenderFrameOptions().format("png"));
        check(wsiFrame.getWidth() == 240, "wsi.dcm (JPEG Baseline) should decode to 240x240");
        check(wsiFrame.getHeight() == 240, "wsi.dcm (JPEG Baseline) should decode to 240x240");
        check(wsiFrame.getData().length > 0, "JPEG-decoded frame should produce non-empty PNG bytes");

        RenderedMovie movie = Dcmnorm.renderMovie(fixtures.resolve("us.dcm").toString(), new RenderMovieOptions().outputWidth(32));
        check("video/mp4".equals(movie.getMimeType()), "renderMovie should report video/mp4");
        check(new String(movie.getData(), 4, 4, StandardCharsets.US_ASCII).equals("ftyp"), "renderMovie should make an MP4 file");
        // 430 rows of 600 columns become 23, and H.264 has even sizes only.
        checkMovie(movie, 1, 32, 24, 24);
        checkMovie(Dcmnorm.renderMovie(fixtures.resolve("video/mpeg2/ipb_closed.dcm").toString(),
            new RenderMovieOptions().fps(29.97).outputWidth(176)), 36, 176, 144, 30000.0 / 1001);

        System.out.println("rendering: OK");
    }

    // -------------------------------------------------------------------------------------------

    private static void testRegionAndWsi() throws Exception {
        String mr = fixtures.resolve("mr.dcm").toString();
        RenderedFrame roi = Dcmnorm.renderFrame(mr, new RenderFrameOptions().format("png").region(100, 200, 200, 100)
            .outputWidth(400));
        check(roi.getWidth() == 400 && roi.getHeight() == 200, "region + outputWidth should give 400x200, got "
            + roi.getWidth() + "x" + roi.getHeight());
        RenderedPixels roiPixels = Dcmnorm.renderPixels(fixtures.resolve("mr.dcm"), 0,
            new RenderParams().region(Region.of(-10, 500, 50, 50)));
        check(roiPixels.getWidth() == 40 && roiPixels.getHeight() == 12, "a region hanging off the image is clamped");
        try {
            Dcmnorm.renderFrame(mr, new RenderFrameOptions().region(600, 0, 10, 10));
            throw new AssertionError("a region outside the image should raise");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("outside"), "unexpected error message: " + error.getMessage());
        }

        Path wsiDir = fixtures.resolve("wsi_synth");
        String sparse = wsiDir.resolve("sparse_native.dcm").toString();
        List<WsiLevel> sparseLevels = Dcmnorm.describeWsi(List.of(sparse));
        check(sparseLevels.size() == 1, "one level");
        check(sparseLevels.get(0).getTotalColumns() == 520 && sparseLevels.get(0).getTotalRows() == 330,
            "sparse_native.dcm is 520x330");
        check("TILED_SPARSE".equals(sparseLevels.get(0).getDimensionOrganization()), "TILED_SPARSE");

        RenderedWsi stitched = Dcmnorm.renderWsi(List.of(sparse), new RenderWsiOptions().format("png"));
        check(stitched.getWidth() == 520 && stitched.getHeight() == 330, "whole sparse slide is 520x330");
        java.awt.image.BufferedImage image = javax.imageio.ImageIO.read(new java.io.ByteArrayInputStream(stitched.getData()));
        check((image.getRGB(200, 200) & 0xFFFFFF) == 0xFFFFFF, "missing tile (1,1) renders white");
        check((image.getRGB(10, 20) & 0xFFFFFF) == ((10 << 16) | (20 << 8) | 3), "pixel (10,20) is position-coded");

        RenderedWsi background = Dcmnorm.renderWsi(List.of(sparse), new RenderWsiOptions().format("png")
            .region(128, 128, 10, 10).backgroundColor("#010203"));
        java.awt.image.BufferedImage bg = javax.imageio.ImageIO.read(new java.io.ByteArrayInputStream(background.getData()));
        check(bg.getWidth() == 10 && (bg.getRGB(0, 0) & 0xFFFFFF) == 0x010203, "backgroundColor fills missing tiles");

        List<String> pyramid = List.of(wsiDir.resolve("pyramid_l2_native.dcm").toString(),
            wsiDir.resolve("pyramid_l0_jpeg.dcm").toString(), wsiDir.resolve("pyramid_l1_jpeg.dcm").toString());
        List<WsiLevel> levels = Dcmnorm.describeWsi(pyramid);
        check(levels.size() == 3 && levels.get(0).getTotalColumns() == 1000 && levels.get(2).getDownsample() == 4.0,
            "pyramid levels sorted base first");
        RenderedWsi thumbnail = Dcmnorm.renderWsi(pyramid, new RenderWsiOptions().scaleMaxSize(300));
        check(thumbnail.getLevel().getIndex() == 1, "scaleMaxSize 300 picks level 1, got " + thumbnail.getLevel().getIndex());
        check(thumbnail.getWidth() == 300 && thumbnail.getHeight() == 225, "300x225 thumbnail");
        check("image/jpeg".equals(thumbnail.getMimeType()), "JPEG by default");
        RenderedWsi roiWsi = Dcmnorm.renderWsi(pyramid, new RenderWsiOptions().region(800, 600, 200, 150).outputWidth(50));
        check(roiWsi.getLevel().getIndex() == 2, "a 4x downsampled region picks level 2");
        check(roiWsi.getLevelRegion().equals(Region.of(200, 150, 50, 38)), "level region " + roiWsi.getLevelRegion());

        Path editedDir = Files.createTempDirectory("dcmnorm-edit-wsi");
        String label = editedDir.resolve("label.dcm").toString();
        Dcmnorm.editTags(pyramid.get(0), new EditTagsOptions().outputPath(label)
            .set(Map.of("ImageType", "ORIGINAL\\PRIMARY\\LABEL\\NONE"))
            .remove(List.of("SpecimenDescriptionSequence.SpecimenIdentifier")));
        List<EditedWsiFile> edited = Dcmnorm.editWsi(List.of(pyramid.get(1), pyramid.get(2), label),
            editedDir.resolve("out").toString(), new EditWsiOptions().redact(480, 480, 64, 64)
                .redactPercent(0, 0, 1.0, 1.0).redactColor("#00C828").drop(List.of("LABEL"))
                .set(Map.of("ContainerIdentifier", "C1")).remove(List.of("BarcodeValue")).removePrivateTags(true));
        check(edited.size() == 3 && edited.get(0).getTilesRedacted() == 5 && !edited.get(0).isAllTilesEncoded(),
            "editWsi redacts the touched tiles of the base level");
        check(edited.get(2).isDropped() && edited.get(2).getOutput() == null, "editWsi leaves the label out");
        check(Dcmnorm.readTags(edited.get(1).getOutput(), List.of("ContainerIdentifier")).contains("C1"),
            "editWsi sets attributes on every level");
        try {
            Dcmnorm.editWsi(pyramid, editedDir.resolve("no").toString(), new EditWsiOptions().redact(5000, 0, 1, 1));
            check(false, "editWsi should refuse a region beside the slide");
        } catch (DcmnormException error) {
            check(error.getMessage().contains("covers no pixel"), error.getMessage());
        }

        System.out.println("region/wsi: OK");
    }

    // -------------------------------------------------------------------------------------------

    private static void testMpr(Path tempDir) throws Exception {
        String ctFixture = fixtures.resolve("ct.dcm").toString();

        int sliceCount = 4;
        List<String> slicePaths = new ArrayList<>();
        for (int i = 0; i < sliceCount; i++) {
            Path slicePath = tempDir.resolve("ct-slice-" + i + ".dcm");
            Dcmnorm.editTags(ctFixture, new EditTagsOptions().outputPath(slicePath.toString())
                .set(Map.of("ImagePositionPatient", "-151.493508\\-36.6564417\\" + (1115.0 + i))));
            slicePaths.add(slicePath.toString());
        }

        try (DicomVolumeHandle volume = Dcmnorm.buildVolume(slicePaths)) {
            check(volume.getRows() == 512, "ct.dcm fixture should be 512 rows");
            check(volume.getCols() == 512, "ct.dcm fixture should be 512 cols");
            check(volume.getNumSlices() == sliceCount, "volume should have " + sliceCount + " slices");

            TextureExportResult volumeTexture = volume.exportTexture(new TextureExportOptions().compression("gzip").windowCenter(40).windowWidth(400));
            check("volume".equals(volumeTexture.getContentKind()), "contentKind should be volume");
            check("int16".equals(volumeTexture.getSampleFormat()), "sampleFormat should be int16");
            check("gzip".equals(volumeTexture.getCompression()), "compression should be gzip");
            check(volumeTexture.isLossless(), "volume texture should be lossless");
            check(volumeTexture.getWidth() == 512 && volumeTexture.getHeight() == 512, "volume texture should be 512x512");
            check(volumeTexture.getDepth() == sliceCount, "volume texture depth should match slice count");
            check(volumeTexture.getNativeWidth() == 512 && volumeTexture.getNativeHeight() == 512 && volumeTexture.getNativeDepth() == sliceCount,
                "native dims should match");
            check(!volumeTexture.isDownsampled(), "volume texture should not be downsampled");
            check(volumeTexture.getDefaultWindowCenter() == 40.0, "defaultWindowCenter should round-trip");
            check(volumeTexture.getDefaultWindowWidth() == 400.0, "defaultWindowWidth should round-trip");
            check(volumeTexture.getPayloadBytesRaw() == 512L * 512L * sliceCount * 2L, "payloadBytesRaw should match raw int16 volume size");
            check(volumeTexture.getPayloadBytesStored() == volumeTexture.getData().length, "payloadBytesStored should match data.length");

            byte[] decompressed = gunzip(volumeTexture.getData());
            check(decompressed.length == volumeTexture.getPayloadBytesRaw(), "decompressed length should match payloadBytesRaw");

            int bytesPerSlice = 512 * 512 * 2;
            byte[] firstSlice = java.util.Arrays.copyOfRange(decompressed, 0, bytesPerSlice);
            for (int i = 1; i < sliceCount; i++) {
                byte[] slice = java.util.Arrays.copyOfRange(decompressed, i * bytesPerSlice, (i + 1) * bytesPerSlice);
                check(java.util.Arrays.equals(slice, firstSlice), "slice " + i + " should be byte-identical to slice 0");
            }

            TextureExportResult frameTexture = Dcmnorm.exportFrameTexture(ctFixture, new TextureExportOptions().compression("none"));
            check("image2d".equals(frameTexture.getContentKind()), "contentKind should be image2d");
            check(frameTexture.getDepth() == 1, "image2d depth should be 1");
            check(frameTexture.getWidth() == 512 && frameTexture.getHeight() == 512, "frame texture should be 512x512");
            check(java.util.Arrays.equals(frameTexture.getData(), firstSlice),
                "exportFrameTexture on the unedited base file should byte-match the volume texture's first slice");

            TextureExportResult downsampled = volume.exportTexture(new TextureExportOptions().targetMaxDim(2).compression("none"));
            check(downsampled.isDownsampled(), "downsampled texture should report downsampled=true");
            check(downsampled.getWidth() <= 2 && downsampled.getHeight() <= 2 && downsampled.getDepth() <= 2, "downsampled dims should be capped");
            check(downsampled.getNativeWidth() == 512 && downsampled.getNativeHeight() == 512 && downsampled.getNativeDepth() == sliceCount,
                "native dims should still report the pre-downsample size");

            try {
                volume.exportTexture(new TextureExportOptions().compression("bogus"));
                throw new AssertionError("an invalid compression value should raise");
            } catch (DcmnormException error) {
                check(error.getMessage().contains("compression"), "unexpected error message: " + error.getMessage());
            }

            double[] nativeBasis = volume.getNativeBasis();
            double[] rowDir = java.util.Arrays.copyOfRange(nativeBasis, 0, 3);
            double[] colDir = java.util.Arrays.copyOfRange(nativeBasis, 3, 6);
            RenderedFrame reformatted = volume.reformat(new ReformatParams(volume.getCenter(), rowDir, colDir, 64, 64, volume.getMinSpacingMm())
                .format("png"));
            check("image/png".equals(reformatted.getMimeType()), "reformat should report image/png");
            check(reformatted.getWidth() == 64 && reformatted.getHeight() == 64, "reformat output should be 64x64");
            check(reformatted.getData().length > 0, "reformat should produce non-empty bytes");

            RenderedFrame reformattedRegion = volume.reformat(new ReformatParams(volume.getCenter(), rowDir, colDir, 64, 64,
                volume.getMinSpacingMm()).format("png").region(8, 16, 40, 20));
            check(reformattedRegion.getWidth() == 40 && reformattedRegion.getHeight() == 20,
                "a reformat region should give a 40x20 output");

            // Volume rendering (3D ray casting).
            RenderedFrame vrMip = volume.renderVolume(new VolumeRenderOptions().mode("mip").view("inferior")
                .format("png").maxDim(128));
            check("image/png".equals(vrMip.getMimeType()), "renderVolume should report image/png");
            check(vrMip.getWidth() <= 128 && vrMip.getHeight() <= 128, "maxDim should cap the output");
            RenderedFrame vrComposite = volume.renderVolume(new VolumeRenderOptions().preset("ct-bone").view("axial")
                .maxDim(64).background("#102030").format("raw"));
            check(vrComposite.getData().length == vrComposite.getWidth() * vrComposite.getHeight() * 3,
                "composite raw output should be RGB");
            check(vrComposite.getData()[0] == 0x10 && vrComposite.getData()[1] == 0x20 && vrComposite.getData()[2] == 0x30,
                "composite corner should be the background color");
            RenderedVolumePixels vrPixels = volume.renderVolumePixels(new VolumeRenderOptions().view("axial")
                .transferFunction("-1000:0,0,0,0;200:0,0,0,0;400:255,255,255,1").shading(false).rotationDeg(0, 0, 0)
                .maxDim(64));
            check(vrPixels.getSamplesPerPixel() == 4, "composite pixels should be RGBA");
            check(vrPixels.getPixels().length == vrPixels.getWidth() * vrPixels.getHeight() * 4, "RGBA length");
            check(vrPixels.toBufferedImage().getWidth() == vrPixels.getWidth(), "toBufferedImage width");
            RenderedVolumePixels vrGray = volume.renderVolumePixels(new VolumeRenderOptions().mode("average")
                .windowCenter(40).windowWidth(400).maxDim(32));
            check(vrGray.getSamplesPerPixel() == 1, "average pixels should be grayscale");
            try {
                volume.renderVolume(new VolumeRenderOptions().mode("mip").preset("ct-bone"));
                throw new AssertionError("a preset with mip should raise");
            } catch (DcmnormException error) {
                check(error.getMessage().contains("only applies to composite"), "unexpected error message: " + error.getMessage());
            }

            TextureExportResult stack = Dcmnorm.exportFrameStackTexture(List.of(new FrameStackSource(ctFixture, List.of(0))),
                new TextureExportOptions().compression("none"));
            check("framestack".equals(stack.getContentKind()), "contentKind should be framestack");
            check(stack.getDepth() == 1, "frame stack depth should be 1");
        }

        System.out.println("mpr/texture-export: OK");
    }

    private static byte[] gunzip(byte[] data) throws IOException {
        try (GZIPInputStream in = new GZIPInputStream(new java.io.ByteArrayInputStream(data));
             java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream()) {
            in.transferTo(out);
            return out.toByteArray();
        }
    }

    // -------------------------------------------------------------------------------------------

    private static void testDimse(Path tempDir) throws Exception {
        Path cachePath = tempDir.resolve("scp-cache");
        Files.createDirectories(cachePath);

        ProcessBuilder processBuilder = new ProcessBuilder(
            dcmtalkBinary.toString(), "storescp", "0", "--ae-title", "DCMNORM-JAVA-SMOKE", "--cache-path", cachePath.toString());
        processBuilder.redirectErrorStream(true);
        Process scp = processBuilder.start();
        try {
            int port = readStorescpPort(scp);
            String destination = "127.0.0.1:" + port;

            List<String> logLines = new ArrayList<>();
            DimseLogger logger = message -> {
                synchronized (logLines) {
                    logLines.add(message);
                }
            };

            int echoStatus = Dcmnorm.echoScu(destination, new EchoScuOptions().onLog(logger));
            check(echoStatus == 0, "echoScu should succeed against a live storescp, got status " + echoStatus);
            check(!logLines.isEmpty(), "onLog should have been called for echoScu");

            String fixture = fixtures.resolve("us.dcm").toString();
            List<StoreScuResult> storeResults = Dcmnorm.storeScu(destination, List.of(fixture), new StoreScuOptions().onLog(logger));
            check(storeResults.size() == 1, "storeScu should report one result");
            check(storeResults.get(0).getStatus() == 0, "storeScu should succeed, got status " + storeResults.get(0).getStatus());
            check(!storeResults.get(0).getSopInstanceUid().isEmpty(), "storeScu result should carry a SOP Instance UID");

            // dcmtalk storescp only implements C-ECHO/C-STORE natively (see StandaloneScpHandlers
            // in exec/dcmtalk/src/main.rs) - findScu/moveScu against it exercise the "association
            // succeeds, the request itself is rejected" path, still useful as a marshaling check
            // even without a peer that actually answers C-FIND/C-MOVE.
            try {
                Dcmnorm.findScu(destination, Map.of("PatientName", ""));
            } catch (DcmnormException expected) {
                // Either an explicit rejection or a non-zero status surfaced as an error is fine -
                // the point of this call is exercising the request/response marshaling, not
                // asserting a specific peer behavior dcmtalk storescp was never meant to provide.
            }

            // A Modality Worklist query goes out under the worklist SOP class with its whole
            // Identifier; storescp doesn't provide that SOP class, so it is refused (0x0122)
            // rather than answered as a Study Root query.
            String worklistQuery = "{\"00100010\":{\"vr\":\"PN\"},\"00400100\":{\"vr\":\"SQ\",\"Value\":"
                + "[{\"00080060\":{\"vr\":\"CS\",\"Value\":[\"CT\"]}}]}}";
            try {
                Dcmnorm.findScu(destination, Map.of(),
                    new FindScuOptions().informationModel("worklist").identifierJson(worklistQuery).timeoutMs(10000));
                throw new AssertionError("a worklist query against storescp should be refused");
            } catch (DcmnormException expected) {
                check(expected.getMessage().contains("0x0122"),
                    "a worklist query should be refused as an unsupported SOP class, got: " + expected.getMessage());
            }
            try {
                Dcmnorm.findScu(destination, Map.of(), new FindScuOptions().informationModel("worklist"));
                throw new AssertionError("a worklist query without identifierJson should raise");
            } catch (DcmnormException expected) {
                check(expected.getMessage().contains("identifierJson"),
                    "the error should name identifierJson, got: " + expected.getMessage());
            }

            try {
                Dcmnorm.findScu(destination, Map.of("PatientName", ""), new FindScuOptions().negotiation("nonsense"));
                throw new AssertionError("an unknown negotiation option should raise");
            } catch (DcmnormException expected) {
                check(expected.getMessage().contains("nonsense"),
                    "the error should name the option, got: " + expected.getMessage());
            }

            // A connection a peer actively refuses (nothing listening) should raise, not hang or
            // silently report success - exercises the association-failure error path without
            // needing a second server.
            try {
                int unusedPort = findUnusedPort();
                Dcmnorm.echoScu("127.0.0.1:" + unusedPort, new EchoScuOptions().timeoutMs(2000));
                throw new AssertionError("echoScu against a closed port should raise");
            } catch (DcmnormException expected) {
                // expected
            }
        } finally {
            scp.destroy();
            scp.waitFor(5, TimeUnit.SECONDS);
        }

        System.out.println("dimse: OK");
    }

    private static void testFindMatches() throws Exception {
        List<String> candidates = List.of(
            worklistItem("DOE^JANE", "P1", "CT", "20261114"),
            worklistItem("ROE^RICHARD", "P22", "MR", "20261114"),
            worklistItem("POE^EMILE", "P333", "CT", "20261120"));
        String query = "{\"00100010\":{\"vr\":\"PN\"},\"00400100\":{\"vr\":\"SQ\",\"Value\":[{"
            + "\"00080060\":{\"vr\":\"CS\",\"Value\":[\"CT\"]},"
            + "\"00400002\":{\"vr\":\"DA\",\"Value\":[\"20261114-20261115\"]}}]}}";
        List<String> matches = Dcmnorm.findMatches(query, candidates);
        check(matches.size() == 1, "one CT item on those days, got " + matches);
        Map<String, Object> match = Json.asMap(Json.parse(matches.get(0)));
        check(match.containsKey("00100010") && match.containsKey("00400100"), "asked-for keys come back: " + match);
        check(!match.containsKey("00100020"), "keys not asked for are pruned: " + match);

        String byName = "{\"00100010\":{\"vr\":\"PN\",\"Value\":[{\"Alphabetic\":\"doe^jane\"}]}}";
        check(Dcmnorm.findMatches(byName, candidates).size() == 1, "person names match case-insensitively by default");
        check(Dcmnorm.findMatches(byName, candidates, false, false).isEmpty(), "and literally when asked");

        String badDate = query.replace("20261114-20261115", "2026-11-14");
        try {
            Dcmnorm.findMatches(badDate, candidates);
            throw new AssertionError("an invalid date should raise");
        } catch (DcmnormException expected) {
            check(expected.getMessage().contains("ScheduledProcedureStepStartDate"),
                "the error should name the key, got: " + expected.getMessage());
        }

        String when = "{\"00080020\":{\"vr\":\"DA\",\"Value\":[\"%s\"]},\"00080030\":{\"vr\":\"TM\",\"Value\":[\"%s\"]}}";
        String between = String.format(when, "20261201-20261203", "1000-1800");
        List<String> study = List.of(String.format(when, "20261202", "0900"));
        check(Dcmnorm.findMatches(between, study).isEmpty(), "date and time ranges match separately by default");
        check(Dcmnorm.findMatches(between, study, new FindMatchesOptions().combinedDateTime(true)).size() == 1,
            "and as one range when asked");

        System.out.println("findMatches: OK");
    }

    private static String worklistItem(String name, String patientId, String modality, String date) {
        return "{\"00100010\":{\"vr\":\"PN\",\"Value\":[{\"Alphabetic\":\"" + name + "\"}]},"
            + "\"00100020\":{\"vr\":\"LO\",\"Value\":[\"" + patientId + "\"]},"
            + "\"00400100\":{\"vr\":\"SQ\",\"Value\":[{\"00080060\":{\"vr\":\"CS\",\"Value\":[\"" + modality + "\"]},"
            + "\"00400002\":{\"vr\":\"DA\",\"Value\":[\"" + date + "\"]}}]}}";
    }

    private static int findUnusedPort() throws IOException {
        try (java.net.ServerSocket socket = new java.net.ServerSocket(0)) {
            return socket.getLocalPort();
        }
    }

    private static final Pattern STORESCP_PORT_PATTERN = Pattern.compile("listening on port (\\d+)");

    private static int readStorescpPort(Process process) throws IOException {
        InputStream stdout = process.getInputStream();
        BufferedReader reader = new BufferedReader(new InputStreamReader(stdout, StandardCharsets.UTF_8));
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (System.nanoTime() < deadline) {
            String line = reader.readLine();
            if (line == null) {
                break;
            }
            Matcher matcher = STORESCP_PORT_PATTERN.matcher(line);
            if (matcher.find()) {
                // Drain the rest of the process's stdout on a daemon thread so it never blocks
                // on a full pipe buffer for the rest of the test.
                AtomicBoolean stop = new AtomicBoolean(false);
                Thread drain = new Thread(() -> {
                    try {
                        while (!stop.get() && reader.readLine() != null) {
                            // discard
                        }
                    } catch (IOException ignored) {
                        // process exited
                    }
                });
                drain.setDaemon(true);
                drain.start();
                return Integer.parseInt(matcher.group(1));
            }
        }
        throw new IOException("dcmtalk storescp did not report a listening port within 10s");
    }
}
