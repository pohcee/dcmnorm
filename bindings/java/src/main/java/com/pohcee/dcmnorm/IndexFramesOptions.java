package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;

/** Optional arguments of {@link Dcmnorm#indexFrames}. */
public final class IndexFramesOptions {
    private Long window;
    private Boolean useOffsetTables;

    /** Bytes per windowed read of the fragment scan, 1 to 16 MiB (default 4 MiB). */
    public IndexFramesOptions window(long window) {
        this.window = window;
        return this;
    }

    /** Trust the Extended / Basic Offset Table when they validate (default true); {@code false}
     * always scans the fragment item headers (the recovery path when a span from an offset table
     * turned out wrong). */
    public IndexFramesOptions useOffsetTables(boolean useOffsetTables) {
        this.useOffsetTables = useOffsetTables;
        return this;
    }

    String toJson() {
        return Json.object().put("window", window)
            .put("useOffsetTables", useOffsetTables).build();
    }
}
