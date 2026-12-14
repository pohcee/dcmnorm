package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The tile layout of a whole slide image - see {@link Dcmnorm#describeWsiLayout}. It holds the
 * parsed JSON tree, the same JSON as the wasm and Node {@code describeWsiLayout} and
 * {@code dcmnorm --wsi-layout} (docs/cli.md has the rules): maps with camelCase keys, lists,
 * strings, booleans and numbers as {@code Double}s. The tree is unmodifiable.
 *
 * <p>Each item of {@link #levels()} is {@code {level, tiles}}: {@code level} is the level's
 * description (as {@link WsiLevel} has it) and {@code tiles} is either {@code {kind: "full",
 * tilesAcross, tilesDown, frameOrder}} (TILED_FULL: the frame of cell (column, row) is
 * {@code ((opticalPath * focalPlanes + focalPlane) * tilesDown + row) * tilesAcross + column}) or
 * {@code {kind: "sparse", frames: [{frame, columnPx, rowPx, focalPlane, opticalPath}]}}
 * (TILED_SPARSE, in frame order).
 */
public final class WsiLayout {
    private final Map<String, Object> raw;

    WsiLayout(Map<String, Object> raw) {
        this.raw = Json.asMap(frozen(raw));
    }

    /** The whole layout: {@code {levels, extras, skipped, opticalPaths}}. */
    public Map<String, Object> raw() {
        return raw;
    }

    /** The pyramid levels, base (largest) first: {@code {level, tiles}} each. */
    public List<Map<String, Object>> levels() {
        return maps("levels");
    }

    /** The LABEL and OVERVIEW images: {@code {kind, inputIndex, sopInstanceUid, columns, rows}}. */
    public List<Map<String, Object>> extras() {
        return maps("extras");
    }

    /** The level candidates left out: {@code {inputIndex, sopInstanceUid, reason}}. */
    public List<Map<String, Object>> skipped() {
        return maps("skipped");
    }

    /** The optical paths: {@code {identifier, description?, objectiveLensPower?, hasIccProfile}}. */
    public List<Map<String, Object>> opticalPaths() {
        return maps("opticalPaths");
    }

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> maps(String key) {
        Object value = raw.get(key);
        return value == null ? Collections.emptyList() : (List<Map<String, Object>>) value;
    }

    private static Object frozen(Object value) {
        if (value instanceof Map) {
            Map<String, Object> copy = new LinkedHashMap<>();
            for (Map.Entry<String, Object> entry : Json.asMap(value).entrySet()) {
                copy.put(entry.getKey(), frozen(entry.getValue()));
            }
            return Collections.unmodifiableMap(copy);
        }
        if (value instanceof List) {
            List<Object> copy = new ArrayList<>();
            for (Object item : Json.asList(value)) {
                copy.add(frozen(item));
            }
            return Collections.unmodifiableList(copy);
        }
        return value;
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof WsiLayout && raw.equals(((WsiLayout) other).raw);
    }

    @Override
    public int hashCode() {
        return raw.hashCode();
    }

    @Override
    public String toString() {
        return "WsiLayout" + raw;
    }
}
