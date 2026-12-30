//! Conformance of the typed dataset API over every fixture in `test/files` that parses:
//!
//! - every kind of source (path, bytes, random-access reader, forward-only stream) reads the same
//!   document;
//! - read -> write -> read gives the same data set;
//! - a header-only write spliced onto the source's PixelData is a valid file equal to the full
//!   write, also after header edits (including new sequences), and a very large file's header is
//!   read without touching its pixel data;
//! - DICOM JSON (flat and standard) -> DICOM round-trips the data set.
//!
//! Where a round trip is not exact the difference is a named rule below, asserted rather than
//! skipped, so that a new difference fails a test instead of passing unnoticed.

use std::collections::BTreeMap;
use std::io::{Cursor, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use dcmnorm_core::VR;

use super::dataset_api::{
    read_dataset_document, write_document, write_header, DatasetReadOptions, DicomSource,
    WriteHeaderOptions,
};
use super::dataset_tree::{BulkSource, DatasetDocument, DatasetTree, TreeElement, TreeValue};
use super::types::{
    DicomJsonBulkDataMode, DicomJsonFormat, DicomJsonReadOptions, DicomJsonWriteOptions,
};

const PIXEL_DATA: u32 = 0x7FE0_0010;
const DEFLATED: &str = "1.2.840.10008.1.2.1.99";
const BIG_ENDIAN: &str = "1.2.840.10008.1.2.2";

const UNTIL: DatasetReadOptions = DatasetReadOptions {
    until_pixel_data: true,
    load_bulk_data: false,
};
const LOAD: DatasetReadOptions = DatasetReadOptions {
    until_pixel_data: false,
    load_bulk_data: true,
};
const ALL_OPTIONS: [DatasetReadOptions; 4] = [
    UNTIL,
    DatasetReadOptions {
        until_pixel_data: false,
        load_bulk_data: false,
    },
    LOAD,
    DatasetReadOptions {
        until_pixel_data: true,
        load_bulk_data: true,
    },
];

fn files_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("test/files")
}

/// Every fixture (recursively) that reads as DICOM, with its name and bytes.
fn parseable_fixtures() -> Vec<(String, PathBuf, Vec<u8>)> {
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, out);
            } else {
                out.push(path);
            }
        }
    }
    let mut paths = Vec::new();
    walk(&files_dir(), &mut paths);
    paths.sort();
    let fixtures: Vec<_> = paths
        .into_iter()
        .filter(|path| read_dataset_document(DicomSource::Path(path), LOAD).is_ok())
        .map(|path| {
            let name = path
                .strip_prefix(files_dir())
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            let bytes = std::fs::read(&path).unwrap();
            (name, path, bytes)
        })
        .collect();
    assert!(
        fixtures.len() >= 60,
        "only {} fixtures parse",
        fixtures.len()
    );
    fixtures
}

fn read_bytes(bytes: &[u8], options: DatasetReadOptions) -> DatasetDocument {
    read_dataset_document(DicomSource::Bytes(bytes), options).unwrap()
}

fn write_bytes(document: &DatasetDocument, bulk_source: &BulkSource<'_>) -> Vec<u8> {
    let mut out = Vec::new();
    write_document(document, bulk_source, &Default::default(), &mut out).unwrap();
    out
}

/// A forward-only reader (short reads, no Seek), like a network stream.
struct OnlyRead<R>(R);

impl<R: Read> Read for OnlyRead<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let limit = buffer.len().min(777);
        self.0.read(&mut buffer[..limit])
    }
}

/// Counts what is read through it, and how far into the source the reads went.
struct CountingReader<R> {
    inner: R,
    bytes_read: u64,
    furthest: u64,
}

impl<R: Read + Seek> Read for CountingReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let read = self.inner.read(buffer)?;
        self.bytes_read += read as u64;
        let position = self.inner.stream_position()?;
        self.furthest = self.furthest.max(position);
        Ok(read)
    }
}

impl<R: Seek> Seek for CountingReader<R> {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(to)
    }
}

// -------------------------------------------------------------------------------------------
// The rules for what a round trip may change
// -------------------------------------------------------------------------------------------

/// Rule (even length): DICOM values have even lengths (PS3.5 7.1.1), so the writer pads an
/// odd-length binary value (OB, UN, ...) with one 0x00. Applied to the source's tree, this makes
/// it equal to the written one. Returns how many values it padded.
fn pad_odd_binary(tree: &mut DatasetTree) -> usize {
    let mut padded = 0;
    for element in &mut tree.elements {
        match &mut element.value {
            TreeValue::Bytes(bytes) if bytes.len() % 2 == 1 => {
                bytes.push(0);
                padded += 1;
            }
            TreeValue::Sequence(items) => {
                for item in items {
                    padded += pad_odd_binary(item);
                }
            }
            _ => {}
        }
    }
    padded
}

/// Rule (flat JSON VR): the flat JSON format carries no VR, so a binary value comes back with the
/// dictionary VR of its tag (OW for PixelData and OverlayData where the file had OB); the bytes in
/// the file are unchanged (the tree shows an OW value in little-endian order, so in a big-endian
/// file its bytes are the OB bytes swapped in pairs).
fn same_bytes_as_dictionary_vr(
    original: &TreeElement,
    back: &TreeElement,
    transfer_syntax: &str,
) -> bool {
    match (original.vr, back.vr, &original.value, &back.value) {
        (VR::OB, VR::OW, TreeValue::Bytes(a), TreeValue::Bytes(b)) => {
            if transfer_syntax == BIG_ENDIAN {
                let swapped: Vec<u8> = b
                    .chunks(2)
                    .flat_map(|pair| pair.iter().rev())
                    .copied()
                    .collect();
                *a == swapped
            } else {
                a == b
            }
        }
        _ => false,
    }
}

// -------------------------------------------------------------------------------------------
// Sources
// -------------------------------------------------------------------------------------------

#[test]
fn every_kind_of_source_reads_the_same_document() {
    for (name, path, bytes) in parseable_fixtures() {
        for options in ALL_OPTIONS {
            let from_path = read_dataset_document(DicomSource::Path(&path), options).unwrap();
            let from_bytes = read_bytes(&bytes, options);
            let mut cursor = Cursor::new(&bytes[..]);
            let from_seekable =
                read_dataset_document(DicomSource::Seekable(&mut cursor), options).unwrap();
            let mut stream = OnlyRead(&bytes[..]);
            let from_stream =
                read_dataset_document(DicomSource::Reader(&mut stream), options).unwrap();
            assert_eq!(from_path, from_bytes, "{name} {options:?} bytes");
            assert_eq!(from_path, from_seekable, "{name} {options:?} seekable");
            assert_eq!(from_path, from_stream, "{name} {options:?} stream");
        }
    }
}

#[test]
fn pixel_data_element_offset_is_where_the_element_starts() {
    let mut located = 0;
    for (name, _, bytes) in parseable_fixtures() {
        let until = read_bytes(&bytes, UNTIL);
        let full = read_bytes(&bytes, LOAD);
        let part10 = bytes.get(128..132) == Some(b"DICM".as_slice());
        let spliceable = part10
            && until.transfer_syntax_uid != DEFLATED
            && full.dataset.get(PIXEL_DATA).is_some();
        let Some(offset) = until.pixel_data_element_offset else {
            assert!(!spliceable, "{name}: no offset");
            continue;
        };
        assert!(spliceable, "{name}: an offset where none can be spliced");
        let offset = offset as usize;
        let tag = if until.transfer_syntax_uid == BIG_ENDIAN {
            [0x7F, 0xE0, 0x00, 0x10]
        } else {
            [0xE0, 0x7F, 0x10, 0x00]
        };
        assert_eq!(bytes[offset..offset + 4], tag, "{name}");
        // the value starts right after the element header
        let TreeValue::BulkRef(value) = &until.dataset.get(PIXEL_DATA).unwrap().value else {
            panic!("{name}: PixelData is not a reference");
        };
        let header_length = value.offset as usize - offset;
        assert!(header_length == 8 || header_length == 12, "{name}");
        // a read that leaves PixelData in the source (not until_pixel_data) agrees; one that
        // reads a small PixelData (32 bytes or less) into memory has no offset
        let deferred = read_bytes(&bytes, DatasetReadOptions::default());
        let left_in_source = matches!(
            deferred.dataset.get(PIXEL_DATA).unwrap().value,
            TreeValue::BulkRef(_)
        );
        assert_eq!(
            deferred.pixel_data_element_offset,
            until.pixel_data_element_offset.filter(|_| left_in_source),
            "{name}"
        );
        // PixelData read into memory: nothing to splice onto
        assert_eq!(full.pixel_data_element_offset, None, "{name}");
        located += 1;
    }
    assert!(located >= 50, "{located}");
}

// -------------------------------------------------------------------------------------------
// read -> write -> read
// -------------------------------------------------------------------------------------------

#[test]
fn read_write_read_round_trips_every_file() {
    let mut padded_files = Vec::new();
    for (name, path, bytes) in parseable_fixtures() {
        let mut original = read_bytes(&bytes, LOAD);
        // from a document with everything loaded, and from one with references into the source
        let written = write_bytes(&original, &BulkSource::None);
        let referenced = read_bytes(&bytes, DatasetReadOptions::default());
        assert_eq!(
            write_bytes(&referenced, &BulkSource::Path(&path)),
            written,
            "{name}: references resolve to the same bytes"
        );
        let again = read_bytes(&written, LOAD);
        assert_eq!(
            again.transfer_syntax_uid, original.transfer_syntax_uid,
            "{name}"
        );
        if again.dataset != original.dataset {
            assert!(
                pad_odd_binary(&mut original.dataset) > 0,
                "{name}: differs, and not by the even-length rule"
            );
            assert_eq!(again.dataset, original.dataset, "{name} (even-length rule)");
            padded_files.push(name.clone());
        }
        // writing what was read back changes nothing more
        assert_eq!(write_bytes(&again, &BulkSource::None), written, "{name}");
    }
    assert_eq!(padded_files, ["nested_private_sq.dcm"]);
}

// -------------------------------------------------------------------------------------------
// Header-only write + splice
// -------------------------------------------------------------------------------------------

/// `write_header(document) ++ source[offset..]`.
fn splice(document: &DatasetDocument, source: &[u8], bulk_source: &BulkSource<'_>) -> Vec<u8> {
    let offset = document
        .pixel_data_element_offset
        .expect("a spliceable document") as usize;
    let mut out = write_header(document, bulk_source, &WriteHeaderOptions::default()).unwrap();
    out.extend_from_slice(&source[offset..]);
    out
}

#[test]
fn spliced_header_equals_the_full_write() {
    let mut spliced = 0;
    let mut ow_encapsulated = Vec::new();
    for (name, _, bytes) in parseable_fixtures() {
        let mut cursor = Cursor::new(&bytes[..]);
        let until = read_dataset_document(DicomSource::Seekable(&mut cursor), UNTIL).unwrap();
        let Some(offset) = until.pixel_data_element_offset else {
            continue;
        };
        let offset = offset as usize;
        let header = write_header(&until, &BulkSource::Bytes(&bytes), &Default::default()).unwrap();
        assert_eq!(&header[..128], &[0u8; 128][..], "{name}: zero preamble");
        assert_eq!(&header[128..132], b"DICM", "{name}");

        // the header is, byte for byte, what the full write writes before PixelData
        let deferred = read_bytes(&bytes, DatasetReadOptions::default());
        let full = write_bytes(&deferred, &BulkSource::Bytes(&bytes));
        assert_eq!(
            full[..header.len()],
            header[..],
            "{name}: header is a prefix of the full write"
        );
        // the full write's PixelData onwards is the source's, byte for byte - except for one
        // rule: the writer gives encapsulated PixelData the VR OB (PS3.5 A.4), where a source
        // may have OW
        let tail = &full[header.len()..];
        let source_tail = &bytes[offset..];
        if tail != source_tail {
            assert_eq!(tail.len(), source_tail.len(), "{name}");
            assert_eq!(&source_tail[4..6], b"OW", "{name}");
            assert_eq!(&tail[4..6], b"OB", "{name}");
            assert_eq!(
                &tail[8..12],
                &[0xFF; 4],
                "{name}: undefined length (encapsulated)"
            );
            assert_eq!(tail[..4], source_tail[..4], "{name}");
            assert_eq!(tail[6..], source_tail[6..], "{name}");
            ow_encapsulated.push(name.clone());
        }

        // the spliced file reads back as the full write
        let spliced_bytes = splice(&until, &bytes, &BulkSource::Bytes(&bytes));
        assert_eq!(
            read_bytes(&spliced_bytes, LOAD).dataset,
            read_bytes(&full, LOAD).dataset,
            "{name}"
        );
        // and its bulk values before PixelData can come from a random-access source too
        let mut cursor = Cursor::new(&bytes[..]);
        assert_eq!(
            splice(&until, &bytes, &BulkSource::seekable(&mut cursor)),
            spliced_bytes,
            "{name}"
        );
        spliced += 1;
    }
    assert!(spliced >= 50, "{spliced}");
    assert_eq!(
        ow_encapsulated,
        [
            "mr_jpeg2000_lossless.dcm",
            "mr_jpegls_lossless.dcm",
            "vr_un.dcm"
        ]
    );
}

#[test]
fn write_header_options_and_errors() {
    let bytes = std::fs::read(files_dir().join("mr_small.dcm")).unwrap();
    let until = read_bytes(&bytes, UNTIL);
    let with = write_header(&until, &BulkSource::None, &Default::default()).unwrap();
    let without = write_header(
        &until,
        &BulkSource::None,
        &WriteHeaderOptions {
            zero_preamble: false,
        },
    )
    .unwrap();
    assert_eq!(&without[..4], b"DICM");
    assert_eq!(with[128..], without[..]);

    // a deflated data set can't be spliced
    let deflated = std::fs::read(files_dir().join("deflated.dcm")).unwrap();
    let document = read_bytes(&deflated, UNTIL);
    assert_eq!(document.pixel_data_element_offset, None);
    let error = write_header(&document, &BulkSource::None, &Default::default()).unwrap_err();
    assert_eq!(error.kind, super::api_error::ApiErrorKind::InvalidArgument);

    // a reference before PixelData with no source to read it from
    let icon = std::fs::read(files_dir().join("us2.dcm")).unwrap();
    for (name, bytes) in [("us2.dcm", &icon), ("overlay.dcm", &bytes)] {
        let document = read_bytes(bytes, UNTIL);
        let has_reference = document
            .dataset
            .elements
            .iter()
            .any(|e| e.tag < PIXEL_DATA && matches!(e.value, TreeValue::BulkRef(_)));
        if has_reference {
            let error =
                write_header(&document, &BulkSource::None, &Default::default()).unwrap_err();
            assert_eq!(
                error.kind,
                super::api_error::ApiErrorKind::InvalidArgument,
                "{name}"
            );
        }
    }
}

fn strings(values: &[&str]) -> TreeValue {
    TreeValue::Strings(values.iter().map(|v| (*v).to_owned()).collect())
}

fn text(document: &DatasetTree, tag: u32) -> Option<&str> {
    match &document.get(tag)?.value {
        TreeValue::Strings(values) => values.first().map(String::as_str),
        TreeValue::Empty => Some(""),
        _ => None,
    }
}

fn item(elements: Vec<(u32, VR, TreeValue)>) -> DatasetTree {
    let mut tree = DatasetTree::default();
    for (tag, vr, value) in elements {
        tree.insert(TreeElement { tag, vr, value });
    }
    tree
}

/// Change PatientName/PatientID, keep the old ones in OtherPatientIDsSequence and in an
/// OriginalAttributesSequence item (with its nested ModifiedAttributesSequence).
fn edit_patient(document: &mut DatasetDocument) {
    let old_name = text(&document.dataset, 0x0010_0010)
        .unwrap_or("")
        .to_owned();
    let old_id = text(&document.dataset, 0x0010_0020)
        .unwrap_or("")
        .to_owned();
    let dataset = &mut document.dataset;
    dataset.insert(TreeElement {
        tag: 0x0010_0010,
        vr: VR::PN,
        value: strings(&["Edited^Name"]),
    });
    dataset.insert(TreeElement {
        tag: 0x0010_0020,
        vr: VR::LO,
        value: strings(&["NEW-ID-1"]),
    });
    // OtherPatientIDsSequence
    dataset.insert(TreeElement {
        tag: 0x0010_1002,
        vr: VR::SQ,
        value: TreeValue::Sequence(vec![item(vec![
            (0x0010_0020, VR::LO, strings(&[&old_id])),
            (0x0010_0021, VR::LO, strings(&["ISSUER-A"])),
            (0x0010_0022, VR::CS, strings(&["TEXT"])),
        ])]),
    });
    // OriginalAttributesSequence > ModifiedAttributesSequence
    let modified = item(vec![
        (0x0010_0010, VR::PN, strings(&[&old_name])),
        (0x0010_0020, VR::LO, strings(&[&old_id])),
    ]);
    dataset.insert(TreeElement {
        tag: 0x0400_0561,
        vr: VR::SQ,
        value: TreeValue::Sequence(vec![item(vec![
            (0x0400_0550, VR::SQ, TreeValue::Sequence(vec![modified])),
            (0x0400_0562, VR::DT, strings(&["20240102030405"])),
            (0x0400_0563, VR::LO, strings(&["header editor"])),
            (0x0400_0564, VR::LO, strings(&["ORIGINAL"])),
            (0x0400_0565, VR::CS, strings(&["COERCE"])),
        ])]),
    });
}

#[test]
fn edited_header_spliced_onto_the_original_pixel_data() {
    for name in [
        "mr_small.dcm",       // explicit VR little endian, native
        "rtdose.dcm",         // implicit VR, multi-frame
        "explicit_vr_be.dcm", // big endian
        "mr_rle.dcm",         // encapsulated (RLE)
        "ct.dcm",             // encapsulated (HTJ2K)
        "us2.dcm",            // bulk values before PixelData
    ] {
        let bytes = std::fs::read(files_dir().join(name)).unwrap();
        let mut cursor = Cursor::new(&bytes[..]);
        let mut document =
            read_dataset_document(DicomSource::Seekable(&mut cursor), UNTIL).unwrap();
        let old_name = text(&document.dataset, 0x0010_0010)
            .unwrap_or("")
            .to_owned();
        let old_id = text(&document.dataset, 0x0010_0020)
            .unwrap_or("")
            .to_owned();
        edit_patient(&mut document);
        let spliced = splice(&document, &bytes, &BulkSource::Bytes(&bytes));

        let edited = read_bytes(&spliced, LOAD);
        let original = read_bytes(&bytes, LOAD);
        assert_eq!(
            edited.transfer_syntax_uid, original.transfer_syntax_uid,
            "{name}"
        );
        assert_eq!(
            text(&edited.dataset, 0x0010_0010),
            Some("Edited^Name"),
            "{name}"
        );
        assert_eq!(
            text(&edited.dataset, 0x0010_0020),
            Some("NEW-ID-1"),
            "{name}"
        );
        let TreeValue::Sequence(other_ids) = &edited.dataset.get(0x0010_1002).unwrap().value else {
            panic!("{name}: OtherPatientIDsSequence");
        };
        assert_eq!(
            text(&other_ids[0], 0x0010_0020),
            Some(old_id.as_str()),
            "{name}"
        );
        assert_eq!(text(&other_ids[0], 0x0010_0021), Some("ISSUER-A"), "{name}");
        let TreeValue::Sequence(original_attributes) =
            &edited.dataset.get(0x0400_0561).unwrap().value
        else {
            panic!("{name}: OriginalAttributesSequence");
        };
        let TreeValue::Sequence(modified) = &original_attributes[0].get(0x0400_0550).unwrap().value
        else {
            panic!("{name}: ModifiedAttributesSequence");
        };
        assert_eq!(
            text(&modified[0], 0x0010_0010),
            Some(old_name.as_str()),
            "{name}"
        );
        assert_eq!(
            text(&original_attributes[0], 0x0400_0565),
            Some("COERCE"),
            "{name}"
        );

        // PixelData is the source's, byte for byte, and so is everything that wasn't edited
        let offset = document.pixel_data_element_offset.unwrap() as usize;
        assert!(spliced.ends_with(&bytes[offset..]), "{name}");
        assert_eq!(
            edited.dataset.get(PIXEL_DATA),
            original.dataset.get(PIXEL_DATA),
            "{name}"
        );
        for element in &original.dataset.elements {
            if ![0x0010_0010, 0x0010_0020].contains(&element.tag) {
                assert_eq!(edited.dataset.get(element.tag), Some(element), "{name}");
            }
        }
        // the Media Storage SOP Instance UID follows the data set
        assert_eq!(
            text(&edited.file_meta, 0x0002_0003),
            text(&edited.dataset, 0x0008_0018),
            "{name}"
        );
        // the splice equals the full write of the same edits made to the whole document
        // (PixelData and anything after it included)
        let mut whole = read_bytes(&bytes, DatasetReadOptions::default());
        edit_patient(&mut whole);
        let full = write_bytes(&whole, &BulkSource::Bytes(&bytes));
        assert_eq!(read_bytes(&full, LOAD).dataset, edited.dataset, "{name}");

        // edit a sequence of the edited file the same way: change an item, add one
        let mut again = read_bytes(&spliced, UNTIL);
        let Some(TreeElement {
            value: TreeValue::Sequence(items),
            ..
        }) = again.dataset.get_mut(0x0010_1002)
        else {
            panic!("{name}");
        };
        items[0].insert(TreeElement {
            tag: 0x0010_0021,
            vr: VR::LO,
            value: strings(&["ISSUER-B"]),
        });
        items.push(item(vec![(0x0010_0020, VR::LO, strings(&["THIRD"]))]));
        let twice = read_bytes(
            &splice(&again, &spliced, &BulkSource::Bytes(&spliced)),
            LOAD,
        );
        let TreeValue::Sequence(items) = &twice.dataset.get(0x0010_1002).unwrap().value else {
            panic!("{name}");
        };
        assert_eq!(items.len(), 2, "{name}");
        assert_eq!(text(&items[0], 0x0010_0021), Some("ISSUER-B"), "{name}");
        assert_eq!(
            twice.dataset.get(PIXEL_DATA),
            original.dataset.get(PIXEL_DATA),
            "{name}"
        );
    }
}

/// A > 1 GiB native multi-frame file (sparse: its pixel data takes no disk space): reading it
/// until PixelData through a random-access source reads only its header.
#[test]
fn a_large_files_header_is_read_without_its_pixel_data() {
    const ROWS: u32 = 512;
    const COLUMNS: u32 = 512;
    const FRAMES: u32 = 2100;
    let pixel_length = ROWS * COLUMNS * 2 * FRAMES; // 1,101,004,800 bytes

    let source = std::fs::read(files_dir().join("mr_small.dcm")).unwrap();
    let mut document = read_bytes(&source, UNTIL);
    for (tag, vr, value) in [
        (0x0028_0010, VR::US, TreeValue::Ints(vec![i64::from(ROWS)])),
        (
            0x0028_0011,
            VR::US,
            TreeValue::Ints(vec![i64::from(COLUMNS)]),
        ),
        (0x0028_0008, VR::IS, strings(&[&FRAMES.to_string()])),
    ] {
        document.dataset.insert(TreeElement { tag, vr, value });
    }
    let header = write_header(&document, &BulkSource::None, &Default::default()).unwrap();

    let dir = std::env::temp_dir().join(format!("dcmnorm-large-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("large.dcm");
    {
        let mut file = std::fs::File::create(&path).unwrap();
        file.write_all(&header).unwrap();
        file.write_all(&[0xE0, 0x7F, 0x10, 0x00, b'O', b'W', 0, 0])
            .unwrap();
        file.write_all(&pixel_length.to_le_bytes()).unwrap();
        file.set_len(header.len() as u64 + 12 + u64::from(pixel_length))
            .unwrap();
    }
    let size = std::fs::metadata(&path).unwrap().len();
    assert!(size > 1 << 30);

    let mut counting = CountingReader {
        inner: std::fs::File::open(&path).unwrap(),
        bytes_read: 0,
        furthest: 0,
    };
    let read = read_dataset_document(DicomSource::Seekable(&mut counting), UNTIL).unwrap();
    assert_eq!(read.pixel_data_element_offset, Some(header.len() as u64));
    assert_eq!(
        read.dataset.get(PIXEL_DATA).unwrap().value,
        TreeValue::BulkRef(super::dataset_tree::BulkDataRef {
            offset: header.len() as u64 + 12,
            length: Some(u64::from(pixel_length)),
        })
    );
    // the header and at most one buffer's read-ahead: nothing near the pixel data's end
    let budget = header.len() as u64 + 64 * 1024;
    assert!(
        counting.bytes_read < budget,
        "read {} bytes of {size}",
        counting.bytes_read
    );
    assert!(
        counting.furthest < budget,
        "read up to {}",
        counting.furthest
    );

    // edit its header and splice it on; check the result through a stream that stops after the
    // PixelData element header (the 1 GiB of pixels is never copied)
    let mut edited = read;
    edit_patient(&mut edited);
    let new_header = write_header(&edited, &BulkSource::None, &Default::default()).unwrap();
    let mut file = std::fs::File::open(&path).unwrap();
    file.seek(SeekFrom::Start(header.len() as u64)).unwrap();
    let mut stream = Cursor::new(&new_header).chain(file);
    let spliced = read_dataset_document(DicomSource::Reader(&mut stream), UNTIL).unwrap();
    assert_eq!(text(&spliced.dataset, 0x0010_0010), Some("Edited^Name"));
    assert!(spliced.dataset.get(0x0400_0561).is_some());
    assert_eq!(
        spliced.dataset.get(PIXEL_DATA).unwrap().value,
        TreeValue::BulkRef(super::dataset_tree::BulkDataRef {
            offset: new_header.len() as u64 + 12,
            length: Some(u64::from(pixel_length)),
        })
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

// -------------------------------------------------------------------------------------------
// DICOM JSON -> DICOM
// -------------------------------------------------------------------------------------------

/// What `readJson` -> `writeJson` (Part 10 -> object -> JSON -> object -> Part 10) gives back.
fn json_round_trip(
    bytes: &[u8],
    format: DicomJsonFormat,
    bulk_data_mode: DicomJsonBulkDataMode,
) -> Result<Vec<u8>, String> {
    let object = super::io::read_dicom_bytes(bytes).map_err(|e| e.to_string())?;
    let json = super::json::write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            format,
            bulk_data_mode,
            bulk_data_source: Some(bytes),
            ..Default::default()
        },
    )
    .map_err(|e| e.to_string())?;
    let mut back = super::json::read_dicom_json_with_options(
        &json,
        DicomJsonReadOptions {
            format,
            bulk_data_source: Some(bytes),
        },
    )
    .map_err(|e| e.to_string())?;
    super::io::write_dicom_bytes(&mut back).map_err(|e| e.to_string())
}

#[test]
fn dicom_json_round_trips_every_file() {
    for (format, bulk_data_mode) in [
        (DicomJsonFormat::Standard, DicomJsonBulkDataMode::Uri),
        (
            DicomJsonFormat::Standard,
            DicomJsonBulkDataMode::InlineBinary,
        ),
        (DicomJsonFormat::Flat, DicomJsonBulkDataMode::Uri),
    ] {
        let flat = format == DicomJsonFormat::Flat;
        let mut flat_vr_files = Vec::new();
        let mut padded_files = Vec::new();
        for (name, _, bytes) in parseable_fixtures() {
            let label = format!("{name} {format:?} {bulk_data_mode:?}");
            let written = match json_round_trip(&bytes, format, bulk_data_mode) {
                Ok(written) => written,
                Err(error) => {
                    // Rule (deflated): the JSON reader resolves bulk data from the source's
                    // bytes, which a deflated data set doesn't hold uncompressed.
                    let deflated = read_bytes(&bytes, UNTIL).transfer_syntax_uid == DEFLATED;
                    assert!(deflated, "{label}: {error}");
                    continue;
                }
            };
            let mut original = read_bytes(&bytes, LOAD);
            let back = read_bytes(&written, LOAD);
            assert_eq!(
                back.transfer_syntax_uid, original.transfer_syntax_uid,
                "{label}"
            );
            if pad_odd_binary(&mut original.dataset) > 0 {
                padded_files.push(name.clone());
            }
            let a: BTreeMap<u32, &TreeElement> = original
                .dataset
                .elements
                .iter()
                .map(|e| (e.tag, e))
                .collect();
            let b: BTreeMap<u32, &TreeElement> =
                back.dataset.elements.iter().map(|e| (e.tag, e)).collect();
            assert_eq!(
                a.keys().collect::<Vec<_>>(),
                b.keys().collect::<Vec<_>>(),
                "{label}"
            );
            let mut vr_changed = false;
            for (tag, element) in &a {
                let other = b[tag];
                if *element == other {
                    continue;
                }
                assert!(
                    flat && same_bytes_as_dictionary_vr(
                        element,
                        other,
                        &original.transfer_syntax_uid
                    ),
                    "{label}: {tag:08X} {element:?} -> {other:?}"
                );
                vr_changed = true;
            }
            if vr_changed {
                flat_vr_files.push(name);
            }
        }
        assert_eq!(padded_files, ["nested_private_sq.dcm"], "{format:?}");
        if flat {
            assert_eq!(
                flat_vr_files,
                [
                    "explicit_vr_be.dcm",
                    "issues/rgb_interleaved_1x2_2frames.dcm",
                    "issues/rgb_planar_1x2.dcm",
                    "issues/rgb_planar_2x2.dcm",
                    "overlay.dcm",
                    "overlay_multi.dcm",
                    "pm/table.dcm",
                    "seg/binary.dcm",
                    "seg/cine.dcm",
                    "seg/fractional.dcm",
                    "seg/labelmap.dcm",
                    "seg/overlap.dcm",
                    "seg/xray.dcm",
                    "us2.dcm",
                    "voi_lut_sequence.dcm",
                    "wsi_synth/full_mono_2planes.dcm",
                    "wsi_synth/layout_bare_level_small.dcm",
                    "wsi_synth/layout_label_small.dcm",
                    "wsi_synth/layout_two_paths_small.dcm",
                    "wsi_synth/pyramid_l2_native.dcm",
                    "wsi_synth/sparse_native.dcm",
                ]
            );
        } else {
            assert!(flat_vr_files.is_empty(), "{flat_vr_files:?}");
        }
    }
}

/// Values the JSON formats could plausibly reformat come back as they were: DS/IS text verbatim
/// (no number reformatting: "1.50", "+2", "1e2", "007"), FD bit for bit, and text re-encoded in
/// the data set's SpecificCharacterSet (ISO_IR 100 here: the same Latin-1 bytes).
#[test]
fn dicom_json_keeps_number_text_and_character_set() {
    let source = std::fs::read(files_dir().join("mr_small.dcm")).unwrap();
    let mut document = read_bytes(&source, LOAD);
    let ds = strings(&["1.50", "+2", "1e2", "-0.0", ".5", "0.1234567890123456"]);
    let is = strings(&["007", "+5"]);
    let fd = TreeValue::Doubles(vec![221.364_006_400_108_34, 0.1, f64::MIN_POSITIVE]);
    for (tag, vr, value) in [
        (0x0028_0030, VR::DS, ds.clone()),
        (0x0020_0013, VR::IS, is.clone()),
        (0x0018_9087, VR::FD, fd.clone()),
        (0x0008_0005, VR::CS, strings(&["ISO_IR 100"])),
        (0x0010_0010, VR::PN, strings(&["Müller^Jörg"])),
    ] {
        document.dataset.insert(TreeElement { tag, vr, value });
    }
    let bytes = write_bytes(&document, &BulkSource::None);
    let latin1 = b"M\xfcller^J\xf6rg";
    assert!(bytes.windows(latin1.len()).any(|w| w == latin1));
    for format in [DicomJsonFormat::Flat, DicomJsonFormat::Standard] {
        let written = json_round_trip(&bytes, format, DicomJsonBulkDataMode::Uri).unwrap();
        let back = read_bytes(&written, LOAD);
        assert_eq!(
            back.dataset.get(0x0028_0030).unwrap().value,
            ds,
            "{format:?}"
        );
        assert_eq!(
            back.dataset.get(0x0020_0013).unwrap().value,
            is,
            "{format:?}"
        );
        assert_eq!(
            back.dataset.get(0x0018_9087).unwrap().value,
            fd,
            "{format:?}"
        );
        assert_eq!(
            text(&back.dataset, 0x0010_0010),
            Some("Müller^Jörg"),
            "{format:?}"
        );
        assert!(
            written.windows(latin1.len()).any(|w| w == latin1),
            "{format:?}: Latin-1 bytes"
        );
    }
}

/// pohcee/dcmnorm#290: letters whose second byte is 0x5C, the code of the backslash, through
/// writing, reading and DICOM JSON, in every kind of character set that has them and in the
/// other multi-byte ones. The text is made up.
#[test]
fn letters_with_a_backslash_byte_are_kept() {
    let source = std::fs::read(files_dir().join("mr_small.dcm")).unwrap();
    let address = "東京都架空区二丁目八番一号";
    // the character sets, a name, two values, and the bytes the second value ends the first with
    type Case<'a> = (&'a [&'a str], &'a str, [&'a str; 2], &'a [u8]);
    let cases: [Case; 9] = [
        (
            &["ISO 2022 IR 87"],
            "目黒^太郎",
            [address, "目"],
            b"\x1b(B\\\x1b$BL\\\x1b(B",
        ),
        (
            &["", "ISO 2022 IR 87"],
            "Meguro^Taro=目黒^太郎",
            [address, "目"],
            b"\x1b(B\\\x1b$BL\\\x1b(B",
        ),
        (
            &["ISO 2022 IR 13", "ISO 2022 IR 87"],
            "ﾒｸﾞﾛ^ﾀﾛｳ=目黒^太郎",
            [address, "ﾒ"],
            b"\x1b(B\\\xd2",
        ),
        (
            &["", "ISO 2022 IR 87", "ISO 2022 IR 159"],
            "目^伙",
            ["目伙", "伙"],
            b"\x1b(B\\\x1b$(D0\\\x1b(B",
        ),
        (
            &["", "ISO 2022 IR 58"],
            "Wang=王^小东",
            ["虚构市", "路"],
            b"\\\x1b$)A\xc2\xb7",
        ),
        (
            &["", "ISO 2022 IR 149"],
            "Hong=홍^길동",
            ["가상시", "가"],
            b"\\\x1b$)C\xb0\xa1",
        ),
        (&["GBK"], "王^俓", ["二乗", "乗"], b"\\\x81\\"),
        (&["GB18030"], "王^俓㐂", ["㐂乗", "乗"], b"\\\x81\\"),
        (
            &["ISO_IR 192"],
            "目黒^太郎",
            [address, "目"],
            "\\目".as_bytes(),
        ),
    ];
    for (charset, name, values, end) in cases {
        let mut document = read_bytes(&source, LOAD);
        for (tag, vr, value) in [
            (0x0008_0005, VR::CS, strings(charset)),
            (0x0010_0010, VR::PN, strings(&[name])),
            (0x0010_1001, VR::PN, strings(&[name, name])),
            (0x0010_1040, VR::LO, strings(&values)),
            (0x0010_2160, VR::SH, strings(&values)),
            (0x0010_4000, VR::LT, strings(&[values[0]])),
        ] {
            document.dataset.insert(TreeElement { tag, vr, value });
        }
        let bytes = write_bytes(&document, &BulkSource::None);
        assert!(bytes.windows(end.len()).any(|w| w == end), "{charset:?}");
        let check = |bytes: &[u8]| {
            let back = read_bytes(bytes, LOAD);
            for (tag, value) in [
                (0x0010_0010, strings(&[name])),
                (0x0010_1001, strings(&[name, name])),
                (0x0010_1040, strings(&values)),
                (0x0010_2160, strings(&values)),
                (0x0010_4000, strings(&[values[0]])),
            ] {
                let read = &back.dataset.get(tag).unwrap().value;
                assert_eq!(*read, value, "{charset:?} {tag:08X}");
            }
            back
        };
        let back = check(&bytes);
        assert_eq!(write_bytes(&back, &BulkSource::None), bytes, "{charset:?}");
        for format in [DicomJsonFormat::Flat, DicomJsonFormat::Standard] {
            check(&json_round_trip(&bytes, format, DicomJsonBulkDataMode::Uri).unwrap());
        }
    }
}

/// A truncated Part 10 source read through a random-access reader is an error, not a read of
/// the whole source; only File-Meta-less and deflated sources are read in full.
#[test]
fn a_truncated_random_access_source_is_an_error_not_a_full_read() {
    let bytes = std::fs::read(files_dir().join("mr_small.dcm")).unwrap();
    // the PixelData element header is complete, its 8192-byte value runs past the end
    let truncated = &bytes[..1600];
    for options in ALL_OPTIONS {
        let mut counting = CountingReader {
            inner: Cursor::new(truncated),
            bytes_read: 0,
            furthest: 0,
        };
        let error = read_dataset_document(DicomSource::Seekable(&mut counting), options)
            .expect_err("truncated");
        assert_eq!(
            error.kind,
            super::api_error::ApiErrorKind::InvalidDicom,
            "{options:?}"
        );
        let mut cursor = Cursor::new(truncated);
        let json = super::dataset_api::source_to_dicom_json(
            DicomSource::Seekable(&mut cursor),
            &Default::default(),
        );
        assert!(json.is_err());
    }
    // the documented full reads still work through the same source kind
    for name in ["deflated.dcm", "nometa_explicit_le.dcm"] {
        let bytes = std::fs::read(files_dir().join(name)).unwrap();
        let mut cursor = Cursor::new(&bytes[..]);
        let document = read_dataset_document(DicomSource::Seekable(&mut cursor), UNTIL).unwrap();
        assert_eq!(document, read_bytes(&bytes, UNTIL), "{name}");
    }
}

#[test]
fn write_header_keeps_the_source_transfer_syntax() {
    let bytes = std::fs::read(files_dir().join("mr_small.dcm")).unwrap();
    let mut document = read_bytes(&bytes, UNTIL);
    document.transfer_syntax_uid = "1.2.840.10008.1.2".to_owned();
    let error = write_header(&document, &BulkSource::None, &Default::default()).unwrap_err();
    assert_eq!(error.kind, super::api_error::ApiErrorKind::InvalidArgument);
    assert!(
        error.message.contains("1.2.840.10008.1.2.1"),
        "{}",
        error.message
    );
    // the whole document can still be written in another transfer syntax
    let mut out = Vec::new();
    write_document(
        &document,
        &BulkSource::Bytes(&bytes),
        &Default::default(),
        &mut out,
    )
    .unwrap();
}

#[test]
fn a_bulk_reference_outside_its_source_is_refused_before_allocating() {
    let bytes = std::fs::read(files_dir().join("mr_small.dcm")).unwrap();
    let mut document = read_bytes(&bytes, UNTIL);
    // 1 TiB: allocating it first would abort the test
    document.dataset.insert(TreeElement {
        tag: 0x0009_1010,
        vr: VR::OB,
        value: TreeValue::BulkRef(super::dataset_tree::BulkDataRef {
            offset: 0,
            length: Some(1 << 40),
        }),
    });
    let mut cursor = Cursor::new(&bytes[..]);
    for source in [
        BulkSource::Bytes(&bytes),
        BulkSource::Path(&files_dir().join("mr_small.dcm")),
        BulkSource::seekable(&mut cursor),
    ] {
        let error = write_header(&document, &source, &Default::default()).unwrap_err();
        assert_eq!(error.kind, super::api_error::ApiErrorKind::InvalidArgument);
        assert!(
            error.message.contains("outside the source"),
            "{}",
            error.message
        );
    }
    let error = write_header(&document, &BulkSource::None, &Default::default()).unwrap_err();
    assert_eq!(error.kind, super::api_error::ApiErrorKind::InvalidArgument);
}
