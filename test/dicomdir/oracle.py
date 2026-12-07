#!/usr/bin/env python3
"""Independent checks of dcmnorm's DICOMDIR writer, with pydicom (and dcmtk when installed).

Two commands:

  oracle.py make SOURCE_DIR
      Writes a synthetic multi-patient File-set source (pydicom, no real data) into SOURCE_DIR
      under arbitrary file names, plus SOURCE_DIR/expected.json describing every instance.

  oracle.py check DICOMDIR ROOT EXPECTED_JSON
      Reads DICOMDIR (the File-set's root is ROOT) and checks it against EXPECTED_JSON with
      readers that are not dcmnorm's:
        - pydicom.dcmread + pydicom.fileset.FileSet: the File Meta Information, every instance
          found by SOP Instance UID at its Referenced File ID, its record type and SOP Class;
        - a walk of the record chain by byte offset: every (0004,1200/1202/1400/1420) offset
          lands on the (FFFE,E000) item tag of a record in the raw bytes, every record is
          reachable exactly once, PATIENT > STUDY > SERIES > instance, nothing else;
        - the required keys of each record type (PS3.3 F.5, PS3.11 D.3.3/H.3.3), one record per
          Patient ID / Study / Series / SOP Instance;
        - dcmtk's dcmdump (when on PATH) parses it without warnings.

Exit status 0 when everything holds; failures are listed. pydicom >= 2.2 is required.
"""

import json
import os
import shutil
import struct
import subprocess
import sys

import pydicom
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.fileset import FileSet
from pydicom.sequence import Sequence
from pydicom.uid import ExplicitVRLittleEndian

CT = "1.2.840.10008.5.1.4.1.1.2"
MR = "1.2.840.10008.5.1.4.1.1.4"
CR = "1.2.840.10008.5.1.4.1.1.1"
GSPS = "1.2.840.10008.5.1.4.1.1.11.1"
BASIC_TEXT_SR = "1.2.840.10008.5.1.4.1.1.88.11"
KOS = "1.2.840.10008.5.1.4.1.1.88.59"
PDF = "1.2.840.10008.5.1.4.1.1.104.1"
MEDIA_STORAGE_DIRECTORY = "1.2.840.10008.1.3.10"

LEAF_TYPES = {
    "IMAGE",
    "SR DOCUMENT",
    "KEY OBJECT DOC",
    "PRESENTATION",
    "ENCAP DOC",
    "WAVEFORM",
    "RT DOSE",
    "RT STRUCTURE SET",
    "RT PLAN",
    "RT TREAT RECORD",
    "SPECTROSCOPY",
    "RAW DATA",
    "REGISTRATION",
    "FIDUCIAL",
    "MEASUREMENT",
    "SURFACE",
    "TRACT",
    "ASSESSMENT",
    "PLAN",
    "RADIOTHERAPY",
}

# Required keys per record type: (keyword, must be non-empty). PS3.3 F.5 Type 1 keys must have a
# value, Type 2 must be present; the instance-level keys PS3.3 F.5 lists for each leaf type.
REQUIRED_KEYS = {
    "PATIENT": [("PatientName", False), ("PatientID", True)],
    "STUDY": [
        ("StudyDate", True),
        ("StudyTime", True),
        ("StudyDescription", False),
        ("StudyInstanceUID", True),
        ("StudyID", True),
        ("AccessionNumber", False),
    ],
    "SERIES": [("Modality", True), ("SeriesInstanceUID", True), ("SeriesNumber", True)],
    "IMAGE": [("InstanceNumber", True)],
    "SR DOCUMENT": [
        ("InstanceNumber", True),
        ("CompletionFlag", True),
        ("VerificationFlag", True),
        ("ContentDate", True),
        ("ContentTime", True),
        ("ConceptNameCodeSequence", True),
    ],
    "KEY OBJECT DOC": [
        ("InstanceNumber", True),
        ("ContentDate", True),
        ("ContentTime", True),
        ("ConceptNameCodeSequence", True),
    ],
    "PRESENTATION": [
        ("InstanceNumber", True),
        ("ContentLabel", True),
        ("ContentDescription", False),
        ("PresentationCreationDate", True),
        ("PresentationCreationTime", True),
        ("ContentCreatorName", False),
    ],
    "ENCAP DOC": [
        ("InstanceNumber", True),
        ("ContentDate", False),
        ("ContentTime", False),
        ("ConceptNameCodeSequence", False),
        ("MIMETypeOfEncapsulatedDocument", True),
    ],
}

# PS3.11 D.3.3.1 / H.3.3.1 keys this writer copies when the instance has them.
PROFILE_IMAGE_KEYS = ["ImageType", "Rows", "Columns"]


# ---------------------------------------------------------------------------------------------
# make: a synthetic source
# ---------------------------------------------------------------------------------------------


class UidSource:
    """Deterministic synthetic UIDs under a 2.25 root, so runs are reproducible."""

    def __init__(self):
        self.n = 0

    def __call__(self):
        self.n += 1
        return f"2.25.{271828182845904523536 + self.n}"


def base_dataset(sop_class, sop_uid, patient, study, series, number):
    ds = Dataset()
    ds.SpecificCharacterSet = patient.get("charset", "ISO_IR 100")
    ds.SOPClassUID = sop_class
    ds.SOPInstanceUID = sop_uid
    ds.StudyDate = study.get("date", "")
    ds.StudyTime = study.get("time", "")
    ds.AccessionNumber = study.get("accession", "")
    ds.Modality = series["modality"]
    ds.PatientName = patient["name"]
    ds.PatientID = patient["id"]
    ds.PatientBirthDate = patient.get("birth", "")
    ds.PatientSex = patient.get("sex", "")
    ds.StudyInstanceUID = study["uid"]
    ds.SeriesInstanceUID = series["uid"]
    ds.StudyID = study.get("id", "")
    ds.SeriesNumber = series.get("number", "")
    ds.InstanceNumber = number
    ds.StudyDescription = study.get("description", "")
    return ds


def add_pixels(ds, rows=4, columns=4):
    ds.ImageType = ["ORIGINAL", "PRIMARY", "AXIAL"]
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.Rows = rows
    ds.Columns = columns
    ds.BitsAllocated = 16
    ds.BitsStored = 12
    ds.HighBit = 11
    ds.PixelRepresentation = 0
    ds.PixelSpacing = [0.5, 0.5]
    ds.ImagePositionPatient = [0, 0, 0]
    ds.ImageOrientationPatient = [1, 0, 0, 0, 1, 0]
    ds.FrameOfReferenceUID = "2.25.1000"
    ds.PixelData = bytes(range(rows * columns * 2))


def code(value, scheme, meaning):
    item = Dataset()
    item.CodeValue = value
    item.CodingSchemeDesignator = scheme
    item.CodeMeaning = meaning
    return item


def save(ds, path):
    meta = FileMetaDataset()
    meta.MediaStorageSOPClassUID = ds.SOPClassUID
    meta.MediaStorageSOPInstanceUID = ds.SOPInstanceUID
    meta.TransferSyntaxUID = ExplicitVRLittleEndian
    meta.ImplementationClassUID = "2.25.42"
    ds.file_meta = meta
    try:
        ds.save_as(path, enforce_file_format=True)  # pydicom >= 3
    except TypeError:
        ds.is_little_endian = True
        ds.is_implicit_VR = False
        ds.save_as(path, write_like_original=False)


def make(source_dir):
    os.makedirs(source_dir, exist_ok=True)
    uid = UidSource()
    expected = []

    def write(ds, name, record_type, patient_key):
        path = os.path.join(source_dir, name)
        save(ds, path)
        expected.append(
            {
                "source": name,
                "patientKey": patient_key,
                "patientId": str(ds.PatientID),
                "studyInstanceUid": ds.StudyInstanceUID,
                "seriesInstanceUid": ds.SeriesInstanceUID,
                "sopInstanceUid": ds.SOPInstanceUID,
                "sopClassUid": ds.SOPClassUID,
                "recordType": record_type,
            }
        )

    # Patient A: two studies. Study 1: a CT series (3 images), a GSPS, a Basic Text SR, a KOS.
    pa = {"name": "SYNTHETIC^ALPHA", "id": "SYN_A", "birth": "19700101", "sex": "F"}
    st1 = {
        "uid": uid(),
        "date": "20240102",
        "time": "101500",
        "id": "1",
        "accession": "SYNACC1",
        "description": "SYNTHETIC CT",
    }
    ct = {"uid": uid(), "modality": "CT", "number": "2"}
    ct_uids = []
    for n in range(1, 4):
        ds = base_dataset(CT, uid(), pa, st1, ct, str(n))
        add_pixels(ds)
        ct_uids.append(ds.SOPInstanceUID)
        write(ds, f"zz-ct-{n}.dcm", "IMAGE", "SYN_A")

    pr = {"uid": uid(), "modality": "PR", "number": "90"}
    ds = base_dataset(GSPS, uid(), pa, st1, pr, "1")
    ds.ContentLabel = "SYNTHETIC_PR"
    ds.ContentDescription = ""
    ds.PresentationCreationDate = "20240103"
    ds.PresentationCreationTime = "090000"
    ds.ContentCreatorName = ""
    ref_image = Dataset()
    ref_image.ReferencedSOPClassUID = CT
    ref_image.ReferencedSOPInstanceUID = ct_uids[0]
    ref_series = Dataset()
    ref_series.SeriesInstanceUID = ct["uid"]
    ref_series.ReferencedImageSequence = Sequence([ref_image])
    ds.ReferencedSeriesSequence = Sequence([ref_series])
    write(ds, "a-presentation.dcm", "PRESENTATION", "SYN_A")

    sr = {"uid": uid(), "modality": "SR", "number": "91"}
    ds = base_dataset(BASIC_TEXT_SR, uid(), pa, st1, sr, "1")
    ds.CompletionFlag = "COMPLETE"
    ds.VerificationFlag = "UNVERIFIED"
    ds.ContentDate = "20240103"
    ds.ContentTime = "093000"
    ds.ValueType = "CONTAINER"
    ds.ContinuityOfContent = "SEPARATE"
    ds.ConceptNameCodeSequence = Sequence([code("18748-4", "LN", "Diagnostic Imaging Report")])
    write(ds, "report.dcm", "SR DOCUMENT", "SYN_A")

    ko = {"uid": uid(), "modality": "KO", "number": "92"}
    ds = base_dataset(KOS, uid(), pa, st1, ko, "1")
    ds.ContentDate = "20240103"
    ds.ContentTime = "094500"
    ds.ValueType = "CONTAINER"
    ds.ConceptNameCodeSequence = Sequence([code("113000", "DCM", "Of Interest")])
    write(ds, "key-objects.dcm", "KEY OBJECT DOC", "SYN_A")

    # Study 2: no Study ID, no Study Time, no Series Number (synthesized by the writer); an MR
    # series of two and an encapsulated PDF.
    st2 = {"uid": uid(), "date": "20240305", "accession": "", "description": ""}
    mr = {"uid": uid(), "modality": "MR"}
    for n in (1, 2):
        ds = base_dataset(MR, uid(), pa, st2, mr, str(n))
        add_pixels(ds, 2, 3)
        write(ds, f"mr{n}", "IMAGE", "SYN_A")
    doc = {"uid": uid(), "modality": "DOC", "number": "1"}
    ds = base_dataset(PDF, uid(), pa, st2, doc, "1")
    ds.ContentDate = "20240305"
    ds.ContentTime = "120000"
    ds.ConceptNameCodeSequence = Sequence([code("18748-4", "LN", "Diagnostic Imaging Report")])
    ds.MIMETypeOfEncapsulatedDocument = "application/pdf"
    ds.DocumentTitle = "SYNTHETIC"
    ds.BurnedInAnnotation = "NO"
    ds.EncapsulatedDocument = b"%PDF-1.4\n%%EOF\n"
    write(ds, "document.dcm", "ENCAP DOC", "SYN_A")

    # Patient B: one CR study, a name with non-ASCII characters (Latin-1).
    pb = {"name": "SYNTHÉTIQUE^BÊTA", "id": "SYN_B", "birth": "19800202", "sex": "M"}
    st3 = {"uid": uid(), "date": "20230707", "time": "070707", "id": "7", "accession": "SYNACC3"}
    cr = {"uid": uid(), "modality": "CR", "number": "1"}
    ds = base_dataset(CR, uid(), pb, st3, cr, "1")
    add_pixels(ds)
    write(ds, "b.dcm", "IMAGE", "SYN_B")

    with open(os.path.join(source_dir, "expected.json"), "w") as f:
        json.dump(expected, f, indent=2)
    print(f"wrote {len(expected)} synthetic instances to {source_dir}")


# ---------------------------------------------------------------------------------------------
# check
# ---------------------------------------------------------------------------------------------


class Failures:
    def __init__(self):
        self.items = []

    def check(self, condition, message):
        if not condition:
            self.items.append(message)
        return condition


def value(record, keyword):
    if keyword not in record:
        return None
    v = record[keyword].value
    if v is None:
        return ""
    if isinstance(v, Sequence):
        return v
    return str(v).strip()


def item_offsets(raw):
    """The absolute offset of every item of (0004,1220), found by walking the raw bytes
    (Explicit VR Little Endian, defined-length sequence and items as dcmnorm writes them)."""
    assert raw[128:132] == b"DICM", "no DICM prefix"
    p = 132
    # group 0002
    tag = struct.unpack_from("<HH", raw, p)
    assert tag == (0x0002, 0x0000), f"first meta element is {tag}"
    group_len = struct.unpack_from("<I", raw, p + 8)[0]
    p = p + 12 + group_len
    long_vrs = {b"OB", b"OW", b"OF", b"SQ", b"UT", b"UN", b"UC", b"UR", b"OD", b"OL", b"OV", b"SV", b"UV"}
    while p < len(raw):
        group, element = struct.unpack_from("<HH", raw, p)
        vr = raw[p + 4 : p + 6]
        if vr in long_vrs:
            length = struct.unpack_from("<I", raw, p + 8)[0]
            header = 12
        else:
            length = struct.unpack_from("<H", raw, p + 6)[0]
            header = 8
        if (group, element) == (0x0004, 0x1220):
            assert length != 0xFFFFFFFF, "record sequence has undefined length"
            q, end = p + header, p + header + length
            offsets = []
            while q < end:
                item = struct.unpack_from("<HHI", raw, q)
                assert item[:2] == (0xFFFE, 0xE000), f"not an item tag at {q}"
                assert item[2] != 0xFFFFFFFF, "record item has undefined length"
                offsets.append(q)
                q += 8 + item[2]
            assert q == end, "items overrun the record sequence"
            return offsets
        p += header + length
    raise AssertionError("no Directory Record Sequence")


def check(dicomdir_path, root, expected_path):
    f = Failures()
    with open(expected_path) as fh:
        expected = json.load(fh)
    raw = open(dicomdir_path, "rb").read()
    ds = pydicom.dcmread(dicomdir_path)

    # File Meta Information
    meta = ds.file_meta
    f.check(meta.MediaStorageSOPClassUID == MEDIA_STORAGE_DIRECTORY, "MediaStorageSOPClassUID")
    f.check(meta.TransferSyntaxUID == ExplicitVRLittleEndian, "DICOMDIR not Explicit VR LE")
    f.check(bool(meta.get("MediaStorageSOPInstanceUID")), "no MediaStorageSOPInstanceUID")
    f.check(bool(meta.get("ImplementationClassUID")), "no ImplementationClassUID")
    f.check(meta.get("FileMetaInformationVersion") == b"\x00\x01", "FileMetaInformationVersion")
    f.check(ds.get("FileSetConsistencyFlag") == 0, "FileSetConsistencyFlag must be 0")
    f.check("FileSetID" in ds, "FileSetID (Type 2) missing")

    # Offsets, by hand over the raw bytes
    offsets = item_offsets(raw)
    records = list(ds.DirectoryRecordSequence)
    f.check(len(offsets) == len(records), "pydicom and the raw walk disagree on the record count")
    by_offset = {off: i for i, off in enumerate(offsets)}
    seen = set()
    order = []

    def walk(offset, depth, parent_type):
        last = 0
        while offset:
            if not f.check(offset in by_offset, f"offset {offset} is not a record's item tag"):
                return last
            i = by_offset[offset]
            if not f.check(i not in seen, f"record at {offset} reached twice"):
                return last
            seen.add(i)
            record = records[i]
            rtype = value(record, "DirectoryRecordType")
            order.append((depth, i, rtype))
            f.check(record.RecordInUseFlag == 0xFFFF, f"record {i}: RecordInUseFlag")
            allowed = {None: {"PATIENT"}, "PATIENT": {"STUDY"}, "STUDY": {"SERIES"}, "SERIES": LEAF_TYPES}
            f.check(rtype in allowed.get(parent_type, set()), f"record {i}: {rtype} under {parent_type}")
            lower = record.OffsetOfReferencedLowerLevelDirectoryEntity
            if rtype in LEAF_TYPES:
                f.check(lower == 0, f"record {i}: a leaf with a lower level")
            else:
                f.check(lower != 0, f"record {i}: {rtype} with no lower level")
                walk(lower, depth + 1, rtype)
            last = offset
            offset = record.OffsetOfTheNextDirectoryRecord
        return last

    first = ds.OffsetOfTheFirstDirectoryRecordOfTheRootDirectoryEntity
    last_expected = ds.OffsetOfTheLastDirectoryRecordOfTheRootDirectoryEntity
    last = walk(first, 0, None)
    f.check(last == last_expected, f"last root record {last_expected}, walk ended at {last}")
    f.check(len(seen) == len(records), f"{len(records) - len(seen)} records unreachable")

    # Keys and uniqueness
    unique = {"PATIENT": "PatientID", "STUDY": "StudyInstanceUID", "SERIES": "SeriesInstanceUID"}
    seen_keys = {k: set() for k in unique}
    leaves = {}
    for i, record in enumerate(records):
        rtype = value(record, "DirectoryRecordType")
        for keyword, non_empty in REQUIRED_KEYS.get(rtype, []):
            v = value(record, keyword)
            f.check(v is not None, f"{rtype} record {i}: {keyword} missing")
            if non_empty:
                f.check(bool(v), f"{rtype} record {i}: {keyword} empty (Type 1)")
        if rtype in unique:
            key = value(record, unique[rtype])
            f.check(key not in seen_keys[rtype], f"two {rtype} records for {key}")
            seen_keys[rtype].add(key)
        if rtype in LEAF_TYPES:
            file_id = record.ReferencedFileID
            file_id = list(file_id) if isinstance(file_id, (list, pydicom.multival.MultiValue)) else [file_id]
            sop = value(record, "ReferencedSOPInstanceUIDInFile")
            f.check(sop not in leaves, f"two records for SOP Instance {sop}")
            leaves[sop] = (rtype, file_id, record)
            f.check(
                value(record, "ReferencedTransferSyntaxUIDInFile") == ExplicitVRLittleEndian,
                f"record {i}: ReferencedTransferSyntaxUIDInFile",
            )
            if rtype == "IMAGE":
                for keyword in PROFILE_IMAGE_KEYS:
                    f.check(keyword in record, f"IMAGE record {i}: {keyword} (PS3.11 D.3.3.1/H.3.3.1)")
        else:
            f.check("ReferencedFileID" not in record, f"{rtype} record {i} references a file")
        if any(ord(c) > 127 for c in str(value(record, "PatientName") or "")):
            f.check("SpecificCharacterSet" in record, f"record {i}: non-ASCII text without a character set")

    # Every expected instance: its record and the file it names
    f.check(len(leaves) == len(expected), f"{len(leaves)} leaf records for {len(expected)} instances")
    for inst in expected:
        leaf = leaves.get(inst["sopInstanceUid"])
        if not f.check(leaf is not None, f"no record for {inst['source']}"):
            continue
        rtype, file_id, record = leaf
        f.check(rtype == inst["recordType"], f"{inst['source']}: {rtype}, expected {inst['recordType']}")
        f.check(
            value(record, "ReferencedSOPClassUIDInFile") == inst["sopClassUid"],
            f"{inst['source']}: ReferencedSOPClassUIDInFile",
        )
        for component in file_id:
            f.check(
                1 <= len(component) <= 8 and all(c.isdigit() or "A" <= c <= "Z" or c == "_" for c in component),
                f"{inst['source']}: File ID component {component!r}",
            )
        f.check(len(file_id) <= 8, f"{inst['source']}: File ID depth {len(file_id)}")
        path = os.path.join(root, *file_id)
        if f.check(os.path.isfile(path), f"{inst['source']}: {path} does not exist"):
            referenced = pydicom.dcmread(path, stop_before_pixels=True)
            f.check(referenced.SOPInstanceUID == inst["sopInstanceUid"], f"{path}: another instance")

    # pydicom's FileSet: its own reading of the hierarchy and the paths
    try:
        fs = FileSet(ds)
    except Exception as e:  # pydicom refuses the record structure
        fs = None
        f.check(False, f"pydicom FileSet can't load it: {type(e).__name__}: {e}")
    if fs is not None:
        f.check(len(fs) == len(expected), f"FileSet has {len(fs)} instances, expected {len(expected)}")
        for inst in expected:
            found = fs.find(SOPInstanceUID=inst["sopInstanceUid"])
            if not f.check(len(found) == 1, f"FileSet.find {inst['source']}: {len(found)} matches"):
                continue
            fi = found[0]
            f.check(fi.PatientID == inst["patientId"], f"FileSet {inst['source']}: PatientID")
            f.check(fi.StudyInstanceUID == inst["studyInstanceUid"], f"FileSet {inst['source']}: study")
            f.check(fi.SeriesInstanceUID == inst["seriesInstanceUid"], f"FileSet {inst['source']}: series")
            f.check(fi.SOPClassUID == inst["sopClassUid"], f"FileSet {inst['source']}: SOPClassUID")
            loaded = fi.load()
            f.check(loaded.SOPInstanceUID == inst["sopInstanceUid"], f"FileSet {inst['source']}: load")
        f.check(sorted(fs.find_values("PatientID")) == sorted({i["patientId"] for i in expected}), "FileSet patients")

    # dcmtk, when installed
    dcmdump = shutil.which("dcmdump")
    if dcmdump:
        # Default parsing: stop on a parse error; any warning or error goes to stderr.
        r = subprocess.run([dcmdump, "-E", "-Ep", dicomdir_path], capture_output=True, text=True)
        f.check(r.returncode == 0, f"dcmdump failed: {r.stderr.strip()}")
        f.check(not r.stderr.strip(), f"dcmdump warnings: {r.stderr.strip()}")
        f.check(r.stdout.count("(fffe,e000)") >= len(records), "dcmdump lists fewer records")

    if f.items:
        print(f"FAIL {dicomdir_path}: {len(f.items)} problem(s)")
        for item in f.items:
            print(f"  - {item}")
        return 1
    print(
        f"ok {dicomdir_path}: {len(records)} records, {len(leaves)} instances, "
        f"offsets walked, pydicom FileSet agrees" + (", dcmdump clean" if dcmdump else "")
    )
    return 0


def main(argv):
    if len(argv) == 3 and argv[1] == "make":
        make(argv[2])
        return 0
    if len(argv) == 5 and argv[1] == "check":
        return check(argv[2], argv[3], argv[4])
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
