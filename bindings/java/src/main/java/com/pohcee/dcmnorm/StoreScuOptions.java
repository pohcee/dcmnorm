package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;

/** Optional arguments for {@link Dcmnorm#storeScu}. */
public final class StoreScuOptions {
    private String callingAeTitle;
    private String calledAeTitle;
    private Integer maxPduLength;
    private Boolean neverTranscode;
    private Integer timeoutMs;
    private DimseLogger onLog;

    /** Defaults to {@code "DCMNORM"}. */
    public StoreScuOptions callingAeTitle(String callingAeTitle) {
        this.callingAeTitle = callingAeTitle;
        return this;
    }

    public StoreScuOptions calledAeTitle(String calledAeTitle) {
        this.calledAeTitle = calledAeTitle;
        return this;
    }

    /** Defaults to 16384. */
    public StoreScuOptions maxPduLength(int maxPduLength) {
        this.maxPduLength = maxPduLength;
        return this;
    }

    /** When true, a file is only sent in its own transfer syntax: one that the peer doesn't accept
     * in it gets a result with an error, and the others still go out. If the peer accepts none of
     * them, the call fails. A deflated file, and one that is no proper Part 10 file, is still read
     * and written again in the same transfer syntax. Defaults to false. */
    public StoreScuOptions neverTranscode(boolean neverTranscode) {
        this.neverTranscode = neverTranscode;
        return this;
    }

    public StoreScuOptions timeoutMs(int timeoutMs) {
        this.timeoutMs = timeoutMs;
        return this;
    }

    /** Called synchronously, on the calling thread, with a debug line for each notable DIMSE
     * event. */
    public StoreScuOptions onLog(DimseLogger onLog) {
        this.onLog = onLog;
        return this;
    }

    DimseLogger getOnLog() {
        return onLog;
    }

    String toJson() {
        return Json.object().put("callingAeTitle", callingAeTitle).put("calledAeTitle", calledAeTitle)
            .put("maxPduLength", maxPduLength).put("neverTranscode", neverTranscode).put("timeoutMs", timeoutMs)
            .build();
    }
}
