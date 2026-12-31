# dcmtalk CLI

## dcmtalk CLI Usage

`dcmtalk` is a DIMSE (DICOM network) client/server covering the same ground as [dcmtk](https://dcmtk.org/)'s
`echoscu`/`storescu`/`findscu`/`movescu`/`storescp`, built on this repository's own DICOM
Upper Layer implementation (no [dcmtk](https://dcmtk.org/) dependency).

Get the full option reference from either help form, for the tool itself or any subcommand:

```bash
dcmtalk -h
dcmtalk --help
dcmtalk echoscu --help
```

Command shape:

```text
dcmtalk <SUBCOMMAND> [OPTIONS] <ARGS>
```

Every SCU subcommand (`echoscu`/`storescu`/`findscu`/`movescu`/`ncreatescu`/`nsetscu`) shares:

- `<DESTINATION>`: peer address as `HOST:PORT`
- `-a`, `--calling-aet <AE>`: our AE title (default `DCMTALK`)
- `-c`, `--called-aet <AE>`: the peer's AE title, if it requires one to match
- `--timeout <SECONDS>`: absolute timeout for the whole operation (connect through release)
- `-v`, `--verbose`: log association negotiation, presentation contexts, and each DIMSE command/response to stderr

### C-ECHO: verify connectivity

```bash
dcmtalk echoscu somepacs.example.com:11112
dcmtalk echoscu --verbose somepacs.example.com:11112
```

### C-STORE: send files

Sends one or more DICOM files; directories are scanned recursively. Files are sent under
their native transfer syntax when the peer accepts it, transcoded to Explicit/Implicit VR
Little Endian otherwise (unless `--never-transcode`):

```bash
dcmtalk storescu somepacs.example.com:11112 test/files/dx.dcm
dcmtalk storescu somepacs.example.com:11112 test/files/ --max-pdu 65536
```

With `--never-transcode` a file is only sent in its own transfer syntax. One that the receiver doesn't
accept in it is reported as failed, and the others are still sent; if the receiver accepts none of
them, nothing is sent and the operation ends with an error. The option is no promise of the same
bytes: a deflated file, and one that is no proper Part 10 file (no header, or one that names the
wrong encoding), is read and written again in the same transfer syntax. The data set of every other file goes out
byte for byte when its transfer syntax is accepted, with or without the option.

A video is never compressed again with loss. One that is too long to send uncompressed (over 4 GiB)
goes out in a lossless compressed transfer syntax only when the batch makes `dcmtalk` propose one
(another file in it that has such a syntax) and the receiver accepts it: the fallback proposal
holds Explicit and Implicit VR Little Endian only, which cannot carry it. Otherwise it is
reported as failed with the reason, and the other files are still sent. The same goes for a video
that the receiver takes in no form that keeps its pixels.

A file whose beginning does not read as DICOM is left out. Any other file than a video that turns out
to be unreadable only when it is its turn (cut off, say) ends the operation with an error, and the
files after it are not sent. The release at the end gets what is left of `--timeout`; if it comes too
late, the connection is closed and the results of the files still count.

### C-FIND: query studies

Query keys are DICOM keywords as `KEY=VALUE` (match) or bare `KEY` (return key, universal
match), repeatable. Matches print as one DICOM JSON line per study to stdout:

```bash
dcmtalk findscu somepacs.example.com:11112 -k PatientID=12345 -k StudyDate
```

A value can have wildcards, be a range of dates or times (open at either end), or a list:

```bash
dcmtalk findscu somepacs.example.com:11112 -k "PatientName=SMI*" -k StudyDate=20261201-20261203 \
  -k 'ModalitiesInStudy=CT\PT' -k StudyInstanceUID
```

- `--model patient` queries Patient Root instead of Study Root, `--model worklist` is `-W`. Both print
  standard DICOM JSON. Another level than STUDY is a key: `-k QueryRetrieveLevel=PATIENT`.
- `--negotiate <OPTION>` (repeatable) proposes an option of the query to the peer (PS3.4 C.5.1.1):
  `combined-date-time` (a StudyDate and a StudyTime range are one range of date-times, not a range of
  days and a range of times of day), `relational`, `fuzzy-names`, `timezone`, `enhanced-multi-frame`,
  `empty-value` or `multiple-value`. A warning says which ones the peer did not agree to.
- A warning also says when the peer did not support every key (status `0xFF01`): the matches may be
  more than was asked for.

### C-FIND: query a Modality Worklist

`-W`/`--worklist` queries Modality Worklist (1.2.840.10008.5.1.4.31) instead of Study Root, the
way a modality asks a RIS for its scheduled procedures. Keys can reach into a sequence, written
`Sequence>Keyword` or dcmtk's `(gggg,eeee)[0].(gggg,eeee)` (item 0 only); keys into the same
sequence share its one item, and a bare sequence key asks for the whole sequence. Each scheduled
procedure step prints as one standard DICOM JSON line (PS3.18 F.2, hex keys), sequences included:

```bash
dcmtalk findscu ris.example.com:11112 -W -k PatientName -k PatientID -k AccessionNumber \
  -k "ScheduledProcedureStepSequence>Modality=CT" \
  -k "ScheduledProcedureStepSequence>ScheduledStationAETitle=CT_ROOM_1" \
  -k "(0040,0100)[0].(0040,0002)=20261114" \
  -k "ScheduledProcedureStepSequence>ScheduledProtocolCodeSequence"
```

### C-MOVE: retrieve a study

Asks the peer to push a study to another AE title it already knows how to reach:

```bash
dcmtalk movescu somepacs.example.com:11112 MY_STORE_AE 1.2.840.113619.2.55.3.604688119.971.1600000000.123
```

### N-CREATE / N-SET: Modality Performed Procedure Step

`ncreatescu` and `nsetscu` send one DIMSE-N request each, the way a modality reports a procedure
step to a RIS (Modality Performed Procedure Step, `1.2.840.10008.3.1.2.3.3`, the default
`--sop-class`): an N-CREATE with the step `IN PROGRESS`, later an N-SET with it `COMPLETED` or
`DISCONTINUED`. `--dataset` is the Attribute List / Modification List as a standard DICOM JSON
file (PS3.18 F.2, hex keys; `-` reads standard input); without it no data set is sent.
`--sop-instance` names the instance (an N-CREATE without one lets the peer assign it; an N-SET
needs it), `--transfer-syntax` (repeatable) the transfer syntaxes to propose (default Explicit,
then Implicit VR Little Endian).

The response prints as one JSON line to stdout, `{"status", "sopInstanceUid", "dataset",
"errorComment"}` (`dataset` is `{}` when the response had none), and the status on stderr. The
exit status is non-zero for a failure status (anything but success, `0x0001`, `0x0107`, `0x0116`
and `0xBxxx` warnings) or a failed exchange, including a response about another SOP class or
instance, or a successful N-CREATE response that doesn't name the instance it created. A release
that is late or fails after the response only logs; the response is still printed:

```bash
dcmtalk ncreatescu ris.example.com:11112 -a CT_ROOM_1 -c RIS --dataset in_progress.json
# {"dataset":{},"errorComment":null,"sopInstanceUid":"2.25.1234...","status":0}
dcmtalk nsetscu ris.example.com:11112 -a CT_ROOM_1 -c RIS --sop-instance 2.25.1234... --dataset completed.json
```

### storescp: receive files

Listens for inbound associations and writes C-STORE'd instances under `--cache-path` as
`S_<StudyInstanceUID>/<Modality>_<SOPInstanceUID>.dcm`. The instance is always stored as
received; only the name is made file-name safe: characters outside `[A-Za-z0-9._-]` become `_`,
`..` becomes `_`, an empty Modality is `UN`, and a UID that had to be changed gets `_<8 hex>` (a
hash of the original) appended, e.g. Modality `CT\PT` -> `CT_PT`. C-FIND/C-MOVE requests are answered
"unable to process" — this is a receive-only SCP, not a full PACS:

```bash
dcmtalk storescp 11112 --ae-title MY_STORE_AE --cache-path ./received
```

An instance without a Study, Series or SOP Instance UID is refused with status 0xC000 (its Error
Comment names what is missing), as it can't be filed under a study and a sender that hears success
may delete its copy. Objects that belong to no patient, such as hanging protocols, only need the SOP
Instance UID. `--required-attributes` takes another list of DICOM keywords, for every kind of object, or
`none` to store whatever comes (without a Study Instance UID in `S_`). Each refused instance is
reported on stderr:

```bash
dcmtalk storescp 11112 --cache-path ./received --required-attributes none
```

Use port `0` to bind an ephemeral port (useful for tests):

```bash
dcmtalk storescp 0 --verbose
```
