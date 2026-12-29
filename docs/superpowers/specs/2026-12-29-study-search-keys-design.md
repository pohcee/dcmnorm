# Study search (C-FIND): every key, every matching type

## Why

`handle_find` (`src/dicom_io/scp.rs`) copies four keys of a study C-FIND to the handler: Study Instance UID, Study
Date, Patient Name and Patient ID (`FIND_IDENTIFIER_KEYS`). Every other key is dropped without a word, so a search on
only an accession number, a birth date or a modality matches every study. Study Time, Accession Number and Study ID are
Required keys (PS3.4 Tables C.6-2 and C.6-5). Two more gaps in the same place: an answer's fields are a fixed list of
twelve (`FIND_RESPONSE_FIELDS`), so a Study ID or a series' attributes can't be returned, and an answer has no
Query/Retrieve Level, which PS3.4 C.4.1.1.3.2 requires.

Goals: a handler sees every key, can tell the matching types apart, and can say which keys it did not use. Existing
handlers keep working. Non-goals: dcmnorm matching studies for the application (it has no index), fuzzy name matching,
C-GET, series answers from a handler that only knows studies.

It builds on the paged study search (`on_find_page`) and is best released together with it.

## Server

### `on_find` / `onFind`: the filter gets every key

The filter has every key with a value, by keyword (`(gggg,eeee)` for an unknown or private tag), its value as sent:
`"AccessionNumber": "A123"`, `"ModalitiesInStudy": "CT\\PT"`, `"StudyDate": "20261201-"`. Left out as now: empty keys,
sequences, Query/Retrieve Level, Specific Character Set. A handler that reads only the four old keys behaves as before.

### `on_find_page` / `onFindPage` (new in Python: `on_find_page`): the keys, sorted out

The request keeps `filter`, `level` and `cursor`, and gains:

```json
{
  "sopClassUid": "1.2.840.10008.5.1.4.1.2.2.1",
  "keys": [
    {"keyword":"AccessionNumber","tag":"00080050","vr":"SH","match":"single","value":"A123","values":["A123"]},
    {"keyword":"PatientName","tag":"00100010","vr":"PN","match":"wildcard","value":"SMI*","values":["SMI*"]},
    {"keyword":"StudyDate","tag":"00080020","vr":"DA","match":"range","value":"20261201-","from":"20261201"},
    {"keyword":"StudyTime","tag":"00080030","vr":"TM","match":"single","value":"1130","from":"113000.000000","to":"113059.999999"},
    {"keyword":"StudyInstanceUID","tag":"0020000D","vr":"UI","match":"list","value":"1.2\\1.3","values":["1.2","1.3"]},
    {"keyword":"StudyDescription","tag":"00081030","vr":"LO","match":"universal"},
    {"keyword":"ProcedureCodeSequence","tag":"00081032","vr":"SQ","match":"sequence","keys":[ ... ]}
  ],
  "negotiated": {"relational":false,"combinedDateTime":false,"fuzzyNames":false,"timezone":false,"emptyValue":false,"multipleValue":false},
  "timezoneOffset": "-0600"
}
```

| `match` | Meaning (PS3.4 C.2.2.2) |
|---|---|
| `universal` | Empty, or only `*`: matches everything; the requestor wants the attribute back |
| `single` | One value |
| `wildcard` | `*` or `?` in a text key (not UI, DA, TM, DT, numbers) |
| `range` | DA, TM, DT: `A-B`, `A-`, `-B` |
| `list` | Several values: any of them. `all` when multiple value matching was negotiated |
| `sequence` | `keys` are the item's keys |
| `empty` | `""` in quotation marks, only when empty value matching was negotiated |
| `invalid` | Not valid for its VR (a reversed range, `2026-12-01`); `problem` says why. Never dropped |

- A DA, TM or DT key has `from` and/or `to`, inclusive and filled out to full precision, for a single value too.
- `ModalitiesInStudy` and `Modality` are passed as they came: at STUDY level the standard's key is `ModalitiesInStudy`,
  but requestors send `Modality` too, and what to do with it is the handler's choice.
- A list without negotiation is undefined in the standard. Archives treat it as "any of", as `find_matches` does.
- Date and time ranges are separate unless `combinedDateTime` was negotiated (C.2.2.2.5.4). Modality Worklist always
  combines them (K.6).

The page it answers with gains, all optional:

- `unsupportedKeys`: keywords the handler did not match or does not have. That page's matches go out as 0xFF01
  ("one or more Optional Keys were not supported"), the names go to the log, and such a key isn't returned unless a
  match has a value for it.
- `status` and `errorComment`: a failure of its own (0xA900, 0xA700, 0xCxxx) instead of matches, as in `onFindDataset`.

In Rust: `FindPageRequest::keys: &[FindKey]`, `negotiated`, `timezone_offset`; `FindPage::unsupported_keys`, `failure`.
`find_keys(&InMemDicomObject, &FindNegotiation) -> Vec<FindKey>` is public, and as `findKeys(identifierJson)` /
`find_keys` in the bindings, so an `onFindDataset` handler can use it too.

### Answers

- A match may have any attribute by its keyword. The twelve known ones are sent as now; any other is sent when the
  request asked for it, or it is a unique key of the level or above. Names that aren't DICOM keywords are ignored as now.
- Every answer has the Query/Retrieve Level of the request, and Retrieve AE Title (this server's) unless the match gives
  one.
- Requested Required keys that the match has no value for are sent empty.

This makes SERIES and IMAGE level answers possible from `on_find_page`, which gets the level.

### Extended negotiation

`ScpOptions::find_negotiation` (`findNegotiation` / `find_negotiation`: the names in `negotiated`) lists what the
handler does. An SCU's proposal (PS3.4 C.5.1.1, sub-item 0x56) is accepted for exactly those. Default none: nothing is
answered, which means baseline behavior, as now.

## `find_matches`

- New option `combined_date_time`. Default: worklist pairs combined, Study/Series/... Date and Time separate. **Changed**:
  they were always combined, against C.2.2.2.5.4.
- New option `match_missing_values`, default false: an empty or absent candidate value matches any key, as C.2.2.1.2 has
  it for Required keys.

## Client

`find_scu`, its bindings and `dcmtalk findscu` already send any key with any value: ranges, wildcards and lists work.
Missing, and added:

- `FindScuOptions::negotiation`: propose extended negotiation; what was accepted goes to the log.
- 0xFF01 answers: `on_log` says that the peer did not support some keys, and `dcmtalk findscu` warns on stderr, since the
  matches may be more than was asked for.
- `dcmtalk findscu --model study|patient|worklist` (`-W` stays) and `--combined-datetime`, `--relational`, `--fuzzy-names`.

## Approaches

1. **Chosen:** widen the filter, and describe the keys on the page request.
2. Send Study Root searches to `on_find_dataset`. Works today for an application that lists the SOP class, with
   `pendingStatus` 65281, but every application would have to parse matching syntax, and it has no pages.
3. dcmnorm filters what the handler returns. Fixes old handlers without a change, but can drop studies a handler matched
   on purpose (case-insensitive accession numbers, names by sound). Losing a study is worse than showing one too many.

## Tests

Each matching type through a real association at each level; every Required key alone; private and unknown keys;
invalid values; `unsupportedKeys` gives 0xFF01; negotiation accepted, refused and absent; an old four-key handler
unchanged; the same from Node and Python; client flags against the server, and against another DICOM toolkit if there is one.
