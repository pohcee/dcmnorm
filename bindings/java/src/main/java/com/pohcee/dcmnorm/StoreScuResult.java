package com.pohcee.dcmnorm;

/** One file's outcome from {@link Dcmnorm#storeScu}. */
public final class StoreScuResult {
    private final String sopInstanceUid;
    private final int status;
    private final String error;

    StoreScuResult(String sopInstanceUid, int status, String error) {
        this.sopInstanceUid = sopInstanceUid;
        this.status = status;
        this.error = error;
    }

    public String getSopInstanceUid() {
        return sopInstanceUid;
    }

    /** The C-STORE response Status code - 0 means success. A non-zero status here is just data
     * (the peer rejected this one instance); {@link Dcmnorm#storeScu} only raises {@link
     * DcmnormException} if the association itself could not be established, or none of the
     * requested files could be read as DICOM at all. */
    public int getStatus() {
        return status;
    }

    /** Why the file was not sent at all (the status is 0x0110 then), although the others were;
     * {@code null} if it was sent. */
    public String getError() {
        return error;
    }

    @Override
    public String toString() {
        return "StoreScuResult{sopInstanceUid=" + sopInstanceUid + ", status=" + status
            + (error == null ? "" : ", error=" + error) + "}";
    }
}
