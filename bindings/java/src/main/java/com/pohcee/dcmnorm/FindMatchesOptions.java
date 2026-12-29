package com.pohcee.dcmnorm;

import com.pohcee.dcmnorm.internal.Json;

/** Optional arguments for {@link Dcmnorm#findMatches(String, java.util.List, FindMatchesOptions)}. */
public final class FindMatchesOptions {
    private Boolean caseInsensitivePersonNames;
    private Boolean caseInsensitiveText;
    private Boolean combinedDateTime;
    private Boolean emptyValue;
    private Boolean multipleValue;
    private Boolean matchMissingValues;

    /** Compare PN values case-insensitively (default true). */
    public FindMatchesOptions caseInsensitivePersonNames(boolean value) {
        this.caseInsensitivePersonNames = value;
        return this;
    }

    /** Compare other text (LO, SH, CS, ...) case-insensitively too (default false). */
    public FindMatchesOptions caseInsensitiveText(boolean value) {
        this.caseInsensitiveText = value;
        return this;
    }

    /** Match a StudyDate and a StudyTime range (and the like) as one range of date-times, for where that was
     * negotiated (PS3.4 C.2.2.2.5.4). Default false: separately. A worklist's ScheduledProcedureStepStartDate and
     * Time are combined either way. */
    public FindMatchesOptions combinedDateTime(boolean value) {
        this.combinedDateTime = value;
        return this;
    }

    /** A key of two quotation marks matches what has no value, for where that was negotiated (default false). */
    public FindMatchesOptions emptyValue(boolean value) {
        this.emptyValue = value;
        return this;
    }

    /** Each value of a list must match, for where that was negotiated (default false: any of them). */
    public FindMatchesOptions multipleValue(boolean value) {
        this.multipleValue = value;
        return this;
    }

    /** A candidate without a value for a key matches it, as PS3.4 C.2.2.1.2 has it for Required keys (default
     * false). */
    public FindMatchesOptions matchMissingValues(boolean value) {
        this.matchMissingValues = value;
        return this;
    }

    String toJson() {
        return Json.object().put("caseInsensitivePersonNames", caseInsensitivePersonNames)
            .put("caseInsensitiveText", caseInsensitiveText).put("combinedDateTime", combinedDateTime)
            .put("emptyValue", emptyValue).put("multipleValue", multipleValue)
            .put("matchMissingValues", matchMissingValues).build();
    }
}
