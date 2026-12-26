package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;
import java.util.Collections;
import java.util.List;
import java.util.Map;

/** What {@link Dcmnorm#editWsi} did to one file. */
public final class EditedWsiFile {
    private final String input;
    private final String output;
    private final String kind;
    private final boolean dropped;
    private final int tiles;
    private final int tilesRedacted;
    private final boolean allTilesEncoded;
    private final String specimenLabelInImage;
    private final List<String> notes;

    EditedWsiFile(Map<String, Object> map) {
        this.input = (String) map.get("input");
        this.output = (String) map.get("output");
        this.kind = Json.asString(map.get("kind"));
        this.dropped = Json.asBoolean(map.get("dropped"));
        this.tiles = Json.asInt(map.get("tiles"));
        this.tilesRedacted = Json.asInt(map.get("tilesRedacted"));
        this.allTilesEncoded = Json.asBoolean(map.get("allTilesEncoded"));
        this.specimenLabelInImage = (String) map.get("specimenLabelInImage");
        this.notes = Collections.unmodifiableList(Json.asStringList(map.get("notes")));
    }

    /** The file it was read from. */
    public String getInput() {
        return input;
    }

    /** The file written, or {@code null} when it was left out. */
    public String getOutput() {
        return output;
    }

    /** {@code "LEVEL"}, {@code "THUMBNAIL"}, {@code "LABEL"}, {@code "OVERVIEW"}, or {@code
     * "OTHER"} for a file that is not a VL Whole Slide Microscopy Image. */
    public String getKind() {
        return kind;
    }

    /** Left out by its kind. */
    public boolean isDropped() {
        return dropped;
    }

    /** All tiles of the file. */
    public int getTiles() {
        return tiles;
    }

    /** Tiles that a region touches. */
    public int getTilesRedacted() {
        return tilesRedacted;
    }

    /** All tiles were encoded again, not only those that a region touches. */
    public boolean isAllTilesEncoded() {
        return allTilesEncoded;
    }

    /** Specimen Label in Image: {@code "YES"} when the image says that it shows the label of the
     * slide, or {@code null}. */
    public String getSpecimenLabelInImage() {
        return specimenLabelInImage;
    }

    /** What did not go as asked but is no error. */
    public List<String> getNotes() {
        return notes;
    }
}
