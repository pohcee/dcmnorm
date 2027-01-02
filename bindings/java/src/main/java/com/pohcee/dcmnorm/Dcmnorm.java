package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import com.pohcee.dcmnorm.internal.NativeLoader;
import java.awt.image.BufferedImage;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.Function;

/**
 * Native Java bindings for dcmnorm, built with the <a href="https://docs.rs/jni">jni</a> crate.
 * Calls straight into the {@code dcmnorm} lib crate in-process (no CLI subprocess, no stdio/JSON
 * round trip). This is the Java counterpart of {@code bindings/node} (napi-rs) and {@code
 * bindings/python} (PyO3) - same underlying crate, same feature set.
 *
 * <p>Every method here blocks the calling thread until it completes - there is no JS event loop
 * or Python GIL to avoid blocking here, so (unlike the Node bindings) there is no separate
 * async/Promise-returning API; run a call on your own background thread/{@code ExecutorService}
 * if you need one. Every method that can fail declares {@code throws DcmnormException}; a panic
 * inside the native library (e.g. a severely malformed DICOM file) is also surfaced this way
 * rather than crashing the JVM - see {@link DcmnormException}.
 *
 * <p>Optional/structured arguments are passed as small {@code Options} objects (e.g. {@link
 * ReadJsonOptions}), each a tiny fluent builder - see this module's own README for why these
 * cross the JNI boundary as JSON text rather than individual JNI fields.
 */
public final class Dcmnorm {
    static {
        NativeLoader.ensureLoaded();
    }

    private Dcmnorm() {
    }

    /**
     * Loads the native library now (it is otherwise loaded on the first use of this class), so
     * a service pays that cost at startup rather than on its first request. Safe to call any
     * number of times, from any thread. See {@code NativeLoader} for where the library is loaded
     * from, and the {@code dcmnorm.library.path} / {@code dcmnorm.cache.dir} system properties.
     */
    public static void init() {
        // the static initializer above has run by the time this body executes
    }

    // -----------------------------------------------------------------------------------------
    // Core: readTags / readJson / writeJson / editTags / transcode / checkDicom
    // -----------------------------------------------------------------------------------------

    /**
     * Reads only the requested tags from a DICOM file, stopping as soon as the highest one has
     * been parsed. Mirrors {@code dcmnorm --filter ... --format flat --keys hex}. {@code tags}
     * accepts DICOM keywords ({@code "StudyInstanceUID"}) or tag expressions ({@code
     * "(0020,000D)"}); the returned JSON is keyed by bare hex tag ({@code "0020000D"}).
     *
     * @return a JSON string - parse it with your own JSON library
     */
    public static String readTags(String filePath, List<String> tags) throws DcmnormException {
        return nativeReadTags(filePath, Json.encodeStringArray(tags));
    }

    /** Reads the full DICOM dataset as JSON with default options - see {@link
     * #readJson(String, ReadJsonOptions)}. */
    public static String readJson(String filePath) throws DcmnormException {
        return readJson(filePath, new ReadJsonOptions());
    }

    /**
     * Reads the full DICOM dataset as JSON. Mirrors plain {@code dcmnorm file.dcm} (flat/name
     * keys, bulk data as a URI reference, by default). {@link ReadJsonOptions#bulkData}
     * defaults to {@code "uri"} (matching the CLI), not the Rust library's own default of
     * inline-embedding bulk data - getting this wrong makes a huge difference: {@code "inline"}
     * base64-embeds elements like {@code PixelData} directly, ~1000x larger output for a typical
     * image, instead of a small {@code "?offset=..&length=.."} reference.
     *
     * @return a JSON string - parse it with your own JSON library
     */
    public static String readJson(String filePath, ReadJsonOptions options) throws DcmnormException {
        return nativeReadJson(filePath, options.toJson());
    }

    /** Writes a DICOM file from JSON with default options - see {@link #writeJson(String,
     * String, WriteJsonOptions)}. */
    public static void writeJson(String json, String outputPath) throws DcmnormException {
        writeJson(json, outputPath, new WriteJsonOptions());
    }

    /**
     * Writes a DICOM file from JSON (flat or standard format, auto never guessed - pass the
     * same format used to read it). Mirrors {@code dcmnorm dataset.json out.dcm}.
     */
    public static void writeJson(String json, String outputPath, WriteJsonOptions options) throws DcmnormException {
        nativeWriteJson(json, outputPath, options.toJson());
    }

    /** Edits a DICOM file in place with no changes requested - mostly useful as a round-trip
     * check; see {@link #editTags(String, EditTagsOptions)} for the real use. */
    public static void editTags(String filePath) throws DcmnormException {
        editTags(filePath, new EditTagsOptions());
    }

    /**
     * Sets/removes DICOM attributes, optionally stripping private tags. Mirrors {@code dcmnorm
     * --set KEY=VALUE --remove KEY --remove-private-tags}. Writes back to {@code filePath} in
     * place unless {@link EditTagsOptions#outputPath} is given. A value is read by the VR of its
     * attribute ({@code "512"} for Rows); one that does not fit, or a nested path
     * ({@code "Seq[0].Attribute"}) to an item that does not exist, is an error and nothing is
     * written. {@code "Seq.Attribute"} sets every item; when there is none, nothing reports that.
     */
    public static void editTags(String filePath, EditTagsOptions options) throws DcmnormException {
        nativeEditTags(filePath, options.toJson());
    }

    /** Transcodes a DICOM file to the given transfer syntax UID. Mirrors {@code dcmnorm
     * --transfer-syntax UID in.dcm out.dcm}. Failures are typed: {@link
     * UnsupportedTransferSyntaxException}, {@link DecodeException} / {@link EncodeException}
     * (with the source/target UIDs), {@link InvalidDicomException}. */
    public static void transcode(String filePath, String outputPath, String transferSyntaxUid) throws DcmnormException {
        nativeTranscode(filePath, outputPath, transferSyntaxUid);
    }

    /** {@link #transcode(String, String, String)} for {@code Path}s. */
    public static void transcode(Path input, Path output, String transferSyntaxUid) throws DcmnormException {
        nativeTranscodeSource(input.toString(), null, null, output.toString(), null, transferSyntaxUid);
    }

    /** Transcodes a DICOM object in memory, returning the transcoded file's bytes. */
    public static byte[] transcode(byte[] input, String transferSyntaxUid) throws DcmnormException {
        return nativeTranscodeSource(null, Objects.requireNonNull(input, "input"), null, null, null, transferSyntaxUid);
    }

    /** Transcodes a DICOM stream (read to its end, not closed), returning the transcoded file's
     * bytes. */
    public static byte[] transcode(InputStream input, String transferSyntaxUid) throws DcmnormException {
        return nativeTranscodeSource(null, null, Objects.requireNonNull(input, "input"), null, null, transferSyntaxUid);
    }

    /** Transcodes a DICOM stream into {@code output} (neither is closed). */
    public static void transcode(InputStream input, OutputStream output, String transferSyntaxUid)
        throws DcmnormException {
        nativeTranscodeSource(null, null, Objects.requireNonNull(input, "input"), null,
            Objects.requireNonNull(output, "output"), transferSyntaxUid);
    }

    /**
     * The frames of a file whose stored bytes have something wrong with them, in the order of the frames. Ask this of the
     * source of a transcode: its frames look whole. A JPEG 2000 frame that isn't listed has everything. Of JPEG and
     * JPEG-LS frames only the bit depth is checked, and others aren't. A frame is decoded only if its codestream is
     * deeper than BitsStored.
     */
    public static List<FrameWarning> frameWarnings(Path input) throws DcmnormException {
        return parseFrameWarnings(nativeFrameWarnings(input.toString(), null, null));
    }

    /** {@link #frameWarnings(Path)} of a DICOM object in memory. */
    public static List<FrameWarning> frameWarnings(byte[] input) throws DcmnormException {
        return parseFrameWarnings(nativeFrameWarnings(null, Objects.requireNonNull(input, "input"), null));
    }

    /** {@link #frameWarnings(Path)} of a DICOM stream (read to its end, not closed). */
    public static List<FrameWarning> frameWarnings(InputStream input) throws DcmnormException {
        return parseFrameWarnings(nativeFrameWarnings(null, null, Objects.requireNonNull(input, "input")));
    }

    private static List<FrameWarning> parseFrameWarnings(String json) {
        List<FrameWarning> warnings = new ArrayList<>();
        for (Object entry : Json.asList(Json.parse(json))) {
            Map<String, Object> warning = Json.asMap(entry);
            warnings.add(new FrameWarning(Json.asInt(warning.get("frameIndex")), Json.asString(warning.get("warning"))));
        }
        return Collections.unmodifiableList(warnings);
    }

    /** What this build can read, write, decode and encode, per transfer syntax UID (ascending). */
    public static List<TransferSyntaxSupport> transferSyntaxSupport() {
        String json;
        try {
            json = nativeTransferSyntaxSupport();
        } catch (RuntimeException failure) {
            throw failure;
        } catch (Exception impossible) {
            throw new IllegalStateException(impossible);
        }
        List<TransferSyntaxSupport> support = new ArrayList<>();
        for (Object entry : Json.asList(Json.parse(json))) {
            Map<String, Object> ts = Json.asMap(entry);
            support.add(new TransferSyntaxSupport(Json.asString(ts.get("uid")), Json.asString(ts.get("name")),
                Json.asBoolean(ts.get("encapsulated")), Json.asBoolean(ts.get("canReadDataset")),
                Json.asBoolean(ts.get("canWriteDataset")), Json.asBoolean(ts.get("canDecode")),
                Json.asBoolean(ts.get("canEncode")), Json.asBoolean(ts.get("canTranscodeTo"))));
        }
        return Collections.unmodifiableList(support);
    }

    /** The {@link TransferSyntaxSupport} for one UID, or {@code null} if this build doesn't know it. */
    public static TransferSyntaxSupport transferSyntaxSupport(String uid) {
        for (TransferSyntaxSupport support : transferSyntaxSupport()) {
            if (support.getUid().equals(uid)) {
                return support;
            }
        }
        return null;
    }

    // -----------------------------------------------------------------------------------------
    // Typed datasets: read / toDicomJson / write - see GUIDE.md. Every source is a file (path),
    // the complete object as a byte[], or an InputStream read front to back (never closed).
    // -----------------------------------------------------------------------------------------

    /** Reads the whole data set, bulk values left in the file ({@link ReadOptions#full()}). */
    public static DicomDataset read(Path file) throws DcmnormException {
        return read(file, ReadOptions.full());
    }

    /**
     * Reads a DICOM file into a typed, read-only {@link DicomDataset}. With {@link
     * ReadOptions#untilPixelData()} the file is read up to the PixelData header only - the
     * dcm4che {@code readDatasetUntilPixelData()} path for ingest metadata.
     */
    public static DicomDataset read(Path file, ReadOptions options) throws DcmnormException {
        String path = file.toAbsolutePath().toString();
        return DatasetCodec.decode(
            nativeReadDataset(path, null, null, options.isUntilPixelData(), options.isLoadBulkData()), path);
    }

    public static DicomDataset read(String filePath) throws DcmnormException {
        return read(Path.of(filePath), ReadOptions.full());
    }

    public static DicomDataset read(String filePath, ReadOptions options) throws DcmnormException {
        return read(Path.of(filePath), options);
    }

    public static DicomDataset read(byte[] bytes) throws DcmnormException {
        return read(bytes, ReadOptions.full());
    }

    /** Reads a DICOM object in memory. The dataset keeps a reference to {@code bytes} (not a copy)
     * so {@link #write} can resolve its {@link BulkDataRef}s: don't modify the array afterwards. */
    public static DicomDataset read(byte[] bytes, ReadOptions options) throws DcmnormException {
        Objects.requireNonNull(bytes, "bytes");
        return DatasetCodec.decode(
            nativeReadDataset(null, bytes, null, options.isUntilPixelData(), options.isLoadBulkData()), bytes);
    }

    public static DicomDataset read(InputStream stream) throws DcmnormException {
        return read(stream, ReadOptions.full());
    }

    /**
     * Reads a DICOM stream (e.g. an object-storage download) front to back, without buffering it
     * whole. With {@link ReadOptions#untilPixelData()} nothing past the PixelData header is
     * consumed. The stream isn't closed. Its bytes are gone afterwards, so {@link BulkDataRef}s
     * of the result can only be resolved from elsewhere ({@link WriteOptions#bulkDataSource}, or
     * a ranged read of the object they point into); read with {@link
     * ReadOptions#loadBulkData(boolean) loadBulkData(true)} to keep the values instead.
     */
    public static DicomDataset read(InputStream stream, ReadOptions options) throws DcmnormException {
        Objects.requireNonNull(stream, "stream");
        return DatasetCodec.decode(
            nativeReadDataset(null, null, stream, options.isUntilPixelData(), options.isLoadBulkData()), null);
    }

    /** DICOM JSON (PS3.18 Annex F) of a file - see {@link JsonOptions}. Bulk values are never
     * read in the default {@code BulkDataURI} mode. */
    public static String toDicomJson(Path file, JsonOptions options) throws DcmnormException {
        return nativeSourceToDicomJson(file.toAbsolutePath().toString(), null, null, options.toJson(),
            options.getIncludeTags(), options.getExcludeTags(), options.getBulkDataUriBuilder());
    }

    public static String toDicomJson(String filePath, JsonOptions options) throws DcmnormException {
        return toDicomJson(Path.of(filePath), options);
    }

    public static String toDicomJson(byte[] bytes, JsonOptions options) throws DcmnormException {
        return nativeSourceToDicomJson(null, Objects.requireNonNull(bytes, "bytes"), null, options.toJson(),
            options.getIncludeTags(), options.getExcludeTags(), options.getBulkDataUriBuilder());
    }

    /** DICOM JSON of a stream, read front to back (bulk values read and discarded, not kept). */
    public static String toDicomJson(InputStream stream, JsonOptions options) throws DcmnormException {
        return nativeSourceToDicomJson(null, null, Objects.requireNonNull(stream, "stream"), options.toJson(),
            options.getIncludeTags(), options.getExcludeTags(), options.getBulkDataUriBuilder());
    }

    /** DICOM JSON of a (possibly edited) dataset. Its {@link BulkDataRef}s are written as {@code
     * BulkDataURI}s, or read from its source in {@link JsonOptions.BulkData#INLINE} mode. */
    public static String toDicomJson(DicomDataset dataset, JsonOptions options) throws DcmnormException {
        Object source = dataset.source();
        return nativeDatasetToDicomJson(DatasetCodec.encode(dataset), source instanceof String ? (String) source : null,
            source instanceof byte[] ? (byte[]) source : null, options.toJson(), options.getIncludeTags(),
            options.getExcludeTags(), options.getBulkDataUriBuilder());
    }

    /**
     * Writes {@code dataset} as a DICOM Part 10 file, with File Meta Information created for it
     * (see {@link WriteOptions}). {@link BulkDataRef}s - PixelData included - are read by the
     * native writer straight from the source the dataset was read from (or {@link
     * WriteOptions#bulkDataSource}): pixel data is streamed through native memory, never copied
     * into the JVM heap. With {@link WriteOptions#transferSyntax} the output is transcoded.
     */
    public static void write(DicomDataset dataset, Path output, WriteOptions options) throws DcmnormException {
        writeNative(dataset, output.toAbsolutePath().toString(), null, options);
    }

    public static void write(DicomDataset dataset, String outputPath, WriteOptions options) throws DcmnormException {
        write(dataset, Path.of(outputPath), options);
    }

    /** {@link #write(DicomDataset, Path, WriteOptions)} to a stream (written in 64 KiB chunks;
     * not closed). */
    public static void write(DicomDataset dataset, OutputStream output, WriteOptions options) throws DcmnormException {
        writeNative(dataset, null, Objects.requireNonNull(output, "output"), options);
    }

    /** {@link #write(DicomDataset, Path, WriteOptions)} into a new {@code byte[]}. */
    public static byte[] toBytes(DicomDataset dataset, WriteOptions options) throws DcmnormException {
        return writeNative(dataset, null, null, options);
    }

    private static byte[] writeNative(DicomDataset dataset, String outputPath, OutputStream output, WriteOptions options)
        throws DcmnormException {
        Object source = dataset.source();
        String sourcePath = source instanceof String ? (String) source : null;
        byte[] sourceBytes = source instanceof byte[] ? (byte[]) source : null;
        if (options.getBulkDataPath() != null) {
            sourcePath = options.getBulkDataPath().toAbsolutePath().toString();
            sourceBytes = null;
        } else if (options.getBulkDataBytes() != null) {
            sourcePath = null;
            sourceBytes = options.getBulkDataBytes();
        }
        return nativeWriteDataset(DatasetCodec.encode(dataset), sourcePath, sourceBytes, outputPath, output,
            options.getTransferSyntaxUid());
    }

    // -----------------------------------------------------------------------------------------
    // Rendering into Java imaging: renderImage / renderPixels - see RenderParams and
    // RenderedPixels (buffer ownership).
    // -----------------------------------------------------------------------------------------

    /**
     * Renders frame {@code frameIndex} (0-based; the count is {@link DicomDataset#numberOfFrames()})
     * to a {@link BufferedImage} built directly over the rendered 8-bit pixels - no PNG/JPEG
     * encode and decode: {@code TYPE_BYTE_GRAY} for grayscale, {@code TYPE_3BYTE_BGR} for color.
     * See {@link RenderParams} for the pipeline. A file source reads only that frame's pixel data
     * where it can (native, uncompressed pixel data).
     */
    public static BufferedImage renderImage(Path file, int frameIndex, RenderParams params) throws DcmnormException {
        return nativeRenderPixels(file.toAbsolutePath().toString(), null, null, frameIndex, params.toJson(), true)
            .toBufferedImage();
    }

    public static BufferedImage renderImage(String filePath, int frameIndex, RenderParams params) throws DcmnormException {
        return renderImage(Path.of(filePath), frameIndex, params);
    }

    public static BufferedImage renderImage(byte[] bytes, int frameIndex, RenderParams params) throws DcmnormException {
        return nativeRenderPixels(null, Objects.requireNonNull(bytes, "bytes"), null, frameIndex, params.toJson(), true)
            .toBufferedImage();
    }

    /** Renders from a stream (read to its end: the pixel data is needed). */
    public static BufferedImage renderImage(InputStream stream, int frameIndex, RenderParams params)
        throws DcmnormException {
        return nativeRenderPixels(null, null, Objects.requireNonNull(stream, "stream"), frameIndex, params.toJson(), true)
            .toBufferedImage();
    }

    /** As {@link #renderImage(Path, int, RenderParams)}, as raw R,G,B (or gray) pixels with their
     * overlay information. */
    public static RenderedPixels renderPixels(Path file, int frameIndex, RenderParams params) throws DcmnormException {
        return nativeRenderPixels(file.toAbsolutePath().toString(), null, null, frameIndex, params.toJson(), false);
    }

    public static RenderedPixels renderPixels(String filePath, int frameIndex, RenderParams params)
        throws DcmnormException {
        return renderPixels(Path.of(filePath), frameIndex, params);
    }

    public static RenderedPixels renderPixels(byte[] bytes, int frameIndex, RenderParams params) throws DcmnormException {
        return nativeRenderPixels(null, Objects.requireNonNull(bytes, "bytes"), null, frameIndex, params.toJson(), false);
    }

    public static RenderedPixels renderPixels(InputStream stream, int frameIndex, RenderParams params)
        throws DcmnormException {
        return nativeRenderPixels(null, null, Objects.requireNonNull(stream, "stream"), frameIndex, params.toJson(), false);
    }

    /** Reports whether a file looks like valid DICOM. Mirrors {@code dcmnorm --check-dicom}.
     * Never raises - an unreadable/malformed/non-DICOM file is simply {@code false}. */
    public static boolean checkDicom(String filePath) {
        return nativeCheckDicom(filePath);
    }

    /**
     * What to know before relying on the frames of a video file: that NumberOfFrames is not the
     * number of frames the video stream holds (the number that counts when the video is converted
     * or rendered), that per-frame attributes describe another number, that only one view of a
     * stereo video is read or each frame holds both, or that the video is incomplete.
     *
     * <p>The frames are counted without decoding them.
     *
     * @return the text, or {@code null} if there is nothing to say, the file is no video, or its
     *     video stream can't be read
     * @throws DcmnormException if the file can't be read
     */
    public static String videoFrameCountNote(String filePath) throws DcmnormException {
        return nativeVideoFrameCountNote(filePath);
    }

    /**
     * What converting a file to {@code transferSyntaxUid} changes for good: H.264 ({@code .102},
     * {@code .104}) makes colour of grey video, with the file's window fixed in or, if it shows next
     * to nothing, ignored, and an odd Rows or Columns grows by one. Also says if the SOP Class
     * allows grey only, so that strict readers may refuse the result.
     *
     * <p>Only grey video with a window has to be decoded for this.
     *
     * @return the text, or {@code null} if there is nothing of the kind to say; whether the
     *     conversion works is told by doing it
     * @throws DcmnormException if the file can't be read
     */
    public static String videoConversionNote(String filePath, String transferSyntaxUid)
        throws DcmnormException {
        return nativeVideoConversionNote(filePath, transferSyntaxUid);
    }

    // -----------------------------------------------------------------------------------------
    // DICOMDIR: writeDicomdir
    // -----------------------------------------------------------------------------------------

    /** Writes a DICOMDIR with default options - see {@link #writeDicomdir(List, String,
     * WriteDicomdirOptions)}. */
    public static WriteDicomdirResult writeDicomdir(List<DicomdirEntry> entries, String outputPath)
        throws DcmnormException {
        return writeDicomdir(entries, outputPath, new WriteDicomdirOptions());
    }

    /**
     * Writes a DICOMDIR (Media Storage Directory, Explicit VR Little Endian) for a File-set to
     * {@code outputPath}: PATIENT &gt; STUDY &gt; SERIES &gt; one record per entry, its type from
     * the SOP Class (IMAGE, SR DOCUMENT, KEY OBJECT DOC, PRESENTATION, ENCAP DOC, ...; PS3.3 F.5).
     * Type 1 keys the instances lack are synthesized and reported in {@link
     * WriteDicomdirResult#getSynthesized()}. Raises {@link DcmnormException} for bad File IDs /
     * File-set IDs, a Patient ID shared by two patients, a study under two patients, a series in
     * two studies, duplicate files or SOP Instance UIDs. Mirrors {@code dcmnorm dicomdir ROOT},
     * which scans a directory instead of taking entries.
     */
    public static WriteDicomdirResult writeDicomdir(List<DicomdirEntry> entries, String outputPath,
        WriteDicomdirOptions options) throws DcmnormException {
        StringBuilder entriesJson = new StringBuilder("[");
        for (int i = 0; i < entries.size(); i++) {
            if (i > 0) {
                entriesJson.append(',');
            }
            entriesJson.append(entries.get(i).toJson());
        }
        entriesJson.append(']');
        String json = nativeWriteDicomdir(entriesJson.toString(), outputPath, options.toJson());

        Map<String, Object> map = Json.asMap(Json.parse(json));
        List<DicomdirRecordCount> recordTypes = new ArrayList<>();
        for (Object item : Json.asList(map.get("recordTypes"))) {
            Map<String, Object> count = Json.asMap(item);
            recordTypes.add(new DicomdirRecordCount(Json.asString(count.get("recordType")), Json.asInt(count.get("count"))));
        }
        List<DicomdirSynthesized> synthesized = new ArrayList<>();
        for (Object item : Json.asList(map.get("synthesized"))) {
            Map<String, Object> s = Json.asMap(item);
            Object source = s.get("source");
            synthesized.add(new DicomdirSynthesized(Json.asString(s.get("recordType")), Json.asString(s.get("entity")),
                Json.asString(s.get("attribute")), Json.asString(s.get("value")),
                source == null ? null : Json.asString(source)));
        }
        return new WriteDicomdirResult(Json.asInt(map.get("records")), recordTypes, synthesized,
            Json.asStringList(map.get("warnings")));
    }

    // -----------------------------------------------------------------------------------------
    // DIMSE: echoScu / storeScu / findScu / moveScu - every call blocks the calling thread until
    // it completes. Unlike the Python bindings' handle-based start_*_scu variants, there is no
    // early abort()/release() here - see this module's README for the scope decision.
    // -----------------------------------------------------------------------------------------

    public static int echoScu(String destination) throws DcmnormException {
        return echoScu(destination, new EchoScuOptions());
    }

    /** Performs a C-ECHO (DICOM Verification) against {@code destination} ("host:port").
     * Returns the response Status code (0 = success); raises {@link DcmnormException} only if
     * the association itself could not be established. */
    public static int echoScu(String destination, EchoScuOptions options) throws DcmnormException {
        return nativeEchoScu(destination, options.toJson(), options.getOnLog());
    }

    public static List<StoreScuResult> storeScu(String destination, List<String> files) throws DcmnormException {
        return storeScu(destination, files, new StoreScuOptions());
    }

    /**
     * Sends each of {@code files} via C-STORE to {@code destination} ("host:port"). Returns one
     * {@link StoreScuResult} per file that could be read and sent - a non-zero status is just
     * data in the result (the peer rejected that instance), not a raised error; this raises if
     * the association itself fails, or none of {@code files} could be read as DICOM at all. A
     * file whose beginning does not read as DICOM is left out and gets no result, so fewer
     * results than files means there were some. A file that turns out to be unreadable only later
     * (cut off, say) raises an error, and the files after it are not sent; only a video then gets
     * a result with an {@code error}, and the others still go out.
     */
    public static List<StoreScuResult> storeScu(String destination, List<String> files, StoreScuOptions options)
        throws DcmnormException {
        String json = nativeStoreScu(destination, Json.encodeStringArray(files), options.toJson(), options.getOnLog());
        List<Object> entries = Json.asList(Json.parse(json));
        List<StoreScuResult> results = new ArrayList<>(entries.size());
        for (Object entry : entries) {
            Map<String, Object> map = Json.asMap(entry);
            results.add(new StoreScuResult(
                Json.asString(map.get("sopInstanceUid")),
                Json.asInt(map.get("status")),
                Json.asString(map.get("error"))));
        }
        return results;
    }

    public static List<String> findScu(String destination, Map<String, String> query) throws DcmnormException {
        return findScu(destination, query, new FindScuOptions());
    }

    /**
     * Performs a C-FIND against {@code destination} ("host:port"). By default this is a Study Root
     * Query/Retrieve query built from {@code query}: an empty string value is a universal-match
     * "return key" (mirrors findscu's bare {@code -k TAG}), a non-empty one constrains the match
     * (mirrors {@code -k TAG=value}); {@code QueryRetrieveLevel} defaults to {@code "STUDY"} if not
     * given. With {@link FindScuOptions#identifierJson} or an {@link
     * FindScuOptions#informationModel} other than {@code "study"} (such as {@code "worklist"}) it
     * sends that whole Identifier instead and {@code query} is ignored.
     *
     * @return one DICOM JSON string per match (parse each with your own JSON library): for a
     *     Study Root query flat/hex-keyed, the same shape as {@code readJson(path, new
     *     ReadJsonOptions().format("flat").keyStyle("hex"))}; for an Identifier query standard
     *     DICOM JSON, sequences included
     */
    public static List<String> findScu(String destination, Map<String, String> query, FindScuOptions options)
        throws DcmnormException {
        Json.ObjectBuilder queryJson = Json.object();
        for (Map.Entry<String, String> entry : query.entrySet()) {
            queryJson.put(entry.getKey(), entry.getValue());
        }
        String json = nativeFindScu(destination, queryJson.build(), options.toJson(), options.getOnLog());
        return Json.asStringList(Json.parse(json));
    }

    /** {@link #findMatches(String, List, boolean, boolean)} with person names matched
     * case-insensitively and other text literally. */
    public static List<String> findMatches(String identifierJson, List<String> candidates) throws DcmnormException {
        return findMatches(identifierJson, candidates, true, false);
    }

    /**
     * C-FIND matching for an SCP that keeps its own records (PS3.4 C.2.2.2): returns each of
     * {@code candidates} that matches {@code identifierJson}, pruned to the keys the Identifier
     * asked for, as standard DICOM JSON (hex keys). Handles single values, UID lists, {@code *}/
     * {@code ?} wildcards, date/time ranges (a StudyDate and a StudyTime range separately, see {@link
     * FindMatchesOptions#combinedDateTime}), and
     * sequence matching. The Identifier and each candidate are standard DICOM JSON. Throws on JSON
     * that isn't DICOM JSON, or on an invalid key (the message names it, e.g. {@code
     * ScheduledProcedureStepSequence>ScheduledProcedureStepStartDate}) - answer that {@code 0xA900}.
     *
     * @param caseInsensitivePersonNames compare PN values case-insensitively
     * @param caseInsensitiveText compare other text (LO, SH, CS, ...) case-insensitively too
     */
    public static List<String> findMatches(String identifierJson, List<String> candidates,
        boolean caseInsensitivePersonNames, boolean caseInsensitiveText) throws DcmnormException {
        return findMatches(identifierJson, candidates, new FindMatchesOptions()
            .caseInsensitivePersonNames(caseInsensitivePersonNames).caseInsensitiveText(caseInsensitiveText));
    }

    /** {@link #findMatches(String, List, boolean, boolean)} with every option there is. */
    public static List<String> findMatches(String identifierJson, List<String> candidates,
        FindMatchesOptions options) throws DcmnormException {
        String json = nativeFindMatches(identifierJson, Json.encodeStringArray(candidates), options.toJson());
        return Json.asStringList(Json.parse(json));
    }

    public static MoveScuResult moveScu(String destination, String moveDestinationAe, String studyInstanceUid)
        throws DcmnormException {
        return moveScu(destination, moveDestinationAe, studyInstanceUid, new MoveScuOptions());
    }

    /**
     * Performs a C-MOVE (Study Root Query/Retrieve), asking {@code destination} ("host:port")
     * to push {@code studyInstanceUid} to {@code moveDestinationAe} (an AE title {@code
     * destination} already knows how to reach, not a socket address). Blocks until the retrieve
     * reaches a terminal status.
     */
    public static MoveScuResult moveScu(String destination, String moveDestinationAe, String studyInstanceUid,
        MoveScuOptions options) throws DcmnormException {
        String json = nativeMoveScu(destination, moveDestinationAe, studyInstanceUid, options.toJson(), options.getOnLog());
        Map<String, Object> map = Json.asMap(Json.parse(json));
        Object cancelledVia = map.get("cancelledVia");
        return new MoveScuResult(Json.asInt(map.get("status")), Json.asInt(map.get("completed")),
            Json.asInt(map.get("failed")), Json.asInt(map.get("warning")), Json.asInt(map.get("remaining")),
            Json.asBoolean(map.get("cancelled")), cancelledVia == null ? null : Json.asString(cancelledVia));
    }

    // -----------------------------------------------------------------------------------------
    // Rendering: renderFrame / renderMovie
    // -----------------------------------------------------------------------------------------

    public static RenderedFrame renderFrame(String filePath) throws DcmnormException {
        return renderFrame(filePath, new RenderFrameOptions());
    }

    /**
     * Renders a single frame of a DICOM file to JPEG or PNG. Mirrors {@code dcmnorm
     * --output-width ... --render-frame ... file.dcm out.jpg}.
     */
    public static RenderedFrame renderFrame(String filePath, RenderFrameOptions options) throws DcmnormException {
        return nativeRenderFrame(filePath, options.toJson());
    }

    public static RenderedMovie renderMovie(String filePath) throws DcmnormException {
        return renderMovie(filePath, new RenderMovieOptions());
    }

    /**
     * Renders every frame of a multi-frame DICOM file to an H.264 MP4. Mirrors {@code
     * dcmnorm --render-fps ... file.dcm out.mp4}. The overlay options of {@link #renderFrame} are
     * not supported here.
     */
    public static RenderedMovie renderMovie(String filePath, RenderMovieOptions options) throws DcmnormException {
        return nativeRenderMovie(filePath, options.toJson());
    }

    // -----------------------------------------------------------------------------------------
    // Whole slide images: describeWsi / renderWsi
    // -----------------------------------------------------------------------------------------

    /**
     * Describes the pyramid formed by VL Whole Slide Microscopy files (one per level, same
     * series), reading only each file's header: the levels, base (largest) first. LABEL and
     * OVERVIEW images among several inputs are skipped.
     */
    public static List<WsiLevel> describeWsi(List<String> filePaths) throws DcmnormException {
        List<Object> raw = Json.asList(Json.parse(nativeDescribeWsi(Json.encodeStringArray(filePaths))));
        List<WsiLevel> levels = new ArrayList<>(raw.size());
        for (Object level : raw) {
            levels.add(new WsiLevel(Json.asMap(level)));
        }
        return Collections.unmodifiableList(levels);
    }

    /**
     * The tile layout of a whole slide image from its files (any of its instances, in any order:
     * pyramid levels, LABEL, OVERVIEW), reading only each file's header: each level, base first,
     * with its tile grid (TILED_FULL) or every frame's position (TILED_SPARSE), the LABEL and
     * OVERVIEW extras, the level candidates left out and why, and the optical paths. The same JSON
     * as the wasm and Node {@code describeWsiLayout} and {@code dcmnorm --wsi-layout}, parsed.
     */
    public static WsiLayout describeWsiLayout(List<String> filePaths) throws DcmnormException {
        return new WsiLayout(Json.asMap(Json.parse(nativeDescribeWsiLayout(Json.encodeStringArray(filePaths)))));
    }

    public static RenderedWsi renderWsi(List<String> filePaths) throws DcmnormException {
        return renderWsi(filePaths, new RenderWsiOptions());
    }

    /**
     * Stitches a region (default: the whole slide) of a VL Whole Slide Microscopy image into one
     * JPEG/PNG. {@code filePaths} are the slide's pyramid levels (one file is fine): the coarsest
     * level that still covers the requested output size renders, and only that file is read in
     * full; only the tiles intersecting the region are decoded. TILED_FULL and TILED_SPARSE
     * (missing tiles filled with {@link RenderWsiOptions#backgroundColor}) are supported. Mirrors
     * {@code dcmnorm --wsi level*.dcm --region X,Y,W,H --scale-max-size N out.png}.
     */
    public static RenderedWsi renderWsi(List<String> filePaths, RenderWsiOptions options) throws DcmnormException {
        return nativeRenderWsi(Json.encodeStringArray(filePaths), options.toJson());
    }

    /**
     * Writes the DICOM files of one slide (its levels, label, overview, thumbnail) to {@code
     * outputDir}, under the same names, with the changes of {@code options}. A region is painted on
     * every magnification level that shows it, and only the tiles it touches are encoded again, or
     * all tiles of a file that is deflated or big endian or whose header they wouldn't fit otherwise
     * ({@link EditedWsiFile#isAllTilesEncoded}); with regions, give all the levels. The inputs are never changed, and on an error nothing is
     * written. Mirrors {@code dcmnorm wsi edit FILES... -o DIR}. The result is in the order of
     * {@code filePaths}.
     */
    public static List<EditedWsiFile> editWsi(List<String> filePaths, String outputDir, EditWsiOptions options)
        throws DcmnormException {
        String json = nativeEditWsi(Json.encodeStringArray(filePaths), outputDir, options.toJson());
        List<Object> raw = Json.asList(Json.asMap(Json.parse(json)).get("files"));
        List<EditedWsiFile> files = new ArrayList<>(raw.size());
        for (Object file : raw) {
            files.add(new EditedWsiFile(Json.asMap(file)));
        }
        return Collections.unmodifiableList(files);
    }

    // -----------------------------------------------------------------------------------------
    // MPR (Multiplanar Reformation): buildVolume
    // -----------------------------------------------------------------------------------------

    /**
     * Builds a 3D volume from a parallel stack of DICOM slice files (e.g. every image instance
     * in one CT/MR/PT series) sharing consistent {@code ImageOrientationPatient}. Slices are
     * spatially re-sorted internally by {@code ImagePositionPatient}, regardless of {@code
     * filePaths}' own order. Returns a {@link DicomVolumeHandle} for repeated {@code reformat()}
     * calls - <strong>must be closed</strong> (ideally via try-with-resources) once you are done
     * with it, see that class's own doc. Raises (rather than silently mis-rendering) for fewer
     * than 2 slices, mismatched Rows/Columns, or a non-parallel stack (Enhanced multi-frame files
     * and gantry-tilted, desheared stacks are handled).
     */
    public static DicomVolumeHandle buildVolume(List<String> filePaths) throws DcmnormException {
        long handle = nativeBuildVolume(Json.encodeStringArray(filePaths));
        return new DicomVolumeHandle(handle);
    }

    // -----------------------------------------------------------------------------------------
    // Texture export: exportFrameTexture / exportFrameStackTexture - see TextureExportResult's
    // own doc, and DicomVolumeHandle.exportTexture for the volume-native variant.
    // -----------------------------------------------------------------------------------------

    public static TextureExportResult exportFrameTexture(String filePath) throws DcmnormException {
        return exportFrameTexture(filePath, new TextureExportOptions());
    }

    /**
     * Packs a single frame's raw (unwindowed) physical values as a depth-1 "1-slice volume"
     * texture - lets a large diagnostic 2D image (e.g. DX/CR/mammography) reuse the exact same
     * client GPU texture/shader pipeline as an MPR volume. Mirrors {@code dcmnorm --render-frame
     * ... --output-type texture file.dcm out.gputex}.
     */
    public static TextureExportResult exportFrameTexture(String filePath, TextureExportOptions options)
        throws DcmnormException {
        return nativeExportFrameTexture(filePath, options.toJson());
    }

    public static TextureExportResult exportFrameStackTexture(List<FrameStackSource> sources) throws DcmnormException {
        return exportFrameStackTexture(sources, new TextureExportOptions());
    }

    /**
     * Packs several independent frames (from one or more files) as one texture-array upload -
     * one entry per source FILE, not per frame: a cine/multiframe instance supplies one source
     * with several frame indices (its file is parsed once), while a multi-image series supplies
     * one source per instance file. The result's layer order is the flattened source order
     * followed by each source's own frame-index order.
     */
    public static TextureExportResult exportFrameStackTexture(List<FrameStackSource> sources, TextureExportOptions options)
        throws DcmnormException {
        StringBuilder sourcesJson = new StringBuilder("[");
        for (int i = 0; i < sources.size(); i++) {
            if (i > 0) {
                sourcesJson.append(',');
            }
            sourcesJson.append(sources.get(i).toJson());
        }
        sourcesJson.append(']');
        return nativeExportFrameStackTexture(sourcesJson.toString(), options.toJson());
    }

    // -----------------------------------------------------------------------------------------
    // Frames: indexFrames / decodeFrame / FrameDecoder / frameDecoderSupport / singleFrameObject -
    // the index and decoder of the Node, Python and WebAssembly bindings (FrameException codes)
    // -----------------------------------------------------------------------------------------

    /** {@link #indexFrames(Path, IndexFramesOptions)} with the default options. */
    public static FrameIndex indexFrames(Path file) throws FrameException {
        return indexFrames(file, new IndexFramesOptions());
    }

    /**
     * Where every frame of a Part 10 file is, reading only its header and, for encapsulated Pixel
     * Data, the Extended / Basic Offset Table when it validates, else bounded windows of the
     * fragment item headers: the pixel data is never read.
     *
     * @throws FrameException {@code DV_FRAMES_IMPOSSIBLE}, {@code DV_FRAMES_IO}, {@code
     *     DV_FRAMES_INVALID} or {@code DV_FRAME_ARGUMENT}
     */
    public static FrameIndex indexFrames(Path file, IndexFramesOptions options) throws FrameException {
        return nativeIndexFrames(file.toString(), null, options.toJson());
    }

    /** {@link #indexFrames(Path)} for a path string. */
    public static FrameIndex indexFrames(String filePath) throws FrameException {
        return indexFrames(Path.of(filePath));
    }

    /** {@link #indexFrames(Path)} over a Part 10 object in memory. */
    public static FrameIndex indexFrames(byte[] data) throws FrameException {
        return indexFrames(data, new IndexFramesOptions());
    }

    /** {@link #indexFrames(Path, IndexFramesOptions)} over a Part 10 object in memory. */
    public static FrameIndex indexFrames(byte[] data, IndexFramesOptions options) throws FrameException {
        return nativeIndexFrames(null, Objects.requireNonNull(data, "data"), options.toJson());
    }

    /** {@link #decodeFrame(Path, int, FrameIndex)}, indexing the file first. */
    public static DecodedFrame decodeFrame(Path file, int frame) throws FrameException {
        return decodeFrame(file, frame, null);
    }

    /**
     * Frame {@code frame} (0-based) of a file decoded to stored samples or RGBA8 (see {@link
     * DecodedFrame}), reading only that frame's span. Pass {@code index} ({@link
     * #indexFrames(Path)} of the same file) to decode many frames without re-indexing; with
     * {@code null}, the file is indexed first and a {@code bad_span} from offset-table spans
     * re-indexes by scanning once.
     *
     * @throws FrameException {@code unsupported:<reason>} for a layout the decoder leaves to
     *     {@link #renderFrame}, {@code DV_FRAME_ARGUMENT} for a frame out of range, and the
     *     codes of {@link #indexFrames(Path)} and {@link FrameDecoder#decode}
     */
    public static DecodedFrame decodeFrame(Path file, int frame, FrameIndex index) throws FrameException {
        Objects.requireNonNull(file, "file");
        return decodeFrame(file, null, frame, index);
    }

    /** {@link #decodeFrame(Path, int)} for a path string. */
    public static DecodedFrame decodeFrame(String filePath, int frame) throws FrameException {
        return decodeFrame(Path.of(filePath), frame, null);
    }

    /** {@link #decodeFrame(Path, int, FrameIndex)} for a path string. */
    public static DecodedFrame decodeFrame(String filePath, int frame, FrameIndex index) throws FrameException {
        return decodeFrame(Path.of(filePath), frame, index);
    }

    /** {@link #decodeFrame(Path, int, FrameIndex)} over a Part 10 object in memory. */
    public static DecodedFrame decodeFrame(byte[] data, int frame, FrameIndex index) throws FrameException {
        return decodeFrame(null, Objects.requireNonNull(data, "data"), frame, index);
    }

    private static DecodedFrame decodeFrame(Path file, byte[] data, int frame, FrameIndex given)
        throws FrameException {
        String path = file == null ? null : file.toString();
        FrameIndex index = given != null ? given : nativeIndexFrames(path, data, "");
        try {
            return decodeFrameWith(file, data, frame, index);
        } catch (FrameException error) {
            boolean fromTable = "eot".equals(index.getMethod()) || "bot".equals(index.getMethod());
            if (given != null || !fromTable || !"bad_span".equals(error.getCode())) {
                throw error;
            }
            FrameIndex scanned = nativeIndexFrames(path, data, new IndexFramesOptions().useOffsetTables(false).toJson());
            return decodeFrameWith(file, data, frame, scanned);
        }
    }

    private static DecodedFrame decodeFrameWith(Path file, byte[] data, int frame, FrameIndex index)
        throws FrameException {
        if (index.getPixel() == null || index.getSpans() == null) {
            String reason = index.getUnsupported() == null ? "no_pixel_data" : index.getUnsupported();
            throw new FrameException("unsupported: " + reason, "unsupported:" + reason);
        }
        if (frame < 0 || frame >= index.getFrameCount()) {
            throw new FrameException("frame " + frame + " is out of range (the source has " + index.getFrameCount()
                + ")", "DV_FRAME_ARGUMENT");
        }
        long offset = index.getSpanOffset(frame);
        long length = index.getSpanLength(frame);
        try (FrameDecoder decoder = new FrameDecoder(index.getPixel())) {
            byte[] span = readSpan(file, data, offset, length);
            byte[] samples = decoder.decode(span);
            return new DecodedFrame(decoder.getWidth(), decoder.getHeight(), decoder.getSampleFormat(), samples,
                decoder.getWarning());
        }
    }

    /**
     * {@code length} bytes at {@code offset} of {@code data}, else of {@code file}. A span past
     * the end is {@code bad_span} (re-indexing may help); one longer than a {@code byte[]} holds
     * is {@code codec}, "frame span too large" (terminal). Package-private for FramesTest.
     */
    static byte[] readSpan(Path file, byte[] data, long offset, long length) throws FrameException {
        String past = "bad frame span: " + offset + "+" + length + " is past the end of the source";
        if (length > Integer.MAX_VALUE - 8) {
            throw new FrameException("frame span too large: " + length
                + " bytes; a Java byte[] holds at most 2 GiB", "codec");
        }
        if (offset < 0 || length < 0) {
            throw new FrameException(past, "bad_span");
        }
        if (data != null) {
            if (offset < 0 || length < 0 || offset + length > data.length) {
                throw new FrameException(past, "bad_span");
            }
            return java.util.Arrays.copyOfRange(data, (int) offset, (int) (offset + length));
        }
        try (java.nio.channels.FileChannel channel = java.nio.channels.FileChannel.open(file)) {
            if (offset + length > channel.size()) {
                throw new FrameException(past, "bad_span");
            }
            java.nio.ByteBuffer buffer = java.nio.ByteBuffer.allocate((int) length);
            while (buffer.hasRemaining()) {
                if (channel.read(buffer, offset + buffer.position()) < 0) {
                    throw new FrameException(past, "bad_span");
                }
            }
            return buffer.array();
        } catch (java.io.IOException error) {
            throw new FrameException(file + ": " + error.getMessage(), "DV_FRAMES_IO");
        }
    }

    /**
     * {@code null} when {@link FrameDecoder} handles frames with these facts, else why not
     * ({@code "bits_allocated"}, {@code "samples_per_pixel"}, {@code "photometric"}, {@code
     * "transfer_syntax"}). A J2K / HTJ2K codestream that disagrees with the facts is only found by
     * decoding ({@code unsupported:codestream_mismatch}).
     */
    public static String frameDecoderSupport(PixelFacts pixel) throws FrameException {
        return nativeFrameDecoderSupport(Objects.requireNonNull(pixel, "pixel").toJson());
    }

    /**
     * One frame as its own 1-frame Part 10 object: {@code header} ({@link FrameIndex#getHeader()})
     * with only the per-frame group item {@code frameIndex}, NumberOfFrames 1 and {@code span}
     * as its Pixel Data, for {@link #renderFrame} and the other whole-object calls.
     *
     * @throws FrameException {@code bad_span} for a header that doesn't parse or has no
     *     per-frame item for that frame
     */
    public static byte[] singleFrameObject(byte[] header, int frameIndex, byte[] span, PixelFacts pixel)
        throws FrameException {
        return nativeSingleFrameObject(Objects.requireNonNull(header, "header"), frameIndex,
            Objects.requireNonNull(span, "span"), Objects.requireNonNull(pixel, "pixel").toJson());
    }

    // -----------------------------------------------------------------------------------------
    // Segmentations and parametric maps: readSegmentation / readSegmentationFrames / writeSegmentation,
    // readParametricMap / readParametricMapFrames / writeParametricMap
    // -----------------------------------------------------------------------------------------

    /**
     * Describes a DICOM segmentation (SEG 1.2.840.10008.5.1.4.1.1.66.4 or label map .66.7) from
     * its header, as JSON: its segments (number, label, codes, colour), the images it was made
     * from, and the segment and place of every frame. The same JSON as {@code dcmnorm --seg-info}
     * (docs/cli.md, "Describe a segmentation"). Throws for any other object.
     */
    public static String readSegmentation(String filePath) throws DcmnormException {
        return nativeReadSegmentation(Objects.requireNonNull(filePath, "filePath"));
    }

    /** {@link #readSegmentation(String)} for a {@link Path}. */
    public static String readSegmentation(Path file) throws DcmnormException {
        return readSegmentation(Objects.requireNonNull(file, "file").toString());
    }

    /**
     * The pixels of the segmentation's {@code frames} (from 0), one frame after the other as asked
     * for, each row by row: 0 or 1 in a binary segmentation, 0 to {@code maxFractionalValue} in a
     * fractional one, segment numbers in a label map ({@code bytesPerPixel} each, little-endian).
     * Only their bytes are read.
     */
    public static byte[] readSegmentationFrames(String filePath, int... frames) throws DcmnormException {
        return nativeReadSegmentationFrames(Objects.requireNonNull(filePath, "filePath"),
            Objects.requireNonNull(frames, "frames"));
    }

    /** {@link #readSegmentationFrames(String, int...)} for a {@link Path}. */
    public static byte[] readSegmentationFrames(Path file, int... frames) throws DcmnormException {
        return readSegmentationFrames(Objects.requireNonNull(file, "file").toString(), frames);
    }

    /** {@link #writeSegmentation(String, List, byte[], String)} returning the bytes ({@link
     * WrittenObject#getData()}). */
    public static WrittenObject writeSegmentation(String specJson, List<String> sourcePaths, byte[] data)
        throws DcmnormException {
        return writeSegmentation(specJson, sourcePaths, data, null);
    }

    /**
     * Writes a DICOM segmentation (SEG or label map) to {@code outputPath}, or returns its bytes when
     * {@code outputPath} is {@code null}. {@code specJson} says what it is in the words of {@link
     * #readSegmentation(String)} (docs/cli.md, "Write a segmentation"); the patient, the study and the
     * geometry come from the images {@code sourcePaths}, of which only the headers are read. {@code
     * data} is the pixels as {@link #readSegmentationFrames(String, int...)} gives them, one frame
     * after the other. UIDs that the description doesn't have are made up.
     */
    public static WrittenObject writeSegmentation(String specJson, List<String> sourcePaths, byte[] data,
        String outputPath) throws DcmnormException {
        return nativeWriteSegmentation(Objects.requireNonNull(specJson, "specJson"),
            sourcePaths.toArray(new String[0]), Objects.requireNonNull(data, "data"), outputPath);
    }

    /**
     * Describes a DICOM parametric map (1.2.840.10008.5.1.4.1.1.30) from its header, as JSON: its maps
     * (name, quantity, unit), the images it was made from, and the place of every frame. The same JSON
     * as {@code dcmnorm --pm-info} (docs/cli.md, "Describe a parametric map"). Throws for any other
     * object.
     */
    public static String readParametricMap(String filePath) throws DcmnormException {
        return nativeReadParametricMap(Objects.requireNonNull(filePath, "filePath"));
    }

    /** {@link #readParametricMap(String)} for a {@link Path}. */
    public static String readParametricMap(Path file) throws DcmnormException {
        return readParametricMap(Objects.requireNonNull(file, "file").toString());
    }

    /**
     * The values of {@code frames} (from 0) in map {@code map} (its number in {@code maps}, from 0), one
     * frame after the other as asked for, each row by row, in the map's unit. NaN where there is no
     * value. Only the frames' bytes are read.
     */
    public static float[] readParametricMapFrames(String filePath, int map, int... frames)
        throws DcmnormException {
        return nativeReadParametricMapFrames(Objects.requireNonNull(filePath, "filePath"), map,
            Objects.requireNonNull(frames, "frames"));
    }

    /** {@link #readParametricMapFrames(String, int, int...)} for a {@link Path}. */
    public static float[] readParametricMapFrames(Path file, int map, int... frames) throws DcmnormException {
        return readParametricMapFrames(Objects.requireNonNull(file, "file").toString(), map, frames);
    }

    /**
     * Writes a DICOM parametric map to {@code outputPath}, or returns its bytes when {@code outputPath}
     * is {@code null}. {@code specJson} says what it is in the words of {@link
     * #readParametricMap(String)} (docs/cli.md, "Write a parametric map"); the patient, the study and
     * the geometry come from the images {@code sourcePaths}, of which only the headers are read. {@code
     * values} is the real values, in the units that the description says, one frame after the other and
     * each row by row; NaN is no value. UIDs that the description doesn't have are made up.
     */
    public static WrittenObject writeParametricMap(String specJson, List<String> sourcePaths, double[] values,
        String outputPath) throws DcmnormException {
        return nativeWriteParametricMap(Objects.requireNonNull(specJson, "specJson"),
            sourcePaths.toArray(new String[0]), Objects.requireNonNull(values, "values"), outputPath);
    }

    /** {@link #writeParametricMap(String, List, double[], String)} of what {@link
     * #readParametricMapFrames(String, int, int...)} gives. */
    public static WrittenObject writeParametricMap(String specJson, List<String> sourcePaths, float[] values,
        String outputPath) throws DcmnormException {
        double[] wide = new double[values.length];
        for (int i = 0; i < wide.length; i++) {
            wide[i] = values[i];
        }
        return writeParametricMap(specJson, sourcePaths, wide, outputPath);
    }

    /**
     * Describes a Mammography CAD report (1.2.840.10008.5.1.4.1.1.88.50) as JSON: what an algorithm marked,
     * where, and what it looked for. The same JSON as {@code dcmnorm --cad-info} (docs/cli.md, "CAD
     * reports"). Throws for any other object.
     */
    public static String readCadReport(String filePath) throws DcmnormException {
        return nativeReadCadReport(Objects.requireNonNull(filePath, "filePath"));
    }

    /** {@link #readCadReport(String)} for a {@link Path}. */
    public static String readCadReport(Path file) throws DcmnormException {
        return readCadReport(Objects.requireNonNull(file, "file").toString());
    }

    /**
     * Writes a Mammography CAD report to {@code outputPath}, or returns its bytes when {@code outputPath} is
     * {@code null}. {@code specJson} says what it is in the words of {@link #readCadReport(String)}
     * (docs/cli.md, "CAD reports"); the patient, the study and what the report says of each image come from
     * the mammograms {@code sourcePaths}, of which only the headers are read. UIDs that the description
     * doesn't have are made up.
     */
    public static WrittenObject writeCadReport(String specJson, List<String> sourcePaths, String outputPath)
        throws DcmnormException {
        return nativeWriteCadReport(Objects.requireNonNull(specJson, "specJson"),
            sourcePaths.toArray(new String[0]), outputPath);
    }

    /**
     * Reads an RT Structure Set (1.2.840.10008.5.1.4.1.1.481.3): {@link PointObject#getJson()} is what
     * {@code dcmnorm --seg-info} prints of it (docs/cli.md, "Structure sets"), {@link
     * PointObject#getPoints()} the x, y and z of all points of all contours in patient coordinates
     * (millimetres). Throws for any other object.
     */
    public static PointObject readStructureSet(String filePath) throws DcmnormException {
        return nativeReadStructureSet(Objects.requireNonNull(filePath, "filePath"));
    }

    /** {@link #readStructureSet(String)} for a {@link Path}. */
    public static PointObject readStructureSet(Path file) throws DcmnormException {
        return readStructureSet(Objects.requireNonNull(file, "file").toString());
    }

    /**
     * Writes an RT Structure Set to {@code outputPath}, or returns its bytes when {@code outputPath} is
     * {@code null}. {@code specJson} says what it is in the words of {@link #readStructureSet(String)}
     * (docs/cli.md, "Structure sets"), {@code points} and {@code offsets} are the contours as it gives
     * them; the patient, the study and the Frame of Reference come from the images {@code sourcePaths}.
     * UIDs that the description doesn't have are made up.
     */
    public static WrittenObject writeStructureSet(String specJson, List<String> sourcePaths, double[] points,
        int[] offsets, String outputPath) throws DcmnormException {
        return nativeWriteStructureSet(Objects.requireNonNull(specJson, "specJson"),
            sourcePaths.toArray(new String[0]), Objects.requireNonNull(points, "points"),
            Objects.requireNonNull(offsets, "offsets"), outputPath);
    }

    /**
     * Reads a surface segmentation (1.2.840.10008.5.1.4.1.1.66.5): {@link SurfaceObject#getJson()} is what
     * {@code dcmnorm --seg-info} prints of it (docs/cli.md, "Surface segmentations"), {@link
     * SurfaceObject#getPoints()} the x, y and z of all points in patient coordinates (millimetres), {@link
     * SurfaceObject#getTriangles()} three points each, counted from 0. Throws for any other object.
     */
    public static SurfaceObject readSurfaceSegmentation(String filePath) throws DcmnormException {
        return nativeReadSurfaceSegmentation(Objects.requireNonNull(filePath, "filePath"));
    }

    /** {@link #readSurfaceSegmentation(String)} for a {@link Path}. */
    public static SurfaceObject readSurfaceSegmentation(Path file) throws DcmnormException {
        return readSurfaceSegmentation(Objects.requireNonNull(file, "file").toString());
    }

    /**
     * Writes a surface segmentation to {@code outputPath}, or returns its bytes when {@code outputPath} is
     * {@code null}. {@code specJson} says what it is in the words of {@link
     * #readSurfaceSegmentation(String)} (docs/cli.md, "Surface segmentations"), {@code points} and {@code
     * triangles} are the surfaces as it gives them; the patient, the study and the Frame of Reference come
     * from the images {@code sourcePaths}. UIDs that the description doesn't have are made up.
     */
    public static WrittenObject writeSurfaceSegmentation(String specJson, List<String> sourcePaths, float[] points,
        int[] triangles, String outputPath) throws DcmnormException {
        return nativeWriteSurfaceSegmentation(Objects.requireNonNull(specJson, "specJson"),
            sourcePaths.toArray(new String[0]), Objects.requireNonNull(points, "points"),
            Objects.requireNonNull(triangles, "triangles"), outputPath);
    }

    /**
     * Reads slide annotations (Microscopy Bulk Simple Annotations, 1.2.840.10008.5.1.4.1.1.91.1): {@link
     * PointObject#getJson()} is what {@code dcmnorm --seg-info} prints of them (docs/cli.md, "Slide
     * annotations"), {@link PointObject#getPoints()} the columns and rows of all points of all shapes, or
     * x, y and z when {@code dimensions} is 3. Throws for any other object.
     */
    public static PointObject readAnnotations(String filePath) throws DcmnormException {
        return nativeReadAnnotations(Objects.requireNonNull(filePath, "filePath"));
    }

    /** {@link #readAnnotations(String)} for a {@link Path}. */
    public static PointObject readAnnotations(Path file) throws DcmnormException {
        return readAnnotations(Objects.requireNonNull(file, "file").toString());
    }

    /**
     * Writes slide annotations to {@code outputPath}, or returns their bytes when {@code outputPath} is
     * {@code null}. {@code specJson} says what they are in the words of {@link #readAnnotations(String)}
     * (docs/cli.md, "Slide annotations"), {@code points} and {@code offsets} are the shapes as it gives
     * them, {@code sourcePaths} the one image that they are on: the base level of the slide. UIDs that the
     * description doesn't have are made up.
     */
    public static WrittenObject writeAnnotations(String specJson, List<String> sourcePaths, double[] points,
        int[] offsets, String outputPath) throws DcmnormException {
        return nativeWriteAnnotations(Objects.requireNonNull(specJson, "specJson"),
            sourcePaths.toArray(new String[0]), Objects.requireNonNull(points, "points"),
            Objects.requireNonNull(offsets, "offsets"), outputPath);
    }

    // -----------------------------------------------------------------------------------------
    // Spatial Registration: readSpatialRegistration / writeSpatialRegistration
    // -----------------------------------------------------------------------------------------

    /**
     * Reads a DICOM Spatial Registration object (1.2.840.10008.5.1.4.1.1.66.1; for a Deformable
     * one, .66.3, only its pre/post-deformation matrices) as JSON: the REG's own Frame of
     * Reference, one entry per Registration Sequence item with its Frame of Reference, the
     * composed item -&gt; REG matrix (row-major), its type and referenced images, and {@code
     * warnings}. Throws for anything that is not a registration.
     */
    public static String readSpatialRegistration(String filePath) throws DcmnormException {
        return nativeReadSpatialRegistration(Objects.requireNonNull(filePath, "filePath"));
    }

    /** {@link #readSpatialRegistration(String)} for a {@link Path}. */
    public static String readSpatialRegistration(Path file) throws DcmnormException {
        return readSpatialRegistration(Objects.requireNonNull(file, "file").toString());
    }

    /** {@link #writeSpatialRegistration(String, String)} returning the bytes ({@link
     * WrittenSpatialRegistration#getData()}). */
    public static WrittenSpatialRegistration writeSpatialRegistration(String specJson) throws DcmnormException {
        return writeSpatialRegistration(specJson, null);
    }

    /**
     * Builds a DICOM Spatial Registration instance from {@code specJson} - the Node binding's
     * {@code writeSpatialRegistration} spec - and writes it to {@code outputPath}, or returns its
     * bytes when {@code outputPath} is {@code null}. The REG goes in the FIXED study and Frame of
     * Reference: item 1 maps the fixed frame with the identity, item 2 the moving frame with
     * {@code matrix} (moving -&gt; fixed, row-major).
     *
     * <p>spec: {@code {matrix: [16 numbers], matrixType?: "RIGID" (default) | "RIGID_SCALE" |
     * "AFFINE", registrationType?: "auto" | "manual" | "identity", fixed: {frameOfReferenceUid,
     * studyInstanceUid, seriesInstanceUid, instances?: [{sopClassUid, sopInstanceUid}]}, moving:
     * {...same}, copyPatientStudyFrom?: path to one fixed-study DICOM file, patient?:
     * {patientName, patientId, patientBirthDate, patientSex}, study?: {studyDate, studyTime,
     * accessionNumber, referringPhysicianName, studyId, studyDescription}, sopInstanceUid?,
     * seriesInstanceUid?, seriesNumber?, seriesDescription?, instanceNumber?, contentLabel?,
     * contentDescription?, contentCreatorName?, manufacturer?, comment?}}. Throws for a spec that
     * would not make a conformant object (missing UIDs, a non-rigid RIGID matrix, fixed and
     * moving in one Frame of Reference, ...).
     */
    public static WrittenSpatialRegistration writeSpatialRegistration(String specJson, String outputPath)
        throws DcmnormException {
        return nativeWriteSpatialRegistration(Objects.requireNonNull(specJson, "specJson"), outputPath);
    }

    // -----------------------------------------------------------------------------------------
    // Native method declarations - implemented in bindings/java/src/lib.rs. Package-private
    // (rather than private) so DicomVolumeHandle can call the volume-handle natives directly.
    // -----------------------------------------------------------------------------------------

    private static native String nativeReadTags(String filePath, String tagsJson) throws DcmnormException;

    private static native String nativeReadJson(String filePath, String optionsJson) throws DcmnormException;

    private static native void nativeWriteJson(String json, String outputPath, String optionsJson) throws DcmnormException;

    private static native void nativeEditTags(String filePath, String optionsJson) throws DcmnormException;

    private static native void nativeTranscode(String filePath, String outputPath, String transferSyntaxUid)
        throws DcmnormException;

    private static native boolean nativeCheckDicom(String filePath);

    private static native String nativeVideoFrameCountNote(String filePath) throws DcmnormException;

    private static native String nativeVideoConversionNote(String filePath, String transferSyntaxUid)
        throws DcmnormException;

    private static native String nativeTransferSyntaxSupport() throws DcmnormException;

    private static native String nativeFrameWarnings(String path, byte[] bytes, InputStream stream) throws DcmnormException;

    private static native byte[] nativeTranscodeSource(String path, byte[] bytes, InputStream stream, String outputPath,
        OutputStream output, String transferSyntaxUid) throws DcmnormException;

    private static native byte[] nativeReadDataset(String path, byte[] bytes, InputStream stream, boolean untilPixelData,
        boolean loadBulkData) throws DcmnormException;

    private static native String nativeSourceToDicomJson(String path, byte[] bytes, InputStream stream,
        String optionsJson, int[] includeTags, int[] excludeTags, Function<BulkDataRef, String> uriBuilder)
        throws DcmnormException;

    private static native String nativeDatasetToDicomJson(byte[] dataset, String sourcePath, byte[] sourceBytes,
        String optionsJson, int[] includeTags, int[] excludeTags, Function<BulkDataRef, String> uriBuilder)
        throws DcmnormException;

    private static native byte[] nativeWriteDataset(byte[] dataset, String sourcePath, byte[] sourceBytes,
        String outputPath, OutputStream output, String transferSyntaxUid) throws DcmnormException;

    private static native RenderedPixels nativeRenderPixels(String path, byte[] bytes, InputStream stream, int frameIndex,
        String optionsJson, boolean bgr) throws DcmnormException;

    private static native String nativeWriteDicomdir(String entriesJson, String outputPath, String optionsJson)
        throws DcmnormException;

    private static native int nativeEchoScu(String destination, String optionsJson, DimseLogger onLog)
        throws DcmnormException;

    private static native String nativeStoreScu(String destination, String filesJson, String optionsJson, DimseLogger onLog)
        throws DcmnormException;

    private static native String nativeFindScu(String destination, String queryJson, String optionsJson, DimseLogger onLog)
        throws DcmnormException;

    private static native String nativeFindMatches(String identifierJson, String candidatesJson, String optionsJson)
        throws DcmnormException;

    private static native String nativeMoveScu(String destination, String moveDestinationAe, String studyInstanceUid,
        String optionsJson, DimseLogger onLog) throws DcmnormException;

    private static native RenderedFrame nativeRenderFrame(String filePath, String optionsJson) throws DcmnormException;

    private static native RenderedMovie nativeRenderMovie(String filePath, String optionsJson) throws DcmnormException;

    private static native long nativeBuildVolume(String filePathsJson) throws DcmnormException;

    private static native String nativeDescribeWsi(String filePathsJson) throws DcmnormException;

    private static native String nativeDescribeWsiLayout(String filePathsJson) throws DcmnormException;

    private static native String nativeEditWsi(String filePathsJson, String outputDir, String optionsJson)
        throws DcmnormException;

    private static native RenderedWsi nativeRenderWsi(String filePathsJson, String optionsJson) throws DcmnormException;

    static native void nativeFreeVolume(long handle);

    static native int nativeVolumeRows(long handle);

    static native int nativeVolumeCols(long handle);

    static native int nativeVolumeNumSlices(long handle);

    static native double[] nativeVolumeNativeBasis(long handle);

    static native double[] nativeVolumeCenter(long handle);

    static native double nativeVolumeMinSpacingMm(long handle);

    static native RenderedFrame nativeVolumeReformat(long handle, String paramsJson) throws DcmnormException;

    static native TextureExportResult nativeVolumeExportTexture(long handle, String optionsJson) throws DcmnormException;

    static native RenderedFrame nativeVolumeRenderVolume(long handle, String optionsJson) throws DcmnormException;

    static native RenderedVolumePixels nativeVolumeRenderVolumePixels(long handle, String optionsJson)
        throws DcmnormException;

    private static native TextureExportResult nativeExportFrameTexture(String filePath, String optionsJson)
        throws DcmnormException;

    private static native TextureExportResult nativeExportFrameStackTexture(String sourcesJson, String optionsJson)
        throws DcmnormException;

    static native FrameIndex nativeIndexFrames(String filePath, byte[] data, String optionsJson)
        throws FrameException;

    static native String nativeFrameDecoderSupport(String factsJson) throws FrameException;

    static native long nativeFrameDecoderNew(String factsJson) throws FrameException;

    static native void nativeFrameDecoderFree(long handle);

    static native String nativeFrameDecoderSampleFormat(long handle);

    static native int nativeFrameDecoderFrameBytes(long handle);

    static native String nativeFrameDecoderWarning(long handle);

    static native byte[] nativeFrameDecoderDecode(long handle, byte[] span) throws FrameException;

    static native void nativeFrameDecoderDecodeInto(long handle, byte[] span, byte[] out) throws FrameException;

    static native byte[] nativeSingleFrameObject(byte[] header, int frameIndex, byte[] span, String factsJson)
        throws FrameException;

    private static native String nativeReadSegmentation(String filePath) throws DcmnormException;

    private static native WrittenObject nativeWriteSegmentation(String specJson, String[] sourcePaths, byte[] data,
        String outputPath) throws DcmnormException;

    private static native String nativeReadParametricMap(String filePath) throws DcmnormException;

    private static native float[] nativeReadParametricMapFrames(String filePath, int map, int[] frames)
        throws DcmnormException;

    private static native WrittenObject nativeWriteParametricMap(String specJson, String[] sourcePaths,
        double[] values, String outputPath) throws DcmnormException;

    private static native String nativeReadCadReport(String filePath) throws DcmnormException;

    private static native WrittenObject nativeWriteCadReport(String specJson, String[] sourcePaths,
        String outputPath) throws DcmnormException;

    private static native SurfaceObject nativeReadSurfaceSegmentation(String filePath) throws DcmnormException;

    private static native WrittenObject nativeWriteSurfaceSegmentation(String specJson, String[] sourcePaths,
        float[] points, int[] triangles, String outputPath) throws DcmnormException;

    private static native PointObject nativeReadAnnotations(String filePath) throws DcmnormException;

    private static native WrittenObject nativeWriteAnnotations(String specJson, String[] sourcePaths,
        double[] points, int[] offsets, String outputPath) throws DcmnormException;

    private static native PointObject nativeReadStructureSet(String filePath) throws DcmnormException;

    private static native WrittenObject nativeWriteStructureSet(String specJson, String[] sourcePaths,
        double[] points, int[] offsets, String outputPath) throws DcmnormException;

    private static native byte[] nativeReadSegmentationFrames(String filePath, int[] frames)
        throws DcmnormException;

    private static native String nativeReadSpatialRegistration(String filePath) throws DcmnormException;

    private static native WrittenSpatialRegistration nativeWriteSpatialRegistration(String specJson,
        String outputPath) throws DcmnormException;
}
