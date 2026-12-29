package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;

import java.util.Arrays;
import java.util.List;

/** Optional arguments for {@link Dcmnorm#findScu}. */
public final class FindScuOptions {
    private String callingAeTitle;
    private String calledAeTitle;
    private Integer maxPduLength;
    private Integer timeoutMs;
    private DimseLogger onLog;
    private String informationModel;
    private String identifierJson;
    private List<String> negotiation;

    /** Defaults to {@code "DCMNORM"}. */
    public FindScuOptions callingAeTitle(String callingAeTitle) {
        this.callingAeTitle = callingAeTitle;
        return this;
    }

    public FindScuOptions calledAeTitle(String calledAeTitle) {
        this.calledAeTitle = calledAeTitle;
        return this;
    }

    /** Defaults to 16384. */
    public FindScuOptions maxPduLength(int maxPduLength) {
        this.maxPduLength = maxPduLength;
        return this;
    }

    /** Bounds the whole exchange, association release included. */
    public FindScuOptions timeoutMs(int timeoutMs) {
        this.timeoutMs = timeoutMs;
        return this;
    }

    /** Called synchronously, on the calling thread, with a debug line for each notable DIMSE
     * event - association open/close, and each C-FIND-RQ/RSP (query values are not logged, only
     * the tag keys queried, since the Identifier commonly carries PHI). */
    public FindScuOptions onLog(DimseLogger onLog) {
        this.onLog = onLog;
        return this;
    }

    /** {@code "study"} (default), {@code "patient"} or {@code "worklist"} (Modality Worklist).
     * Anything but {@code "study"} needs {@link #identifierJson}. */
    public FindScuOptions informationModel(String informationModel) {
        this.informationModel = informationModel;
        return this;
    }

    /** The whole Identifier as standard DICOM JSON (PS3.18 F.2, hex keys), sequences included.
     * When given, {@code query} is ignored and each match comes back as standard (not flat) DICOM
     * JSON. */
    public FindScuOptions identifierJson(String identifierJson) {
        this.identifierJson = identifierJson;
        return this;
    }

    /** Options to propose to the peer (SOP Class Extended Negotiation, PS3.4 C.5.1.1), for {@code "study"} and
     * {@code "patient"}: {@code "relational"}, {@code "combinedDateTime"}, {@code "fuzzyNames"}, {@code "timezone"},
     * {@code "enhancedMultiFrame"}, {@code "emptyValue"}, {@code "multipleValue"}. {@link #onLog} is told which ones
     * the peer didn't agree to; the query is then matched without. */
    public FindScuOptions negotiation(String... negotiation) {
        this.negotiation = Arrays.asList(negotiation);
        return this;
    }

    DimseLogger getOnLog() {
        return onLog;
    }

    String toJson() {
        return Json.object().put("callingAeTitle", callingAeTitle).put("calledAeTitle", calledAeTitle)
            .put("maxPduLength", maxPduLength).put("timeoutMs", timeoutMs)
            .put("informationModel", informationModel).put("identifierJson", identifierJson)
            .putStrings("negotiation", negotiation).build();
    }
}
