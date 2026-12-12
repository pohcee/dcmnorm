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
     * place unless {@link EditTagsOptions#outputPath} is given.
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
     * data in the result (the peer rejected that instance), not a raised error; this only raises
     * if the association itself could not be established, or none of {@code files} could be
     * read as DICOM at all.
     */
    public static List<StoreScuResult> storeScu(String destination, List<String> files, StoreScuOptions options)
        throws DcmnormException {
        String json = nativeStoreScu(destination, Json.encodeStringArray(files), options.toJson(), options.getOnLog());
        List<Object> entries = Json.asList(Json.parse(json));
        List<StoreScuResult> results = new ArrayList<>(entries.size());
        for (Object entry : entries) {
            Map<String, Object> map = Json.asMap(entry);
            results.add(new StoreScuResult(Json.asString(map.get("sopInstanceUid")), Json.asInt(map.get("status"))));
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
     * {@code ?} wildcards, date/time ranges (a DA and TM key pair is one date-time range), and
     * sequence matching. The Identifier and each candidate are standard DICOM JSON. Throws on JSON
     * that isn't DICOM JSON, or on an invalid key (the message names it, e.g. {@code
     * ScheduledProcedureStepSequence>ScheduledProcedureStepStartDate}) - answer that {@code 0xA900}.
     *
     * @param caseInsensitivePersonNames compare PN values case-insensitively
     * @param caseInsensitiveText compare other text (LO, SH, CS, ...) case-insensitively too
     */
    public static List<String> findMatches(String identifierJson, List<String> candidates,
        boolean caseInsensitivePersonNames, boolean caseInsensitiveText) throws DcmnormException {
        String options = Json.object().put("caseInsensitivePersonNames", caseInsensitivePersonNames)
            .put("caseInsensitiveText", caseInsensitiveText).build();
        String json = nativeFindMatches(identifierJson, Json.encodeStringArray(candidates), options);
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
     * Renders every frame of a multi-frame DICOM file to an MP4 (requires {@code ffmpeg} on
     * {@code PATH}). Mirrors {@code dcmnorm --render-fps ... file.dcm out.mp4}. Does not
     * currently support the overlay options {@link #renderFrame} does.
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

    private static native String nativeTransferSyntaxSupport() throws DcmnormException;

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
}
