#[test]
fn writes_flat_json_with_source_uri_mode_for_pixeldata_bulkdatauri() {
    let source = fixture_bytes(fixture_path("dx.dcm"));
    let object = read_dicom_bytes(&source).unwrap();

    let json = write_dicom_json_with_source(&object, &source).unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();
    let pixel = &value["PixelData"];
    let uri = pixel.get("BulkDataURI").and_then(|v| v.as_str()).unwrap();
    assert!(
        uri.contains("offset=") && uri.contains("length="),
        "PixelData BulkDataURI must include offset and length, got: {}",
        uri
    );
    assert!(
        !uri.contains("tag="),
        "PixelData BulkDataURI must not fallback to tag-based URI, got: {}",
        uri
    );
}
/// Regression test for a real customer file: Deflated Explicit VR Little Endian
/// (`1.2.840.10008.1.2.1.99`) was listed in `transfer_syntax_from_uid` as "just Explicit VR LE"
/// for bulk-data-offset scanning purposes, but the dataset bytes after the (never-deflated) file
/// meta group are compressed - `locate_element_value` was scanning raw deflate bytes as if they
/// were plain DICOM element headers. This never produced a *wrong* BulkDataURI (the byte
/// comparison in `value_matches` essentially never coincidentally matches compressed data), so
/// it silently degraded to InlineBinary for every bulk element in every deflated file - a
/// correct but confusingly silent fallback, and one that wastefully "scanned" obviously-bogus
/// pseudo-headers first. `transfer_syntax_from_uid` now deliberately errors on the deflated UID,
/// which makes the fallback immediate and self-documented instead of accidental. There is no
/// file-byte-offset that could ever validly address into decompressed content, so InlineBinary
/// is correct here, not just a workaround - see that function's doc comment for the full
/// reasoning.
#[test]
fn deflated_transfer_syntax_falls_back_to_inline_binary_for_bulk_data() {
    let source = fixture_bytes(fixture_path("deflated.dcm"));
    let object = read_dicom_bytes(&source).unwrap();
    assert_eq!(
        object.meta().transfer_syntax().trim_end_matches('\0'),
        "1.2.840.10008.1.2.1.99"
    );

    let json = write_dicom_json_with_source(&object, &source).unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();
    let pixel = &value["PixelData"];
    assert!(
        pixel.get("BulkDataURI").is_none(),
        "a deflated dataset has no valid file-byte-offset for BulkDataURI"
    );
    let inline = pixel["InlineBinary"]
        .as_str()
        .expect("PixelData should fall back to InlineBinary");

    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use base64::Engine as _;
    let decoded = BASE64_STANDARD.decode(inline).unwrap();
    let expected = object
        .element(dcmnorm_dictionary::tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .to_vec();
    assert_eq!(
        decoded, expected,
        "InlineBinary must still carry the real pixel data, not garbage"
    );
}

#[test]
fn writes_flat_json_with_source_uri_mode_for_large_meta_without_part10_header() {
    let source = fixture_bytes(repo_root_path("nometa.dcm"));
    let object = read_dicom_bytes(&source).unwrap();

    // Synthesize a large meta field (simulate >32B value)
    use dcmnorm_core::value::PrimitiveValue;
    use dcmnorm_core::DataElement;
    use dcmnorm_dictionary::tags;
    let big_bytes = vec![0xAB; 64];
    let mut object = object;
    object.put(DataElement::new(
        tags::IMPLEMENTATION_VERSION_NAME,
        dcmnorm_core::VR::SH,
        PrimitiveValue::from(big_bytes.clone()),
    ));

    let json = write_dicom_json_with_source(&object, &source).unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();
    let meta = &value["ImplementationVersionName"];
    assert!(
        meta.get("BulkDataURI").is_none(),
        "non-bulk meta should not emit offsetless BulkDataURI"
    );
}

#[test]
fn writes_flat_json_with_source_uri_mode_for_nometa_pixeldata_uses_offset_length() {
    let source = fixture_bytes(repo_root_path("nometa.dcm"));
    let object = read_dicom_bytes(&source).unwrap();

    let json = write_dicom_json_with_source(&object, &source).unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();
    let uri = value["PixelData"]["BulkDataURI"].as_str().unwrap();

    assert!(uri.contains("offset="), "missing offset in URI: {uri}");
    assert!(uri.contains("length="), "missing length in URI: {uri}");
    assert!(!uri.contains("tag="), "unexpected tag-based URI: {uri}");
}

#[test]
fn writes_flat_json_with_source_uri_mode_for_nested_bulk_value() {
    let mut source = fixture_bytes(fixture_path("dx.dcm"));
    let nested_payload = vec![0x5A; 64];
    append_nested_icc_profile_sequence(&mut source, &nested_payload);

    let object = read_dicom_bytes(&source).unwrap();
    let json = write_dicom_json_with_source(&object, &source).unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();

    let icc = &value["OpticalPathSequence"][0]["ICCProfile"];
    let uri = icc["BulkDataURI"]
        .as_str()
        .expect("nested ICCProfile should emit BulkDataURI");
    assert!(uri.contains("offset="), "missing offset in URI: {uri}");
    assert!(uri.contains("length="), "missing length in URI: {uri}");
    assert!(
        icc["InlineBinary"].is_null(),
        "nested ICCProfile should not fallback to InlineBinary"
    );
}

/// Regression: a nested bulk value larger than the byte-content fallback's needle cap
/// (`MAX_MATCH_NEEDLE_LEN`, 64 KiB) - e.g. a whole-slide image's ~140 KB ICCProfile inside
/// OpticalPathSequence - was only ever findable by that fallback, since the tag scan never
/// descended into sequence items, so it silently degraded to InlineBinary.
#[test]
fn writes_flat_json_with_source_uri_mode_for_large_nested_bulk_value() {
    let mut source = fixture_bytes(fixture_path("dx.dcm"));
    let nested_payload: Vec<u8> = (0..150_000u32).map(|i| (i % 251) as u8).collect();
    append_nested_icc_profile_sequence(&mut source, &nested_payload);

    let object = read_dicom_bytes(&source).unwrap();
    let json = write_dicom_json_with_source(&object, &source).unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();

    let icc = &value["OpticalPathSequence"][0]["ICCProfile"];
    assert!(
        icc["InlineBinary"].is_null(),
        "large nested ICCProfile should not fallback to InlineBinary"
    );
    let uri = icc["BulkDataURI"]
        .as_str()
        .expect("large nested ICCProfile should emit BulkDataURI");
    let (offset, length) = parse_offset_length(uri);
    assert_eq!(&source[offset..offset + length], nested_payload.as_slice());

    // Top-level bulk data is unaffected.
    let (pixel_offset, pixel_length) =
        parse_offset_length(value["PixelData"]["BulkDataURI"].as_str().unwrap());
    assert!(pixel_offset + pixel_length <= source.len());
}

/// Same as above, against a real whole-slide image whose OpticalPathSequence carries a
/// ~142 KB ICCProfile in a defined-length sequence.
#[test]
fn writes_flat_json_with_source_uri_mode_for_wsi_nested_icc_profile() {
    let source = fixture_bytes(fixture_path("wsi.dcm"));
    let object = read_dicom_bytes(&source).unwrap();
    let json = write_dicom_json_with_source(&object, &source).unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();

    let icc = &value["OpticalPathSequence"][0]["ICCProfile"];
    assert!(
        icc["InlineBinary"].is_null(),
        "wsi ICCProfile fell back to InlineBinary"
    );
    let (offset, length) = parse_offset_length(icc["BulkDataURI"].as_str().unwrap());
    assert!(
        length > 64 * 1024,
        "expected a large ICC profile, got {length} bytes"
    );
    // An ICC profile header carries the "acsp" signature at byte 36.
    assert_eq!(&source[offset + 36..offset + 40], b"acsp");
}

fn parse_offset_length(uri: &str) -> (usize, usize) {
    let param = |name: &str| -> usize {
        uri.split(['?', '&'])
            .find_map(|kv| kv.strip_prefix(name)?.strip_prefix('='))
            .unwrap_or_else(|| panic!("missing {name} in URI: {uri}"))
            .parse()
            .unwrap()
    };
    (param("offset"), param("length"))
}

#[test]
fn reads_element_with_nonstandard_ambiguous_vr_shorthand_as_unsigned_short() {
    // Some vendor DICOM writers emit their own internal "ambiguous VR"
    // placeholder ("xs" meaning "US or SS") literally into the file instead
    // of resolving it against PixelRepresentation. Regression test for a
    // real customer file that failed with "Could not read data set token".
    let mut source = fixture_bytes(fixture_path("dx.dcm"));
    let tag = Tag(0x0028, 0x0107); // LargestImagePixelValue
    append_explicit_vr_header(&mut source, tag, *b"xs", 2);
    source.extend_from_slice(&4017u16.to_le_bytes());

    let object = read_dicom_bytes(&source).unwrap();
    let element = object.element(tag).unwrap();
    assert_eq!(element.header().vr(), VR::US);
    assert_eq!(element.to_int::<u16>().unwrap(), 4017);
}

#[test]
fn reads_element_with_nonstandard_ambiguous_vr_shorthand_ox_as_other_word() {
    // "ox" (dcmjs shorthand for "OB or OW") is long-form like the VR it
    // stands in for, so unlike "xs" it was never actually parse-breaking via
    // the VR::UN fallback (UN is also long-form) - this just locks in
    // VR-reporting consistency with dcmjs's own resolution.
    let mut source = fixture_bytes(fixture_path("dx.dcm"));
    let tag = Tag(0x0028, 0x9999); // undefined public tag, used only to carry the raw VR bytes
    let payload = [0xAB, 0xCD, 0xEF, 0x01];
    append_explicit_vr_header(&mut source, tag, *b"ox", payload.len() as u32);
    source.extend_from_slice(&payload);

    let object = read_dicom_bytes(&source).unwrap();
    let element = object.element(tag).unwrap();
    assert_eq!(element.header().vr(), VR::OW);
}

/// The VRs "xs" and "lt" of some writers, in the length forms they may take: what follows is read.
#[test]
fn reads_on_after_a_vr_that_dicom_does_not_have() {
    let short =
        |vr: [u8; 2], value: &[u8]| [&vr[..], &(value.len() as u16).to_le_bytes(), value].concat();
    let long = |vr: [u8; 2], value: &[u8]| {
        [&vr[..], &[0, 0], &(value.len() as u32).to_le_bytes(), value].concat()
    };
    // Also as long as a real lookup table of 4096 entries: read as a long length, it swallows the rest.
    let values = [2, 16, 8192].map(|n| (0..n).map(|i| (i * 7 + 1) as u8).collect::<Vec<u8>>());
    let mut failed = Vec::new();
    for (name, value, element) in values.iter().flat_map(|value| {
        [
            ("xs short", value, short(*b"xs", value)),
            ("xs long", value, long(*b"xs", value)),
            ("xs short empty", value, short(*b"xs", &[])),
            ("lt short", value, short(*b"lt", value)),
            ("lt long", value, long(*b"lt", value)),
            ("lt short empty", value, short(*b"lt", &[])),
            ("lt long empty", value, long(*b"lt", &[])),
            ("?? short", value, short(*b"??", value)),
        ]
    }) {
        // No "US or SS" value is that long, and its length looks like the tag after an empty one.
        if name == "xs long" && value.len() == 8192 {
            continue;
        }
        let mut source = fixture_bytes(fixture_path("dx.dcm"));
        source.extend_from_slice(&[0x28, 0x00, 0x06, 0x30]); // LUT Data
        source.extend_from_slice(&element);
        append_explicit_vr_header(&mut source, Tag(0x0040, 0xA30A), *b"DS", 2);
        source.extend_from_slice(b"7 ");
        let read = read_dicom_bytes(&source).ok().and_then(|object| {
            let after = object
                .element(Tag(0x0040, 0xA30A))
                .ok()?
                .to_int::<u16>()
                .ok()?;
            let bytes = object
                .element(Tag(0x0028, 0x3006))
                .ok()?
                .to_bytes()
                .ok()?
                .to_vec();
            Some((after, bytes))
        });
        let wanted = if name.ends_with("empty") {
            vec![]
        } else {
            value.to_vec()
        };
        if read != Some((7, wanted)) {
            failed.push((
                name,
                value.len(),
                read.map(|(after, bytes)| (after, bytes.len())),
            ));
        }
    }
    assert!(failed.is_empty(), "{failed:?}");
}

/// The same inside items, where delimiters and the ends of items and sequences follow an empty element; the values get the
/// VR of the dictionary, also in a saved copy.
#[test]
fn a_vr_that_dicom_does_not_have_is_replaced_by_the_one_of_the_dictionary() {
    let sequence = Tag(0x0028, 0x3010); // VOI LUT Sequence
    let empty = [&[0x28, 0x00, 0x06, 0x30][..], b"lt", &[0, 0]].concat();
    let mut source = fixture_bytes(fixture_path("dx.dcm"));
    // Implicit sizes: an item that ends with the empty element, twice.
    append_explicit_vr_header(&mut source, sequence, *b"SQ", 32);
    for _ in 0..2 {
        append_item_header(&mut source, 8);
        source.extend_from_slice(&empty);
    }
    append_explicit_vr_header(&mut source, Tag(0x0040, 0xA730), *b"SQ", u32::MAX);
    append_item_header(&mut source, u32::MAX);
    source.extend_from_slice(&empty);
    append_item_delimitation(&mut source);
    append_sequence_delimitation(&mut source);
    for (element, vr, value) in [
        (0x0002, b"lt", &[9u8, 0][..]), // a private element
        (0x0004, b"zz", &[1, 2, 3, 4]),
    ] {
        append_tag_and(&mut source, Tag(0x0041, element), *vr, value);
    }
    // At the very end of the file.
    source.extend_from_slice(&[0x50, 0x00, 0x04, 0x00]);
    source.extend_from_slice(b"xs\0\0");

    let object = read_dicom_bytes(&source).unwrap();
    let copy = {
        let mut object = object.clone();
        read_dicom_bytes(write_dicom_bytes(&mut object).unwrap()).unwrap()
    };
    for object in [&object, &copy] {
        let items = object.element(sequence).unwrap().items().unwrap();
        assert_eq!(items.len(), 2);
        for item in items {
            let lut = item.element(Tag(0x0028, 0x3006)).unwrap();
            assert_eq!((lut.vr(), lut.to_bytes().unwrap().len()), (VR::OW, 0));
        }
        let content = object.element(Tag(0x0040, 0xA730)).unwrap();
        assert_eq!(content.items().unwrap().len(), 1);
        let private = object.element(Tag(0x0041, 0x0002)).unwrap();
        assert_eq!(private.vr(), VR::UN);
        assert_eq!(private.to_bytes().unwrap()[..], [9, 0]);
        assert_eq!(
            object
                .element(Tag(0x0041, 0x0004))
                .unwrap()
                .to_bytes()
                .unwrap()[..],
            [1, 2, 3, 4]
        );
        let last = object.element(Tag(0x0050, 0x0004)).unwrap();
        assert_eq!(last.to_bytes().unwrap().len(), 0);
    }
}

/// A short-form element with any two bytes as its VR.
fn append_tag_and(bytes: &mut Vec<u8>, tag: Tag, vr: [u8; 2], value: &[u8]) {
    bytes.extend_from_slice(&tag.group().to_le_bytes());
    bytes.extend_from_slice(&tag.element().to_le_bytes());
    bytes.extend_from_slice(&vr);
    bytes.extend_from_slice(&(value.len() as u16).to_le_bytes());
    bytes.extend_from_slice(value);
}

fn append_nested_icc_profile_sequence(bytes: &mut Vec<u8>, payload: &[u8]) {
    let sequence_tag = Tag(0x0048, 0x0105); // OpticalPathSequence
    let icc_profile_tag = Tag(0x0028, 0x2000); // ICCProfile

    append_explicit_vr_header(bytes, sequence_tag, *b"SQ", u32::MAX);
    append_item_header(bytes, u32::MAX);
    append_explicit_vr_header(bytes, icc_profile_tag, *b"OB", payload.len() as u32);
    bytes.extend_from_slice(payload);
    append_item_delimitation(bytes);
    append_sequence_delimitation(bytes);
}

fn append_explicit_vr_header(bytes: &mut Vec<u8>, tag: Tag, vr: [u8; 2], len: u32) {
    bytes.extend_from_slice(&tag.group().to_le_bytes());
    bytes.extend_from_slice(&tag.element().to_le_bytes());
    bytes.extend_from_slice(&vr);

    if uses_32_bit_vr_length(vr) {
        bytes.extend_from_slice(&[0, 0]);
        bytes.extend_from_slice(&len.to_le_bytes());
    } else {
        bytes.extend_from_slice(&(len as u16).to_le_bytes());
    }
}

fn append_item_header(bytes: &mut Vec<u8>, len: u32) {
    bytes.extend_from_slice(&0xFFFEu16.to_le_bytes());
    bytes.extend_from_slice(&0xE000u16.to_le_bytes());
    bytes.extend_from_slice(&len.to_le_bytes());
}

fn append_item_delimitation(bytes: &mut Vec<u8>) {
    bytes.extend_from_slice(&0xFFFEu16.to_le_bytes());
    bytes.extend_from_slice(&0xE00Du16.to_le_bytes());
    bytes.extend_from_slice(&0u32.to_le_bytes());
}

fn append_sequence_delimitation(bytes: &mut Vec<u8>) {
    bytes.extend_from_slice(&0xFFFEu16.to_le_bytes());
    bytes.extend_from_slice(&0xE0DDu16.to_le_bytes());
    bytes.extend_from_slice(&0u32.to_le_bytes());
}

fn uses_32_bit_vr_length(vr: [u8; 2]) -> bool {
    matches!(
        &vr,
        b"OB"
            | b"OD"
            | b"OF"
            | b"OL"
            | b"OV"
            | b"OW"
            | b"SQ"
            | b"UC"
            | b"UR"
            | b"UT"
            | b"UN"
            | b"ox"
    )
}

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use dcmnorm_core::{dicom_value, DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_dictionary::uids;
use dcmnorm_object::InMemDicomObject;
use serde_json::Value as JsonValue;

use super::dimse::build_move_identifier;
use super::scp::scp_safe_path_component;
use super::{association_info_json, AssociationInfo, FindJsonNaming};
use super::{
    build_volume, detect_jpeg2000_backend_from_search_path, dicom_file_to_json, echo_scu, find_scu,
    kakadu_ffi_enabled, list_transfer_syntax_support, move_scu, overlay_planes,
    pack_dicom_frame_stack_texture, pack_dicom_frame_texture, parse_attribute_override,
    probe_dicom_file_for_sop_class_uid, read_dicom_bytes, read_dicom_file,
    read_dicom_file_deferring_bulk_data, read_dicom_file_for_frame, read_dicom_json,
    read_dicom_json_full, read_dicom_json_full_with_source, read_dicom_json_with_options,
    read_dicom_json_with_source, read_dicom_reader_for_frame,
    redact_dicom_pixels_to_transfer_syntax, remove_attribute, render_all_dicom_video_frames,
    render_dicom_frame, set_attribute, start_scp, store_scu, transcode_dcmnorm_object,
    transcode_dicom_bytes, write_dataset_as_dicom_file, write_dicom_bytes, write_dicom_file,
    write_dicom_json, write_dicom_json_full, write_dicom_json_full_with_source,
    write_dicom_json_with_options, write_dicom_json_with_source, BoundingBox, BoxLength,
    CancelMode, CancelSignal, ContentKind, DicomJsonBulkDataMode, DicomJsonFormat,
    DicomJsonKeyStyle, DicomJsonReadOptions, DicomJsonWriteOptions, DicomScp, DimseError,
    DimseLogger, EchoScuOptions, FindScuOptions, Jpeg2000Backend, MoveScuOptions,
    QueryRetrieveLevel, RenderError, RenderOutputFormat, RenderPipelineOptions, ScpHandlers,
    ScpOptions, StoreScuOptions, TextureCompression, TextureExportError, VolumeError,
};
#[cfg(feature = "render")]
use super::{reformat_plane, Interpolation, PlaneParams, SlabProjection};

#[test]
fn set_attribute_writes_media_storage_sop_class_uid_to_meta_not_dataset() {
    let source = fixture_bytes(fixture_path("dx.dcm"));
    let mut object = read_dicom_bytes(&source).unwrap();

    let (tag, vr, value) =
        parse_attribute_override("MediaStorageSOPClassUID=1.2.840.10008.5.1.4.1.1.7").unwrap();
    set_attribute(&mut object, tag, vr, value).unwrap();

    assert_eq!(
        object.meta().media_storage_sop_class_uid,
        "1.2.840.10008.5.1.4.1.1.7",
        "set_attribute should update the real File Meta Information group"
    );
    assert!(
        object.element(tags::MEDIA_STORAGE_SOP_CLASS_UID).is_err(),
        "MediaStorageSOPClassUID must not also leak into the dataset"
    );
}

#[test]
fn set_attribute_writes_media_storage_sop_instance_uid_to_meta() {
    let source = fixture_bytes(fixture_path("dx.dcm"));
    let mut object = read_dicom_bytes(&source).unwrap();

    let (tag, vr, value) =
        parse_attribute_override("MediaStorageSOPInstanceUID=1.2.840.10008.114051.1.2.3.4.5")
            .unwrap();
    set_attribute(&mut object, tag, vr, value).unwrap();

    assert_eq!(
        object.meta().media_storage_sop_instance_uid,
        "1.2.840.10008.114051.1.2.3.4.5"
    );
    assert!(object
        .element(tags::MEDIA_STORAGE_SOP_INSTANCE_UID)
        .is_err());
}

#[test]
fn set_attribute_rejects_unsettable_meta_elements() {
    let source = fixture_bytes(fixture_path("dx.dcm"));
    let mut object = read_dicom_bytes(&source).unwrap();
    let original_transfer_syntax = object.meta().transfer_syntax.clone();

    // TransferSyntaxUID is deliberately not settable through this path: doing
    // so would desync the meta value from the dataset's actual pixel
    // encoding, since set_attribute never transcodes pixel data.
    let (tag, vr, value) =
        parse_attribute_override("TransferSyntaxUID=1.2.840.10008.1.2.1").unwrap();
    let result = set_attribute(&mut object, tag, vr, value);

    assert!(result.is_err());
    assert_eq!(object.meta().transfer_syntax, original_transfer_syntax);
}

#[test]
fn set_attribute_still_writes_dataset_elements() {
    let source = fixture_bytes(fixture_path("dx.dcm"));
    let mut object = read_dicom_bytes(&source).unwrap();

    let (tag, vr, value) = parse_attribute_override("PatientName=DOE^JOHN").unwrap();
    set_attribute(&mut object, tag, vr, value).unwrap();

    assert_eq!(
        object
            .element(tags::PATIENT_NAME)
            .unwrap()
            .to_str()
            .unwrap(),
        "DOE^JOHN"
    );
}

#[test]
fn remove_attribute_clears_media_storage_sop_instance_uid() {
    let source = fixture_bytes(fixture_path("dx.dcm"));
    let mut object = read_dicom_bytes(&source).unwrap();
    assert!(!object.meta().media_storage_sop_instance_uid.is_empty());

    let was_present = remove_attribute(&mut object, tags::MEDIA_STORAGE_SOP_INSTANCE_UID);

    assert!(was_present, "the tag was present before removal");
    assert!(
        object.meta().media_storage_sop_instance_uid.is_empty(),
        "remove_attribute should clear the real File Meta Information field"
    );
}

#[test]
fn remove_attribute_on_absent_meta_field_reports_not_present() {
    let source = fixture_bytes(fixture_path("dx.dcm"));
    let mut object = read_dicom_bytes(&source).unwrap();
    remove_attribute(&mut object, tags::MEDIA_STORAGE_SOP_INSTANCE_UID);

    let was_present_second_time =
        remove_attribute(&mut object, tags::MEDIA_STORAGE_SOP_INSTANCE_UID);

    assert!(!was_present_second_time);
}

#[test]
fn remove_attribute_still_removes_dataset_elements() {
    let source = fixture_bytes(fixture_path("dx.dcm"));
    let mut object = read_dicom_bytes(&source).unwrap();
    assert!(object.element(tags::PATIENT_NAME).is_ok());

    let was_present = remove_attribute(&mut object, tags::PATIENT_NAME);

    assert!(was_present);
    assert!(object.element(tags::PATIENT_NAME).is_err());
}

const PRIVATE_TAG: Tag = Tag(0x0013, 0x1010);
const EXPLICIT_VR_BIG_ENDIAN_UID: &str = "1.2.840.10008.1.2.2";
const JPEG_2000_IMAGE_COMPRESSION_UID: &str = "1.2.840.10008.1.2.4.91";

#[test]
fn transcodes_rle_ybr_full_preserving_photometric_interpretation() {
    let Some(path) = optional_repo_fixture_path("test.dcm") else {
        return;
    };
    let source = read_dicom_file(path).unwrap();
    let transcoded = transcode_dcmnorm_object(&source, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();

    let photometric = transcoded
        .element(tags::PHOTOMETRIC_INTERPRETATION)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();
    assert_eq!(photometric, "YBR_FULL");

    let planar = transcoded
        .element(tags::PLANAR_CONFIGURATION)
        .unwrap()
        .uint16()
        .unwrap();
    assert_eq!(planar, 0);
}

#[cfg(feature = "render")]
#[test]
fn renders_rle_ybr_full_without_pink_cast() {
    let Some(path) = optional_repo_fixture_path("test.dcm") else {
        return;
    };
    let source = read_dicom_file(path).unwrap();
    let rendered = render_dicom_frame(
        &source,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();

    let image = image::load_from_memory(&rendered.bytes).unwrap().to_rgb8();
    let first = image.get_pixel(0, 0).0;

    // Top-left pixel is background and should render near black, not cyan/magenta.
    assert!(first[0] <= 5, "expected low red channel, got {}", first[0]);
    assert!(
        first[1] <= 5,
        "expected low green channel, got {}",
        first[1]
    );
    assert!(first[2] <= 5, "expected low blue channel, got {}", first[2]);
}

#[test]
fn reads_dicom_file_fixture() {
    let object = read_dicom_file(fixture_path("dx.dcm")).unwrap();

    assert_eq!(
        object.element(tags::MODALITY).unwrap().to_str().unwrap(),
        "DX"
    );
    assert!(object.element(tags::PIXEL_DATA).is_ok());
}

#[test]
fn reads_dicom_file_without_part10_header() {
    let object = read_dicom_file(repo_root_path("nometa.dcm")).unwrap();

    assert_eq!(
        object.element(tags::MODALITY).unwrap().to_str().unwrap(),
        "DX"
    );
}

#[test]
fn probes_dicom_file_with_part10_header() {
    let is_valid = probe_dicom_file_for_sop_class_uid(fixture_path("dx.dcm")).unwrap();
    assert!(is_valid);
}

#[test]
fn probes_deflated_dicom_file() {
    let is_valid = probe_dicom_file_for_sop_class_uid(fixture_path("deflated.dcm")).unwrap();
    assert!(is_valid);
    assert!(super::check_dicom_bytes(include_bytes!(
        "../../test/files/deflated.dcm"
    )));
}

#[test]
fn probes_dicom_file_without_part10_header() {
    let is_valid = probe_dicom_file_for_sop_class_uid(repo_root_path("nometa.dcm")).unwrap();
    assert!(is_valid);
}

#[test]
fn probe_rejects_non_dicom_file() {
    let is_valid = probe_dicom_file_for_sop_class_uid(fixture_path("notdicom.txt")).unwrap();
    assert!(!is_valid);
}

#[test]
fn probe_rejects_directory_path() {
    let is_valid = probe_dicom_file_for_sop_class_uid(fixture_path(""))
        .expect("directory metadata should be readable");
    assert!(!is_valid);
}

#[test]
fn remove_private_tags_removes_all_private_tags() {
    let mut object = read_dicom_bytes(include_bytes!("../../test/files/dx.dcm")).unwrap();

    let private_tag = Tag(0x0013, 0x1010);
    object.put(DataElement::new(
        private_tag,
        VR::LO,
        PrimitiveValue::from("PRIVATE"),
    ));

    let standard_tag = tags::PATIENT_NAME;
    object.put(DataElement::new(
        standard_tag,
        VR::PN,
        PrimitiveValue::from("John^Doe"),
    ));

    super::remove_private_tags_inplace(&mut object);

    assert!(
        object.element(private_tag).is_err(),
        "private tag was not removed"
    );
    assert_eq!(
        object.element(standard_tag).unwrap().to_str().unwrap(),
        "John^Doe"
    );
}

#[test]
fn writes_dicom_file_fixture_round_trip() {
    let mut original = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let output_path = temp_file_path("dicom-file-roundtrip");

    write_dicom_file(&mut original, &output_path).unwrap();
    let roundtrip = read_dicom_file(&output_path).unwrap();

    assert_core_fields_match(&original, &roundtrip);

    fs::remove_file(output_path).unwrap();
}

#[test]
fn reads_dicom_bytes_fixture() {
    let bytes = fixture_bytes(fixture_path("dx.dcm"));
    let object = read_dicom_bytes(&bytes).unwrap();

    assert_eq!(
        object.element(tags::MODALITY).unwrap().to_str().unwrap(),
        "DX"
    );
    assert!(object.element(tags::PIXEL_DATA).is_ok());
}

#[test]
fn writes_dicom_bytes_fixture_round_trip() {
    let mut original = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let bytes = write_dicom_bytes(&mut original).unwrap();
    let roundtrip = read_dicom_bytes(&bytes).unwrap();

    assert_core_fields_match(&original, &roundtrip);
}

#[test]
fn writes_dicom_file_with_explicit_length_nested_sequences_stays_readable() {
    // sr.dcm encodes its ContentSequence and nested CONTAINER/CONTAINS items
    // with explicit (defined) lengths rather than undefined-length
    // delimiters, and its file meta group omits MediaStorageSOPClassUID and
    // MediaStorageSOPInstanceUID (they get inferred from the data set on
    // read). Editing and rewriting such a file must still produce a fully
    // parseable data set, not just one that passes a shallow SOP Class UID
    // probe.
    let mut object = read_dicom_file(fixture_path("sr.dcm")).unwrap();
    object.put_str(tags::PATIENT_NAME, dcmnorm_core::VR::PN, "TEST");

    let bytes = write_dicom_bytes(&mut object).unwrap();
    let roundtrip = read_dicom_bytes(&bytes).unwrap();

    assert_eq!(
        roundtrip
            .element(tags::PATIENT_NAME)
            .unwrap()
            .to_str()
            .unwrap(),
        "TEST"
    );
    assert_eq!(
        roundtrip
            .element(tags::CONTENT_SEQUENCE)
            .unwrap()
            .items()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn writes_flat_json_with_inline_binary_by_default() {
    let object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let json_text = write_dicom_json(&object).unwrap();
    let json: JsonValue = serde_json::from_str(&json_text).unwrap();

    assert_eq!(json["Modality"], JsonValue::String("DX".to_owned()));
    assert!(json["PixelData"]["InlineBinary"].is_string());
    assert_eq!(json["00131010"]["vr"], JsonValue::String("LO".to_owned()));
    assert!(json["00131010"]["Value"].is_string());

    let roundtrip = read_dicom_json(&json_text).unwrap();
    assert_core_fields_match(&object, &roundtrip);
    assert_eq!(roundtrip.element(PRIVATE_TAG).unwrap().vr(), VR::LO);
}

#[test]
fn writes_flat_json_keys_as_hex_when_requested() {
    let object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let json_text = write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            key_style: DicomJsonKeyStyle::Hex,
            ..DicomJsonWriteOptions::default()
        },
    )
    .unwrap();
    let json: JsonValue = serde_json::from_str(&json_text).unwrap();

    assert_eq!(json["00080060"], JsonValue::String("DX".to_owned()));
    assert_eq!(json["00131010"]["vr"], JsonValue::String("LO".to_owned()));
    assert_eq!(
        json["00020010"],
        JsonValue::String("1.2.840.10008.1.2.1".to_owned())
    );

    let roundtrip = read_dicom_json(&json_text).unwrap();
    assert_core_fields_match(&object, &roundtrip);
    assert_eq!(
        roundtrip.meta().transfer_syntax(),
        object.meta().transfer_syntax()
    );
}

#[test]
fn writes_and_reads_flat_json_with_bulk_data_uri() {
    let source = fixture_bytes(fixture_path("dx.dcm"));
    let original = read_dicom_bytes(&source).unwrap();
    let json = write_dicom_json_with_source(&original, &source).unwrap();
    let value: JsonValue = serde_json::from_str(&json).unwrap();

    assert!(value["FileMetaInformationVersion"]["InlineBinary"].is_string());
    assert!(value["FileMetaInformationVersion"]["BulkDataURI"].is_null());
    let pixel_uri = value["PixelData"]["BulkDataURI"].as_str().unwrap();
    assert!(pixel_uri.contains("offset="));
    assert!(pixel_uri.contains("length="));

    let roundtrip = read_dicom_json_with_source(&json, &source).unwrap();
    assert_core_fields_match(&original, &roundtrip);
    assert_eq!(
        original
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .len(),
        roundtrip
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .len(),
    );
}

#[test]
fn reads_flat_json_with_file_bulk_data_uri_without_source() {
    let source_path = fixture_path("dx.dcm");
    let source = fixture_bytes(source_path.clone());
    let original = read_dicom_bytes(&source).unwrap();

    let canonical = source_path.canonicalize().unwrap();
    let uri_base = format!(
        "file://{}",
        canonical
            .to_string_lossy()
            .replace('%', "%25")
            .replace(' ', "%20")
    );

    let json = write_dicom_json_with_options(
        &original,
        DicomJsonWriteOptions {
            bulk_data_mode: DicomJsonBulkDataMode::Uri,
            bulk_data_source: Some(&source),
            bulk_data_uri_base: Some(uri_base.as_str()),
            ..DicomJsonWriteOptions::default()
        },
    )
    .unwrap();

    let roundtrip = read_dicom_json(&json).unwrap();
    assert_core_fields_match(&original, &roundtrip);
    assert_eq!(
        original
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .len(),
        roundtrip
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .len(),
    );
}

fn icc_bytes(object: &dcmnorm_object::DefaultDicomObject) -> Vec<u8> {
    let sequence_tag = Tag(0x0048, 0x0105); // OpticalPathSequence
    let icc_profile_tag = Tag(0x0028, 0x2000); // ICCProfile

    let dcmnorm_core::value::Value::Sequence(sequence) =
        object.element(sequence_tag).unwrap().value()
    else {
        panic!("OpticalPathSequence did not decode as a sequence");
    };

    sequence.items()[0]
        .element(icc_profile_tag)
        .unwrap()
        .to_bytes()
        .unwrap()
        .into_owned()
}

#[test]
fn reads_json_with_bulk_data_source_and_separate_file_bulk_data_uri_together() {
    // Regression test for resolve_bulk_data_uri_with_optional_source: it must
    // check a "file://" BulkDataURI before falling back to bulk_data_source,
    // not the other way around, so a document can reference bulk data from
    // more than one place in the same read - some elements via "?offset=..
    // &length=.." into bulk_data_source, others via their own separate
    // "file://" path. This is exactly index-file's "iw" transform's shape:
    // pre-existing elements resolved against the original .dcm, freshly
    // attached PixelData resolved from its own temp file. Getting the
    // priority backwards doesn't just miss the second file - it feeds the
    // "file://...?offset=..&length=.." URI's offset/length to the WRONG
    // buffer (bulk_data_source instead of the file it names).
    let mut source = fixture_bytes(fixture_path("dx.dcm"));
    let nested_payload = vec![0x5A; 64];
    append_nested_icc_profile_sequence(&mut source, &nested_payload);
    let original = read_dicom_bytes(&source).unwrap();

    // Both PixelData and ICCProfile come out as bare "?offset=..&length=.."
    // references into `source` (no bulk_data_uri_base given).
    let json = write_dicom_json_with_options(
        &original,
        DicomJsonWriteOptions {
            bulk_data_mode: DicomJsonBulkDataMode::Uri,
            bulk_data_source: Some(&source),
            ..DicomJsonWriteOptions::default()
        },
    )
    .unwrap();

    // Move ICCProfile's payload into its own separate file instead, referenced
    // by a "file://" BulkDataURI wholly independent of `source`.
    let icc_path = temp_file_path("dcmnorm-test-icc-separate-source");
    fs::write(&icc_path, &nested_payload).unwrap();
    let mut value: JsonValue = serde_json::from_str(&json).unwrap();
    value["OpticalPathSequence"][0]["ICCProfile"] = serde_json::json!({
        "BulkDataURI": format!(
            "file://{}?offset=0&length={}",
            icc_path.canonicalize().unwrap().to_string_lossy(),
            nested_payload.len(),
        )
    });
    let modified_json = serde_json::to_string(&value).unwrap();

    let roundtrip = read_dicom_json_with_options(
        &modified_json,
        DicomJsonReadOptions {
            format: DicomJsonFormat::Flat,
            bulk_data_source: Some(&source),
        },
    );
    fs::remove_file(&icc_path).ok();
    let roundtrip = roundtrip.unwrap();

    // PixelData still resolves against `source` ...
    assert_eq!(
        original
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .into_owned(),
        roundtrip
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .into_owned(),
    );
    // ... while ICCProfile resolves from its own separate file, not `source`.
    assert_eq!(icc_bytes(&roundtrip), nested_payload);
}

#[test]
fn reads_json_with_two_independent_file_bulk_data_uris() {
    // Two bulk elements, each referenced by its own "file://" BulkDataURI, with
    // no bulk_data_source at all - each must resolve from its own file without
    // being confused with the other's.
    let mut source = fixture_bytes(fixture_path("dx.dcm"));
    let nested_payload = vec![0x5A; 64];
    append_nested_icc_profile_sequence(&mut source, &nested_payload);
    let original = read_dicom_bytes(&source).unwrap();

    let pixel_data = original
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .into_owned();

    let pixel_path = temp_file_path("dcmnorm-test-pixeldata-separate-source");
    let icc_path = temp_file_path("dcmnorm-test-icc-separate-source-2");
    fs::write(&pixel_path, &pixel_data).unwrap();
    fs::write(&icc_path, &nested_payload).unwrap();

    let json = write_dicom_json_with_options(
        &original,
        DicomJsonWriteOptions {
            bulk_data_mode: DicomJsonBulkDataMode::InlineBinary,
            ..DicomJsonWriteOptions::default()
        },
    )
    .unwrap();
    let mut value: JsonValue = serde_json::from_str(&json).unwrap();
    value["PixelData"] = serde_json::json!({
        "BulkDataURI": format!(
            "file://{}?offset=0&length={}",
            pixel_path.canonicalize().unwrap().to_string_lossy(),
            pixel_data.len(),
        )
    });
    value["OpticalPathSequence"][0]["ICCProfile"] = serde_json::json!({
        "BulkDataURI": format!(
            "file://{}?offset=0&length={}",
            icc_path.canonicalize().unwrap().to_string_lossy(),
            nested_payload.len(),
        )
    });
    let modified_json = serde_json::to_string(&value).unwrap();

    let roundtrip = read_dicom_json_with_options(
        &modified_json,
        DicomJsonReadOptions {
            format: DicomJsonFormat::Flat,
            bulk_data_source: None,
        },
    );
    fs::remove_file(&pixel_path).ok();
    fs::remove_file(&icc_path).ok();
    let roundtrip = roundtrip.unwrap();

    assert_eq!(
        roundtrip
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .into_owned(),
        pixel_data,
    );
    assert_eq!(icc_bytes(&roundtrip), nested_payload);
}

#[test]
fn writes_flat_json_with_source_for_file_without_part10_header() {
    let source = fixture_bytes(repo_root_path("nometa.dcm"));
    let object = read_dicom_bytes(&source).unwrap();

    let json = write_dicom_json_with_source(&object, &source).unwrap();
    let value: JsonValue = serde_json::from_str(&json).unwrap();

    assert!(value["FileMetaInformationVersion"]["InlineBinary"].is_string());
    assert_eq!(
        value["Modality"],
        JsonValue::String(
            object
                .element(tags::MODALITY)
                .unwrap()
                .to_str()
                .unwrap()
                .to_string()
        )
    );
}

#[test]
fn writes_and_reads_flat_json_with_bulk_data_uri_for_ct() {
    let source = fixture_bytes(fixture_path("ct.dcm"));
    let original = read_dicom_bytes(&source).unwrap();
    let json = write_dicom_json_with_source(&original, &source).unwrap();

    let mut roundtrip = read_dicom_json_with_source(&json, &source).unwrap();
    let bytes = write_dicom_bytes(&mut roundtrip).unwrap();
    let rewritten = read_dicom_bytes(&bytes).unwrap();

    assert_eq!(
        roundtrip.meta().transfer_syntax(),
        original.meta().transfer_syntax()
    );
    assert_eq!(
        rewritten
            .element(tags::PIXEL_DATA)
            .unwrap()
            .fragments()
            .unwrap()
            .len(),
        original
            .element(tags::PIXEL_DATA)
            .unwrap()
            .fragments()
            .unwrap()
            .len(),
    );
    assert_eq!(
        rewritten
            .element(tags::REQUEST_ATTRIBUTES_SEQUENCE)
            .unwrap()
            .items()
            .unwrap()
            .len(),
        original
            .element(tags::REQUEST_ATTRIBUTES_SEQUENCE)
            .unwrap()
            .items()
            .unwrap()
            .len(),
    );
}

#[test]
fn writes_and_reads_full_json_with_inline_binary() {
    let original = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let json = write_dicom_json_full(&original).unwrap();
    let value: JsonValue = serde_json::from_str(&json).unwrap();

    assert_eq!(value["00080060"]["vr"], JsonValue::String("CS".to_owned()));
    assert_eq!(
        value["00080060"]["Keyword"],
        JsonValue::String("Modality".to_owned())
    );
    assert!(value["7FE00010"]["InlineBinary"].is_string());
    assert_eq!(value["7FE00010"]["VM"], JsonValue::Number(1.into()));

    let roundtrip = read_dicom_json_full(&json).unwrap();
    assert_core_fields_match(&original, &roundtrip);
}

#[test]
fn writes_and_reads_full_json_with_bulk_data_uri() {
    let source = fixture_bytes(fixture_path("ct.dcm"));
    let original = read_dicom_bytes(&source).unwrap();
    let json = write_dicom_json_full_with_source(&original, &source).unwrap();
    let value: JsonValue = serde_json::from_str(&json).unwrap();

    assert!(value["00020001"]["InlineBinary"].is_string());
    assert!(value["00020001"]["BulkDataURI"].is_null());
    let pixel_uri = value["7FE00010"]["BulkDataURI"].as_str().unwrap();
    assert!(pixel_uri.contains("offset="));
    assert!(pixel_uri.contains("length="));
    assert_eq!(
        value["7FE00010"]["Keyword"],
        JsonValue::String("PixelData".to_owned())
    );

    let roundtrip = read_dicom_json_full_with_source(&json, &source).unwrap();
    assert_eq!(
        original.element(tags::MODALITY).unwrap().to_str().unwrap(),
        roundtrip.element(tags::MODALITY).unwrap().to_str().unwrap(),
    );
    assert_eq!(
        original
            .element(tags::PIXEL_DATA)
            .unwrap()
            .fragments()
            .unwrap()
            .len(),
        roundtrip
            .element(tags::PIXEL_DATA)
            .unwrap()
            .fragments()
            .unwrap()
            .len(),
    );
    assert_eq!(
        original.meta().transfer_syntax(),
        roundtrip.meta().transfer_syntax()
    );
}

#[test]
fn writes_full_json_with_source_uri_mode_for_nested_bulk_value() {
    let mut source = fixture_bytes(fixture_path("dx.dcm"));
    let nested_payload = vec![0x5A; 64];
    append_nested_icc_profile_sequence(&mut source, &nested_payload);

    let object = read_dicom_bytes(&source).unwrap();
    let json = write_dicom_json_full_with_source(&object, &source).unwrap();
    let value: JsonValue = serde_json::from_str(&json).unwrap();

    let icc = &value["00480105"]["Value"][0]["00282000"];
    let uri = icc["BulkDataURI"]
        .as_str()
        .expect("nested ICCProfile should emit BulkDataURI in standard JSON too");
    assert!(uri.contains("offset="), "missing offset in URI: {uri}");
    assert!(uri.contains("length="), "missing length in URI: {uri}");
    assert!(
        icc["InlineBinary"].is_null(),
        "nested ICCProfile should not fallback to InlineBinary"
    );

    let roundtrip = read_dicom_json_full_with_source(&json, &source).unwrap();
    let optical_path = roundtrip
        .element(Tag(0x0048, 0x0105))
        .unwrap()
        .items()
        .unwrap();
    let icc_profile = optical_path[0].element(Tag(0x0028, 0x2000)).unwrap();
    assert_eq!(icc_profile.to_bytes().unwrap().into_owned(), nested_payload);
}

#[test]
fn writes_and_reads_full_json_pn_with_ideographic_and_phonetic() {
    let mut object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    object.put(DataElement::new(
        tags::PATIENT_NAME,
        VR::PN,
        PrimitiveValue::from("Yamada^Tarou=山田^太郎=やまだ^たろう"),
    ));

    let json = write_dicom_json_full(&object).unwrap();
    let value: JsonValue = serde_json::from_str(&json).unwrap();
    let name = &value["00100010"]["Value"][0];
    assert_eq!(
        name["Alphabetic"],
        JsonValue::String("Yamada^Tarou".to_owned())
    );
    assert_eq!(
        name["Ideographic"],
        JsonValue::String("山田^太郎".to_owned())
    );
    assert_eq!(
        name["Phonetic"],
        JsonValue::String("やまだ^たろう".to_owned())
    );

    let roundtrip = read_dicom_json_full(&json).unwrap();
    assert_eq!(
        roundtrip
            .element(tags::PATIENT_NAME)
            .unwrap()
            .to_str()
            .unwrap(),
        "Yamada^Tarou=山田^太郎=やまだ^たろう"
    );
}

#[test]
fn writes_and_reads_full_json_numeric_nan_and_infinity() {
    let mut object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    object.put(DataElement::new(
        Tag(0x0018, 0x9432), // ReconstructionAngle, VR FD
        VR::FD,
        PrimitiveValue::from([f64::NAN, f64::INFINITY, f64::NEG_INFINITY]),
    ));

    let json = write_dicom_json_full(&object).unwrap();
    let value: JsonValue = serde_json::from_str(&json).unwrap();
    let values = value["00189432"]["Value"].as_array().unwrap();
    assert_eq!(values[0], JsonValue::String("NaN".to_owned()));
    assert_eq!(values[1], JsonValue::String("inf".to_owned()));
    assert_eq!(values[2], JsonValue::String("-inf".to_owned()));

    let roundtrip = read_dicom_json_full(&json).unwrap();
    let restored = roundtrip
        .element(Tag(0x0018, 0x9432))
        .unwrap()
        .to_multi_float64()
        .unwrap();
    assert!(restored[0].is_nan());
    assert_eq!(restored[1], f64::INFINITY);
    assert_eq!(restored[2], f64::NEG_INFINITY);
}

#[test]
fn writes_and_reads_full_json_large_integer_falls_back_to_string() {
    let mut object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let large_value = 876_543_245_678u64;
    object.put(DataElement::new(
        Tag(0x0028, 0x9422), // PixelOffsetTableUV placeholder tag, VR UV
        VR::UV,
        PrimitiveValue::U64(vec![large_value].into()),
    ));

    let json = write_dicom_json_full(&object).unwrap();
    let value: JsonValue = serde_json::from_str(&json).unwrap();
    assert_eq!(
        value["00289422"]["Value"][0],
        JsonValue::String(large_value.to_string())
    );

    let roundtrip = read_dicom_json_full(&json).unwrap();
    assert_eq!(
        roundtrip
            .element(Tag(0x0028, 0x9422))
            .unwrap()
            .to_multi_int::<u64>()
            .unwrap()[0],
        large_value
    );
}

#[test]
fn transcodes_native_dataset_to_big_endian() {
    let original = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let mut transcoded = transcode_dcmnorm_object(&original, EXPLICIT_VR_BIG_ENDIAN_UID).unwrap();
    let bytes = write_dicom_bytes(&mut transcoded).unwrap();
    let roundtrip = read_dicom_bytes(&bytes).unwrap();

    assert_eq!(
        roundtrip.meta().transfer_syntax(),
        EXPLICIT_VR_BIG_ENDIAN_UID
    );
    assert_dataset_fields_match(&original, &roundtrip);
    assert_eq!(
        original
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .len(),
        roundtrip
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .len(),
    );
}

#[test]
fn transcodes_native_dataset_to_encapsulated_uncompressed_and_back() {
    let original = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let encapsulated = transcode_dcmnorm_object(
        &original,
        uids::ENCAPSULATED_UNCOMPRESSED_EXPLICIT_VR_LITTLE_ENDIAN,
    )
    .unwrap();
    let rehydrated =
        transcode_dcmnorm_object(&encapsulated, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();

    assert_eq!(
        encapsulated.meta().transfer_syntax(),
        uids::ENCAPSULATED_UNCOMPRESSED_EXPLICIT_VR_LITTLE_ENDIAN,
    );
    assert!(encapsulated
        .element(tags::PIXEL_DATA)
        .unwrap()
        .fragments()
        .is_some());
    assert_core_fields_match(&original, &rehydrated);
    assert_eq!(
        original
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap(),
        rehydrated
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap(),
    );
}

#[test]
fn reports_jpeg_2000_transfer_syntax_capabilities() {
    let support = list_transfer_syntax_support();
    let jpeg_2000 = support
        .iter()
        .find(|entry| entry.uid == JPEG_2000_IMAGE_COMPRESSION_UID)
        .unwrap();

    assert!(jpeg_2000.can_decode_pixel_data);
    assert!(jpeg_2000.can_encode_pixel_data);
    assert!(jpeg_2000.can_transcode_to());

    // .91 ("JPEG 2000 Image Compression", as opposed to .90 "Lossless Only") encodes lossy by
    // default - a real round trip through it should compress (fewer PixelData bytes than a
    // naive fragment-per-frame codestream would need to be lossless) and should NOT be
    // byte-identical to the source, which would indicate the "lossy" path was secretly lossless.
    let original = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let original_bytes = original
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .to_vec();

    let encoded = transcode_dcmnorm_object(&original, JPEG_2000_IMAGE_COMPRESSION_UID)
        .expect("encoding to JPEG2000 Image Compression should succeed");
    assert_eq!(
        encoded.meta().transfer_syntax().trim_end_matches('\0'),
        JPEG_2000_IMAGE_COMPRESSION_UID
    );

    let decoded_object = transcode_dcmnorm_object(&encoded, uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .expect("decode should succeed");
    let decoded_bytes = decoded_object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .to_vec();

    assert_eq!(decoded_bytes.len(), original_bytes.len());
    assert_ne!(
        decoded_bytes, original_bytes,
        "lossy JPEG2000 output should not be byte-identical"
    );

    let mean_abs_error: f64 = original_bytes
        .chunks_exact(2)
        .zip(decoded_bytes.chunks_exact(2))
        .map(|(a, b)| {
            let a = u16::from_le_bytes([a[0], a[1]]) as i32;
            let b = u16::from_le_bytes([b[0], b[1]]) as i32;
            (a - b).unsigned_abs() as f64
        })
        .sum::<f64>()
        / (original_bytes.len() / 2) as f64;
    assert!(
        mean_abs_error < 50.0,
        "lossy JPEG2000 mean absolute sample error too high: {mean_abs_error}"
    );
}

/// `.90` (Lossless Only) must round-trip *exactly*, unlike `.91` above - this is the whole point
/// of offering a distinct "Lossless Only" transfer syntax.
#[test]
fn jpeg_2000_lossless_only_round_trips_exactly() {
    const JPEG_2000_LOSSLESS_ONLY_UID: &str = "1.2.840.10008.1.2.4.90";

    let original = read_dicom_file(fixture_path("mr_small.dcm")).unwrap();
    let original_bytes = original
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .to_vec();

    let encoded = transcode_dcmnorm_object(&original, JPEG_2000_LOSSLESS_ONLY_UID)
        .expect("encoding to JPEG2000 Lossless Only should succeed");
    let decoded_object = transcode_dcmnorm_object(&encoded, uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .expect("decode should succeed");
    let decoded_bytes = decoded_object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .to_vec();

    assert_eq!(decoded_bytes, original_bytes);
}

/// RLE Lossless keeps every sample, one fragment per frame, whatever the native layout was.
#[test]
fn rle_lossless_round_trips_exactly() {
    let pixels = |object: &dcmnorm_object::DefaultDicomObject| {
        let element = object.element(tags::PIXEL_DATA).unwrap();
        element.to_bytes().unwrap().to_vec()
    };
    for name in [
        "mr_small.dcm",
        "dx.dcm",
        "rgb_interleaved.dcm",
        "rgb_planar.dcm",
    ] {
        let source = read_dicom_file(fixture_path(name)).unwrap();
        let encoded = transcode_dcmnorm_object(&source, uids::RLE_LOSSLESS).unwrap();
        let fragments = encoded.element(tags::PIXEL_DATA).unwrap().fragments();
        assert_eq!(fragments.unwrap().len(), 1, "{name}");
        let encoded = read_dicom_bytes(write_dicom_bytes(&mut encoded.clone()).unwrap()).unwrap();
        assert_eq!(
            encoded.meta().transfer_syntax().trim_end_matches('\0'),
            uids::RLE_LOSSLESS
        );
        let decoded = transcode_dcmnorm_object(&encoded, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
        // The planar file comes back interleaved, as the other one is from the start.
        let same = match name {
            "rgb_planar.dcm" => read_dicom_file(fixture_path("rgb_interleaved.dcm")).unwrap(),
            _ => transcode_dcmnorm_object(&source, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap(),
        };
        assert!(pixels(&decoded) == pixels(&same), "{name}");
        let photometric = |object: &dcmnorm_object::DefaultDicomObject| {
            let element = object.element(tags::PHOTOMETRIC_INTERPRETATION).unwrap();
            element.to_str().unwrap().trim().to_owned()
        };
        assert_eq!(photometric(&decoded), photometric(&source), "{name}");
    }
    // 32 bits allocated are not among what the standard allows.
    let dose = read_dicom_file(fixture_path("rtdose.dcm")).unwrap();
    let error = transcode_dcmnorm_object(&dose, uids::RLE_LOSSLESS).unwrap_err();
    assert!(error.to_string().contains("not 32"), "{error}");
}

#[test]
fn redacts_monochrome_pixels_in_dicom_to_dicom_path() {
    let original = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let original_native =
        transcode_dcmnorm_object(&original, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    let redacted = redact_dicom_pixels_to_transfer_syntax(
        &original,
        uids::EXPLICIT_VR_LITTLE_ENDIAN,
        &[BoundingBox {
            x: 0,
            y: 0,
            width: BoxLength::Pixels(8),
            height: BoxLength::Pixels(8),
        }],
        [255, 0, 0],
    )
    .unwrap();

    assert_eq!(
        redacted.meta().transfer_syntax(),
        uids::EXPLICIT_VR_LITTLE_ENDIAN
    );

    let baseline_inside = mono_sample_value(&original_native, 0, 0).unwrap();
    let baseline_outside = mono_sample_value(&original_native, 16, 16).unwrap();
    let redacted_inside = mono_sample_value(&redacted, 0, 0).unwrap();
    let redacted_outside = mono_sample_value(&redacted, 16, 16).unwrap();
    let bits_stored = redacted
        .element(tags::BITS_STORED)
        .unwrap()
        .uint16()
        .unwrap();

    assert_ne!(baseline_inside, redacted_inside);
    assert_eq!(baseline_outside, redacted_outside);
    assert_eq!(redacted_inside, scaled_u8_to_bits_stored(54, bits_stored));
}

#[test]
fn redacts_rgb_pixels_when_planar_configuration_is_one() {
    let source = read_dicom_file(fixture_path("sc.dcm")).unwrap();
    let mut object = transcode_dcmnorm_object(&source, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();

    let samples = object
        .get(tags::SAMPLES_PER_PIXEL)
        .and_then(|element| element.uint16().ok())
        .unwrap_or(1);
    let bits_allocated = object
        .get(tags::BITS_ALLOCATED)
        .and_then(|element| element.uint16().ok())
        .unwrap_or(0);
    if samples != 3 || bits_allocated != 8 {
        return;
    }

    let rows = object.element(tags::ROWS).unwrap().uint16().unwrap() as usize;
    let cols = object.element(tags::COLUMNS).unwrap().uint16().unwrap() as usize;
    let pixel_count = rows * cols;

    let interleaved = object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .into_owned();
    if interleaved.len() < pixel_count * 3 {
        return;
    }

    let mut planar = vec![0u8; pixel_count * 3];
    for index in 0..pixel_count {
        planar[index] = interleaved[index * 3];
        planar[index + pixel_count] = interleaved[index * 3 + 1];
        planar[index + 2 * pixel_count] = interleaved[index * 3 + 2];
    }

    object.put(DataElement::new(
        tags::PLANAR_CONFIGURATION,
        VR::US,
        PrimitiveValue::from(1u16),
    ));
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PrimitiveValue::from(planar),
    ));

    let redacted = redact_dicom_pixels_to_transfer_syntax(
        &object,
        uids::EXPLICIT_VR_LITTLE_ENDIAN,
        &[BoundingBox {
            x: 0,
            y: 0,
            width: BoxLength::Pixels(1),
            height: BoxLength::Pixels(1),
        }],
        [12, 34, 56],
    )
    .unwrap();

    let redacted_planar = redacted
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .into_owned();
    assert_eq!(
        redacted
            .element(tags::PLANAR_CONFIGURATION)
            .unwrap()
            .uint16()
            .unwrap(),
        1
    );
    assert_eq!(redacted_planar[0], 12);
    assert_eq!(redacted_planar[pixel_count], 34);
    assert_eq!(redacted_planar[2 * pixel_count], 56);
}

#[test]
fn detects_kakadu_backend_from_search_path() {
    let base = std::env::temp_dir().join(format!(
        "dcmnorm-kakadu-detect-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&base).unwrap();
    let kakadu_lib = base.join("libkdu_v84R.so");
    fs::write(&kakadu_lib, []).unwrap();

    let backend = detect_jpeg2000_backend_from_search_path(base.to_string_lossy().as_ref());
    if kakadu_ffi_enabled() {
        assert!(matches!(backend, Jpeg2000Backend::Kakadu { .. }));
    } else {
        assert_eq!(backend, Jpeg2000Backend::OpenJpeg);
    }

    fs::remove_file(kakadu_lib).unwrap();
    fs::remove_dir(base).unwrap();
}

#[test]
fn falls_back_to_openjpeg_when_kakadu_not_in_search_path() {
    let base = std::env::temp_dir().join(format!(
        "dcmnorm-openjpeg-fallback-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&base).unwrap();

    let backend = detect_jpeg2000_backend_from_search_path(base.to_string_lossy().as_ref());
    if kakadu_ffi_enabled() {
        assert!(matches!(backend, Jpeg2000Backend::Kakadu { .. }));
    } else {
        assert_eq!(backend, Jpeg2000Backend::OpenJpeg);
    }

    fs::remove_dir(base).unwrap();
}

#[cfg(feature = "render")]
#[test]
fn renders_dx_frame_to_png() {
    let object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();

    assert_eq!(&rendered.bytes[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(
        rendered.width,
        object.element(tags::COLUMNS).unwrap().uint16().unwrap()
    );
    assert_eq!(
        rendered.height,
        object.element(tags::ROWS).unwrap().uint16().unwrap()
    );
}

#[cfg(feature = "render")]
#[test]
fn renders_frame_when_bits_stored_is_missing() {
    // Some non-conformant encoders (seen from Hologic Cenova R2 CAD
    // secondary captures) omit BitsStored even though it's Type 1 per
    // PS3.3. Rendering should fall back to BitsAllocated instead of
    // hard-failing.
    let mut object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    assert!(remove_attribute(&mut object, tags::BITS_STORED));

    let rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();

    assert_eq!(&rendered.bytes[..8], b"\x89PNG\r\n\x1a\n");
}

#[cfg(feature = "render")]
#[test]
fn renders_dx_frame_to_jpeg() {
    let object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Jpeg,
        &RenderPipelineOptions::default(),
    )
    .unwrap();

    assert_eq!(&rendered.bytes[..2], b"\xFF\xD8");
    assert!(rendered.bytes.len() > 100);
}

// test/files/overlay.dcm is a purpose-built synthetic fixture (see
// `generate_overlay_fixture_scratch` in this file's git history for how it was produced) - not
// derived from any real study, so it carries no PHI. It's a tiny 8x8 MONOCHROME2 image (all
// pixels black) with one overlay plane (group 0x6000, distinct `OverlayData`): a diagonal line,
// pixel (r, r) set for r in 0..8, packed LSB-first per DICOM PS3.5 (byte[r] = 1 << r).
#[cfg(feature = "render")]
#[test]
fn renders_first_overlay_by_default() {
    let object = read_dicom_file(fixture_path("overlay.dcm")).unwrap();
    let rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();

    assert_eq!(rendered.overlays.len(), 1);
    assert_eq!(rendered.overlays[0].index, 0);
    assert_eq!(rendered.overlays[0].group, 0x6000);
    assert_eq!(rendered.selected_overlay_index, Some(0));

    let image = image::load_from_memory(&rendered.bytes).unwrap().to_luma8();
    // (0, 0) is on the overlay's diagonal (set); default overlay color is green ([0, 255, 0]),
    // which luma-converts to 182 via the same rgb_to_luma formula draw_bounding_boxes/
    // maybe_pad_frame already use elsewhere in this file.
    assert_eq!(image.get_pixel(0, 0).0[0], 182);
    // (1, 0) is off the diagonal (clear), and the underlying image is black there.
    assert_eq!(image.get_pixel(1, 0).0[0], 0);
}

#[cfg(feature = "render")]
#[test]
fn overlay_can_be_disabled() {
    let object = read_dicom_file(fixture_path("overlay.dcm")).unwrap();
    let options = RenderPipelineOptions {
        show_overlays: false,
        ..RenderPipelineOptions::default()
    };
    let rendered = render_dicom_frame(&object, RenderOutputFormat::Png, &options).unwrap();

    assert_eq!(
        rendered.overlays.len(),
        1,
        "overlays should still be reported even when not rendered, so a client can offer to enable them"
    );
    assert_eq!(rendered.selected_overlay_index, None);

    let image = image::load_from_memory(&rendered.bytes).unwrap().to_luma8();
    assert_eq!(
        image.get_pixel(0, 0).0[0],
        0,
        "overlay pixel should be untouched when disabled"
    );
}

#[cfg(feature = "render")]
#[test]
fn overlay_color_is_configurable() {
    let object = read_dicom_file(fixture_path("overlay.dcm")).unwrap();
    let options = RenderPipelineOptions {
        overlay_color: [255, 0, 0],
        ..RenderPipelineOptions::default()
    };
    let rendered = render_dicom_frame(&object, RenderOutputFormat::Png, &options).unwrap();

    let image = image::load_from_memory(&rendered.bytes).unwrap().to_luma8();
    // Red ([255, 0, 0]) luma-converts to 54.
    assert_eq!(image.get_pixel(0, 0).0[0], 54);
}

#[test]
fn out_of_range_overlay_index_is_rejected() {
    let object = read_dicom_file(fixture_path("overlay.dcm")).unwrap();
    let options = RenderPipelineOptions {
        overlay_index: Some(5),
        ..RenderPipelineOptions::default()
    };
    let error = render_dicom_frame(&object, RenderOutputFormat::Png, &options).unwrap_err();

    assert!(matches!(
        error,
        RenderError::InvalidOverlayIndex {
            requested: 5,
            available: 1
        }
    ));
}

// test/files/overlay_multi.dcm is another purpose-built synthetic fixture (no PHI, not derived
// from a real study): an 8x8 MONOCHROME2 image with two overlay planes, both distinct
// `OverlayData` - group 0x6000 "Diagonal" (pixel (r, r) set) and group 0x6002 "Anti-diagonal"
// (pixel (r, 7-r) set), so the two are trivially distinguishable by pixel content.
#[cfg(feature = "render")]
#[test]
fn selects_among_multiple_overlays_by_index() {
    let object = read_dicom_file(fixture_path("overlay_multi.dcm")).unwrap();

    let default_rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();
    assert_eq!(default_rendered.overlays.len(), 2);
    assert_eq!(default_rendered.overlays[0].group, 0x6000);
    assert_eq!(
        default_rendered.overlays[0].label.as_deref(),
        Some("Diagonal")
    );
    assert_eq!(default_rendered.overlays[1].group, 0x6002);
    assert_eq!(
        default_rendered.overlays[1].label.as_deref(),
        Some("Anti-diagonal")
    );
    assert_eq!(default_rendered.selected_overlay_index, Some(0));

    let second_options = RenderPipelineOptions {
        overlay_index: Some(1),
        ..RenderPipelineOptions::default()
    };
    let second_rendered =
        render_dicom_frame(&object, RenderOutputFormat::Png, &second_options).unwrap();
    assert_eq!(second_rendered.selected_overlay_index, Some(1));

    let default_image = image::load_from_memory(&default_rendered.bytes)
        .unwrap()
        .to_luma8();
    let second_image = image::load_from_memory(&second_rendered.bytes)
        .unwrap()
        .to_luma8();

    // Row 0: the diagonal overlay sets column 0, the anti-diagonal overlay sets column 7.
    assert_eq!(default_image.get_pixel(0, 0).0[0], 182);
    assert_eq!(default_image.get_pixel(7, 0).0[0], 0);
    assert_eq!(second_image.get_pixel(0, 0).0[0], 0);
    assert_eq!(second_image.get_pixel(7, 0).0[0], 182);
}

// test/files/overlay_embedded.dcm is a third purpose-built synthetic fixture: an 8x8, 16-bit
// (BitsStored=14/HighBit=13, matching the headroom convention real DX/CR images use) image with
// the same diagonal pattern, but encoded the legacy way - embedded in the unused high bit 15 of
// PixelData itself (OverlayBitsAllocated == image BitsAllocated, OverlayBitPosition=15) rather
// than a distinct OverlayData element.
#[cfg(feature = "render")]
#[test]
fn renders_overlay_embedded_in_pixel_data_high_bit() {
    let object = read_dicom_file(fixture_path("overlay_embedded.dcm")).unwrap();

    let rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();
    assert_eq!(rendered.overlays.len(), 1);
    assert_eq!(rendered.selected_overlay_index, Some(0));

    let baseline = render_dicom_frame(
        &object,
        RenderOutputFormat::Png,
        &RenderPipelineOptions {
            show_overlays: false,
            ..RenderPipelineOptions::default()
        },
    )
    .unwrap();

    let with_overlay = image::load_from_memory(&rendered.bytes).unwrap().to_luma8();
    let without_overlay = image::load_from_memory(&baseline.bytes).unwrap().to_luma8();

    assert_eq!(with_overlay.get_pixel(0, 0).0[0], 182);
    assert_eq!(with_overlay.get_pixel(1, 0).0[0], 0);
    assert_ne!(
        without_overlay.get_pixel(0, 0).0[0],
        182,
        "baseline pixel should not already be overlay-colored"
    );
}

// An 8 x 8 diagonal, a bit a pixel.
#[cfg(feature = "render")]
const DIAGONAL: [u8; 8] = [1, 2, 4, 8, 16, 32, 64, 128];

#[cfg(feature = "render")]
#[test]
fn overlay_planes_have_the_pixels_that_are_drawn() {
    let object = read_dicom_file(fixture_path("overlay_multi.dcm")).unwrap();
    let planes = overlay_planes(&object, &[0]);
    let labels: Vec<_> = planes.iter().map(|p| p.summary.label.as_deref()).collect();
    assert_eq!(labels, [Some("Diagonal"), Some("Anti-diagonal")]);
    assert_eq!(planes[0].frames, [Some(DIAGONAL.to_vec())]);
    let mut other = DIAGONAL;
    other.reverse();
    assert_eq!(planes[1].frames, [Some(other.to_vec())]);
    assert!(planes.iter().all(|p| p.origin == (1, 1) && !p.embedded));
}

#[cfg(feature = "render")]
#[test]
fn overlay_planes_inside_pixel_data() {
    let mut object = read_dicom_file(fixture_path("overlay_embedded.dcm")).unwrap();
    let planes = overlay_planes(&object, &[0, 1]);
    assert!(planes[0].embedded);
    assert_eq!(planes[0].frames, [Some(DIAGONAL.to_vec()), None]);

    // A bit of the image is no overlay.
    object.put(DataElement::new(
        Tag(0x6000, 0x0102),
        VR::US,
        PrimitiveValue::from(3u16),
    ));
    let planes = overlay_planes(&object, &[0]);
    assert_eq!(
        (planes[0].embedded, &planes[0].frames),
        (false, &vec![None])
    );

    object.put(DataElement::new(
        Tag(0x6000, 0x0102),
        VR::US,
        PrimitiveValue::from(15u16),
    ));
    object.remove_element(tags::PIXEL_DATA);
    let planes = overlay_planes(&object, &[0]);
    assert_eq!((planes[0].embedded, &planes[0].frames), (true, &vec![None]));
}

// Three frames of 8 x 8 pixels for the frames 2 to 4 of an image, and an origin beside it.
#[cfg(feature = "render")]
#[test]
fn overlay_planes_of_several_frames() {
    let mut object = read_dicom_file(fixture_path("overlay.dcm")).unwrap();
    let mut data = vec![0xff; 8];
    data.extend(DIAGONAL);
    data.extend([0; 8]);
    let mut put = |tag, vr, value| object.put(DataElement::new(tag, vr, value));
    put(Tag(0x6000, 0x3000), VR::OB, PrimitiveValue::U8(data.into()));
    put(Tag(0x6000, 0x0015), VR::IS, PrimitiveValue::from("3"));
    put(Tag(0x6000, 0x0051), VR::US, PrimitiveValue::from(2u16));
    put(
        Tag(0x6000, 0x0050),
        VR::SS,
        PrimitiveValue::I16(vec![-2, 5].into()),
    );
    object.remove_element(tags::PIXEL_DATA);
    let planes = overlay_planes(&object, &[0, 1, 2, 3, 4]);
    assert_eq!(planes[0].origin, (-2, 5));
    assert_eq!(
        planes[0].frames,
        [
            None,
            Some(vec![0xff; 8]),
            Some(DIAGONAL.to_vec()),
            Some(vec![0; 8]),
            None
        ]
    );
}

#[test]
fn renders_dx_frame_to_raw_u8() {
    let object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Raw,
        &RenderPipelineOptions::default(),
    )
    .unwrap();

    let rows = object.element(tags::ROWS).unwrap().uint16().unwrap() as usize;
    let cols = object.element(tags::COLUMNS).unwrap().uint16().unwrap() as usize;
    let samples = object
        .get(tags::SAMPLES_PER_PIXEL)
        .and_then(|element| element.uint16().ok())
        .unwrap_or(1) as usize;
    let bits_allocated = object
        .get(tags::BITS_ALLOCATED)
        .and_then(|element| element.uint16().ok())
        .unwrap_or(8) as usize;
    let samples_per_frame = rows * cols * samples;
    let expected_len = match bits_allocated {
        1 => samples_per_frame.div_ceil(8),
        8 => samples_per_frame,
        16 => samples_per_frame * 2,
        other => panic!("unexpected BitsAllocated value in fixture: {other}"),
    };

    assert_eq!(rendered.bytes.len(), expected_len);
    assert_eq!(rendered.bits_allocated as usize, bits_allocated);
}

#[test]
fn renders_dx_video_frames_as_raw_u8_with_consistent_shape() {
    let object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let rendered =
        render_all_dicom_video_frames(&object, &RenderPipelineOptions::default()).unwrap();

    assert!(!rendered.is_empty());

    let rows = object.element(tags::ROWS).unwrap().uint16().unwrap();
    let cols = object.element(tags::COLUMNS).unwrap().uint16().unwrap();

    for frame in &rendered {
        assert_eq!(frame.format, RenderOutputFormat::Raw);
        assert_eq!(frame.bits_allocated, 8);
        assert_eq!(frame.width, cols);
        assert_eq!(frame.height, rows);
        assert_eq!(frame.samples_per_pixel, 1);
        assert_eq!(frame.bytes.len(), usize::from(rows) * usize::from(cols));
    }
}

#[test]
fn falls_back_when_window_is_outside_pixel_domain() {
    let object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let default_rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Raw,
        &RenderPipelineOptions::default(),
    )
    .unwrap();
    let no_voi_rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Raw,
        &RenderPipelineOptions {
            apply_voi_lut: false,
            ..RenderPipelineOptions::default()
        },
    )
    .unwrap();

    assert_eq!(default_rendered.bytes, no_voi_rendered.bytes);
}

// Enhanced Multi-frame objects (Enhanced CT/MR/PET) don't carry RescaleSlope/Intercept or
// WindowCenter/Width at the top level - they live in a functional group item instead
// (SharedFunctionalGroupsSequence, or PerFrameFunctionalGroupsSequence when the value varies per
// frame). Regression coverage for that fallback in both the classic render pipeline
// (render_dicom_frame) and the GPU texture pipeline (pack_dicom_frame_texture) - they must resolve
// the identical window, not silently disagree (see resolve_default_window's own doc).
fn shared_functional_groups_sequence_with_rescale_and_window(
    rescale_slope: &str,
    rescale_intercept: &str,
    window_center: &str,
    window_width: &str,
) -> DataElement<InMemDicomObject> {
    use dcmnorm_core::value::Value as DicomValue;
    use dcmnorm_core::Length;

    let pixel_value_transformation = InMemDicomObject::from_element_iter([
        DataElement::new(
            tags::RESCALE_SLOPE,
            VR::DS,
            PrimitiveValue::from(rescale_slope),
        ),
        DataElement::new(
            tags::RESCALE_INTERCEPT,
            VR::DS,
            PrimitiveValue::from(rescale_intercept),
        ),
    ]);
    let frame_voi_lut = InMemDicomObject::from_element_iter([
        DataElement::new(
            tags::WINDOW_CENTER,
            VR::DS,
            PrimitiveValue::from(window_center),
        ),
        DataElement::new(
            tags::WINDOW_WIDTH,
            VR::DS,
            PrimitiveValue::from(window_width),
        ),
    ]);
    let shared_group = InMemDicomObject::from_element_iter([
        DataElement::new(
            tags::PIXEL_VALUE_TRANSFORMATION_SEQUENCE,
            VR::SQ,
            DicomValue::new_sequence(vec![pixel_value_transformation], Length::UNDEFINED),
        ),
        DataElement::new(
            tags::FRAME_VOILUT_SEQUENCE,
            VR::SQ,
            DicomValue::new_sequence(vec![frame_voi_lut], Length::UNDEFINED),
        ),
    ]);
    DataElement::new(
        tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::Value::new_sequence(vec![shared_group], Length::UNDEFINED),
    )
}

#[test]
fn resolves_rescale_and_window_from_shared_functional_group_when_absent_at_top_level() {
    use super::render::{decode_frame_grayscale_values, resolve_default_window};

    // Baseline: no rescale/window tags anywhere (top-level or functional group) - slope/intercept
    // default to the identity (1.0/0.0), so these values ARE the untouched decoded pixel values.
    let mut plain_object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    plain_object.remove_element(tags::RESCALE_SLOPE);
    plain_object.remove_element(tags::RESCALE_INTERCEPT);
    plain_object.remove_element(tags::WINDOW_CENTER);
    plain_object.remove_element(tags::WINDOW_WIDTH);
    let (_, raw_values) = decode_frame_grayscale_values(&plain_object, 0).unwrap();
    assert_eq!(resolve_default_window(&plain_object, 0), (None, None));

    // Same object, but with a SharedFunctionalGroupsSequence carrying RescaleSlope=2/
    // RescaleIntercept=-100 and WindowCenter=300/WindowWidth=500 - the Enhanced Multi-frame shape,
    // nothing at the top level.
    let mut grouped_object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    grouped_object.remove_element(tags::RESCALE_SLOPE);
    grouped_object.remove_element(tags::RESCALE_INTERCEPT);
    grouped_object.remove_element(tags::WINDOW_CENTER);
    grouped_object.remove_element(tags::WINDOW_WIDTH);
    grouped_object.put(shared_functional_groups_sequence_with_rescale_and_window(
        "2", "-100", "300", "500",
    ));
    let (_, rescaled_values) = decode_frame_grayscale_values(&grouped_object, 0).unwrap();

    // Proves apply_modality_lut actually found and applied slope=2/intercept=-100 from the
    // functional group, pixel-for-pixel - not silently left at the identity.
    assert_eq!(raw_values.len(), rescaled_values.len());
    for (raw, rescaled) in raw_values.iter().zip(rescaled_values.iter()) {
        assert!((rescaled - (raw * 2.0 - 100.0)).abs() < 1e-6);
    }

    // Proves resolve_default_window (shared by both the classic and GPU-texture pipelines - see
    // its own doc) found 300/500 via the functional group too, not a min/max fallback.
    assert_eq!(
        resolve_default_window(&grouped_object, 0),
        (Some(300.0), Some(500.0))
    );
}

#[test]
fn pack_dicom_frame_texture_resolves_default_window_from_shared_functional_group() {
    let mut object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    object.remove_element(tags::RESCALE_SLOPE);
    object.remove_element(tags::RESCALE_INTERCEPT);
    object.remove_element(tags::WINDOW_CENTER);
    object.remove_element(tags::WINDOW_WIDTH);
    object.put(shared_functional_groups_sequence_with_rescale_and_window(
        "2", "-100", "300", "500",
    ));

    let packed =
        pack_dicom_frame_texture(&object, 0, None, None, TextureCompression::None).unwrap();

    // Same 300/500 the classic render pipeline resolves above (not a min/max span) - the two
    // rendering pipelines must not silently disagree about a file's own default window.
    assert_eq!(packed.meta.default_window_center, Some(300.0));
    assert_eq!(packed.meta.default_window_width, Some(500.0));
}

// Per DICOM PS3.3 C.11.6.1, an explicit PresentationLUTShape (INVERSE/IDENTITY) REPLACES the
// PhotometricInterpretation-derived default (MONOCHROME1 behaves as INVERSE, MONOCHROME2 as
// IDENTITY, absent an explicit Shape) - it is never combined with it. Regression coverage for
// both the resolver itself and the two pipelines (render_dicom_frame, pack_dicom_frame_texture)
// that must each honor it identically, not silently disagree.
#[test]
fn resolve_grayscale_invert_prefers_presentation_lut_shape_over_photometric_interpretation() {
    use super::render::resolve_grayscale_invert;

    let mut object = read_dicom_file(fixture_path("dx.dcm")).unwrap();

    // MONOCHROME2 alone defaults to no inversion, but an explicit INVERSE shape must win.
    object.put(DataElement::new(
        tags::PRESENTATION_LUT_SHAPE,
        VR::CS,
        PrimitiveValue::from("INVERSE"),
    ));
    assert!(resolve_grayscale_invert(&object, "MONOCHROME2"));

    // MONOCHROME1 alone defaults to inversion, but an explicit IDENTITY shape must win.
    object.put(DataElement::new(
        tags::PRESENTATION_LUT_SHAPE,
        VR::CS,
        PrimitiveValue::from("IDENTITY"),
    ));
    assert!(!resolve_grayscale_invert(&object, "MONOCHROME1"));

    // No explicit shape at all falls back to the photometric-interpretation-derived default.
    object.remove_element(tags::PRESENTATION_LUT_SHAPE);
    assert!(resolve_grayscale_invert(&object, "MONOCHROME1"));
    assert!(!resolve_grayscale_invert(&object, "MONOCHROME2"));
}

#[cfg(feature = "render")]
#[test]
fn render_dicom_frame_honors_presentation_lut_shape_override_when_it_disagrees_with_photometric_interpretation(
) {
    // RenderOutputFormat::Raw returns undecoded frame bytes (no VOI windowing or invert applied
    // at all - see ignores_invalid_window_width_from_dataset above), so this needs an actually
    // rendered format to exercise render_grayscale_frame's invert step.
    let decode_luma = |bytes: &[u8]| image::load_from_memory(bytes).unwrap().to_luma8();

    let mut baseline = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    baseline.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("MONOCHROME2"),
    ));
    let baseline_rendered = render_dicom_frame(
        &baseline,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();
    let baseline_luma = decode_luma(&baseline_rendered.bytes);

    let mut overridden = baseline.clone();
    overridden.put(DataElement::new(
        tags::PRESENTATION_LUT_SHAPE,
        VR::CS,
        PrimitiveValue::from("INVERSE"),
    ));
    let overridden_rendered = render_dicom_frame(
        &overridden,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();
    let overridden_luma = decode_luma(&overridden_rendered.bytes);

    // An explicit INVERSE shape must flip every pixel relative to the MONOCHROME2 (no shape)
    // baseline, exactly like a MONOCHROME1 image would - not silently do nothing because the
    // dataset's PhotometricInterpretation alone said "no inversion needed".
    for (baseline_pixel, overridden_pixel) in baseline_luma.pixels().zip(overridden_luma.pixels()) {
        assert_eq!(overridden_pixel.0[0], 255u8 - baseline_pixel.0[0]);
    }
}

#[test]
fn pack_dicom_frame_texture_resolves_invert_from_presentation_lut_shape_override() {
    let mut object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    object.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("MONOCHROME2"),
    ));
    object.put(DataElement::new(
        tags::PRESENTATION_LUT_SHAPE,
        VR::CS,
        PrimitiveValue::from("INVERSE"),
    ));

    let packed =
        pack_dicom_frame_texture(&object, 0, None, None, TextureCompression::None).unwrap();

    assert!(packed.meta.invert);
}

#[test]
fn ignores_invalid_window_width_from_dataset() {
    let mut object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    object.put(DataElement::new(
        tags::WINDOW_CENTER,
        VR::DS,
        PrimitiveValue::from("40"),
    ));
    object.put(DataElement::new(
        tags::WINDOW_WIDTH,
        VR::DS,
        PrimitiveValue::from("0"),
    ));
    let default_rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Raw,
        &RenderPipelineOptions::default(),
    )
    .unwrap();
    let no_voi_rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Raw,
        &RenderPipelineOptions {
            apply_voi_lut: false,
            ..RenderPipelineOptions::default()
        },
    )
    .unwrap();

    assert_eq!(default_rendered.bytes, no_voi_rendered.bytes);
}

#[test]
fn rejects_invalid_user_provided_window_width() {
    let object = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let error = render_dicom_frame(
        &object,
        RenderOutputFormat::Raw,
        &RenderPipelineOptions {
            window_center: Some(40.0),
            window_width: Some(0.0),
            ..RenderPipelineOptions::default()
        },
    )
    .unwrap_err()
    .to_string();

    assert!(error.contains("window width must be greater than zero"));
}

#[test]
fn renders_rgb_fixture_when_present() {
    let object = read_dicom_file(fixture_path("sc.dcm")).unwrap();
    let samples = object
        .get(tags::SAMPLES_PER_PIXEL)
        .and_then(|element| element.uint16().ok())
        .unwrap_or(1);

    if samples != 3 {
        return;
    }

    let rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();

    assert_eq!(rendered.samples_per_pixel, 3);
    assert_eq!(&rendered.bytes[..8], b"\x89PNG\r\n\x1a\n");
}

#[test]
fn renders_single_frame_with_stale_ybr_rct_after_decode() {
    let source = read_dicom_file(fixture_path("sc.dcm")).unwrap();
    let mut object = transcode_dcmnorm_object(
        &source,
        uids::ENCAPSULATED_UNCOMPRESSED_EXPLICIT_VR_LITTLE_ENDIAN,
    )
    .unwrap();

    let samples = object
        .get(tags::SAMPLES_PER_PIXEL)
        .and_then(|element| element.uint16().ok())
        .unwrap_or(1);
    if samples != 3 {
        return;
    }

    object.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("YBR_RCT"),
    ));

    let rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Jpeg,
        &RenderPipelineOptions::default(),
    )
    .unwrap();

    assert_eq!(&rendered.bytes[..2], b"\xFF\xD8");
}

#[cfg(feature = "render")]
#[test]
fn renders_jpeg_baseline_frame_mislabeled_ybr_full_422_without_pink_cast() {
    // Real-world JPEG-baseline secondary-capture images are frequently tagged
    // YBR_FULL_422 even though the JPEG codec already decodes to RGB. The
    // single-frame fast path (try_decode_single_frame_object) must not
    // re-apply a YCbCr->RGB conversion on top of already-RGB bytes -
    // regression test for a bug that produced a magenta/green corrupted
    // image for exactly this combination.
    let Some(path) = optional_fixture_path("wsi.dcm") else {
        return;
    };

    let source = read_dicom_file(&path).unwrap();
    assert_eq!(
        source
            .meta()
            .transfer_syntax()
            .trim_end_matches(['\0', ' ']),
        "1.2.840.10008.1.2.4.50",
        "fixture must be JPEG baseline to exercise the single-frame decode path"
    );

    let reference = render_dicom_frame(
        &source,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();
    let reference_pixel = *image::load_from_memory(&reference.bytes)
        .unwrap()
        .to_rgb8()
        .get_pixel(0, 0);

    let mut mislabeled = source.clone();
    mislabeled.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("YBR_FULL_422"),
    ));

    let mislabeled_rendered = render_dicom_frame(
        &mislabeled,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();
    let mislabeled_pixel = *image::load_from_memory(&mislabeled_rendered.bytes)
        .unwrap()
        .to_rgb8()
        .get_pixel(0, 0);

    for channel in 0..3 {
        let diff =
            (i16::from(reference_pixel[channel]) - i16::from(mislabeled_pixel[channel])).abs();
        assert!(
            diff <= 4,
            "channel {} diverged after YBR_FULL_422 mislabel: reference={:?} mislabeled={:?}",
            channel,
            reference_pixel,
            mislabeled_pixel,
        );
    }
}

#[cfg(feature = "render")]
#[test]
fn renders_wsi_fixture_without_green_seam() {
    let Some(path) = optional_fixture_path("wsi.dcm") else {
        return;
    };

    assert_rendered_wsi_has_no_green_seam(&path);
}

#[cfg(feature = "render")]
#[test]
fn renders_ybr_wsi_fixture_without_green_seam() {
    let Some(path) = optional_fixture_path("wsi_ybr.dcm") else {
        return;
    };

    assert_rendered_wsi_has_no_green_seam(&path);
}

#[cfg(feature = "render")]
fn assert_rendered_wsi_has_no_green_seam(path: &Path) {
    let source = read_dicom_file(path).unwrap();
    let rendered = render_dicom_frame(
        &source,
        RenderOutputFormat::Jpeg,
        &RenderPipelineOptions::default(),
    )
    .unwrap();

    let image = image::load_from_memory(&rendered.bytes).unwrap().to_rgb8();
    let mid_row = usize::from(rendered.height) / 2;
    assert!(mid_row > 0, "rendered image height must be > 1");

    let upper = average_row_rgb(&image, mid_row - 1);
    let lower = average_row_rgb(&image, mid_row);

    let lower_green_dominance = lower.1 - lower.0.max(lower.2);
    assert!(
        lower_green_dominance < 80.0,
        "unexpected green-dominant seam in {} at row {}: upper={:?} lower={:?}",
        path.display(),
        mid_row,
        upper,
        lower,
    );

    let seam_delta = (upper.0 - lower.0)
        .abs()
        .max((upper.1 - lower.1).abs())
        .max((upper.2 - lower.2).abs());
    assert!(
        seam_delta < 120.0,
        "unexpected hard color seam in {} at row {}: upper={:?} lower={:?}",
        path.display(),
        mid_row,
        upper,
        lower,
    );
}

#[cfg(feature = "render")]
fn average_row_rgb(image: &image::RgbImage, row: usize) -> (f64, f64, f64) {
    let y = u32::try_from(row).expect("row index must fit u32");
    let width = image.width();
    let mut red = 0u64;
    let mut green = 0u64;
    let mut blue = 0u64;

    for x in 0..width {
        let pixel = image.get_pixel(x, y).0;
        red += u64::from(pixel[0]);
        green += u64::from(pixel[1]);
        blue += u64::from(pixel[2]);
    }

    let count = f64::from(width.max(1));
    (
        red as f64 / count,
        green as f64 / count,
        blue as f64 / count,
    )
}

fn fixture_bytes(path: impl AsRef<Path>) -> Vec<u8> {
    fs::read(path).unwrap()
}

fn optional_fixture_path(name: &str) -> Option<PathBuf> {
    let path = fixture_path(name);
    path.exists().then_some(path)
}

fn optional_repo_fixture_path(name: &str) -> Option<PathBuf> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(name);
    path.exists().then_some(path)
}

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files")
        .join(name)
}

fn repo_root_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files")
        .join(name)
}

fn assert_core_fields_match(
    expected: &dcmnorm_object::DefaultDicomObject,
    actual: &dcmnorm_object::DefaultDicomObject,
) {
    assert_eq!(
        expected.meta().transfer_syntax(),
        actual.meta().transfer_syntax()
    );
    assert_dataset_fields_match(expected, actual);
}

fn assert_dataset_fields_match(
    expected: &dcmnorm_object::DefaultDicomObject,
    actual: &dcmnorm_object::DefaultDicomObject,
) {
    assert_eq!(
        expected
            .element(tags::SOP_CLASS_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        actual
            .element(tags::SOP_CLASS_UID)
            .unwrap()
            .to_str()
            .unwrap(),
    );
    assert_eq!(
        expected
            .element(tags::SOP_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        actual
            .element(tags::SOP_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
    );
    assert_eq!(
        expected.element(tags::MODALITY).unwrap().to_str().unwrap(),
        actual.element(tags::MODALITY).unwrap().to_str().unwrap(),
    );
    assert_eq!(
        expected.element(tags::ROWS).unwrap().uint16().unwrap(),
        actual.element(tags::ROWS).unwrap().uint16().unwrap(),
    );
    assert_eq!(
        expected.element(tags::COLUMNS).unwrap().uint16().unwrap(),
        actual.element(tags::COLUMNS).unwrap().uint16().unwrap(),
    );
}

fn temp_file_path(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();

    std::env::temp_dir().join(format!("{prefix}-{nanos}.dcm"))
}

fn mono_sample_value(
    object: &dcmnorm_object::DefaultDicomObject,
    x: usize,
    y: usize,
) -> Option<u16> {
    let cols = object.element(tags::COLUMNS).ok()?.uint16().ok()? as usize;
    let rows = object.element(tags::ROWS).ok()?.uint16().ok()? as usize;
    if x >= cols || y >= rows {
        return None;
    }

    let bits_allocated = object.element(tags::BITS_ALLOCATED).ok()?.uint16().ok()?;
    let bits_stored = object.element(tags::BITS_STORED).ok()?.uint16().ok()?;
    let bytes = object
        .element(tags::PIXEL_DATA)
        .ok()?
        .to_bytes()
        .ok()?
        .into_owned();
    let index = y * cols + x;

    match bits_allocated {
        1 => {
            let byte = *bytes.get(index / 8)?;
            let bit = index % 8;
            Some(u16::from((byte >> bit) & 1))
        }
        8 => {
            let raw = u16::from(*bytes.get(index)?);
            let mask = if bits_stored >= 8 {
                0xFF
            } else {
                (1u16 << bits_stored).saturating_sub(1)
            };
            Some(raw & mask.max(1))
        }
        16 => {
            let base = index * 2;
            let low = *bytes.get(base)?;
            let high = *bytes.get(base + 1)?;
            let raw = u16::from_le_bytes([low, high]);
            let mask = if bits_stored >= 16 {
                0xFFFF
            } else {
                (1u16 << bits_stored).saturating_sub(1)
            };
            Some(raw & mask.max(1))
        }
        _ => None,
    }
}

fn scaled_u8_to_bits_stored(value: u8, bits_stored: u16) -> u16 {
    let bits = bits_stored.clamp(1, 16);
    let max_value = (1u32 << u32::from(bits)) - 1;
    ((u32::from(value) * max_value + 127) / 255) as u16
}

// ---------------------------------------------------------------------------------------------
// DIMSE (echo/store/find/move SCU) - in-process mock SCP round trips
// ---------------------------------------------------------------------------------------------

fn dimse_implicit_vr_le() -> &'static dcmnorm_encoding::TransferSyntax {
    use dcmnorm_encoding::TransferSyntaxIndex;
    dcmnorm_transcode::TransferSyntaxRegistry
        .get(uids::IMPLICIT_VR_LITTLE_ENDIAN)
        .unwrap()
}

/// Binds a mock SCP to a loopback port, accepting a single association proposing
/// `abstract_syntax` (with the default Explicit/Implicit VR LE transfer syntaxes), and running
/// `handler` against it before handling the client's release request. Returns the join handle
/// (call `.join().unwrap()` after the client-side call under test completes) and the address to
/// connect to.
fn spawn_mock_scp(
    abstract_syntax: impl Into<String>,
    handler: impl FnOnce(&mut dcmnorm_dimse::ServerAssociation<std::net::TcpStream>) + Send + 'static,
) -> (std::thread::JoinHandle<()>, std::net::SocketAddr) {
    let abstract_syntax = abstract_syntax.into();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(abstract_syntax);

    let handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        handler(&mut association);
        let pdu = association.receive().unwrap();
        assert_eq!(pdu, dcmnorm_dimse::pdu::Pdu::ReleaseRQ);
        association
            .send(&dcmnorm_dimse::pdu::Pdu::ReleaseRP)
            .unwrap();
    });
    (handle, addr)
}

/// Reads one Command PDV off the wire (assumes it's alone in its PDU - true for every request
/// this replaces except `store_scu`'s combined command+data PDU, handled separately below).
fn dimse_recv_command(
    association: &mut dcmnorm_dimse::ServerAssociation<std::net::TcpStream>,
) -> InMemDicomObject {
    match association.receive().unwrap() {
        dcmnorm_dimse::pdu::Pdu::PData { data } => {
            InMemDicomObject::read_dataset_with_ts(data[0].data.as_slice(), dimse_implicit_vr_le())
                .unwrap()
        }
        other => panic!("expected a Command P-Data PDU, got {other:?}"),
    }
}

fn dimse_send_command(
    association: &mut dcmnorm_dimse::ServerAssociation<std::net::TcpStream>,
    pc_id: u8,
    command: &InMemDicomObject,
) {
    let mut data = Vec::new();
    command
        .write_dataset_with_ts(&mut data, dimse_implicit_vr_le())
        .unwrap();
    association
        .send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![dcmnorm_dimse::pdu::PDataValue {
                presentation_context_id: pc_id,
                value_type: dcmnorm_dimse::pdu::PDataValueType::Command,
                is_last: true,
                data,
            }],
        })
        .unwrap();
}

fn dimse_message_id(command: &InMemDicomObject) -> u16 {
    command.element(tags::MESSAGE_ID).unwrap().to_int().unwrap()
}

#[test]
fn echo_scu_round_trips_success_status() {
    let (scp_handle, addr) = spawn_mock_scp(uids::VERIFICATION, |association| {
        let request = dimse_recv_command(association);
        let message_id = dimse_message_id(&request);
        let pc_id = association.presentation_contexts()[0].id;

        let response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, uids::VERIFICATION),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8030])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
        ]);
        dimse_send_command(association, pc_id, &response);
    });

    let status = echo_scu(
        &addr.to_string(),
        EchoScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();

    assert_eq!(status, 0);
    scp_handle.join().unwrap();
}

/// `echo_scu` gained `cancel` support alongside `move_scu`'s (this file's `poll_bounded`
/// generalizes over it) - a peer that accepts the association but never responds to the
/// C-ECHO-RQ must not be able to hang the call once a caller signals cancellation, even with
/// no `timeout` configured at all.
#[test]
fn echo_scu_returns_cancelled_error_when_signalled_mid_wait() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(uids::VERIFICATION);

    let scp_handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let _ = dimse_recv_command(&mut association);
        // Silence: never sends a C-ECHO-RSP. Held open comfortably longer than one
        // `poll_bounded` tick (see `POLL_INTERVAL`) past the cancel below, so the association
        // being torn down here happens because the client cancelled it, not because this thread
        // dropped the connection first.
        std::thread::sleep(std::time::Duration::from_secs(2));
    });

    let cancel = CancelSignal::new();
    let cancel_setter = cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(50));
        cancel_setter.request(CancelMode::Release);
    });

    let started = std::time::Instant::now();
    let result = echo_scu(
        &addr.to_string(),
        EchoScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            timeout: None,
            on_log: None,
            cancel: Some(cancel),
        },
    );

    assert!(
        matches!(result, Err(DimseError::Cancelled(CancelMode::Release))),
        "expected Cancelled, got {result:?}"
    );
    // Cancel is only actually observed at the next `poll_bounded` tick (up to one `POLL_INTERVAL`
    // after it's set, not immediately) - bounded well above that, well below the mock SCP's own
    // 2s silence window above.
    assert!(
        started.elapsed() < std::time::Duration::from_millis(900),
        "cancel took too long to be noticed: {:?}",
        started.elapsed()
    );
    scp_handle.join().unwrap();
}

/// Receives a Command + its Data Set (C-STORE's dataset, or C-FIND/C-MOVE's Identifier), message-level: whichever of
/// `send_command_with_data`'s two send paths was used (both in one PDU, or the data set streamed in its own PDUs).
fn dimse_recv_command_with_data(
    association: &mut dcmnorm_dimse::ServerAssociation<std::net::TcpStream>,
) -> (u8, InMemDicomObject, Vec<u8>) {
    match association.receive_command().unwrap() {
        dcmnorm_dimse::Incoming::Command {
            presentation_context_id,
            data,
        } => {
            let command =
                InMemDicomObject::read_dataset_with_ts(data.as_slice(), dimse_implicit_vr_le())
                    .unwrap();
            (
                presentation_context_id,
                command,
                association.receive_data_set().unwrap(),
            )
        }
        other => panic!("expected a Command, got {other:?}"),
    }
}

#[test]
fn store_scu_round_trips_status_per_file() {
    // Small enough to exercise store_scu's combined command+data PDU path deterministically;
    // a large-file (split/streamed) run is covered by store_scu_streams_data_for_large_files.
    let source = fixture_path("sr.dcm");
    let object = read_dicom_file(&source).unwrap();
    let sop_class_uid = object
        .meta()
        .media_storage_sop_class_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let sop_instance_uid = object
        .meta()
        .media_storage_sop_instance_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();

    let expected_sop_class_uid = sop_class_uid.clone();
    let (scp_handle, addr) = spawn_mock_scp(sop_class_uid, move |association| {
        let (pc_id, request, dataset_bytes) = dimse_recv_command_with_data(association);
        assert!(!dataset_bytes.is_empty());
        assert_eq!(
            request
                .element(tags::AFFECTED_SOP_CLASS_UID)
                .unwrap()
                .to_str()
                .unwrap(),
            expected_sop_class_uid,
        );
        let message_id = dimse_message_id(&request);

        let response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, expected_sop_class_uid.clone()),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
        ]);
        dimse_send_command(association, pc_id, &response);
    });

    let results = store_scu(
        &addr.to_string(),
        &[source],
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();

    assert_eq!(results.len(), 1);
    assert_eq!(results[0].status, 0);
    assert_eq!(results[0].sop_instance_uid, sop_instance_uid);
    scp_handle.join().unwrap();
}

#[test]
fn store_scu_streams_data_for_large_files() {
    // Large enough that command+data won't fit in one PDU under the default max PDU length,
    // forcing store_scu's send_pdata streaming path (vs. the combined-PDU path exercised by
    // store_scu_round_trips_status_per_file).
    let source = fixture_path("dx.dcm");
    let object = read_dicom_file(&source).unwrap();
    let sop_class_uid = object
        .element(tags::SOP_CLASS_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let sop_instance_uid = object
        .element(tags::SOP_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim_end_matches(['\0', ' '])
        .to_owned();

    let expected_sop_class_uid = sop_class_uid.clone();
    let (scp_handle, addr) = spawn_mock_scp(sop_class_uid, move |association| {
        let (pc_id, request, dataset_bytes) = dimse_recv_command_with_data(association);
        assert!(
            dataset_bytes.len() > 16384,
            "expected a large streamed dataset, got {} bytes",
            dataset_bytes.len()
        );
        assert_eq!(
            request
                .element(tags::AFFECTED_SOP_CLASS_UID)
                .unwrap()
                .to_str()
                .unwrap(),
            expected_sop_class_uid,
        );
        let message_id = dimse_message_id(&request);

        let response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, expected_sop_class_uid.clone()),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
        ]);
        dimse_send_command(association, pc_id, &response);
    });

    let results = store_scu(
        &addr.to_string(),
        &[source],
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();

    assert_eq!(results.len(), 1);
    assert_eq!(results[0].status, 0);
    assert_eq!(results[0].sop_instance_uid, sop_instance_uid);
    scp_handle.join().unwrap();
}

/// Regression test for a production failure: two files sharing a SOP class but with different
/// native transfer syntaxes, one of them JPEG 2000 (which this build can decode but never
/// encode - see `can_encode_transfer_syntax` in `io.rs`). An older version of `store_scu`
/// proposed only one presentation context per SOP class, seeded from whichever file of that
/// class was probed first - if that file's native transfer syntax was JPEG 2000 and a peer
/// accepted it, any other file of that class then needed an encode into JPEG 2000 that always
/// failed, aborting the whole association. `store_scu` now proposes one context per (SOP class,
/// transfer syntax) pair actually present among the files being sent, so both files here land
/// under their own native transfer syntax with no transcode at all.
///
/// Uses two real fixtures rather than a hand-built second object: an earlier version of this
/// test stripped `PixelData` from a cloned/retagged object to sidestep encapsulation mismatches,
/// but that made `transcode_dcmnorm_object` a no-op (nothing to encode) and the test passed even
/// against the pre-fix code. `dx.dcm`'s native pixel data has to actually survive an attempted
/// transcode for the failure this guards against to be reachable at all.
#[test]
fn store_scu_avoids_transcoding_into_a_decode_only_transfer_syntax_shared_by_sop_class() {
    let path_a = fixture_path("dx2.dcm");
    let path_b = fixture_path("dx.dcm");

    let object_a = read_dicom_file(&path_a).unwrap();
    let object_b = read_dicom_file(&path_b).unwrap();
    let sop_class_uid = object_a
        .element(tags::SOP_CLASS_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let sop_instance_a = object_a
        .element(tags::SOP_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let sop_instance_b = object_b
        .element(tags::SOP_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim_end_matches(['\0', ' '])
        .to_owned();
    assert_eq!(
        object_b
            .meta()
            .media_storage_sop_class_uid
            .trim_end_matches(['\0', ' ']),
        sop_class_uid,
        "fixtures must share a SOP class for this test to be meaningful"
    );
    assert_eq!(
        object_a
            .meta()
            .transfer_syntax
            .trim_end_matches(['\0', ' ']),
        "1.2.840.10008.1.2.4.90"
    );
    assert_eq!(
        object_b
            .meta()
            .transfer_syntax
            .trim_end_matches(['\0', ' ']),
        uids::EXPLICIT_VR_LITTLE_ENDIAN
    );

    let expected_sop_class_uid = sop_class_uid.clone();
    let (scp_handle, addr) = spawn_mock_scp(sop_class_uid, move |association| {
        for _ in 0..2 {
            let (pc_id, request, dataset_bytes) = dimse_recv_command_with_data(association);
            assert!(!dataset_bytes.is_empty());
            assert_eq!(
                request
                    .element(tags::AFFECTED_SOP_CLASS_UID)
                    .unwrap()
                    .to_str()
                    .unwrap(),
                expected_sop_class_uid,
            );
            let message_id = dimse_message_id(&request);
            let response = InMemDicomObject::command_from_element_iter([
                DataElement::new(
                    tags::AFFECTED_SOP_CLASS_UID,
                    VR::UI,
                    dicom_value!(Str, expected_sop_class_uid.clone()),
                ),
                DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
                DataElement::new(
                    tags::MESSAGE_ID_BEING_RESPONDED_TO,
                    VR::US,
                    dicom_value!(U16, [message_id]),
                ),
                DataElement::new(
                    tags::COMMAND_DATA_SET_TYPE,
                    VR::US,
                    dicom_value!(U16, [0x0101]),
                ),
                DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
            ]);
            dimse_send_command(association, pc_id, &response);
        }
    });

    let results = store_scu(
        &addr.to_string(),
        &[path_a.clone(), path_b.clone()],
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: false,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();

    assert_eq!(results.len(), 2);
    assert!(
        results.iter().all(|result| result.status == 0),
        "expected both sends to succeed: {results:?}"
    );
    assert_eq!(results[0].sop_instance_uid, sop_instance_a);
    assert_eq!(results[1].sop_instance_uid, sop_instance_b);

    scp_handle.join().unwrap();
}

/// Regression test for a production failure: a peer that rejects a file's native (compressed)
/// transfer syntax but accepts `store_scu`'s own Explicit/Implicit VR Little Endian fallback
/// context. `select_store_presentation_context`'s fallback branch used to call
/// `can_encode_pixel_data` (via `can_encode_transfer_syntax`) to decide whether a negotiated
/// context was usable as a transcode target - but that check only looks at pixel-data *codec*
/// availability, which is unconditionally `false` for a non-encapsulated transfer syntax like
/// Explicit/Implicit VR Little Endian (there's no codec involved in writing a native dataset at
/// all). So even though the peer had just accepted the fallback context, it was never picked as
/// eligible, and the send failed with `NoAcceptablePresentationContext` - see `can_encode_transfer_syntax`
/// in `io.rs`.
#[test]
fn store_scu_transcodes_into_fallback_context_when_peer_rejects_native_transfer_syntax() {
    let source = fixture_path("dx2.dcm");
    let object = read_dicom_file(&source).unwrap();
    let sop_class_uid = object
        .element(tags::SOP_CLASS_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let sop_instance_uid = object
        .element(tags::SOP_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim_end_matches(['\0', ' '])
        .to_owned();
    assert_eq!(
        object.meta().transfer_syntax.trim_end_matches(['\0', ' ']),
        "1.2.840.10008.1.2.4.90"
    );

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let expected_sop_class_uid = sop_class_uid.clone();
    let scp_handle = std::thread::spawn(move || {
        // Only the two fallback transfer syntaxes store_scu can always write - never the file's
        // own native (compressed) one - simulating a peer that can't handle JPEG 2000.
        let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
            .ae_title("MOCK-SCP")
            .with_abstract_syntax(expected_sop_class_uid.clone())
            .with_transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .with_transfer_syntax(uids::IMPLICIT_VR_LITTLE_ENDIAN);
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();

        let (pc_id, request, dataset_bytes) = dimse_recv_command_with_data(&mut association);
        assert!(!dataset_bytes.is_empty());
        assert_eq!(
            request
                .element(tags::AFFECTED_SOP_CLASS_UID)
                .unwrap()
                .to_str()
                .unwrap(),
            expected_sop_class_uid,
        );
        let message_id = dimse_message_id(&request);

        let response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, expected_sop_class_uid.clone()),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
        ]);
        dimse_send_command(&mut association, pc_id, &response);

        let pdu = association.receive().unwrap();
        assert_eq!(pdu, dcmnorm_dimse::pdu::Pdu::ReleaseRQ);
        association
            .send(&dcmnorm_dimse::pdu::Pdu::ReleaseRP)
            .unwrap();
    });

    let results = store_scu(
        &addr.to_string(),
        &[source],
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: false,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();

    assert_eq!(results.len(), 1);
    assert_eq!(results[0].status, 0);
    assert_eq!(results[0].sop_instance_uid, sop_instance_uid);
    scp_handle.join().unwrap();
}

/// What came of sending files to a peer.
struct Stored {
    /// The transfer syntax and the data set of each file that arrived.
    received: Vec<(String, Vec<u8>)>,
    results: Vec<super::StoreScuResult>,
    log: Vec<String>,
}

/// Sends `files`, all of one SOP class, to a peer that accepts only `transfer_syntaxes`. It waits for
/// `arriving` of them.
#[cfg(feature = "video-codec")]
fn store_to_peer(files: &[PathBuf], transfer_syntaxes: &[&str], arriving: usize) -> Stored {
    store_to_peer_with(files, transfer_syntaxes, arriving, false)
}

/// `store_to_peer`, with `never_transcode` as asked.
fn store_to_peer_with(
    files: &[PathBuf],
    transfer_syntaxes: &[&str],
    arriving: usize,
    never_transcode: bool,
) -> Stored {
    let object = read_dicom_file(&files[0]).unwrap();
    let sop_class_uid = object.meta().media_storage_sop_class_uid().to_owned();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let mut scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(sop_class_uid.trim_end_matches(['\0', ' ']).to_owned());
    for uid in transfer_syntaxes {
        scp = scp.with_transfer_syntax((*uid).to_owned());
    }
    let peer = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let contexts = association.presentation_contexts().to_vec();
        let mut received = Vec::new();
        for _ in 0..arriving {
            let (pc_id, request, data_set) = dimse_recv_command_with_data(&mut association);
            let response = InMemDicomObject::command_from_element_iter([
                DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
                DataElement::new(
                    tags::MESSAGE_ID_BEING_RESPONDED_TO,
                    VR::US,
                    dicom_value!(U16, [dimse_message_id(&request)]),
                ),
                DataElement::new(
                    tags::COMMAND_DATA_SET_TYPE,
                    VR::US,
                    dicom_value!(U16, [0x0101]),
                ),
                DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
            ]);
            dimse_send_command(&mut association, pc_id, &response);
            let context = contexts.iter().find(|pc| pc.id == pc_id).unwrap();
            received.push((context.transfer_syntax.clone(), data_set));
        }
        association.receive().unwrap();
        association
            .send(&dcmnorm_dimse::pdu::Pdu::ReleaseRP)
            .unwrap();
        received
    });
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    struct Shared(std::sync::Arc<MockLogger>);
    impl DimseLogger for Shared {
        fn log(&self, message: String) {
            self.0.log(message);
        }
    }
    let results = store_scu(
        &addr.to_string(),
        files,
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode,
            timeout: None,
            on_log: Some(Box::new(Shared(logger.clone()))),
            cancel: None,
        },
    )
    .unwrap();
    let received = peer.join().unwrap();
    let log = logger.lines.lock().unwrap().clone();
    Stored {
        received,
        results,
        log,
    }
}

/// A video goes out as it is where the peer takes it. Where it has to be decoded, the log says
/// that it has another number of frames than it claims.
#[cfg(feature = "video-codec")]
#[test]
fn store_scu_sends_videos_and_reports_their_frame_count() {
    use dcmnorm_encoding::TransferSyntaxIndex;

    let mut object = read_dicom_file(fixture_path("video/mpeg2/ipb_closed.dcm")).unwrap();
    object.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        PrimitiveValue::from("999"),
    ));
    let path = std::env::temp_dir().join(format!("dcmnorm-store-video-{}.dcm", std::process::id()));
    write_dicom_file(&mut object, &path).unwrap();
    let received = |uid: &str| {
        let stored = store_to_peer(std::slice::from_ref(&path), &[uid], 1);
        assert_eq!(stored.results[0].status, 0);
        let (data_set, log) = (stored.received[0].1.clone(), stored.log);
        let ts = dcmnorm_transcode::TransferSyntaxRegistry.get(uid).unwrap();
        let data_set = InMemDicomObject::read_dataset_with_ts(data_set.as_slice(), ts).unwrap();
        let warnings: Vec<String> = log.into_iter().filter(|l| l.contains("warning")).collect();
        (data_set, warnings)
    };

    let (sent, warnings) = received("1.2.840.10008.1.2.4.100");
    let video = |object: &InMemDicomObject| {
        let element = object.element(tags::PIXEL_DATA).unwrap();
        element.fragments().unwrap().to_vec()
    };
    assert!(video(&sent) == video(&object));
    assert_eq!(warnings, Vec::<String>::new());

    let (sent, warnings) = received(uids::EXPLICIT_VR_LITTLE_ENDIAN);
    let frames = sent.element(tags::NUMBER_OF_FRAMES).unwrap();
    assert_eq!(frames.to_str().unwrap().trim(), "36");
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(warnings[0].contains("999") && warnings[0].contains("36 frames"));
    fs::remove_file(&path).unwrap();
}

/// A video that is too long to go uncompressed goes to a lossless context, whatever comes first. If
/// there is none it stays behind, and the files after it are still sent.
#[cfg(feature = "video-codec")]
#[test]
fn store_scu_never_sends_a_video_with_loss() {
    use dcmnorm_encoding::TransferSyntaxIndex;
    const JPEG: &str = "1.2.840.10008.1.2.4.50";
    const HTJ2K: &str = "1.2.840.10008.1.2.4.201";
    const MPEG_2: &str = "1.2.840.10008.1.2.4.100";
    let explicit = uids::EXPLICIT_VR_LITTLE_ENDIAN;

    let dir = std::env::temp_dir().join(format!("dcmnorm-store-long-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let save = |name: &str, object: &mut dcmnorm_object::DefaultDicomObject| {
        let path = dir.join(name);
        write_dicom_file(object, &path).unwrap();
        path
    };
    let mut video = read_dicom_file(fixture_path("video/mpeg2/ipb_closed.dcm")).unwrap();
    let (rows, columns) = (36u16, 44u16);
    for (tag, value) in [(tags::ROWS, rows), (tags::COLUMNS, columns)] {
        video.put(DataElement::new(tag, VR::US, dicom_value!(U16, [value])));
    }
    let native = transcode_dcmnorm_object(&video, explicit).unwrap();
    // Images of the same SOP class, through which the peer comes to accept their syntaxes.
    let mut jpeg = transcode_dcmnorm_object(&native, JPEG).unwrap();
    let mut htj2k = transcode_dcmnorm_object(&native, HTJ2K).unwrap();
    let jpeg = save("jpeg.dcm", &mut jpeg);
    let htj2k = save("htj2k.dcm", &mut htj2k);
    let video = save("video.dcm", &mut video);
    let sent = |stored: &Stored| -> Vec<String> {
        stored.received.iter().map(|(uid, _)| uid.clone()).collect()
    };

    // It fits: uncompressed.
    let files = [jpeg.clone(), htj2k.clone(), video.clone()];
    let stored = store_to_peer(&files, &[JPEG, HTJ2K, explicit], 3);
    assert_eq!(sent(&stored), [JPEG, HTJ2K, explicit]);

    super::mpeg::LONGEST_NATIVE.set(100_000);
    let stored = store_to_peer(&files, &[JPEG, HTJ2K, explicit], 3);
    assert_eq!(sent(&stored), [JPEG, HTJ2K, HTJ2K]);
    assert!(stored
        .results
        .iter()
        .all(|r| r.status == 0 && r.error.is_none()));
    let ts = dcmnorm_transcode::TransferSyntaxRegistry
        .get(HTJ2K)
        .unwrap();
    let data_set = InMemDicomObject::read_dataset_with_ts(&*stored.received[2].1, ts).unwrap();
    let object = data_set
        .with_meta(dcmnorm_object::FileMetaTableBuilder::new().transfer_syntax(HTJ2K))
        .unwrap();
    super::mpeg::LONGEST_NATIVE.set(0xFFFF_FFFE);
    let pixels = |object: &dcmnorm_object::DefaultDicomObject| {
        let element = object.element(tags::PIXEL_DATA).unwrap();
        element.to_bytes().unwrap().into_owned()
    };
    let arrived = transcode_dcmnorm_object(&object, explicit).unwrap();
    assert!(pixels(&arrived) == pixels(&native), "nothing is lost");

    super::mpeg::LONGEST_NATIVE.set(100_000);
    for accepted in [&[JPEG, explicit][..], &[JPEG]] {
        let stored = store_to_peer(&[video.clone(), jpeg.clone()], accepted, 1);
        assert_eq!(sent(&stored), [JPEG], "the other file");
        let [failed, other] = &stored.results[..] else {
            panic!("{:?}", stored.results);
        };
        assert_eq!((other.status, &other.error), (0, &None));
        assert_eq!(failed.status, 0x0110);
        let error = failed.error.as_ref().unwrap();
        assert!(error.contains(HTJ2K) && error.contains(MPEG_2), "{error}");
        assert_eq!(error.contains("4 GiB"), accepted.len() == 2, "{error}");
        assert!(stored.log.iter().any(|line| line.contains(error)));
    }
    super::mpeg::LONGEST_NATIVE.set(0xFFFF_FFFE);
    fs::remove_dir_all(&dir).unwrap();
}

/// A video that no accepted context fits stays behind with its own error, whether the receiver took
/// another video syntax for its SOP class or nothing at all, and the other files are still sent.
#[cfg(feature = "video-codec")]
#[test]
fn store_scu_leaves_a_video_without_context_behind() {
    const H264: &str = "1.2.840.10008.1.2.4.102";
    let first = fixture_path("video/mpeg2/ipb_closed.dcm");
    let second = fixture_path("video/h264/h264_small.dcm");
    let stored = store_to_peer(&[first, second], &[H264], 1);
    let received: Vec<&str> = stored
        .received
        .iter()
        .map(|(uid, _)| uid.as_str())
        .collect();
    assert_eq!(received, [H264]);
    let [failed, sent] = &stored.results[..] else {
        panic!("{:?}", stored.results);
    };
    assert_eq!(failed.status, 0x0110);
    let error = failed.error.as_ref().expect("an error");
    assert!(error.contains("1.2.840.10008.1.2.4.100"), "{error}");
    assert_eq!((sent.status, &sent.error), (0, &None));

    // The receiver takes only the SOP class of the first file.
    let image = fixture_path("mr_small.dcm");
    let video = fixture_path("video/mpeg2/ipb_closed.dcm");
    let class = |path: &PathBuf| {
        let object = read_dicom_file(path).unwrap();
        let class = object.meta().media_storage_sop_class_uid().to_owned();
        class.trim_end_matches(['\0', ' ']).to_owned()
    };
    assert_ne!(class(&image), class(&video));
    let explicit = uids::EXPLICIT_VR_LITTLE_ENDIAN;
    let stored = store_to_peer(
        &[image.clone(), video, image],
        &[explicit, "1.2.840.10008.1.2.4.100"],
        2,
    );
    assert_eq!(stored.received.len(), 2);
    let [before, failed, after] = &stored.results[..] else {
        panic!("{:?}", stored.results);
    };
    for sent in [before, after] {
        assert_eq!((sent.status, &sent.error), (0, &None));
    }
    assert_eq!(failed.status, 0x0110);
    let error = failed.error.as_ref().expect("an error");
    assert!(error.contains("the receiver accepted none"), "{error}");
}

/// The same video with another transfer syntax in its file meta: what a neighbour of that syntax
/// makes the peer accept. Its data are not read by the mock peer.
#[cfg(feature = "video-codec")]
fn neighbour(dir: &Path, name: &str, uid: &str) -> PathBuf {
    use dcmnorm_encoding::TransferSyntaxIndex;
    let mut object = read_dicom_file(fixture_path("video/mpeg2/ipb_closed.dcm")).unwrap();
    let ts = dcmnorm_transcode::TransferSyntaxRegistry.get(uid).unwrap();
    object.meta_mut().set_transfer_syntax(ts);
    let path = dir.join(name);
    write_dicom_file(&mut object, &path).unwrap();
    path
}

/// `never_transcode` in a call with files of one SOP class in different transfer syntaxes: a file
/// is not converted to what the receiver accepted for another one, and the others still go out.
#[test]
fn store_scu_with_never_transcode_converts_no_file_of_a_mixed_call() {
    const EXPLICIT: &str = "1.2.840.10008.1.2.1";
    const IMPLICIT: &str = "1.2.840.10008.1.2";
    const DEFLATED: &str = "1.2.840.10008.1.2.1.99";
    let dir = std::env::temp_dir().join(format!("dcmnorm-store-never-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let file = |name: &str, uid: &str| {
        let object = read_dicom_file(fixture_path("mr_small.dcm")).unwrap();
        let mut object = super::transcode_dcmnorm_object(&object, uid).unwrap();
        object.put_str(tags::PATIENT_ID, VR::LO, name);
        let path = dir.join(name);
        write_dicom_file(&mut object, &path).unwrap();
        path
    };
    let files = [
        file("explicit", EXPLICIT),
        file("implicit", IMPLICIT),
        file("deflated", DEFLATED),
    ];
    let ids = |stored: &Stored| -> Vec<(String, String)> {
        stored
            .received
            .iter()
            .map(|(uid, bytes)| {
                let ts = dcmnorm_encoding::TransferSyntaxIndex::get(
                    &dcmnorm_transcode::TransferSyntaxRegistry,
                    uid,
                )
                .unwrap();
                let object = InMemDicomObject::read_dataset_with_ts(&bytes[..], ts).unwrap();
                let id = object.element(tags::PATIENT_ID).unwrap().to_str().unwrap();
                (id.trim_end().to_owned(), uid.clone())
            })
            .collect()
    };
    let pair = |id: &str, uid: &str| (id.to_owned(), uid.to_owned());

    for (accepted, name, index) in [(IMPLICIT, "implicit", 1), (DEFLATED, "deflated", 2)] {
        let stored = store_to_peer_with(&files, &[accepted], 1, true);
        assert_eq!(ids(&stored), [pair(name, accepted)]);
        assert_eq!(stored.results.len(), 3);
        for (n, result) in stored.results.iter().enumerate() {
            if n == index {
                assert_eq!((result.status, &result.error), (0, &None));
            } else {
                assert_eq!(result.status, 0x0110);
                let error = result.error.as_ref().unwrap();
                assert!(
                    error.contains("did not accept its transfer syntax"),
                    "{error}"
                );
            }
        }
    }
    // Without the option they are converted, as before.
    let stored = store_to_peer_with(&files, &[IMPLICIT], 3, false);
    assert_eq!(
        ids(&stored),
        ["explicit", "implicit", "deflated"].map(|name| pair(name, IMPLICIT))
    );
    fs::remove_dir_all(&dir).unwrap();
}

/// What the error of a video that stays behind says is true, whatever the neighbours of its SOP
/// class made the receiver accept; and a lossless syntax that this build writes is a context.
#[cfg(feature = "video-codec")]
#[test]
fn store_scu_tells_the_truth_about_a_video_that_stays_behind() {
    const RLE: &str = "1.2.840.10008.1.2.5";
    const JPEG_LOSSLESS: &str = "1.2.840.10008.1.2.4.70";
    const DEFLATED_FRAMES: &str = "1.2.840.10008.1.2.8.1";
    const ENCAPSULATED_NATIVE: &str = "1.2.840.10008.1.2.1.98";
    let dir = std::env::temp_dir().join(format!("dcmnorm-store-why-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let video = fixture_path("video/mpeg2/ipb_closed.dcm");

    // A neighbour of a syntax that this build cannot write: the video has nowhere to go.
    {
        let uid = JPEG_LOSSLESS;
        let other = neighbour(&dir, "other.dcm", uid);
        for never_transcode in [false, true] {
            let files = [video.clone(), other.clone()];
            let stored = store_to_peer_with(&files, &[uid], 1, never_transcode);
            assert_eq!(stored.received.len(), 1, "{uid}");
            let [failed, sent] = &stored.results[..] else {
                panic!("{:?}", stored.results);
            };
            assert_eq!((sent.status, &sent.error), (0, &None), "{uid}");
            assert_eq!(failed.status, 0x0110, "{uid}");
            let error = failed.error.as_ref().unwrap();
            let cause = if never_transcode {
                "the receiver did not accept its transfer syntax"
            } else {
                "the receiver accepted none"
            };
            assert!(error.contains(cause), "{error}");
            for false_claim in ["lossy step", "no lossless", "4 GiB"] {
                assert!(!error.contains(false_claim), "{uid}: {error}");
            }
            assert_eq!(
                error.contains("never-transcode"),
                never_transcode,
                "{error}"
            );
        }
    }
    // Lossless ones that it does write take it.
    for uid in [RLE, DEFLATED_FRAMES, ENCAPSULATED_NATIVE] {
        let other = neighbour(&dir, "other.dcm", uid);
        let stored = store_to_peer(&[video.clone(), other], &[uid], 2);
        let sent: Vec<&str> = stored
            .received
            .iter()
            .map(|(uid, _)| uid.as_str())
            .collect();
        assert_eq!(sent, [uid, uid]);
        assert!(stored.results.iter().all(|r| r.error.is_none()), "{uid}");
    }
    fs::remove_dir_all(&dir).unwrap();
}

/// Every kind of video that cannot be sent stays behind with its cause, with good files before and
/// after it, whether it is found out in reading, in checking or in converting.
#[cfg(feature = "video-codec")]
#[test]
fn store_scu_leaves_every_video_that_cannot_be_sent_behind() {
    use dcmnorm_core::value::{DataSetSequence, PixelFragmentSequence};
    const MPEG_2: &str = "1.2.840.10008.1.2.4.100";
    const DAMAGED: &[&str] = &["converting it to", "damaged video data at frame 17"];
    const CUT: &[&str] = &["cannot be got ready", "unexpected end"];
    const CUT_AS_IT_IS: &[&str] = &["cannot be got ready", "validating", "cut.dcm"];
    const ICON: &[&str] = &["cannot be got ready", "IconImageSequence"];
    let explicit = uids::EXPLICIT_VR_LITTLE_ENDIAN;
    let dir = std::env::temp_dir().join(format!("dcmnorm-store-bad-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let good = fixture_path("video/mpeg2/ipb_closed.dcm");
    let whole = fs::read(&good).unwrap();

    // The pixel data destroyed in the middle: the header and the structure still read.
    let mut damaged = whole.clone();
    let (from, to) = (damaged.len() / 2, damaged.len() * 3 / 4);
    damaged[from..to].fill(0x55);
    let damaged_path = dir.join("damaged.dcm");
    fs::write(&damaged_path, damaged).unwrap();
    // Cut off inside the pixel data.
    let cut_path = dir.join("cut.dcm");
    fs::write(&cut_path, &whole[..whole.len() * 3 / 5]).unwrap();
    // A compressed icon image, which the conversion does not take.
    let mut object = read_dicom_file(&good).unwrap();
    let icon = InMemDicomObject::from_element_iter([
        DataElement::new(tags::ROWS, VR::US, dicom_value!(U16, [4])),
        DataElement::new(tags::COLUMNS, VR::US, dicom_value!(U16, [4])),
        DataElement::new(tags::SAMPLES_PER_PIXEL, VR::US, dicom_value!(U16, [1])),
        DataElement::new(tags::BITS_ALLOCATED, VR::US, dicom_value!(U16, [8])),
        DataElement::new(tags::BITS_STORED, VR::US, dicom_value!(U16, [8])),
        DataElement::new(tags::HIGH_BIT, VR::US, dicom_value!(U16, [7])),
        DataElement::new(tags::PIXEL_REPRESENTATION, VR::US, dicom_value!(U16, [0])),
        DataElement::new(
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            dicom_value!(Str, "MONOCHROME2"),
        ),
        DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            PixelFragmentSequence::new(Vec::new(), vec![vec![0xFF, 0xD8, 0xFF, 0xD9]]),
        ),
    ]);
    object.put(DataElement::new(
        tags::ICON_IMAGE_SEQUENCE,
        VR::SQ,
        DataSetSequence::from(vec![icon]),
    ));
    let icon_path = dir.join("icon.dcm");
    write_dicom_file(&mut object, &icon_path).unwrap();

    // Each with what its error has to say, or nothing where the file goes out. One that is only
    // damaged inside goes out as it is when the peer takes its syntax: that is the peer's to judge.
    for (name, bad, accepted, causes) in [
        ("damaged", &damaged_path, vec![explicit], DAMAGED),
        ("cut", &cut_path, vec![explicit], CUT),
        // Its own syntax accepted: the check before the bytes go out.
        (
            "cut, as it is",
            &cut_path,
            vec![MPEG_2, explicit],
            CUT_AS_IT_IS,
        ),
        (
            "damaged, as it is",
            &damaged_path,
            vec![MPEG_2, explicit],
            &[],
        ),
        ("icon", &icon_path, vec![explicit], ICON),
        ("icon, as it is", &icon_path, vec![MPEG_2, explicit], &[]),
    ] {
        let files = [good.clone(), bad.clone(), good.clone()];
        let as_it_is = causes.is_empty();
        let arriving = if as_it_is { 3 } else { 2 };
        let stored = store_to_peer(&files, &accepted, arriving);
        assert_eq!(stored.received.len(), arriving, "{name}");
        let [before, behind, after] = &stored.results[..] else {
            panic!("{name}: {:?}", stored.results);
        };
        for sent in [before, after] {
            assert_eq!((sent.status, &sent.error), (0, &None), "{name}");
        }
        if as_it_is {
            continue;
        }
        assert_eq!(behind.status, 0x0110, "{name}");
        let error = behind.error.as_ref().unwrap();
        for cause in causes {
            assert!(error.contains(cause), "{name}: {cause} in {error}");
        }
        assert!(stored.log.iter().any(|line| line.contains(error)), "{name}");
    }
    fs::remove_dir_all(&dir).unwrap();
}

/// A limit of the call that is reached while a video is being got ready is still the call's: it
/// ends, and is not reported as a video that stays behind.
#[cfg(feature = "video-codec")]
#[test]
fn a_limit_reached_while_a_video_is_got_ready_ends_the_call() {
    let explicit = uids::EXPLICIT_VR_LITTLE_ENDIAN;
    let dir = std::env::temp_dir().join(format!("dcmnorm-store-limit-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let good = fixture_path("video/mpeg2/ipb_closed.dcm");
    let mut bytes = fs::read(&good).unwrap();
    let (from, to) = (bytes.len() / 2, bytes.len() * 3 / 4);
    bytes[from..to].fill(0x55);
    let broken = dir.join("broken.dcm");
    fs::write(&broken, bytes).unwrap();
    // The peer comes to accept HTJ2K through a neighbour; the video is made too long for the
    // other, so that it is converted to that.
    const HTJ2K: &str = "1.2.840.10008.1.2.4.201";
    let good = neighbour(&dir, "htj2k.dcm", HTJ2K);
    super::mpeg::LONGEST_NATIVE.set(100_000);

    let peer = |sop_class: String| {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
            .ae_title("MOCK-SCP")
            .with_abstract_syntax(sop_class)
            .with_transfer_syntax(HTJ2K.to_owned())
            .with_transfer_syntax(explicit.to_owned());
        let handle = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut association = scp.establish(stream).unwrap();
            // Takes the first file, and then waits for the end of the call.
            let (pc_id, request, _) = dimse_recv_command_with_data(&mut association);
            let response = InMemDicomObject::command_from_element_iter([
                DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
                DataElement::new(
                    tags::MESSAGE_ID_BEING_RESPONDED_TO,
                    VR::US,
                    dicom_value!(U16, [dimse_message_id(&request)]),
                ),
                DataElement::new(
                    tags::COMMAND_DATA_SET_TYPE,
                    VR::US,
                    dicom_value!(U16, [0x0101]),
                ),
                DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
            ]);
            dimse_send_command(&mut association, pc_id, &response);
            while association.receive().is_ok() {}
        });
        (handle, addr)
    };
    let sop_class = read_dicom_file(&good)
        .unwrap()
        .meta()
        .media_storage_sop_class_uid()
        .trim_end_matches(['\0', ' '])
        .to_owned();

    /// Acts when the conversion of the video begins, after the last check before it.
    struct AtConversion(Box<dyn Fn() + Send + Sync>);
    impl DimseLogger for AtConversion {
        fn log(&self, message: String) {
            if message.contains("too long to send uncompressed") {
                (self.0)();
            }
        }
    }
    let reached = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = || reached.load(std::sync::atomic::Ordering::SeqCst);
    let at_conversion = |act: Box<dyn Fn() + Send + Sync>| {
        let reached = reached.clone();
        Box::new(AtConversion(Box::new(move || {
            reached.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            act();
        })))
    };

    // Cancelled.
    let (handle, addr) = peer(sop_class.clone());
    let cancel = CancelSignal::new();
    let setter = cancel.clone();
    let result = store_scu(
        &addr.to_string(),
        &[good.clone(), broken.clone()],
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: false,
            timeout: None,
            on_log: Some(at_conversion(Box::new(move || {
                setter.request(CancelMode::Release)
            }))),
            cancel: Some(cancel),
        },
    );
    assert!(
        matches!(result, Err(DimseError::Cancelled(_))),
        "{result:?}"
    );
    assert_eq!(count(), 1, "the limit was reached in the conversion");
    handle.join().unwrap();

    // Out of time.
    let (handle, addr) = peer(sop_class);
    let result = store_scu(
        &addr.to_string(),
        &[good, broken],
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: false,
            // Passes when the test says so, not while the machine is busy with something else.
            timeout: Some(std::time::Duration::from_secs(3600)),
            on_log: Some(at_conversion(Box::new(|| {
                super::dimse::DEADLINE_PASSED.set(true);
            }))),
            cancel: None,
        },
    );
    super::dimse::DEADLINE_PASSED.set(false);
    assert!(
        matches!(result, Err(DimseError::AbsoluteTimeout)),
        "{result:?}"
    );
    assert_eq!(count(), 2, "the limit was reached in the conversion");
    handle.join().unwrap();
    fs::remove_dir_all(&dir).unwrap();
}

/// Sends `files` to a peer that takes Explicit VR Little Endian only, answers the first `answers` of
/// them, and leaves the release without an answer for `silence`.
fn store_to_silent_peer(
    files: &[PathBuf],
    answers: usize,
    silence: std::time::Duration,
    timeout: std::time::Duration,
    on_log: Box<dyn DimseLogger>,
    cancel: Option<std::sync::Arc<CancelSignal>>,
) -> Result<Vec<super::StoreScuResult>, DimseError> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
            .ae_title("MOCK-SCP")
            .promiscuous(true)
            .with_transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .establish(stream)
            .unwrap();
        for _ in 0..answers {
            let (pc_id, request, _) = dimse_recv_command_with_data(&mut association);
            let response = InMemDicomObject::command_from_element_iter([
                DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
                DataElement::new(
                    tags::MESSAGE_ID_BEING_RESPONDED_TO,
                    VR::US,
                    dicom_value!(U16, [dimse_message_id(&request)]),
                ),
                DataElement::new(
                    tags::COMMAND_DATA_SET_TYPE,
                    VR::US,
                    dicom_value!(U16, [0x0101]),
                ),
                DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
            ]);
            dimse_send_command(&mut association, pc_id, &response);
        }
        let _ = association.receive();
        std::thread::sleep(silence);
        let _ = association.send(&dcmnorm_dimse::pdu::Pdu::ReleaseRP);
    });
    store_scu(
        &addr.to_string(),
        files,
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: false,
            timeout: Some(timeout),
            on_log: Some(on_log),
            cancel,
        },
    )
}

/// Runs `act` on every line of the log that has `marker`.
struct OnLog<F>(&'static str, F);
impl<F: Fn() + Send + Sync> DimseLogger for OnLog<F> {
    fn log(&self, message: String) {
        if message.contains(self.0) {
            (self.1)();
        }
    }
}

/// The release has only what is left of the time of the call, also when nothing was read before it,
/// and what the receiver has answered is kept when the release comes too late.
#[cfg(feature = "video-codec")]
#[test]
fn a_late_release_neither_holds_up_a_store_nor_loses_its_results() {
    use std::time::{Duration, Instant};
    let image = fixture_path("mr_small.dcm");
    // Too long to be sent uncompressed: it stays behind without a word to the peer.
    let video = fixture_path("video/mpeg2/ipb_closed.dcm");
    super::mpeg::LONGEST_NATIVE.set(100_000);
    for (files, answers, statuses) in [
        (vec![image.clone()], 1, vec![0]),
        (vec![image, video.clone()], 1, vec![0, 0x0110]),
        (vec![video], 0, vec![0x0110]),
    ] {
        let timeout = Duration::from_secs(2);
        let begin = Instant::now();
        // Most of the time is gone when the last file has its result.
        let marker = if statuses.ends_with(&[0x0110]) {
            "the video was not sent"
        } else {
            "received C-STORE-RSP"
        };
        let late = OnLog(marker, || std::thread::sleep(Duration::from_millis(1700)));
        let silence = Duration::from_secs(6);
        let results = store_to_silent_peer(&files, answers, silence, timeout, Box::new(late), None)
            .expect("the results");
        let took = begin.elapsed();
        assert!(
            took < Duration::from_millis(2900),
            "{statuses:?} took {took:?}"
        );
        let got: Vec<u16> = results.iter().map(|r| r.status).collect();
        assert_eq!(got, statuses);
    }
    super::mpeg::LONGEST_NATIVE.set(0xFFFF_FFFE);
}

/// When a limit is reached between two files, the next one is not even opened.
#[test]
fn no_file_is_read_after_a_limit() {
    let dir = std::env::temp_dir().join(format!("dcmnorm-store-stop-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let first = fixture_path("mr_small.dcm");
    for late in [false, true] {
        let second = dir.join("second.dcm");
        fs::copy(&first, &second).unwrap();
        let cancel = CancelSignal::new();
        let (setter, gone) = (cancel.clone(), second.clone());
        // Reading the second file would fail with an error of its own.
        let after_first = OnLog("received C-STORE-RSP", move || {
            fs::remove_file(&gone).unwrap();
            if late {
                super::dimse::DEADLINE_PASSED.set(true);
            } else {
                setter.request(CancelMode::Abort);
            }
        });
        let result = store_to_silent_peer(
            &[first.clone(), second],
            1,
            std::time::Duration::ZERO,
            std::time::Duration::from_secs(3600),
            Box::new(after_first),
            Some(cancel),
        );
        super::dimse::DEADLINE_PASSED.set(false);
        match result {
            Err(DimseError::AbsoluteTimeout) if late => {}
            Err(DimseError::Cancelled(_)) if !late => {}
            other => panic!("{other:?}"),
        }
    }
    fs::remove_dir_all(&dir).unwrap();
}

/// A video that cannot be turned into what the peer takes stays behind with the cause; the files
/// after it still go out.
#[cfg(feature = "video-codec")]
#[test]
fn store_scu_leaves_a_video_that_cannot_be_decoded_behind() {
    let explicit = uids::EXPLICIT_VR_LITTLE_ENDIAN;
    let dir = std::env::temp_dir().join(format!("dcmnorm-store-broken-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let good = fixture_path("video/mpeg2/ipb_closed.dcm");
    // The same file with its pixel data destroyed in the middle: the header still reads.
    let mut bytes = fs::read(&good).unwrap();
    let (from, to) = (bytes.len() / 2, bytes.len() * 3 / 4);
    bytes[from..to].fill(0x55);
    let broken = dir.join("broken.dcm");
    fs::write(&broken, bytes).unwrap();
    let stored = store_to_peer(&[broken, good], &[explicit], 1);
    assert_eq!(stored.received.len(), 1);
    let [failed, sent] = &stored.results[..] else {
        panic!("{:?}", stored.results);
    };
    assert_eq!((sent.status, &sent.error), (0, &None));
    assert_eq!(failed.status, 0x0110);
    let error = failed.error.as_ref().unwrap();
    for cause in ["converting it to", "damaged video data at frame 17"] {
        assert!(error.contains(cause), "{cause} in {error}");
    }
    assert!(stored.log.iter().any(|line| line.contains(error)));
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn find_scu_collects_pending_matches_until_success_status() {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let (scp_handle, addr) = spawn_mock_scp(abstract_syntax, move |association| {
        let pc = association.presentation_contexts()[0].clone();
        let ts = {
            use dcmnorm_encoding::TransferSyntaxIndex;
            dcmnorm_transcode::TransferSyntaxRegistry
                .get(&pc.transfer_syntax)
                .unwrap()
        };

        let (_pc_id, request, identifier_bytes) = dimse_recv_command_with_data(association);
        let message_id = dimse_message_id(&request);
        let query =
            InMemDicomObject::read_dataset_with_ts(identifier_bytes.as_slice(), ts).unwrap();
        assert_eq!(
            query
                .element(tags::QUERY_RETRIEVE_LEVEL)
                .unwrap()
                .to_str()
                .unwrap(),
            "STUDY"
        );
        assert_eq!(
            query.element(tags::PATIENT_ID).unwrap().to_str().unwrap(),
            "MRN123"
        );

        // one pending match: Command (status=pending) + Data (the matched Identifier)
        let pending_command = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, abstract_syntax),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8020])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0001]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0xFF00])),
        ]);
        dimse_send_command(association, pc.id, &pending_command);

        let matched = InMemDicomObject::from_element_iter([
            DataElement::new(
                tags::STUDY_INSTANCE_UID,
                VR::UI,
                dicom_value!(Str, "1.2.3.4.5"),
            ),
            DataElement::new(tags::PATIENT_NAME, VR::PN, dicom_value!(Str, "DOE^JANE")),
        ]);
        let mut matched_bytes = Vec::new();
        matched
            .write_dataset_with_ts(&mut matched_bytes, ts)
            .unwrap();
        association
            .send(&dcmnorm_dimse::pdu::Pdu::PData {
                data: vec![dcmnorm_dimse::pdu::PDataValue {
                    presentation_context_id: pc.id,
                    value_type: dcmnorm_dimse::pdu::PDataValueType::Data,
                    is_last: true,
                    data: matched_bytes,
                }],
            })
            .unwrap();

        // final response: Command only, status=success
        let final_command = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, abstract_syntax),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8020])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
        ]);
        dimse_send_command(association, pc.id, &final_command);
    });

    let mut query = std::collections::HashMap::new();
    query.insert("PatientID".to_owned(), "MRN123".to_owned());
    let matches = find_scu(
        &addr.to_string(),
        &query,
        FindScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: None,
            on_log: None,
            cancel: None,
            ..Default::default()
        },
    )
    .unwrap();

    assert_eq!(matches.len(), 1);
    let value: serde_json::Value = serde_json::from_str(&matches[0]).unwrap();
    assert_eq!(value["0020000D"], "1.2.3.4.5");
    assert_eq!(value["00100010"], "DOE^JANE");
    scp_handle.join().unwrap();
}

#[test]
fn move_scu_collects_suboperation_progress_until_terminal_status() {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_MOVE;
    let (scp_handle, addr) = spawn_mock_scp(abstract_syntax, move |association| {
        let (pc_id, request, _identifier_bytes) = dimse_recv_command_with_data(association);
        let message_id = dimse_message_id(&request);
        assert_eq!(
            request
                .element(tags::MOVE_DESTINATION)
                .unwrap()
                .to_str()
                .unwrap(),
            "MOVE-DEST",
        );

        let pending = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, abstract_syntax),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8021])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0xFF00])),
            DataElement::new(
                tags::NUMBER_OF_REMAINING_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [1]),
            ),
            DataElement::new(
                tags::NUMBER_OF_COMPLETED_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
            DataElement::new(
                tags::NUMBER_OF_FAILED_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
            DataElement::new(
                tags::NUMBER_OF_WARNING_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
        ]);
        dimse_send_command(association, pc_id, &pending);

        let final_response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, abstract_syntax),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8021])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
            DataElement::new(
                tags::NUMBER_OF_REMAINING_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
            DataElement::new(
                tags::NUMBER_OF_COMPLETED_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [1]),
            ),
            DataElement::new(
                tags::NUMBER_OF_FAILED_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
            DataElement::new(
                tags::NUMBER_OF_WARNING_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
        ]);
        dimse_send_command(association, pc_id, &final_response);
    });

    let result = move_scu(
        &addr.to_string(),
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: None,
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: None,
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    )
    .unwrap();

    assert_eq!(result.status, 0);
    assert_eq!(result.completed, 1);
    assert_eq!(result.failed, 0);
    assert_eq!(result.warning, 0);
    assert_eq!(result.remaining, 0);
    scp_handle.join().unwrap();
}

/// Regression test for a RamSoft PACS C-MOVE SCP: on a Failure status it sends a Type 1C
/// Identifier (Failed SOP Instance UID List, PS3.7 Table 9.3-5) as its own P-DATA-TF, separate
/// from the command PDU - unlike `find_scu`'s per-match Identifier, which `dimse_send_command`'s
/// callers combine into a single `Pdu::PData`. Before the `command_has_dataset` drain in
/// `move_scu`, that stray PDU was still on the wire when `release()` next called `receive()`
/// expecting `Pdu::ReleaseRP`, and the old dicom-ul dependency (since replaced by
/// `crates/dcmnorm-dimse`) rejected it as "unexpected response from peer".
#[test]
fn move_scu_drains_failed_sop_instance_uid_list_sent_as_separate_pdu() {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_MOVE;
    let (scp_handle, addr) = spawn_mock_scp(abstract_syntax, move |association| {
        let (pc_id, request, _identifier_bytes) = dimse_recv_command_with_data(association);
        let message_id = dimse_message_id(&request);

        // Final response: status=Failure (0xA702, "refused: out of resources - unable to
        // perform sub-operations"), CommandDataSetType != 0x0101 so an Identifier follows.
        let final_response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, abstract_syntax),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8021])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0001]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0xA702])),
            DataElement::new(
                tags::NUMBER_OF_REMAINING_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
            DataElement::new(
                tags::NUMBER_OF_COMPLETED_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
            DataElement::new(
                tags::NUMBER_OF_FAILED_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [1]),
            ),
            DataElement::new(
                tags::NUMBER_OF_WARNING_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
        ]);
        dimse_send_command(association, pc_id, &final_response);

        // The Identifier arrives as its own P-DATA-TF, not combined with the command above -
        // this is the shape that tripped up release() before the fix.
        let identifier = InMemDicomObject::from_element_iter([DataElement::new(
            tags::FAILED_SOP_INSTANCE_UID_LIST,
            VR::UI,
            dicom_value!(Str, "1.2.3.4.5.6"),
        )]);
        let mut identifier_bytes = Vec::new();
        identifier
            .write_dataset_with_ts(&mut identifier_bytes, dimse_implicit_vr_le())
            .unwrap();
        association
            .send(&dcmnorm_dimse::pdu::Pdu::PData {
                data: vec![dcmnorm_dimse::pdu::PDataValue {
                    presentation_context_id: pc_id,
                    value_type: dcmnorm_dimse::pdu::PDataValueType::Data,
                    is_last: true,
                    data: identifier_bytes,
                }],
            })
            .unwrap();
    });

    let result = move_scu(
        &addr.to_string(),
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: None,
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: None,
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    )
    .unwrap();

    assert_eq!(result.status, 0xA702);
    assert_eq!(result.failed, 1);
    scp_handle.join().unwrap();
}

/// Regression test for a bug found while investigating why a customer's C-MOVE association
/// failures were showing up with no log trail at all: every `*_scu` function ended with a bare
/// `assoc.release()?`, so a peer that sends anything other than `Pdu::ReleaseRP` in response to
/// our A-RELEASE-RQ (e.g. a stray PDU, mirroring the same "extra PDU where a clean handshake step
/// was expected" shape as the RamSoft case above, just at release time instead of mid-response)
/// used to fail *silently* - no "aborting association" log line, unlike every other error path in
/// this file - AND used to turn an already-successful move into a reported failure, since the
/// bare `?` discarded the already-known-good terminal result. Neither is right: the terminal
/// C-MOVE-RSP already answered whether the retrieve succeeded (status Success here); a peer being
/// sloppy about the *transport-level* teardown afterward shouldn't retroactively fail the move and
/// send a queue-backed caller off re-driving a retrieve the source already completed. So this must
/// still return `Ok` with the real terminal result, not an `Err` - the release failure is only
/// ever observable via the log, which isn't asserted here (no test plumbing captures `on_log`
/// output yet), just the return value.
#[test]
fn move_scu_still_returns_the_terminal_result_when_the_peer_does_not_send_release_rp() {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_MOVE;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(abstract_syntax);

    let scp_handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let (pc_id, request, _identifier_bytes) = dimse_recv_command_with_data(&mut association);
        let message_id = dimse_message_id(&request);

        // A normal terminal Success response, no trailing dataset - nothing unusual about the
        // move itself, only about what happens next.
        let final_response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, abstract_syntax),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8021])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
            DataElement::new(
                tags::NUMBER_OF_COMPLETED_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [1]),
            ),
            DataElement::new(
                tags::NUMBER_OF_FAILED_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
            DataElement::new(
                tags::NUMBER_OF_WARNING_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
        ]);
        dimse_send_command(&mut association, pc_id, &final_response);

        // The client now sends A-RELEASE-RQ expecting A-RELEASE-RP back - instead, send a stray
        // P-DATA-TF, the same "unexpected PDU where the handshake expected something specific"
        // shape that broke the old dicom-ul dependency's release() (see the regression test
        // above) and that dcmnorm_dimse's release() must tolerate instead.
        let pdu = association.receive().unwrap();
        assert_eq!(pdu, dcmnorm_dimse::pdu::Pdu::ReleaseRQ);
        let _ = association.send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![dcmnorm_dimse::pdu::PDataValue {
                presentation_context_id: pc_id,
                value_type: dcmnorm_dimse::pdu::PDataValueType::Data,
                is_last: true,
                data: vec![0u8; 4],
            }],
        });
    });

    let result = move_scu(
        &addr.to_string(),
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: Some(std::time::Duration::from_secs(5)),
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: None,
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    );

    let result = result
        .expect("a release-phase failure must not turn an already-successful move into an Err");
    assert_eq!(result.status, 0x0000);
    assert_eq!(result.completed, 1);
    scp_handle.join().unwrap();
}

/// Regression test for the bug this whole absolute-timeout mechanism exists to fix: a peer that
/// keeps an association alive by responding with periodic pending statuses, but never actually
/// reaches a terminal status, used to hang `move_scu` forever - each individual read had its own
/// per-syscall timeout, but a fresh response before it elapsed reset that window indefinitely.
/// `options.timeout` is now an absolute deadline (via `poll_bounded`), so this must return
/// `AbsoluteTimeout` once it elapses, not hang past it.
#[test]
fn move_scu_aborts_on_absolute_timeout_despite_continued_pending_responses() {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_MOVE;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(abstract_syntax);

    let scp_handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let (pc_id, request, _identifier_bytes) = dimse_recv_command_with_data(&mut association);
        let message_id = dimse_message_id(&request);

        // Keeps sending "still working" pending responses well past the client's configured
        // absolute timeout - real progress never happens, but the association never goes quiet
        // either. Ignores send errors past that point: once the client's deadline trips and it
        // aborts, further sends here fail (broken pipe) - expected, not a test failure.
        for _ in 0..20 {
            let pending = InMemDicomObject::command_from_element_iter([
                DataElement::new(
                    tags::AFFECTED_SOP_CLASS_UID,
                    VR::UI,
                    dicom_value!(Str, abstract_syntax),
                ),
                DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8021])),
                DataElement::new(
                    tags::MESSAGE_ID_BEING_RESPONDED_TO,
                    VR::US,
                    dicom_value!(U16, [message_id]),
                ),
                DataElement::new(
                    tags::COMMAND_DATA_SET_TYPE,
                    VR::US,
                    dicom_value!(U16, [0x0101]),
                ),
                DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0xFF00])),
                DataElement::new(
                    tags::NUMBER_OF_REMAINING_SUBOPERATIONS,
                    VR::US,
                    dicom_value!(U16, [1]),
                ),
                DataElement::new(
                    tags::NUMBER_OF_COMPLETED_SUBOPERATIONS,
                    VR::US,
                    dicom_value!(U16, [0]),
                ),
                DataElement::new(
                    tags::NUMBER_OF_FAILED_SUBOPERATIONS,
                    VR::US,
                    dicom_value!(U16, [0]),
                ),
                DataElement::new(
                    tags::NUMBER_OF_WARNING_SUBOPERATIONS,
                    VR::US,
                    dicom_value!(U16, [0]),
                ),
            ]);
            if association
                .send(&dcmnorm_dimse::pdu::Pdu::PData {
                    data: vec![dcmnorm_dimse::pdu::PDataValue {
                        presentation_context_id: pc_id,
                        value_type: dcmnorm_dimse::pdu::PDataValueType::Command,
                        is_last: true,
                        data: {
                            let mut buf = Vec::new();
                            pending
                                .write_dataset_with_ts(&mut buf, dimse_implicit_vr_le())
                                .unwrap();
                            buf
                        },
                    }],
                })
                .is_err()
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
    });

    let result = move_scu(
        &addr.to_string(),
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: Some(std::time::Duration::from_millis(200)),
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: None,
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    );

    assert!(
        matches!(result, Err(DimseError::AbsoluteTimeout)),
        "expected AbsoluteTimeout, got {result:?}"
    );
    scp_handle.join().unwrap();
}

/// A retrieve's cache directory going quiet is a faster, more specific signal than the absolute
/// timeout that a source PACS has stopped making real progress - even if it's still nominally
/// "alive" at the protocol level (periodic pending responses, as here). No absolute `timeout` is
/// set, so only `stale_data_timeout` can end this call; it must fire well before the test would
/// otherwise hang.
#[test]
fn move_scu_aborts_when_stale_data_path_receives_no_new_files() {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_MOVE;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(abstract_syntax);

    let scp_handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let (pc_id, request, _identifier_bytes) = dimse_recv_command_with_data(&mut association);
        let message_id = dimse_message_id(&request);

        for _ in 0..20 {
            let pending = InMemDicomObject::command_from_element_iter([
                DataElement::new(
                    tags::AFFECTED_SOP_CLASS_UID,
                    VR::UI,
                    dicom_value!(Str, abstract_syntax),
                ),
                DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8021])),
                DataElement::new(
                    tags::MESSAGE_ID_BEING_RESPONDED_TO,
                    VR::US,
                    dicom_value!(U16, [message_id]),
                ),
                DataElement::new(
                    tags::COMMAND_DATA_SET_TYPE,
                    VR::US,
                    dicom_value!(U16, [0x0101]),
                ),
                DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0xFF00])),
                DataElement::new(
                    tags::NUMBER_OF_REMAINING_SUBOPERATIONS,
                    VR::US,
                    dicom_value!(U16, [1]),
                ),
                DataElement::new(
                    tags::NUMBER_OF_COMPLETED_SUBOPERATIONS,
                    VR::US,
                    dicom_value!(U16, [0]),
                ),
                DataElement::new(
                    tags::NUMBER_OF_FAILED_SUBOPERATIONS,
                    VR::US,
                    dicom_value!(U16, [0]),
                ),
                DataElement::new(
                    tags::NUMBER_OF_WARNING_SUBOPERATIONS,
                    VR::US,
                    dicom_value!(U16, [0]),
                ),
            ]);
            if association
                .send(&dcmnorm_dimse::pdu::Pdu::PData {
                    data: vec![dcmnorm_dimse::pdu::PDataValue {
                        presentation_context_id: pc_id,
                        value_type: dcmnorm_dimse::pdu::PDataValueType::Command,
                        is_last: true,
                        data: {
                            let mut buf = Vec::new();
                            pending
                                .write_dataset_with_ts(&mut buf, dimse_implicit_vr_le())
                                .unwrap();
                            buf
                        },
                    }],
                })
                .is_err()
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
    });

    // Deliberately never written to - this is what makes the connection "stale" despite the
    // peer's continued pending responses.
    let watch_dir = std::env::temp_dir().join(format!(
        "dcmnorm-stale-data-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&watch_dir).unwrap();

    let result = move_scu(
        &addr.to_string(),
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: None,
            stale_data_path: Some(watch_dir.clone()),
            stale_data_timeout: Some(std::time::Duration::from_millis(200)),
            on_log: None,
            cancel: None,
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    );

    match &result {
        Err(DimseError::StaleDataConnection { path }) => assert_eq!(path, &watch_dir),
        other => panic!("expected StaleDataConnection, got {other:?}"),
    }
    scp_handle.join().unwrap();
    fs::remove_dir_all(&watch_dir).ok();
}

/// A source PACS (e.g. EXA) that pushes the study over its own separate C-STORE association but
/// never sends a terminal C-MOVE-RSP nor releases this one used to only ever end via
/// `options.timeout` - correct, but slow, and it reports the move as failed even though the
/// study had already fully arrived. `MoveScuOptions::cancel` lets an external caller (the API's
/// chain-rules "cancel-move" RPC, once the matching insert task confirms the study landed) end
/// the wait itself; asserts this produces a successful, `cancelled: true` result carrying the
/// last pending response's sub-operation counts, not an error - and that it doesn't depend on
/// `options.timeout` elapsing at all (`timeout: None` here).
#[test]
fn move_scu_returns_cancelled_result_when_signalled_mid_wait() {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_MOVE;
    let cancel = CancelSignal::new();
    let cancel_setter = cancel.clone();

    let (scp_handle, addr) = spawn_mock_scp(abstract_syntax, move |association| {
        let (pc_id, request, _identifier_bytes) = dimse_recv_command_with_data(association);
        let message_id = dimse_message_id(&request);

        let send_pending =
            |association: &mut dcmnorm_dimse::ServerAssociation<std::net::TcpStream>| {
                let pending = InMemDicomObject::command_from_element_iter([
                    DataElement::new(
                        tags::AFFECTED_SOP_CLASS_UID,
                        VR::UI,
                        dicom_value!(Str, abstract_syntax),
                    ),
                    DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8021])),
                    DataElement::new(
                        tags::MESSAGE_ID_BEING_RESPONDED_TO,
                        VR::US,
                        dicom_value!(U16, [message_id]),
                    ),
                    DataElement::new(
                        tags::COMMAND_DATA_SET_TYPE,
                        VR::US,
                        dicom_value!(U16, [0x0101]),
                    ),
                    DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0xFF00])),
                    DataElement::new(
                        tags::NUMBER_OF_REMAINING_SUBOPERATIONS,
                        VR::US,
                        dicom_value!(U16, [1]),
                    ),
                    DataElement::new(
                        tags::NUMBER_OF_COMPLETED_SUBOPERATIONS,
                        VR::US,
                        dicom_value!(U16, [0]),
                    ),
                    DataElement::new(
                        tags::NUMBER_OF_FAILED_SUBOPERATIONS,
                        VR::US,
                        dicom_value!(U16, [0]),
                    ),
                    DataElement::new(
                        tags::NUMBER_OF_WARNING_SUBOPERATIONS,
                        VR::US,
                        dicom_value!(U16, [0]),
                    ),
                ]);
                association
                    .send(&dcmnorm_dimse::pdu::Pdu::PData {
                        data: vec![dcmnorm_dimse::pdu::PDataValue {
                            presentation_context_id: pc_id,
                            value_type: dcmnorm_dimse::pdu::PDataValueType::Command,
                            is_last: true,
                            data: {
                                let mut buf = Vec::new();
                                pending
                                    .write_dataset_with_ts(&mut buf, dimse_implicit_vr_le())
                                    .unwrap();
                                buf
                            },
                        }],
                    })
                    .unwrap();
            };

        // Sends exactly two pending responses, then stops (never reaches, or releases at, a
        // terminal one) - only `cancel`, set once the client is known to have already seen the
        // first response, ends this. Stopping here (rather than looping indefinitely) matters:
        // any further sends racing the client's own release handshake below would corrupt it
        // with an unexpected PDU.
        send_pending(association);
        std::thread::sleep(std::time::Duration::from_millis(40));
        // Set before the second send (not after): the client's second read attempt (for this
        // response) starts as soon as it's done processing the first, likely before this sleep
        // elapses, so the flag must already be true by the time that second response arrives -
        // it's caught on the client's *third* read attempt instead.
        cancel_setter.request(CancelMode::Release);
        send_pending(association);
    });

    let result = move_scu(
        &addr.to_string(),
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: None,
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: Some(cancel),
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    )
    .unwrap();

    assert!(
        result.cancelled,
        "expected a cancelled result, got {result:?}"
    );
    assert_eq!(result.cancelled_via, Some(CancelMode::Release));
    assert_eq!(result.status, 0);
    assert_eq!(result.remaining, 1);
    assert_eq!(result.completed, 0);
    scp_handle.join().unwrap();
}

/// `CancelMode::Abort` sends A-ABORT immediately instead of a graceful A-RELEASE handshake -
/// unlike the `Release` case above (which the mock SCP acks with a real `ReleaseRP`), the mock
/// SCP here never responds to anything at all, and the assertion is that the client's call still
/// returns promptly with `cancelled_via: Some(Abort)`, and that what actually arrived on the wire
/// was a real `Pdu::AbortRQ` - not a `ReleaseRQ` the peer just happened to not answer.
#[test]
fn move_scu_hard_aborts_immediately_when_cancel_mode_is_abort() {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_MOVE;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(abstract_syntax);

    let scp_handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let _ = dimse_recv_command_with_data(&mut association);
        // Never sends any C-MOVE-RSP at all - proves the abort doesn't wait on the peer for
        // anything, unlike the graceful `Release` case.
        let pdu = association.receive().unwrap();
        assert!(
            matches!(pdu, dcmnorm_dimse::pdu::Pdu::AbortRQ { .. }),
            "expected AbortRQ, got {pdu:?}"
        );
    });

    let cancel = CancelSignal::new();
    let cancel_setter = cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(50));
        cancel_setter.request(CancelMode::Abort);
    });

    let started = std::time::Instant::now();
    let result = move_scu(
        &addr.to_string(),
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: None,
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: Some(cancel),
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    )
    .unwrap();

    assert!(
        result.cancelled,
        "expected a cancelled result, got {result:?}"
    );
    assert_eq!(result.cancelled_via, Some(CancelMode::Abort));
    // Cancel is only actually observed at the next `poll_bounded` tick (up to one
    // `POLL_INTERVAL` after it's set, not immediately).
    assert!(
        started.elapsed() < std::time::Duration::from_millis(900),
        "abort took too long to be noticed: {:?}",
        started.elapsed()
    );
    scp_handle.join().unwrap();
}

/// `find_scu` shares `move_scu`'s absolute-timeout mechanism (`poll_bounded`) - a peer that
/// accepts the association but never responds to the C-FIND-RQ at all must still be bounded by
/// `options.timeout`, not left to hang until the caller's own outer timeout (e.g. a queue
/// visibility timeout) eventually reclaims the task.
#[test]
fn find_scu_aborts_on_absolute_timeout_when_peer_never_responds() {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(abstract_syntax);

    let scp_handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let _ = dimse_recv_command_with_data(&mut association);
        // Silence: never sends a C-FIND-RSP. Held open long enough to outlast the client's
        // configured timeout, proving the client gives up on its own rather than waiting on us.
        std::thread::sleep(std::time::Duration::from_millis(500));
    });

    let mut query = std::collections::HashMap::new();
    query.insert("PatientID".to_owned(), "MRN123".to_owned());
    let result = find_scu(
        &addr.to_string(),
        &query,
        FindScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: Some(std::time::Duration::from_millis(200)),
            on_log: None,
            cancel: None,
            ..Default::default()
        },
    );

    assert!(
        matches!(result, Err(DimseError::AbsoluteTimeout)),
        "expected AbsoluteTimeout, got {result:?}"
    );
    scp_handle.join().unwrap();
}

/// `find_scu` gained `cancel` support alongside `move_scu`'s - a peer that accepts the
/// association but never responds to the C-FIND-RQ must not be able to hang the call once a
/// caller signals cancellation, even with no `timeout` configured at all.
#[test]
fn find_scu_returns_cancelled_error_when_signalled_mid_wait() {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(abstract_syntax);

    let scp_handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let _ = dimse_recv_command_with_data(&mut association);
        // Silence: never sends a C-FIND-RSP. Held open comfortably longer than one
        // `poll_bounded` tick past the cancel below (see the `echo_scu` cancel test).
        std::thread::sleep(std::time::Duration::from_secs(2));
    });

    let cancel = CancelSignal::new();
    let cancel_setter = cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(50));
        cancel_setter.request(CancelMode::Release);
    });

    let mut query = std::collections::HashMap::new();
    query.insert("PatientID".to_owned(), "MRN123".to_owned());
    let started = std::time::Instant::now();
    let result = find_scu(
        &addr.to_string(),
        &query,
        FindScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: None,
            on_log: None,
            cancel: Some(cancel),
            ..Default::default()
        },
    );

    assert!(
        matches!(result, Err(DimseError::Cancelled(CancelMode::Release))),
        "expected Cancelled, got {result:?}"
    );
    // Noticed within one tick; the graceful release to this silent peer then waits at most one
    // more tick for an A-RELEASE-RP that never comes.
    assert!(
        started.elapsed() < std::time::Duration::from_millis(1500),
        "cancel took too long to be noticed: {:?}",
        started.elapsed()
    );
    scp_handle.join().unwrap();
}

/// A cancelled C-FIND tears the association down the way the caller asked: `Release` is a real
/// A-RELEASE-RQ (acknowledged here), `Abort` an A-ABORT; either way the result is `Cancelled`.
#[test]
fn find_scu_dataset_cancel_releases_or_aborts_as_requested() {
    for mode in [CancelMode::Release, CancelMode::Abort] {
        let abstract_syntax = uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
            .ae_title("MOCK-SCP")
            .with_abstract_syntax(abstract_syntax);
        let scp_handle = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut association = scp.establish(stream).unwrap();
            let _ = dimse_recv_command_with_data(&mut association);
            // Never answers the C-FIND; reports how the requestor ended the association.
            match association.receive() {
                Ok(dcmnorm_dimse::pdu::Pdu::ReleaseRQ) => {
                    association
                        .send(&dcmnorm_dimse::pdu::Pdu::ReleaseRP)
                        .unwrap();
                    "release"
                }
                Ok(dcmnorm_dimse::pdu::Pdu::AbortRQ { .. }) => "abort",
                Ok(_) => "other",
                Err(_) => "closed",
            }
        });

        let cancel = CancelSignal::new();
        let cancel_setter = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            cancel_setter.request(mode);
        });
        let mut identifier = InMemDicomObject::new_empty();
        identifier.put_str(tags::PATIENT_ID, VR::LO, "P1");
        let result = super::find_scu_dataset(
            &addr.to_string(),
            &identifier,
            super::FindInformationModel::ModalityWorklist,
            FindScuOptions {
                calling_ae_title: "TEST-SCU".to_owned(),
                called_ae_title: Some("MOCK-SCP".to_owned()),
                max_pdu_length: 16384,
                timeout: Some(std::time::Duration::from_secs(10)),
                on_log: None,
                cancel: Some(cancel),
                ..Default::default()
            },
        );
        assert!(
            matches!(result, Err(DimseError::Cancelled(m)) if m == mode),
            "{mode:?}: {result:?}"
        );
        let seen = scp_handle.join().unwrap();
        let expected = match mode {
            CancelMode::Release => "release",
            CancelMode::Abort => "abort",
        };
        assert_eq!(seen, expected, "{mode:?}");
    }
}

/// Answers one worklist C-FIND with a final success (no matches), then does `after_release_rq`
/// with the requestor's A-RELEASE-RQ still unanswered. Returns what the requestor sent after the
/// final response.
fn spawn_worklist_scp_answering_then(
    after_release_rq: impl FnOnce(&mut dcmnorm_dimse::ServerAssociation<std::net::TcpStream>)
        + Send
        + 'static,
) -> (std::thread::JoinHandle<&'static str>, std::net::SocketAddr) {
    let abstract_syntax = uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(abstract_syntax);
    let handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let (pc_id, request, _identifier) = dimse_recv_command_with_data(&mut association);
        let message_id = dimse_message_id(&request);
        let final_command = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, abstract_syntax),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8020])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
        ]);
        dimse_send_command(&mut association, pc_id, &final_command);
        match association.receive() {
            Ok(dcmnorm_dimse::pdu::Pdu::ReleaseRQ) => {
                after_release_rq(&mut association);
                "release"
            }
            Ok(dcmnorm_dimse::pdu::Pdu::AbortRQ { .. }) => "abort",
            Ok(_) => "other",
            Err(_) => "closed",
        }
    });
    (handle, addr)
}

fn worklist_patient_query() -> InMemDicomObject {
    let mut identifier = InMemDicomObject::new_empty();
    identifier.put_str(tags::PATIENT_ID, VR::LO, "P1");
    identifier
}

/// The query's absolute timeout covers the association release too: a peer that sends its final
/// C-FIND-RSP and then never answers A-RELEASE-RQ can't hold the call past the deadline, and the
/// query is reported as timed out rather than successful.
#[test]
fn find_scu_dataset_deadline_covers_an_unanswered_release() {
    let (scp_handle, addr) = spawn_worklist_scp_answering_then(|_association| {
        std::thread::sleep(std::time::Duration::from_secs(3));
    });
    let started = std::time::Instant::now();
    let result = super::find_scu_dataset(
        &addr.to_string(),
        &worklist_patient_query(),
        super::FindInformationModel::ModalityWorklist,
        FindScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: Some(std::time::Duration::from_millis(800)),
            on_log: None,
            cancel: None,
            ..Default::default()
        },
    );
    let elapsed = started.elapsed();
    assert!(
        matches!(result, Err(DimseError::AbsoluteTimeout)),
        "{result:?}"
    );
    assert!(
        elapsed < std::time::Duration::from_millis(2000),
        "took {elapsed:?}, past the 800 ms deadline"
    );
    assert_eq!(scp_handle.join().unwrap(), "release");
}

/// The deadline bounds the release as a whole, not each read: a peer that trickles its A-RELEASE-RP
/// a byte at a time, each byte well within the read timeout, still can't take the call past it.
#[test]
fn find_scu_dataset_deadline_covers_a_trickled_release_reply() {
    let (scp_handle, addr) = spawn_worklist_scp_answering_then(|association| {
        use std::io::Write;
        // A-RELEASE-RP: type 0x06, reserved, length 4, 4 reserved bytes.
        let reply = [0x06u8, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00];
        for byte in reply {
            if association.inner_stream().write_all(&[byte]).is_err() {
                return;
            }
            let _ = association.inner_stream().flush();
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
    });
    let started = std::time::Instant::now();
    let result = super::find_scu_dataset(
        &addr.to_string(),
        &worklist_patient_query(),
        super::FindInformationModel::ModalityWorklist,
        FindScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: Some(std::time::Duration::from_millis(800)),
            on_log: None,
            cancel: None,
            ..Default::default()
        },
    );
    let elapsed = started.elapsed();
    assert!(
        matches!(result, Err(DimseError::AbsoluteTimeout)),
        "{result:?} after {elapsed:?}"
    );
    assert!(
        elapsed < std::time::Duration::from_millis(1500),
        "took {elapsed:?}; the reply takes about 2 s to trickle in"
    );
    scp_handle.join().unwrap();
}

/// A peer that answers the release in time, or closes the connection instead of answering it
/// before the deadline, leaves a completed query successful.
#[test]
fn find_scu_dataset_keeps_its_result_when_the_release_ends_before_the_deadline() {
    for acknowledge in [true, false] {
        let (scp_handle, addr) = spawn_worklist_scp_answering_then(move |association| {
            if acknowledge {
                association
                    .send(&dcmnorm_dimse::pdu::Pdu::ReleaseRP)
                    .unwrap();
            } else {
                let _ = association
                    .inner_stream()
                    .shutdown(std::net::Shutdown::Both);
            }
        });
        let result = super::find_scu_dataset(
            &addr.to_string(),
            &worklist_patient_query(),
            super::FindInformationModel::ModalityWorklist,
            FindScuOptions {
                calling_ae_title: "TEST-SCU".to_owned(),
                called_ae_title: Some("MOCK-SCP".to_owned()),
                max_pdu_length: 16384,
                timeout: Some(std::time::Duration::from_secs(5)),
                on_log: None,
                cancel: None,
                ..Default::default()
            },
        );
        assert_eq!(
            result.unwrap_or_else(|e| panic!("acknowledge={acknowledge}: {e}")),
            Vec::<String>::new(),
            "acknowledge={acknowledge}"
        );
        assert_eq!(scp_handle.join().unwrap(), "release");
    }
}

/// `store_scu` gained an absolute `timeout` (it had none at all before) alongside the same
/// `poll_bounded` mechanism as `move_scu`/`find_scu` - a peer that accepts the association but
/// never responds to the C-STORE-RQ must not be able to hang the call indefinitely.
#[test]
fn store_scu_aborts_on_absolute_timeout_when_peer_never_responds() {
    let source = fixture_path("sr.dcm");
    let object = read_dicom_file(&source).unwrap();
    let sop_class_uid = object
        .meta()
        .media_storage_sop_class_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(sop_class_uid.clone());

    let scp_handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let _ = dimse_recv_command_with_data(&mut association);
        // Silence: never sends a C-STORE-RSP.
        std::thread::sleep(std::time::Duration::from_millis(500));
    });

    let result = store_scu(
        &addr.to_string(),
        &[source],
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: Some(std::time::Duration::from_millis(200)),
            on_log: None,
            cancel: None,
        },
    );

    assert!(
        matches!(result, Err(DimseError::AbsoluteTimeout)),
        "expected AbsoluteTimeout, got {result:?}"
    );
    scp_handle.join().unwrap();
}

/// `store_scu` gained `cancel` support alongside `move_scu`'s - a peer that accepts the
/// association but never responds to the C-STORE-RQ must not be able to hang the call once a
/// caller signals cancellation, even with no `timeout` configured at all.
#[test]
fn store_scu_returns_cancelled_error_when_signalled_mid_wait() {
    let source = fixture_path("sr.dcm");
    let object = read_dicom_file(&source).unwrap();
    let sop_class_uid = object
        .meta()
        .media_storage_sop_class_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
        .ae_title("MOCK-SCP")
        .with_abstract_syntax(sop_class_uid.clone());

    let scp_handle = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();
        let _ = dimse_recv_command_with_data(&mut association);
        // Silence: never sends a C-STORE-RSP. Held open comfortably longer than one
        // `poll_bounded` tick past the cancel below (see the `echo_scu` cancel test).
        std::thread::sleep(std::time::Duration::from_secs(2));
    });

    let cancel = CancelSignal::new();
    let cancel_setter = cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(50));
        cancel_setter.request(CancelMode::Release);
    });

    let started = std::time::Instant::now();
    let result = store_scu(
        &addr.to_string(),
        &[source],
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: Some(cancel),
        },
    );

    assert!(
        matches!(result, Err(DimseError::Cancelled(CancelMode::Release))),
        "expected Cancelled, got {result:?}"
    );
    assert!(
        started.elapsed() < std::time::Duration::from_millis(900),
        "cancel took too long to be noticed: {:?}",
        started.elapsed()
    );
    scp_handle.join().unwrap();
}

// ---------------------------------------------------------------------------------------------
// DICOM SCP - end-to-end round trip against the same SCU functions tested above
// ---------------------------------------------------------------------------------------------

struct TestScpHandlers {
    find_query: std::sync::Mutex<Option<std::collections::HashMap<String, String>>>,
    find_response: Vec<std::collections::HashMap<String, String>>,
    move_calls: std::sync::Mutex<Vec<(String, String)>>,
    move_result: bool,
    association_complete: std::sync::Mutex<Option<std::collections::HashMap<String, Vec<String>>>>,
}

impl ScpHandlers for TestScpHandlers {
    fn on_find(
        &self,
        filter: &std::collections::HashMap<String, String>,
    ) -> Result<Vec<std::collections::HashMap<String, String>>, String> {
        *self.find_query.lock().unwrap() = Some(filter.clone());
        Ok(self.find_response.clone())
    }

    fn on_move(&self, study_instance_uid: &str, move_destination_ae: &str) -> Result<bool, String> {
        self.move_calls.lock().unwrap().push((
            study_instance_uid.to_owned(),
            move_destination_ae.to_owned(),
        ));
        Ok(self.move_result)
    }

    fn on_association_complete(
        &self,
        stored_instances_by_study: &std::collections::HashMap<String, Vec<String>>,
    ) {
        *self.association_complete.lock().unwrap() = Some(stored_instances_by_study.clone());
    }
}

fn wait_for<T: Clone>(mut poll: impl FnMut() -> Option<T>) -> T {
    for _ in 0..200 {
        if let Some(value) = poll() {
            return value;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    panic!("timed out waiting for condition");
}

#[test]
fn scp_round_trips_echo_store_find_move_against_the_scu_functions() {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();

    let mut find_match = std::collections::HashMap::new();
    find_match.insert("StudyInstanceUID".to_owned(), "1.2.3.4.5".to_owned());
    find_match.insert("PatientName".to_owned(), "DOE^JANE".to_owned());

    let handlers = std::sync::Arc::new(TestScpHandlers {
        find_query: std::sync::Mutex::new(None),
        find_response: vec![find_match],
        move_calls: std::sync::Mutex::new(Vec::new()),
        move_result: true,
        association_complete: std::sync::Mutex::new(None),
    });

    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers.clone(),
        ScpOptions {
            ae_title: "TEST-SCP".to_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    let destination = format!("127.0.0.1:{}", scp.local_port());

    // C-ECHO
    let status = echo_scu(
        &destination,
        EchoScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: None,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(status, 0);

    // C-STORE
    let source = fixture_path("sr.dcm");
    let object = read_dicom_file(&source).unwrap();
    let sop_instance_uid = object
        .meta()
        .media_storage_sop_instance_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let study_instance_uid = object
        .element(tags::STUDY_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();
    let modality = object
        .element(tags::MODALITY)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();

    let results = store_scu(
        &destination,
        &[source],
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: None,
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].status, 0);
    assert_eq!(results[0].sop_instance_uid, sop_instance_uid);

    let expected_path = cache_dir
        .join(format!("S_{study_instance_uid}"))
        .join(format!("{modality}_{sop_instance_uid}.dcm"));
    assert!(
        expected_path.exists(),
        "expected stored file at {expected_path:?}"
    );
    // The file that got written must itself be valid, readable DICOM with the same SOP instance.
    let stored_object = read_dicom_file(&expected_path).unwrap();
    assert_eq!(
        stored_object
            .meta()
            .media_storage_sop_instance_uid
            .trim_end_matches(['\0', ' ']),
        sop_instance_uid
    );

    // C-FIND
    let mut query = std::collections::HashMap::new();
    query.insert("PatientID".to_owned(), "MRN123".to_owned());
    let matches = find_scu(
        &destination,
        &query,
        FindScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: None,
            max_pdu_length: 16384,
            timeout: None,
            on_log: None,
            cancel: None,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(matches.len(), 1);
    let match_value: serde_json::Value = serde_json::from_str(&matches[0]).unwrap();
    assert_eq!(match_value["0020000D"], "1.2.3.4.5");
    let seen_query = handlers.find_query.lock().unwrap().clone().unwrap();
    assert_eq!(
        seen_query.get("PatientID").map(String::as_str),
        Some("MRN123")
    );

    // C-MOVE
    let move_result = move_scu(
        &destination,
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: None,
            max_pdu_length: 16384,
            timeout: None,
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: None,
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    )
    .unwrap();
    assert_eq!(move_result.status, 0);
    let move_calls = handlers.move_calls.lock().unwrap().clone();
    assert_eq!(
        move_calls,
        vec![("1.2.3.4.5".to_owned(), "MOVE-DEST".to_owned())]
    );

    // Association-complete fires after the C-STORE association's release completes, which can
    // race this test observing it - poll rather than assume synchronous completion.
    let completed = wait_for(|| handlers.association_complete.lock().unwrap().clone());
    assert_eq!(completed.get(&study_instance_uid).map(Vec::len), Some(1));

    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

/// Records which association each C-FIND, C-MOVE and association-complete call came on (the `_from` methods).
#[derive(Default)]
struct AssociationRecordingHandlers {
    seen: std::sync::Mutex<Vec<(&'static str, String, String, String)>>,
}

impl AssociationRecordingHandlers {
    fn record(&self, what: &'static str, association: &AssociationInfo<'_>) {
        self.seen.lock().unwrap().push((
            what,
            association.calling_ae_title.to_owned(),
            association.called_ae_title.to_owned(),
            association.peer.to_owned(),
        ));
    }
}

impl ScpHandlers for AssociationRecordingHandlers {
    fn on_find(
        &self,
        _filter: &std::collections::HashMap<String, String>,
    ) -> Result<Vec<std::collections::HashMap<String, String>>, String> {
        Err("on_find_from should have been called".to_owned())
    }

    fn on_find_from(
        &self,
        association: &AssociationInfo<'_>,
        _sop_class_uid: &str,
        _filter: &std::collections::HashMap<String, String>,
    ) -> Result<Vec<std::collections::HashMap<String, String>>, String> {
        self.record("find", association);
        Ok(Vec::new())
    }

    fn on_find_dataset(
        &self,
        request: &super::FindRequest<'_>,
    ) -> Result<super::FindOutcome, String> {
        self.record(
            "worklist",
            &AssociationInfo {
                calling_ae_title: request.calling_ae_title,
                called_ae_title: request.called_ae_title,
                peer: request.peer,
            },
        );
        Ok(super::FindOutcome::matches(Vec::new()))
    }

    fn on_normalized(
        &self,
        request: &super::NormalizedRequest<'_>,
    ) -> Result<super::NormalizedOutcome, String> {
        self.record(
            "commitment",
            &AssociationInfo {
                calling_ae_title: request.calling_ae_title,
                called_ae_title: request.called_ae_title,
                peer: request.peer,
            },
        );
        Ok(super::NormalizedOutcome::success())
    }

    fn on_move(&self, _study: &str, _destination: &str) -> Result<bool, String> {
        Err("on_move_from should have been called".to_owned())
    }

    fn on_move_from(
        &self,
        association: &AssociationInfo<'_>,
        _study: &str,
        _destination: &str,
    ) -> Result<bool, String> {
        self.record("move", association);
        Ok(true)
    }

    fn on_association_complete(&self, _stored: &std::collections::HashMap<String, Vec<String>>) {
        panic!("on_association_complete_from should have been called");
    }

    fn on_association_complete_from(
        &self,
        association: &AssociationInfo<'_>,
        _stored: &std::collections::HashMap<String, Vec<String>>,
    ) {
        self.record("complete", association);
    }
}

/// The called AE title is the one the requestor used, which needn't be the server's own ("CTX-SCP"): it accepts any.
#[test]
fn scp_handlers_are_told_which_association_each_request_came_on() {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-association-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();
    let handlers = std::sync::Arc::new(AssociationRecordingHandlers::default());
    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers.clone(),
        ScpOptions {
            ae_title: "CTX-SCP".to_owned(),
            dataset_find_sop_classes: vec![
                uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND.to_owned()
            ],
            normalized_sop_classes: vec![uids::STORAGE_COMMITMENT_PUSH_MODEL.to_owned()],
            ..Default::default()
        },
    )
    .unwrap();
    let destination = format!("127.0.0.1:{}", scp.local_port());

    let mut query = std::collections::HashMap::new();
    query.insert("PatientID".to_owned(), "MRN123".to_owned());
    find_scu(
        &destination,
        &query,
        FindScuOptions {
            calling_ae_title: "FIND-SCU".to_owned(),
            called_ae_title: Some("FIND-AE".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    find_scu(
        &destination,
        &query,
        FindScuOptions {
            calling_ae_title: "BLANK-SCU".to_owned(),
            called_ae_title: Some(String::new()),
            ..Default::default()
        },
    )
    .unwrap();
    super::find_scu_dataset(
        &destination,
        &worklist_query("CT", ""),
        super::FindInformationModel::ModalityWorklist,
        FindScuOptions {
            calling_ae_title: "WORKLIST-SCU".to_owned(),
            called_ae_title: Some("WORKLIST-AE".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let committed = super::normalized_scu(
        &destination,
        &super::NormalizedScuRequest {
            command: super::NormalizedCommand::Action,
            sop_class_uid: uids::STORAGE_COMMITMENT_PUSH_MODEL.to_owned(),
            sop_instance_uid: Some("1.2.840.10008.1.20.1.1".to_owned()),
            type_id: Some(1),
            dataset: Some(InMemDicomObject::new_empty()),
        },
        super::NormalizedScuOptions {
            calling_ae_title: "COMMIT-SCU".to_owned(),
            called_ae_title: Some("COMMIT-AE".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(committed.status, 0);
    let move_result = move_scu(
        &destination,
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "MOVE-SCU".to_owned(),
            called_ae_title: Some("MOVE-AE".to_owned()),
            max_pdu_length: 16384,
            timeout: None,
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: None,
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    )
    .unwrap();
    assert_eq!(move_result.status, 0);
    let results = store_scu(
        &destination,
        &[fixture_path("sr.dcm")],
        StoreScuOptions {
            calling_ae_title: "STORE-SCU".to_owned(),
            called_ae_title: Some("STORE-AE".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results[0].status, 0);

    let seen = wait_for(|| {
        let seen = handlers.seen.lock().unwrap().clone();
        (seen.len() == 6).then_some(seen)
    });
    let expected = [
        ("find", "FIND-SCU", "FIND-AE"),
        ("find", "BLANK-SCU", "CTX-SCP"),
        ("worklist", "WORKLIST-SCU", "WORKLIST-AE"),
        ("commitment", "COMMIT-SCU", "COMMIT-AE"),
        ("move", "MOVE-SCU", "MOVE-AE"),
        ("complete", "STORE-SCU", "STORE-AE"),
    ];
    for ((what, calling, called, peer), expected) in seen.iter().zip(expected) {
        assert_eq!((*what, calling.as_str(), called.as_str()), expected);
        assert!(
            peer.starts_with("127.0.0.1:") && peer.len() > "127.0.0.1:".len(),
            "peer should be ip:port, got {peer:?}"
        );
    }

    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

#[test]
fn association_info_json_uses_each_bindings_key_names() {
    let association = AssociationInfo {
        calling_ae_title: "MODALITY",
        called_ae_title: "SCP",
        peer: "10.0.0.5:40000",
    };
    let camel: serde_json::Value = serde_json::from_str(&association_info_json(
        &association,
        FindJsonNaming::CamelCase,
    ))
    .unwrap();
    assert_eq!(
        camel,
        serde_json::json!({"callingAeTitle": "MODALITY", "calledAeTitle": "SCP", "peer": "10.0.0.5:40000"})
    );
    let snake: serde_json::Value = serde_json::from_str(&association_info_json(
        &association,
        FindJsonNaming::SnakeCase,
    ))
    .unwrap();
    assert_eq!(
        snake,
        serde_json::json!({"calling_ae_title": "MODALITY", "called_ae_title": "SCP", "peer": "10.0.0.5:40000"})
    );
}

struct MockLogger {
    lines: std::sync::Mutex<Vec<String>>,
}

impl DimseLogger for MockLogger {
    fn log(&self, message: String) {
        self.lines.lock().unwrap().push(message);
    }
}

/// The SCP side of this DIMSE stack used to have no `on_log` plumbing at all - association
/// accept/negotiation, per-message request/response, and release were only ever observable via
/// `*_scu`'s own logging on the SCU/client side (`establish()`/`release_and_log()` and friends).
/// Asserts `ScpOptions::on_log` now reports the same shape of detail for an inbound association,
/// mirroring the SCU side's wording closely enough that the two read as one consistent log
/// stream at `logLevel: "debug"`.
#[test]
fn scp_on_log_reports_association_negotiation_and_per_message_detail() {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-onlog-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();

    let handlers = std::sync::Arc::new(TestScpHandlers {
        find_query: std::sync::Mutex::new(None),
        find_response: Vec::new(),
        move_calls: std::sync::Mutex::new(Vec::new()),
        move_result: true,
        association_complete: std::sync::Mutex::new(None),
    });

    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });

    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers,
        ScpOptions {
            ae_title: "TEST-SCP".to_owned(),
            on_log: Some(logger.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let destination = format!("127.0.0.1:{}", scp.local_port());

    let status = echo_scu(
        &destination,
        EchoScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: None,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(status, 0);

    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();

    let joined = logger.lines.lock().unwrap().join("\n");
    assert!(
        joined.contains("accepting association from"),
        "missing association-accept log, got: {joined}"
    );
    assert!(
        joined.contains("established; negotiated presentation context(s)"),
        "missing presentation-context negotiation log, got: {joined}"
    );
    assert!(
        joined.contains("calling AE title \"TEST-SCU\""),
        "missing calling AE title in the association log, got: {joined}"
    );
    assert!(
        joined.contains("received C-ECHO-RQ"),
        "missing per-message request log, got: {joined}"
    );
    assert!(
        joined.contains("sending C-ECHO-RSP: status=0x0000"),
        "missing per-message response log, got: {joined}"
    );
    assert!(
        joined.contains("released"),
        "missing association-release log, got: {joined}"
    );
}

/// Regression coverage for a production incident: a source PACS reported an in-progress C-MOVE
/// and, separately, claimed (via its own UI) to have stored an instance - but the receiving
/// application's own insert queue showed no evidence any instance was ever received.
/// Diagnosing it required correlating dimse's C-STORE-RQ logging (a StudyInstanceUID, once known)
/// against separately-visible association accept/negotiate/release lines by hand, across several
/// interleaved associations from the same peer. Asserts the StudyInstanceUID is logged as soon as
/// the dataset is parsed, and that a completed association logs a one-line summary of what it
/// actually stored - both meant to make that kind of correlation immediate instead of manual.
#[test]
fn scp_on_log_reports_study_uid_and_a_completion_summary_for_a_stored_instance() {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-storelog-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();

    let handlers = std::sync::Arc::new(TestScpHandlers {
        find_query: std::sync::Mutex::new(None),
        find_response: Vec::new(),
        move_calls: std::sync::Mutex::new(Vec::new()),
        move_result: true,
        association_complete: std::sync::Mutex::new(None),
    });

    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });

    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers,
        ScpOptions {
            ae_title: "TEST-SCP".to_owned(),
            on_log: Some(logger.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let destination = format!("127.0.0.1:{}", scp.local_port());

    let source = fixture_path("sr.dcm");
    let object = read_dicom_file(&source).unwrap();
    let sop_instance_uid = object
        .meta()
        .media_storage_sop_instance_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let study_instance_uid = object
        .element(tags::STUDY_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();

    let results = store_scu(
        &destination,
        &[source],
        StoreScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: None,
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results[0].status, 0);

    // The completion summary is logged after A-RELEASE-RP goes out (store_scu has returned by then) and `stop()` does not
    // wait for association threads, so wait for the line rather than racing the SCP's connection thread.
    let summary = "stored 1 instance(s) across 1 study before ending";
    let joined = wait_for(|| {
        let joined = logger.lines.lock().unwrap().join("\n");
        joined.contains(summary).then_some(joined)
    });
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();

    assert!(
        joined.contains(&format!("received C-STORE-RQ dataset: study {study_instance_uid}, SOP instance {sop_instance_uid}")),
        "missing per-dataset study/SOP UID log, got: {joined}"
    );
    assert!(
        joined.contains("stored 1 instance(s) across 1 study before ending"),
        "missing association-completion summary log, got: {joined}"
    );
}

/// Companion to the test above, for the other half of the same production incident: an
/// association that connects, negotiates presentation contexts, and releases without ever
/// sending a C-STORE looks - at a glance, scanning logs - identical to one whose C-STORE logging
/// simply went missing. Asserts this case gets its own explicit line instead of relying on a
/// reader to notice the *absence* of a "received C-STORE-RQ" line.
#[test]
fn scp_on_log_reports_when_an_association_ends_with_no_c_store() {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-nostore-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();

    let handlers = std::sync::Arc::new(TestScpHandlers {
        find_query: std::sync::Mutex::new(None),
        find_response: Vec::new(),
        move_calls: std::sync::Mutex::new(Vec::new()),
        move_result: true,
        association_complete: std::sync::Mutex::new(None),
    });

    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });

    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers,
        ScpOptions {
            ae_title: "TEST-SCP".to_owned(),
            on_log: Some(logger.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let destination = format!("127.0.0.1:{}", scp.local_port());

    // A C-ECHO association never calls handle_store at all - exactly the "association with
    // nothing stored" shape observed in production.
    let status = echo_scu(
        &destination,
        EchoScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: None,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(status, 0);

    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();

    // The association's thread logs its summary after the client has seen the release, so
    // `echo_scu` returning (or `stop`) does not mean the line is there yet: wait for it.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    let joined = loop {
        let joined = logger.lines.lock().unwrap().join("\n");
        if joined.contains("ended with no C-STORE received") || std::time::Instant::now() > deadline
        {
            break joined;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    assert!(
        joined.contains("ended with no C-STORE received"),
        "missing no-C-STORE association summary log, got: {joined}"
    );
}

/// Regression test for a production incident: a C-FIND match whose text contained a non-ASCII
/// character (an en dash, "–") made `handle_find` fail to encode that one match's dataset -
/// aborting the whole C-FIND response and, since that error propagated out of the association's
/// handling loop, closing the connection out from under the client. The client-side symptom was
/// indistinguishable from the peer dropping the connection for any other reason ("DICOM
/// association error: Connection closed by peer"), which is what made this hard to place
/// initially. Fixed by declaring SpecificCharacterSet (ISO_IR 192 / UTF-8) on every outgoing
/// match dataset - see the comment at its call site in `handle_find`.
#[test]
fn scp_find_response_with_non_ascii_text_does_not_close_the_connection() {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-nonascii-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();

    let mut find_match = std::collections::HashMap::new();
    find_match.insert("StudyInstanceUID".to_owned(), "1.2.3.4.5".to_owned());
    find_match.insert(
        "StudyDescription".to_owned(),
        "CT Chest \u{2013} followup".to_owned(),
    );

    let handlers = std::sync::Arc::new(TestScpHandlers {
        find_query: std::sync::Mutex::new(None),
        find_response: vec![find_match],
        move_calls: std::sync::Mutex::new(Vec::new()),
        move_result: true,
        association_complete: std::sync::Mutex::new(None),
    });

    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers.clone(),
        ScpOptions {
            ae_title: "TEST-SCP".to_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    let destination = format!("127.0.0.1:{}", scp.local_port());

    let matches = find_scu(
        &destination,
        &std::collections::HashMap::new(),
        FindScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: None,
            max_pdu_length: 16384,
            timeout: None,
            on_log: None,
            cancel: None,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(matches.len(), 1);
    let match_value: serde_json::Value = serde_json::from_str(&matches[0]).unwrap();
    assert_eq!(match_value["00081030"], "CT Chest \u{2013} followup");

    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

/// Writes `count` synthetic slice files derived from `test/files/ct.dcm`, sharing that fixture's
/// own orientation/pixel spacing but with `ImagePositionPatient`'s Z (head-foot, third component,
/// matching the fixture's axial `ImageOrientationPatient` of `1\0\0\0\1\0`) advanced by
/// `spacing_mm` per slice - a minimal, real-decode-pipeline stand-in for an actual multi-slice CT
/// series. Files are written in REVERSE spatial order on purpose, so a passing `build_volume`
/// test actually exercises its own spatial re-sort rather than trusting list order.
fn write_synthetic_ct_series(count: usize, spacing_mm: f64) -> Vec<PathBuf> {
    let base = read_dicom_file(fixture_path("ct.dcm")).unwrap();
    let base_z = 1115.0;
    let mut paths = Vec::with_capacity(count);
    for index in (0..count).rev() {
        let mut object = base.clone();
        let z = base_z + (index as f64) * spacing_mm;
        object.put(DataElement::new(
            tags::IMAGE_POSITION_PATIENT,
            VR::DS,
            PrimitiveValue::from(format!("-151.493508\\-36.6564417\\{z}")),
        ));
        let path = temp_file_path(&format!("mpr-volume-slice-{index}"));
        write_dicom_file(&mut object, &path).unwrap();
        paths.push(path);
    }
    paths
}

#[cfg(feature = "render")]
#[test]
fn build_volume_sorts_slices_spatially_and_reformats_the_native_axial_plane() {
    let paths = write_synthetic_ct_series(5, 1.0);

    let volume = build_volume(&paths).unwrap();
    assert_eq!(volume.rows, 512);
    assert_eq!(volume.cols, 512);
    assert_eq!(volume.num_slices, 5);
    assert_eq!(volume.slice_zs.len(), 5);
    for window in volume.slice_zs.windows(2) {
        assert!(
            window[1] > window[0],
            "slice_zs must be spatially sorted ascending: {:?}",
            volume.slice_zs
        );
    }
    // Nominal 1.0mm spacing (matching the fixture's own SliceThickness) should round-trip.
    let observed_spacing = (volume.slice_zs[4] - volume.slice_zs[0]) / 4.0;
    assert!(
        (observed_spacing - 1.0).abs() < 1e-6,
        "observed spacing {observed_spacing}"
    );

    let params = PlaneParams {
        origin: volume.center(),
        row_dir: volume.row_vector,
        col_dir: volume.col_vector,
        output_width: 64,
        output_height: 64,
        spacing_mm: volume.min_spacing_mm(),
        window_center: None,
        window_width: None,
        interpolation: Interpolation::Trilinear,
        slab_thickness_mm: 0.0,
        slab_projection: SlabProjection::MaximumIntensity,
    };
    let output = reformat_plane(&volume, &params, RenderOutputFormat::Png, 90).unwrap();
    assert_eq!(output.width, 64);
    assert_eq!(output.height, 64);
    assert!(!output.bytes.is_empty());

    for path in &paths {
        fs::remove_file(path).ok();
    }
}

#[test]
fn build_volume_puts_each_slice_s_own_pixels_in_its_spatial_plane_for_any_file_order() {
    // Each slice gets its own RescaleIntercept (index * 1000), so every plane is distinguishable
    // after the modality LUT; files are listed in a shuffled order with several permutation cycles.
    let base = read_dicom_file(fixture_path("ct.dcm")).unwrap();
    let file_order = [2usize, 0, 4, 1, 3];
    let mut paths = Vec::new();
    for &index in &file_order {
        let mut object = base.clone();
        let z = 1115.0 + index as f64;
        object.put(DataElement::new(
            tags::IMAGE_POSITION_PATIENT,
            VR::DS,
            PrimitiveValue::from(format!("-151.493508\\-36.6564417\\{z}")),
        ));
        object.put(DataElement::new(
            tags::RESCALE_SLOPE,
            VR::DS,
            PrimitiveValue::from("1"),
        ));
        object.put(DataElement::new(
            tags::RESCALE_INTERCEPT,
            VR::DS,
            PrimitiveValue::from(format!("{}", index * 1000)),
        ));
        let path = temp_file_path(&format!("mpr-volume-order-slice-{index}"));
        write_dicom_file(&mut object, &path).unwrap();
        paths.push(path);
    }

    let volume = build_volume(&paths).unwrap();
    let plane = (volume.rows * volume.cols) as usize;
    assert_eq!(volume.samples.len(), plane * 5);
    for slice in 0..5 {
        for pixel in [0usize, plane / 2, plane - 1] {
            let offset = volume.samples[slice * plane + pixel] - volume.samples[pixel];
            assert_eq!(offset, (slice * 1000) as f32, "slice {slice} pixel {pixel}");
        }
    }

    for path in &paths {
        fs::remove_file(path).ok();
    }
}

#[test]
fn build_volume_rejects_a_non_parallel_orientation_in_the_stack() {
    let paths = write_synthetic_ct_series(4, 1.0);

    // Corrupt one slice's ImageOrientationPatient so it no longer shares the stack's plane -
    // e.g. simulating a multi-orientation or accidentally-mixed-series file set.
    let mut tilted = read_dicom_file(&paths[1]).unwrap();
    tilted.put(DataElement::new(
        tags::IMAGE_ORIENTATION_PATIENT,
        VR::DS,
        PrimitiveValue::from("1\\0\\0\\0\\0.7071\\0.7071"),
    ));
    write_dicom_file(&mut tilted, &paths[1]).unwrap();

    let result = build_volume(&paths);
    assert!(
        matches!(result, Err(VolumeError::InconsistentGeometry(_))),
        "expected InconsistentGeometry, got {result:?}"
    );

    for path in &paths {
        fs::remove_file(path).ok();
    }
}

#[test]
fn pack_dicom_frame_texture_rejects_a_color_instance_instead_of_misreading_it_as_grayscale() {
    // us.dcm is a real RGB (SamplesPerPixel=3) fixture - the texture-export path has no notion
    // of a multi-channel pixel layout, and previously read straight past it as if it were
    // single-channel samples, producing a badly aliased/garbled image instead of an error.
    let source = fixture_bytes(fixture_path("us.dcm"));
    let object = read_dicom_bytes(&source).unwrap();

    let result = pack_dicom_frame_texture(&object, 0, None, None, TextureCompression::None);
    assert!(
        matches!(
            result,
            Err(TextureExportError::Render(
                RenderError::UnsupportedSamplesPerPixel(3)
            ))
        ),
        "expected UnsupportedSamplesPerPixel(3), got {result:?}"
    );
}

#[test]
fn pack_dicom_frame_stack_texture_packs_multiple_sources_as_layers_in_order() {
    // Same real fixture used twice as two distinct "sources" - a stand-in for a multi-image
    // series' two instance files (each contributing frame 0) - exercises the actual
    // read_dicom_file/decode_frame_grayscale_values path this function is a thin wrapper over,
    // not just the pure pack_frame_stack_texture(&[DecodedFrame]) logic already covered in
    // texture_export.rs's own unit tests.
    let source = fixture_bytes(fixture_path("dx.dcm"));
    let object = read_dicom_bytes(&source).unwrap();
    let sources = [(&object, 0usize), (&object, 0usize)];

    let packed = pack_dicom_frame_stack_texture(&sources, None, TextureCompression::None).unwrap();
    assert_eq!(packed.meta.content_kind, ContentKind::FrameStack);
    assert_eq!(packed.meta.depth, 2);
    assert!(!packed.meta.downsampled);
    // Both layers came from the same frame, so they must be byte-identical.
    let layer_bytes = packed.payload.len() / 2;
    assert_eq!(packed.payload[..layer_bytes], packed.payload[layer_bytes..]);
}

#[test]
fn pack_dicom_frame_stack_texture_carries_each_layers_own_default_window_and_invert() {
    // A multi-image series can mix instances with different value ranges/photometrics (16-bit
    // fluoro frames plus an 8-bit dose-sheet secondary capture) - each layer must keep its own
    // window/invert instead of inheriting the first source's.
    let tagged = read_dicom_bytes(fixture_bytes(fixture_path("dx.dcm"))).unwrap();
    let mut untagged_inverted = tagged.clone();
    untagged_inverted.put(DataElement::new(
        tags::WINDOW_CENTER,
        VR::DS,
        PrimitiveValue::from("123"),
    ));
    untagged_inverted.put(DataElement::new(
        tags::WINDOW_WIDTH,
        VR::DS,
        PrimitiveValue::from("456"),
    ));
    untagged_inverted.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("MONOCHROME1"),
    ));
    untagged_inverted.remove_element(tags::PRESENTATION_LUT_SHAPE);
    let mut untagged = tagged.clone();
    untagged.remove_element(tags::WINDOW_CENTER);
    untagged.remove_element(tags::WINDOW_WIDTH);
    let sources = [
        (&tagged, 0usize),
        (&untagged_inverted, 0usize),
        (&untagged, 0usize),
    ];

    let packed = pack_dicom_frame_stack_texture(&sources, None, TextureCompression::None).unwrap();
    let windows = &packed.meta.layer_default_windows;
    assert_eq!(windows.len(), 3);
    assert_eq!(windows[1], (123.0, 456.0));
    // Untagged layer falls back to its own min/max span, never the first layer's tags.
    let (stack_center, stack_width) = (
        packed.meta.default_window_center.unwrap(),
        packed.meta.default_window_width.unwrap(),
    );
    assert_eq!(
        windows[0],
        (stack_center, stack_width),
        "first layer still speaks for the stack-wide default"
    );
    assert!(windows[2].1 >= 1.0);
    assert_eq!(packed.meta.layer_invert.len(), 3);
    assert_ne!(packed.meta.layer_invert[0], packed.meta.layer_invert[1]);

    let json = packed.meta.to_json();
    assert_eq!(json["layerWindowCenters"][1], 123.0);
    assert_eq!(json["layerWindowWidths"][1], 456.0);
    assert_eq!(json["layerInvert"].as_array().unwrap().len(), 3);
}

#[test]
fn pack_dicom_frame_stack_texture_gives_each_frame_without_a_window_its_own_range() {
    // Whether a frame is packed alone, with some frames of its file or with all of them, it is
    // shown in the same window, and that is the one the CLI renders it in.
    let mut object = read_dicom_bytes(fixture_bytes(fixture_path("mr_small.dcm"))).unwrap();
    object.remove_element(tags::WINDOW_CENTER);
    object.remove_element(tags::WINDOW_WIDTH);
    object.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        PrimitiveValue::from("2"),
    ));
    object.put(DataElement::new(
        tags::ROWS,
        VR::US,
        PrimitiveValue::from(1u16),
    ));
    object.put(DataElement::new(
        tags::COLUMNS,
        VR::US,
        PrimitiveValue::from(2u16),
    ));
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OW,
        PrimitiveValue::U16(vec![0u16, 100, 0, 900].into()),
    ));
    let alone = [0usize, 1].map(|frame| {
        let meta = pack_dicom_frame_texture(&object, frame, None, None, TextureCompression::None)
            .unwrap()
            .meta;
        (
            meta.default_window_center.unwrap(),
            meta.default_window_width.unwrap(),
        )
    });
    assert_ne!(alone[0], alone[1], "the frames need different ranges");

    let windows = |frames: &[usize]| {
        let sources: Vec<_> = frames.iter().map(|frame| (&object, *frame)).collect();
        let meta = pack_dicom_frame_stack_texture(&sources, None, TextureCompression::None)
            .unwrap()
            .meta;
        assert!(meta.layer_window_from_range.iter().all(|range| *range));
        meta.layer_default_windows
    };
    assert_eq!(windows(&[0, 1]), alone);
    assert_eq!(windows(&[1]), [alone[1]]);

    // A window of the file's own is every frame's.
    object.put(DataElement::new(
        tags::WINDOW_CENTER,
        VR::DS,
        PrimitiveValue::from("40"),
    ));
    object.put(DataElement::new(
        tags::WINDOW_WIDTH,
        VR::DS,
        PrimitiveValue::from("80"),
    ));
    let sources = [(&object, 0usize), (&object, 1usize)];
    let packed = pack_dicom_frame_stack_texture(&sources, None, TextureCompression::None).unwrap();
    assert_eq!(packed.meta.layer_default_windows, [(40.0, 80.0); 2]);
    assert_eq!(packed.meta.layer_window_from_range, [false, false]);
}

#[test]
fn pack_dicom_frame_stack_texture_fails_closed_if_any_source_is_a_color_instance() {
    // A stack with one grayscale source and one RGB source (us.dcm, SamplesPerPixel=3) must
    // reject the WHOLE stack, not silently drop just the color frame - matching
    // pack_dicom_frame_texture's own single-frame rejection above.
    let grayscale = read_dicom_bytes(fixture_bytes(fixture_path("dx.dcm"))).unwrap();
    let color = read_dicom_bytes(fixture_bytes(fixture_path("us.dcm"))).unwrap();
    let sources = [(&grayscale, 0usize), (&color, 0usize)];

    let result = pack_dicom_frame_stack_texture(&sources, None, TextureCompression::None);
    assert!(
        matches!(
            result,
            Err(TextureExportError::Render(
                RenderError::UnsupportedSamplesPerPixel(3)
            ))
        ),
        "expected UnsupportedSamplesPerPixel(3), got {result:?}"
    );
}

/// Renders `frame_index` of `path` both from a full read and from `read_dicom_file_for_frame`'s
/// single-frame object, asserting the fast path was taken and both outputs are byte-identical
/// (raw frame bytes and the fully windowed PNG).
fn assert_single_frame_read_matches_full_read(path: &Path, frame_index: usize) {
    let full = read_dicom_file(path).unwrap();
    let single = read_dicom_file_for_frame(path, frame_index)
        .unwrap()
        .unwrap_or_else(|| {
            panic!(
                "{} frame {frame_index}: expected the single-frame fast path",
                path.display()
            )
        });
    let options = RenderPipelineOptions {
        frame_index,
        ..Default::default()
    };
    for format in [RenderOutputFormat::Raw, RenderOutputFormat::Png] {
        let expected = render_dicom_frame(&full, format, &options).unwrap();
        let actual = render_dicom_frame(&single, format, &options).unwrap();
        assert_eq!(
            expected.bytes,
            actual.bytes,
            "{} frame {frame_index} {format:?}: single-frame read rendered differently",
            path.display()
        );
    }
}

#[cfg(feature = "render")]
#[test]
fn read_dicom_file_for_frame_renders_identically_to_full_read_for_native_multi_frame() {
    let us2 = fixture_path("us2.dcm");
    for frame_index in [0, 1, 113, 226] {
        assert_single_frame_read_matches_full_read(&us2, frame_index);
    }
    assert_single_frame_read_matches_full_read(&fixture_path("mr.dcm"), 0);
}

/// `Read + Seek` over bytes that counts how many bytes were read through it.
struct CountingCursor {
    inner: std::io::Cursor<Vec<u8>>,
    bytes_read: usize,
}

impl std::io::Read for CountingCursor {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = self.inner.read(buf)?;
        self.bytes_read += read;
        Ok(read)
    }
}

impl std::io::Seek for CountingCursor {
    fn seek(&mut self, to: std::io::SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(to)
    }
}

#[test]
fn read_dicom_reader_for_frame_matches_the_file_read_and_reads_only_one_frame() {
    use std::io::Seek;
    let path = fixture_path("us2.dcm");
    let bytes = fs::read(&path).unwrap();
    // A prefix before the source's start position: offsets count from where the reader started.
    let mut prefixed = vec![0xAAu8; 7];
    prefixed.extend_from_slice(&bytes);
    let options_for = |frame_index| RenderPipelineOptions {
        frame_index,
        ..Default::default()
    };
    for frame_index in [0, 113, 226] {
        let mut source = CountingCursor {
            inner: std::io::Cursor::new(prefixed.clone()),
            bytes_read: 0,
        };
        source.seek(std::io::SeekFrom::Start(7)).unwrap();
        let from_reader = read_dicom_reader_for_frame(&mut source, frame_index)
            .unwrap()
            .expect("native multi-frame takes the single-frame path");
        let from_file = read_dicom_file_for_frame(&path, frame_index)
            .unwrap()
            .unwrap();
        let options = options_for(frame_index);
        assert_eq!(
            render_dicom_frame(&from_reader, RenderOutputFormat::Raw, &options)
                .unwrap()
                .bytes,
            render_dicom_frame(&from_file, RenderOutputFormat::Raw, &options)
                .unwrap()
                .bytes,
            "frame {frame_index}"
        );
        // Header + one frame (~130 KB) + the header parser's buffer, not the 29 MB file.
        assert!(
            source.bytes_read < 256 * 1024,
            "frame {frame_index}: read {} of {} bytes",
            source.bytes_read,
            bytes.len()
        );
    }
    let mut cursor = std::io::Cursor::new(fs::read(fixture_path("ct.dcm")).unwrap());
    assert!(read_dicom_reader_for_frame(&mut cursor, 0)
        .unwrap()
        .is_none());
}

#[cfg(feature = "render")]
#[test]
fn read_dicom_file_for_frame_decodes_16_bit_ow_frames_in_each_native_byte_order() {
    const ROWS: u16 = 4;
    const COLS: u16 = 3;
    const FRAMES: usize = 5;
    let samples = usize::from(ROWS) * usize::from(COLS);
    // Distinct, frame-dependent 12-bit values, so reading the wrong frame or swapping bytes in
    // the wrong order would show up in the rendered output.
    let pixels: Vec<u16> = (0..samples * FRAMES)
        .map(|i| ((i * 97 + 13) % 4096) as u16)
        .collect();

    for ts in [
        uids::IMPLICIT_VR_LITTLE_ENDIAN,
        uids::EXPLICIT_VR_LITTLE_ENDIAN,
        "1.2.840.10008.1.2.2",
    ] {
        let dataset = InMemDicomObject::from_element_iter([
            DataElement::new(
                tags::SOP_CLASS_UID,
                VR::UI,
                PrimitiveValue::from("1.2.840.10008.5.1.4.1.1.7"),
            ),
            DataElement::new(
                tags::SOP_INSTANCE_UID,
                VR::UI,
                PrimitiveValue::from("1.2.3.4.5.6.7"),
            ),
            DataElement::new(tags::SAMPLES_PER_PIXEL, VR::US, dicom_value!(U16, [1])),
            DataElement::new(
                tags::PHOTOMETRIC_INTERPRETATION,
                VR::CS,
                PrimitiveValue::from("MONOCHROME2"),
            ),
            DataElement::new(
                tags::NUMBER_OF_FRAMES,
                VR::IS,
                PrimitiveValue::from(FRAMES.to_string()),
            ),
            DataElement::new(tags::ROWS, VR::US, dicom_value!(U16, [ROWS])),
            DataElement::new(tags::COLUMNS, VR::US, dicom_value!(U16, [COLS])),
            DataElement::new(tags::BITS_ALLOCATED, VR::US, dicom_value!(U16, [16])),
            DataElement::new(tags::BITS_STORED, VR::US, dicom_value!(U16, [12])),
            DataElement::new(tags::HIGH_BIT, VR::US, dicom_value!(U16, [11])),
            DataElement::new(tags::PIXEL_REPRESENTATION, VR::US, dicom_value!(U16, [0])),
            DataElement::new(
                tags::PIXEL_DATA,
                VR::OW,
                PrimitiveValue::U16(pixels.clone().into()),
            ),
        ]);
        let path = temp_file_path("dcmnorm-single-frame-ow");
        write_dataset_as_dicom_file(dataset, &path, ts).unwrap();
        for frame_index in 0..FRAMES {
            assert_single_frame_read_matches_full_read(&path, frame_index);
        }
        fs::remove_file(&path).ok();
    }
}

#[test]
fn read_dicom_file_for_frame_declines_what_it_cannot_read_partially() {
    // Encapsulated (JPEG 2000), dataset-compressed (deflated), and out-of-range frames all fall
    // back to a full read rather than guessing at byte offsets.
    assert!(read_dicom_file_for_frame(fixture_path("ct.dcm"), 0)
        .unwrap()
        .is_none());
    assert!(read_dicom_file_for_frame(fixture_path("deflated.dcm"), 0)
        .unwrap()
        .is_none());
    assert!(read_dicom_file_for_frame(fixture_path("us2.dcm"), 227)
        .unwrap()
        .is_none());
    // A PixelData declaring more bytes than the file holds must take the full read too, so the
    // truncation error is the full read's, not a silently zero-filled frame.
    assert!(
        read_dicom_file_for_frame(fixture_path("mr_truncated.dcm"), 0)
            .map(|object| object.is_none())
            .unwrap_or(true)
    );
}

/// The pre-deferral way to write URI-mode JSON for a file: read it whole, then let the writer
/// scan those bytes for each bulk value's offset. `dicom_file_to_json` must match it exactly.
fn json_via_full_read_and_scan(path: &Path, format: DicomJsonFormat) -> String {
    let bytes = fs::read(path).unwrap();
    let object = read_dicom_bytes(&bytes).unwrap();
    let bulk_scan_failed = std::cell::Cell::new(false);
    let bulk_scan_cursor = std::cell::Cell::new(0usize);
    write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            format,
            bulk_data_mode: DicomJsonBulkDataMode::Uri,
            bulk_data_source: Some(&bytes),
            bulk_scan_failed: Some(&bulk_scan_failed),
            bulk_scan_cursor: Some(&bulk_scan_cursor),
            ..Default::default()
        },
    )
    .unwrap()
}

fn json_via_deferred_read(path: &Path, format: DicomJsonFormat) -> String {
    let options = DicomJsonWriteOptions {
        format,
        bulk_data_mode: DicomJsonBulkDataMode::Uri,
        ..Default::default()
    };
    dicom_file_to_json(path, options).unwrap()
}

/// Every BulkDataURI in `json` (at any depth), as (offset, length).
fn bulk_data_uris(json: &JsonValue, out: &mut Vec<(usize, usize)>) {
    match json {
        JsonValue::Object(map) => {
            if let Some(JsonValue::String(uri)) = map.get("BulkDataURI") {
                let query = uri.split_once('?').unwrap().1;
                let field = |name: &str| {
                    query
                        .split('&')
                        .find_map(|pair| pair.strip_prefix(name))
                        .unwrap()
                        .parse::<usize>()
                        .unwrap()
                };
                out.push((field("offset="), field("length=")));
            }
            map.values().for_each(|value| bulk_data_uris(value, out));
        }
        JsonValue::Array(items) => items.iter().for_each(|value| bulk_data_uris(value, out)),
        _ => {}
    }
}

#[test]
fn deferred_bulk_data_json_matches_full_read_and_scan_for_every_fixture() {
    let mut deferred_files = 0;
    for entry in fs::read_dir(fixture_path("")).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("dcm")
            || read_dicom_file(&path).is_err()
        {
            continue;
        }
        if matches!(read_dicom_file_deferring_bulk_data(&path), Ok(Some(_))) {
            deferred_files += 1;
        }
        for format in [DicomJsonFormat::Flat, DicomJsonFormat::Standard] {
            let Ok(expected) =
                std::panic::catch_unwind(|| json_via_full_read_and_scan(&path, format))
            else {
                continue; // not expressible as JSON at all - nothing to compare
            };
            let actual = json_via_deferred_read(&path, format);
            assert_eq!(
                expected,
                actual,
                "{} ({format:?}): deferred JSON differs",
                path.display()
            );
        }
    }
    assert!(
        deferred_files > 20,
        "only {deferred_files} fixtures took the deferred path"
    );
}

/// Hand-built Explicit VR LE data set exercising the parser bookkeeping a deferred skip must
/// keep exact: bulk values inside DEFINED-length sequence items (whose end is detected by
/// byte count), followed by more elements in the same item, the same tag deferred in several
/// items, the 32-byte inline threshold, and elements after PixelData.
#[test]
fn deferred_bulk_data_json_handles_defined_length_items_and_thresholds() {
    fn element(group: u16, elem: u16, vr: &[u8; 2], value: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&group.to_le_bytes());
        out.extend_from_slice(&elem.to_le_bytes());
        out.extend_from_slice(vr);
        if matches!(vr, b"OB" | b"OW" | b"SQ" | b"UN") {
            out.extend_from_slice(&[0, 0]);
            out.extend_from_slice(&(value.len() as u32).to_le_bytes());
        } else {
            out.extend_from_slice(&(value.len() as u16).to_le_bytes());
        }
        out.extend_from_slice(value);
        out
    }
    fn item(content: &[u8]) -> Vec<u8> {
        let mut out = vec![0xFE, 0xFF, 0x00, 0xE0];
        out.extend_from_slice(&(content.len() as u32).to_le_bytes());
        out.extend_from_slice(content);
        out
    }
    let pattern = |seed: u8, len: usize| {
        (0..len)
            .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
            .collect::<Vec<u8>>()
    };

    let items: Vec<u8> = (0..3u8)
        .flat_map(|i| {
            let mut content = element(0x0029, 0x1011, b"OB", &pattern(i, 100));
            content.extend(element(0x0029, 0x1012, b"US", &u16::from(i).to_le_bytes()));
            item(&content)
        })
        .collect();
    let mut tail = element(0x0029, 0x0010, b"LO", b"TESTCREATOR ");
    tail.extend(element(0x0029, 0x1010, b"SQ", &items));
    tail.extend(element(0x0029, 0x1020, b"OB", &pattern(7, 32))); // at the threshold: inline
    tail.extend(element(0x0029, 0x1021, b"OB", &pattern(8, 34))); // just over: deferred
    tail.extend(element(0x0029, 0x1022, b"OW", &pattern(9, 64)));
    tail.extend(element(0x7FE0, 0x0010, b"OB", &pattern(10, 300)));
    tail.extend(element(0xFFFC, 0xFFFC, b"OB", &[0; 8])); // trailing padding after PixelData

    let path = temp_file_path("dcmnorm-deferred-json");
    let dataset = InMemDicomObject::from_element_iter([
        DataElement::new(
            tags::SOP_CLASS_UID,
            VR::UI,
            PrimitiveValue::from("1.2.840.10008.5.1.4.1.1.7"),
        ),
        DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from("1.2.3.4.5.6.8"),
        ),
    ]);
    write_dataset_as_dicom_file(dataset, &path, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    let mut bytes = fs::read(&path).unwrap();
    bytes.extend(tail);
    fs::write(&path, &bytes).unwrap();

    let (_, deferred) = read_dicom_file_deferring_bulk_data(&path)
        .unwrap()
        .expect("deferred path");
    assert!(
        deferred.value(Tag(0x0029, 0x1020)).is_none(),
        "32-byte value must stay inline"
    );
    assert!(deferred.value(Tag(0x0029, 0x1021)).is_some());
    for index in 0..3 {
        assert!(deferred
            .item(Tag(0x0029, 0x1010), index)
            .unwrap()
            .value(Tag(0x0029, 0x1011))
            .is_some());
    }

    let full = read_dicom_file(&path).unwrap();
    for format in [DicomJsonFormat::Flat, DicomJsonFormat::Standard] {
        let actual = json_via_deferred_read(&path, format);
        assert_eq!(
            json_via_full_read_and_scan(&path, format),
            actual,
            "{format:?}"
        );

        // and every URI really points at that element's bytes in the file
        let mut uris = Vec::new();
        bulk_data_uris(&serde_json::from_str(&actual).unwrap(), &mut uris);
        assert_eq!(
            uris.len(),
            6,
            "{format:?}: 3 nested OB + 2 top-level + PixelData"
        );
        let mut expected_values: Vec<Vec<u8>> =
            vec![pattern(8, 34), pattern(9, 64), pattern(10, 300)];
        expected_values.extend((0..3u8).map(|i| pattern(i, 100)));
        for (offset, length) in uris {
            let referenced = &bytes[offset..offset + length];
            assert!(
                expected_values.iter().any(|value| value == referenced),
                "URI {offset}+{length} points at the wrong bytes"
            );
        }
    }
    // the deferred read kept everything after the skipped values, including past PixelData
    assert_eq!(
        full.element(Tag(0x0029, 0x0010))
            .unwrap()
            .to_str()
            .unwrap()
            .trim(),
        "TESTCREATOR"
    );
    let deferred_json = json_via_deferred_read(&path, DicomJsonFormat::Standard);
    assert!(
        deferred_json.contains("FFFCFFFC"),
        "trailing element after PixelData was dropped"
    );
    fs::remove_file(&path).ok();
}

#[test]
#[allow(deprecated)] // Big endian is retired.
fn a_text_value_longer_than_16_bits_is_written_as_un_in_explicit_vr() {
    use dcmnorm_core::value::DataSetSequence;
    // PS3.5 6.2.2. Seen in RT Dose files, whose DVH Data (DS) is as long as that.
    let text = ["0.01", "12.345"].repeat(8_000).join("\\");
    let sequence = |object: &mut dcmnorm_object::DefaultDicomObject| {
        let item = InMemDicomObject::from_element_iter([
            DataElement::new(tags::DVH_DATA, VR::DS, PrimitiveValue::from(text.as_str())),
            DataElement::new(
                tags::DVH_NUMBER_OF_BINS,
                VR::IS,
                PrimitiveValue::from("8000"),
            ),
        ]);
        object.put(DataElement::new(
            tags::DVH_SEQUENCE,
            VR::SQ,
            DataSetSequence::from(vec![item]),
        ));
    };
    let check = |object: &dcmnorm_object::DefaultDicomObject, vr: VR| {
        let items = object.element(tags::DVH_SEQUENCE).unwrap().items().unwrap();
        let data = items[0].element(tags::DVH_DATA).unwrap();
        assert_eq!(data.vr(), vr);
        let bytes = data.to_bytes().unwrap();
        assert_eq!(std::str::from_utf8(&bytes).unwrap().trim_end(), text);
        let bins = items[0].element(tags::DVH_NUMBER_OF_BINS).unwrap();
        assert_eq!(bins.to_str().unwrap().trim(), "8000");
        assert!(object.element(tags::PIXEL_DATA).is_ok());
    };

    let mut implicit = read_dicom_file(fixture_path("rtdose.dcm")).unwrap();
    sequence(&mut implicit);
    check(
        &read_dicom_bytes(write_dicom_bytes(&mut implicit).unwrap()).unwrap(),
        VR::DS,
    );
    for uid in [
        uids::EXPLICIT_VR_LITTLE_ENDIAN,
        uids::EXPLICIT_VR_BIG_ENDIAN,
    ] {
        let mut explicit = transcode_dcmnorm_object(&implicit, uid).unwrap();
        let read = read_dicom_bytes(write_dicom_bytes(&mut explicit).unwrap()).unwrap();
        check(&read, VR::UN);
        // And back.
        let mut again = transcode_dcmnorm_object(&read, uids::IMPLICIT_VR_LITTLE_ENDIAN).unwrap();
        check(
            &read_dicom_bytes(write_dicom_bytes(&mut again).unwrap()).unwrap(),
            VR::DS,
        );
    }
}

#[test]
fn a_dose_grid_of_32_bits_is_decoded_in_its_unit() {
    use crate::dicom_io::render::decode_frame_grayscale_values;
    let object = read_dicom_file(fixture_path("rtdose.dcm")).unwrap();
    let stored = object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap();
    let scaling: f64 = object
        .element(tags::DOSE_GRID_SCALING)
        .unwrap()
        .to_float64()
        .unwrap();
    let (metadata, values) = decode_frame_grayscale_values(&object, 7).unwrap();
    assert_eq!(
        (metadata.bits_allocated, metadata.number_of_frames),
        (32, 15)
    );
    let pixels = usize::from(metadata.rows) * usize::from(metadata.cols);
    assert_eq!(values.len(), pixels);
    for (value, chunk) in values.iter().zip(stored[7 * pixels * 4..].chunks_exact(4)) {
        let raw = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        assert!((value - f64::from(raw) * scaling).abs() < 1e-9);
    }
    assert!(values.iter().any(|value| *value > 0.0));

    // Signed, with fewer bits stored than allocated; and what isn't gray stays refused.
    let small = |bits_stored: u16, signed: u16, photometric: &str| {
        let mut one = object.clone();
        for (tag, value) in [
            (tags::ROWS, 1),
            (tags::COLUMNS, 3),
            (tags::BITS_STORED, bits_stored),
            (tags::HIGH_BIT, bits_stored - 1),
            (tags::PIXEL_REPRESENTATION, signed),
        ] {
            one.put(DataElement::new(tag, VR::US, PrimitiveValue::from(value)));
        }
        one.put_str(tags::NUMBER_OF_FRAMES, VR::IS, "1");
        one.put_str(tags::PHOTOMETRIC_INTERPRETATION, VR::CS, photometric);
        one.remove_element(tags::DOSE_GRID_SCALING);
        let bytes: Vec<u8> = [-2i32, 5, 0x7000_0000]
            .iter()
            .flat_map(|value| value.to_le_bytes())
            .collect();
        one.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OW,
            PrimitiveValue::from(bytes),
        ));
        decode_frame_grayscale_values(&one, 0).map(|(_, values)| values)
    };
    let top = f64::from(0x7000_0000);
    assert_eq!(small(32, 1, "MONOCHROME2").unwrap(), [-2.0, 5.0, top]);
    assert_eq!(
        small(32, 0, "MONOCHROME2").unwrap(),
        [4_294_967_294.0, 5.0, top]
    );
    assert_eq!(small(20, 1, "MONOCHROME2").unwrap(), [-2.0, 5.0, 0.0]);
    assert!(small(32, 0, "PALETTE COLOR").is_err());

    // Painting over it isn't supported, and must not pass for done.
    let boxes = [BoundingBox {
        x: 0,
        y: 0,
        width: BoxLength::Pixels(1),
        height: BoxLength::Pixels(1),
    }];
    let uid = uids::EXPLICIT_VR_LITTLE_ENDIAN;
    assert!(redact_dicom_pixels_to_transfer_syntax(&object, uid, &boxes, [0, 0, 0]).is_err());
}

/// Walk the encapsulated Pixel Data of a written Explicit VR Little Endian file, returning its
/// Basic Offset Table and the actual offset of every fragment item header, measured the way the
/// table is (from the first byte of the first fragment's item header, PS3.5 A.4).
fn encapsulated_offset_table_and_fragment_offsets(bytes: &[u8]) -> (Vec<u32>, Vec<u32>) {
    let header: &[u8] = &[
        0xE0, 0x7F, 0x10, 0x00, b'O', b'B', 0, 0, 0xFF, 0xFF, 0xFF, 0xFF,
    ];
    let start = bytes
        .windows(header.len())
        .rposition(|w| w == header)
        .expect("written file should have undefined-length encapsulated Pixel Data")
        + header.len();
    let item = |at: usize| -> Option<usize> {
        (bytes.get(at..at + 4)? == [0xFE, 0xFF, 0x00, 0xE0])
            .then(|| u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize)
    };
    let bot_len = item(start).expect("Pixel Data should start with the offset table item");
    let (bot, _) = bytes[start + 8..start + 8 + bot_len].as_chunks::<4>();
    let bot = bot.iter().map(|c| u32::from_le_bytes(*c)).collect();
    let first = start + 8 + bot_len;
    let mut fragments = Vec::new();
    let mut at = first;
    while let Some(len) = item(at) {
        fragments.push((at - first) as u32);
        at += 8 + len;
    }
    (bot, fragments)
}

/// `frames` native 8-bit frames of `columns` by one pixels.
fn native_rows(columns: u16, frames: &[Vec<u8>]) -> dcmnorm_object::DefaultDicomObject {
    let mut object = read_dicom_file(fixture_path("us2.dcm")).unwrap();
    for tag in [tags::FRAME_INCREMENT_POINTER, tags::PLANAR_CONFIGURATION] {
        object.remove_element(tag);
    }
    for (tag, value) in [
        (tags::ROWS, 1),
        (tags::COLUMNS, columns),
        (tags::SAMPLES_PER_PIXEL, 1),
    ] {
        object.put(DataElement::new(tag, VR::US, PrimitiveValue::from(value)));
    }
    object.put(DataElement::new(
        tags::PHOTOMETRIC_INTERPRETATION,
        VR::CS,
        PrimitiveValue::from("MONOCHROME2"),
    ));
    object.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        PrimitiveValue::from(frames.len().to_string()),
    ));
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PrimitiveValue::from(frames.concat()),
    ));
    object
}

/// In a file of encapsulated frames the Items, the Basic Offset Table and (7FE0,0003) are about the
/// same bytes: every Item is even, and the total leaves out the padding of the last one only. Frames
/// of odd size come back as they were.
#[test]
fn items_offsets_and_total_length_agree_for_odd_frames() {
    const FRAMES_AS_THEY_ARE: &str = uids::ENCAPSULATED_UNCOMPRESSED_EXPLICIT_VR_LITTLE_ENDIAN;
    const DEFLATED_FRAMES: &str = "1.2.840.10008.1.2.8.1";
    let deflated = |frame: &Vec<u8>| -> usize {
        use std::io::Write;
        let mut encoder =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(frame).unwrap();
        encoder.finish().unwrap().len()
    };
    // 1, 2, 3... so that no two frames are alike.
    let counting = |columns: u16, frames: u8| -> Vec<Vec<u8>> {
        (0..frames)
            .map(|frame| (0..columns).map(|n| n as u8 + 10 * frame + 1).collect())
            .collect()
    };
    let mut odd_ends = 0;
    for columns in [1u16, 3, 4, 5, 8] {
        for count in [1u8, 2, 3] {
            let frames = counting(columns, count);
            let mut source = native_rows(columns, &frames);
            // Of another encoding: it would be wrong here.
            source.put(DataElement::new(
                tags::EXTENDED_OFFSET_TABLE,
                VR::OV,
                PrimitiveValue::U64(vec![0u64; frames.len()].into()),
            ));
            for uid in [FRAMES_AS_THEY_ARE, DEFLATED_FRAMES] {
                let what = format!("{uid}: {count} of {columns}");
                let lengths: Vec<usize> = frames
                    .iter()
                    .map(|frame| match uid {
                        DEFLATED_FRAMES => deflated(frame),
                        _ => frame.len(),
                    })
                    .collect();
                odd_ends +=
                    usize::from(uid == DEFLATED_FRAMES && lengths[frames.len() - 1] % 2 == 1);
                let mut encoded = transcode_dcmnorm_object(&source, uid).unwrap();
                let bytes = write_dicom_bytes(&mut encoded).unwrap();
                let (table, items) = encapsulated_offset_table_and_fragment_offsets(&bytes);

                let padded = |length: &usize| length.next_multiple_of(2);
                let mut at = 0;
                let expected: Vec<u32> = lengths
                    .iter()
                    .map(|length| {
                        let offset = at;
                        at += 8 + padded(length);
                        offset as u32
                    })
                    .collect();
                assert_eq!(items, expected, "{what}");
                assert_eq!(table, expected, "{what}");

                let read = read_dicom_bytes(&bytes).unwrap();
                let held = read.element(tags::PIXEL_DATA).unwrap();
                let held: Vec<usize> = held.fragments().unwrap().iter().map(Vec::len).collect();
                assert_eq!(
                    held,
                    lengths.iter().map(padded).collect::<Vec<_>>(),
                    "{what}"
                );
                let (last, others) = lengths.split_last().unwrap();
                let total = read.element(Tag(0x7FE0, 0x0003)).unwrap();
                assert_eq!(
                    total.to_int::<usize>().unwrap(),
                    others.iter().map(padded).sum::<usize>() + last,
                    "{what}"
                );
                assert!(read.get(tags::EXTENDED_OFFSET_TABLE).is_none(), "{what}");

                let back = transcode_dcmnorm_object(&read, uids::EXPLICIT_VR_LITTLE_ENDIAN)
                    .unwrap_or_else(|e| panic!("{what}: {e}"));
                let back = back.element(tags::PIXEL_DATA).unwrap().to_bytes().unwrap();
                assert_eq!(*back, frames.concat(), "{what}");
                for (number, frame) in frames.iter().enumerate() {
                    let options = RenderPipelineOptions {
                        frame_index: number,
                        ..Default::default()
                    };
                    let raw = render_dicom_frame(&read, RenderOutputFormat::Raw, &options)
                        .unwrap_or_else(|e| panic!("{what}: {e}"));
                    assert_eq!(&raw.bytes, frame, "{what}");
                }
            }
        }
    }
    assert!(odd_ends > 2, "a padded last frame is among them");
}

#[test]
fn transcoding_a_multi_frame_object_to_jpeg_baseline_writes_a_correct_basic_offset_table() {
    // us2.dcm: 227 frames of 8-bit ultrasound. The JPEG frames come out at odd lengths often
    // enough to also exercise the padding byte each odd fragment gets when written.
    let source = std::fs::read(fixture_path("us2.dcm")).unwrap();
    let bytes = transcode_dicom_bytes(&source, "1.2.840.10008.1.2.4.50").unwrap();

    let (bot, fragment_offsets) = encapsulated_offset_table_and_fragment_offsets(&bytes);
    assert_eq!(fragment_offsets.len(), 227, "one fragment per frame");
    assert_eq!(
        bot, fragment_offsets,
        "every Basic Offset Table entry must point at its frame's fragment"
    );

    // and the result still decodes back to native pixel data, every frame
    let native = transcode_dicom_bytes(&bytes, "1.2.840.10008.1.2.1").unwrap();
    let object = read_dicom_bytes(&native).unwrap();
    let rows = object
        .element(tags::ROWS)
        .unwrap()
        .to_int::<usize>()
        .unwrap();
    let cols = object
        .element(tags::COLUMNS)
        .unwrap()
        .to_int::<usize>()
        .unwrap();
    let pixels = object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap();
    assert_eq!(pixels.len(), 227 * rows * cols);
}

#[cfg(feature = "render")]
#[test]
fn transcoding_rgb_to_jpeg_baseline_labels_it_ybr_and_round_trips_the_colors() {
    // JPEG Baseline stores YCbCr, so an RGB source must come out labeled YBR_FULL_422 (chroma is
    // subsampled at the default quality), per PS3.5 8.2.1. Decoding must not then apply a second
    // YCbCr->RGB conversion: both decoding back to native and rendering must match the source.
    let source = read_dicom_file(fixture_path("us.dcm")).unwrap();
    assert_eq!(
        source
            .element(tags::PHOTOMETRIC_INTERPRETATION)
            .unwrap()
            .to_str()
            .unwrap(),
        "RGB"
    );
    let jpeg = transcode_dcmnorm_object(&source, "1.2.840.10008.1.2.4.50").unwrap();
    assert_eq!(
        jpeg.element(tags::PHOTOMETRIC_INTERPRETATION)
            .unwrap()
            .to_str()
            .unwrap(),
        "YBR_FULL_422"
    );

    // re-read from bytes, as a consumer of the written file would
    let jpeg = read_dicom_bytes(write_dicom_bytes(&mut jpeg.clone()).unwrap()).unwrap();

    let native = transcode_dcmnorm_object(&jpeg, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    assert_eq!(
        native
            .element(tags::PHOTOMETRIC_INTERPRETATION)
            .unwrap()
            .to_str()
            .unwrap(),
        "RGB"
    );
    let original = source
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap();
    let decoded = native
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap();
    assert_eq!(decoded.len(), original.len());
    let mean_abs_error = original
        .iter()
        .zip(decoded.iter())
        .map(|(a, b)| (i32::from(*a) - i32::from(*b)).unsigned_abs() as u64)
        .sum::<u64>() as f64
        / original.len() as f64;
    // lossy at quality 85 with 4:2:0 chroma: a few levels on average. A double color conversion
    // shifts every pixel by tens of levels.
    assert!(
        mean_abs_error < 4.0,
        "decoded samples drifted from the source: mean |error| = {mean_abs_error:.2}"
    );

    let render = |object: &dcmnorm_object::DefaultDicomObject| {
        let rendered = render_dicom_frame(
            object,
            RenderOutputFormat::Png,
            &RenderPipelineOptions::default(),
        )
        .unwrap();
        image::load_from_memory(&rendered.bytes).unwrap().to_rgb8()
    };
    let (reference, rendered) = (render(&source), render(&jpeg));
    assert_eq!(reference.dimensions(), rendered.dimensions());
    let render_error = reference
        .as_raw()
        .iter()
        .zip(rendered.as_raw())
        .map(|(a, b)| (i32::from(*a) - i32::from(*b)).unsigned_abs() as u64)
        .sum::<u64>() as f64
        / reference.as_raw().len() as f64;
    assert!(
        render_error < 4.0,
        "rendered JPEG drifted from the source render: mean |error| = {render_error:.2}"
    );
}

/// `sr.dcm` (Implicit VR Little Endian) with only its declared transfer syntax rewritten to
/// Explicit VR Little Endian - the non-conformant shape some writers produce.
fn implicit_vr_file_declaring_explicit_vr() -> Vec<u8> {
    let mut bytes = std::fs::read(fixture_path("sr.dcm")).unwrap();
    assert_eq!(&bytes[128..132], b"DICM");
    assert_eq!(
        &bytes[132..138],
        b"\x02\x00\x00\x00UL",
        "expected (0002,0000) first"
    );
    let group_length = u32::from_le_bytes(bytes[140..144].try_into().unwrap()) as usize;
    let at = (144..144 + group_length)
        .find(|&i| bytes[i..].starts_with(b"\x02\x00\x10\x00UI"))
        .expect("TransferSyntaxUID in the meta group");
    let old_len = u16::from_le_bytes(bytes[at + 6..at + 8].try_into().unwrap()) as usize;
    assert_eq!(&bytes[at + 8..at + 8 + old_len], b"1.2.840.10008.1.2\0");
    let new_value = b"1.2.840.10008.1.2.1\0";
    let mut replacement = (new_value.len() as u16).to_le_bytes().to_vec();
    replacement.extend_from_slice(new_value);
    bytes.splice(at + 6..at + 8 + old_len, replacement);
    let new_group_length = (group_length + new_value.len() - old_len) as u32;
    bytes[140..144].copy_from_slice(&new_group_length.to_le_bytes());
    bytes
}

/// A data set's content in a canonical byte form, for comparing objects: `InMemDicomObject`'s
/// `PartialEq` can't, since an undefined `Length` never equals anything (not even itself), and
/// re-written sequences get undefined lengths.
fn canonical_dataset_bytes(object: &dcmnorm_object::InMemDicomObject) -> Vec<u8> {
    use dcmnorm_encoding::TransferSyntaxIndex;
    let ts = dcmnorm_transcode::TransferSyntaxRegistry
        .get(uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .unwrap();
    let mut bytes = Vec::new();
    object.write_dataset_with_ts(&mut bytes, ts).unwrap();
    bytes
}

#[test]
fn reads_a_file_declaring_explicit_vr_that_is_encoded_implicit() {
    // Ported upstream dicom-rs e5e2a99a (AdaptiveVRLittleEndianDecoder): a strict read fails at
    // the first data set element, so dcmnorm retries detecting the VR encoding from the data.
    let mismatched = implicit_vr_file_declaring_explicit_vr();
    assert!(
        dcmnorm_object::OpenFileOptions::new()
            .read_preamble(dcmnorm_object::ReadPreamble::Always)
            .from_reader(mismatched.as_slice())
            .is_err(),
        "the strict read should reject this file, or the fallback is not what's being tested"
    );

    let reference = read_dicom_file(fixture_path("sr.dcm")).unwrap();
    let object = read_dicom_bytes(&mismatched).unwrap();
    assert_eq!(
        object.meta().transfer_syntax().trim_end_matches('\0'),
        uids::EXPLICIT_VR_LITTLE_ENDIAN
    );
    assert_eq!(
        canonical_dataset_bytes(&object),
        canonical_dataset_bytes(&reference),
        "the data set should read exactly as the correctly-labeled file"
    );

    // the same through the path-based reader
    let path = temp_file_path("dcmnorm-mismatched-ts");
    std::fs::write(&path, &mismatched).unwrap();
    let from_path = read_dicom_file(&path);
    let _ = std::fs::remove_file(&path);
    assert_eq!(
        canonical_dataset_bytes(&from_path.unwrap()),
        canonical_dataset_bytes(&reference)
    );

    // writing it back produces a conformant Explicit VR file that strictly reads the same
    let mut object = object;
    let written = write_dicom_bytes(&mut object).unwrap();
    let reread = dcmnorm_object::OpenFileOptions::new()
        .read_preamble(dcmnorm_object::ReadPreamble::Always)
        .from_reader(written.as_slice())
        .unwrap();
    assert_eq!(
        canonical_dataset_bytes(&reread),
        canonical_dataset_bytes(&reference)
    );
}

#[test]
fn flexible_decoding_reads_conformant_files_unchanged() {
    // The fallback only runs after a strict failure, but the option itself must also be harmless
    // on conformant files of either VR encoding (and on Big Endian, which it leaves alone).
    let mut compared = 0;
    for entry in std::fs::read_dir(fixture_path("")).unwrap() {
        let path = entry.unwrap().path();
        let Ok(strict) = dcmnorm_object::OpenFileOptions::new().open_file(&path) else {
            continue;
        };
        let flexible = dcmnorm_object::OpenFileOptions::new()
            .flexible_decoding(true)
            .open_file(&path);
        let flexible = flexible.unwrap_or_else(|e| {
            panic!(
                "{}: strict read succeeded, flexible failed: {e}",
                path.display()
            )
        });
        assert_eq!(
            canonical_dataset_bytes(&flexible),
            canonical_dataset_bytes(&strict),
            "{}",
            path.display()
        );
        compared += 1;
    }
    assert!(
        compared > 40,
        "expected to compare most fixtures, compared {compared}"
    );
}

// ---------------------------------------------------------------------------------------------
// DIMSE - peers that pack several PDVs into one P-DATA-TF PDU (dcm4che / dcm4chee-arc does, up to the max PDU length).
// Found 2026-10-17 against dcm4chee-arc 5.35 (env/scripts/test-pacs): the edge SCP answered C000 to its C-STORE, and
// find/move SCU missed responses, because PDU boundaries were read as message boundaries.
// ---------------------------------------------------------------------------------------------

fn dimse_pdv(
    pc_id: u8,
    value_type: dcmnorm_dimse::pdu::PDataValueType,
    is_last: bool,
    data: Vec<u8>,
) -> dcmnorm_dimse::pdu::PDataValue {
    dcmnorm_dimse::pdu::PDataValue {
        presentation_context_id: pc_id,
        value_type,
        is_last,
        data,
    }
}

fn dimse_command_bytes(command: &InMemDicomObject) -> Vec<u8> {
    let mut data = Vec::new();
    command
        .write_dataset_with_ts(&mut data, dimse_implicit_vr_le())
        .unwrap();
    data
}

/// dcm4chee answers a C-FIND with the pending response, its identifier and the final response in ONE PDU.
#[test]
fn find_scu_reads_pending_match_and_final_response_packed_into_one_pdu() {
    use dcmnorm_dimse::pdu::PDataValueType::{Command, Data};
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let (scp_handle, addr) = spawn_mock_scp(abstract_syntax, move |association| {
        let (pc_id, request, _identifier) = dimse_recv_command_with_data(association);
        let message_id = dimse_message_id(&request);
        let response = |status: u16, data_set_type: u16| {
            dimse_command_bytes(&InMemDicomObject::command_from_element_iter([
                DataElement::new(
                    tags::AFFECTED_SOP_CLASS_UID,
                    VR::UI,
                    dicom_value!(Str, abstract_syntax),
                ),
                DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8020])),
                DataElement::new(
                    tags::MESSAGE_ID_BEING_RESPONDED_TO,
                    VR::US,
                    dicom_value!(U16, [message_id]),
                ),
                DataElement::new(
                    tags::COMMAND_DATA_SET_TYPE,
                    VR::US,
                    dicom_value!(U16, [data_set_type]),
                ),
                DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [status])),
            ]))
        };
        let ts = {
            use dcmnorm_encoding::TransferSyntaxIndex;
            dcmnorm_transcode::TransferSyntaxRegistry
                .get(&association.presentation_contexts()[0].transfer_syntax)
                .unwrap()
        };
        let mut matched = Vec::new();
        InMemDicomObject::from_element_iter([DataElement::new(
            tags::STUDY_INSTANCE_UID,
            VR::UI,
            dicom_value!(Str, "1.2.3.4.5"),
        )])
        .write_dataset_with_ts(&mut matched, ts)
        .unwrap();
        association
            .send(&dcmnorm_dimse::pdu::Pdu::PData {
                data: vec![
                    dimse_pdv(pc_id, Command, true, response(0xFF00, 0x0001)),
                    dimse_pdv(pc_id, Data, true, matched),
                    dimse_pdv(pc_id, Command, true, response(0x0000, 0x0101)),
                ],
            })
            .unwrap();
    });

    let mut query = std::collections::HashMap::new();
    query.insert("StudyInstanceUID".to_owned(), "1.2.3.4.5".to_owned());
    let matches = find_scu(
        &addr.to_string(),
        &query,
        FindScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: Some(std::time::Duration::from_secs(10)),
            on_log: None,
            cancel: None,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(matches.len(), 1);
    let value: serde_json::Value = serde_json::from_str(&matches[0]).unwrap();
    assert_eq!(value["0020000D"], "1.2.3.4.5");
    scp_handle.join().unwrap();
}

/// dcm4chee's final C-MOVE-RSP with a Failed SOP Instance UID List in the SAME PDU as the response command.
#[test]
fn move_scu_reads_a_failed_sop_instance_uid_list_packed_with_its_response() {
    use dcmnorm_dimse::pdu::PDataValueType::{Command, Data};
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_MOVE;
    let (scp_handle, addr) = spawn_mock_scp(abstract_syntax, move |association| {
        let (pc_id, request, _identifier) = dimse_recv_command_with_data(association);
        let message_id = dimse_message_id(&request);
        let response =
            |status: u16, data_set_type: u16, completed: u16, failed: u16, remaining: u16| {
                dimse_command_bytes(&InMemDicomObject::command_from_element_iter([
                    DataElement::new(
                        tags::AFFECTED_SOP_CLASS_UID,
                        VR::UI,
                        dicom_value!(Str, abstract_syntax),
                    ),
                    DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8021])),
                    DataElement::new(
                        tags::MESSAGE_ID_BEING_RESPONDED_TO,
                        VR::US,
                        dicom_value!(U16, [message_id]),
                    ),
                    DataElement::new(
                        tags::COMMAND_DATA_SET_TYPE,
                        VR::US,
                        dicom_value!(U16, [data_set_type]),
                    ),
                    DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [status])),
                    DataElement::new(
                        tags::NUMBER_OF_REMAINING_SUBOPERATIONS,
                        VR::US,
                        dicom_value!(U16, [remaining]),
                    ),
                    DataElement::new(
                        tags::NUMBER_OF_COMPLETED_SUBOPERATIONS,
                        VR::US,
                        dicom_value!(U16, [completed]),
                    ),
                    DataElement::new(
                        tags::NUMBER_OF_FAILED_SUBOPERATIONS,
                        VR::US,
                        dicom_value!(U16, [failed]),
                    ),
                    DataElement::new(
                        tags::NUMBER_OF_WARNING_SUBOPERATIONS,
                        VR::US,
                        dicom_value!(U16, [0]),
                    ),
                ]))
            };
        let mut failed_list = Vec::new();
        InMemDicomObject::from_element_iter([DataElement::new(
            tags::FAILED_SOP_INSTANCE_UID_LIST,
            VR::UI,
            dicom_value!(Str, "1.2.3.4.5.6"),
        )])
        .write_dataset_with_ts(&mut failed_list, dimse_implicit_vr_le())
        .unwrap();
        // A pending response alone, then the final response + its identifier together.
        association
            .send(&dcmnorm_dimse::pdu::Pdu::PData {
                data: vec![dimse_pdv(
                    pc_id,
                    Command,
                    true,
                    response(0xFF00, 0x0101, 1, 0, 1),
                )],
            })
            .unwrap();
        association
            .send(&dcmnorm_dimse::pdu::Pdu::PData {
                data: vec![
                    dimse_pdv(pc_id, Command, true, response(0xA702, 0x0001, 1, 1, 0)),
                    dimse_pdv(pc_id, Data, true, failed_list),
                ],
            })
            .unwrap();
    });

    let result = move_scu(
        &addr.to_string(),
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: Some(std::time::Duration::from_secs(10)),
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: None,
            query_retrieve_level: None,
            series_instance_uid: None,
            sop_instance_uids: Vec::new(),
        },
    )
    .unwrap();
    assert_eq!(
        (result.status, result.completed, result.failed),
        (0xA702, 1, 1)
    );
    // The mock asserts it then receives A-RELEASE-RQ: nothing of the identifier was left on the wire.
    scp_handle.join().unwrap();
}

/// dcm4che's C-STORE SCU: the command and the FIRST fragment of the data set share a PDU, the rest follows in later PDUs.
/// The SCP used to take that first fragment as the whole data set and answer C000.
#[test]
fn scp_stores_a_data_set_whose_first_fragment_shares_the_command_pdu() {
    use dcmnorm_dimse::pdu::PDataValueType::{Command, Data};
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-packed-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();
    let handlers = std::sync::Arc::new(TestScpHandlers {
        find_query: std::sync::Mutex::new(None),
        find_response: Vec::new(),
        move_calls: std::sync::Mutex::new(Vec::new()),
        move_result: true,
        association_complete: std::sync::Mutex::new(None),
    });
    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers.clone(),
        ScpOptions {
            ae_title: "TEST-SCP".to_owned(),
            ..Default::default()
        },
    )
    .unwrap();

    let object = read_dicom_file(fixture_path("sr.dcm")).unwrap();
    let sop_class_uid = object
        .meta()
        .media_storage_sop_class_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let sop_instance_uid = object
        .meta()
        .media_storage_sop_instance_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let study_instance_uid = object
        .element(tags::STUDY_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();
    let ts_uid = object
        .meta()
        .transfer_syntax()
        .trim_end_matches('\0')
        .to_owned();
    let ts = {
        use dcmnorm_encoding::TransferSyntaxIndex;
        dcmnorm_transcode::TransferSyntaxRegistry
            .get(&ts_uid)
            .unwrap()
    };
    let mut data_set = Vec::new();
    object.write_dataset_with_ts(&mut data_set, ts).unwrap();
    assert!(
        data_set.len() > 300,
        "fixture too small to split into three fragments"
    );

    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("DCM4CHE-LIKE")
        .called_ae_title("TEST-SCP")
        .with_presentation_context(sop_class_uid.clone(), vec![ts_uid.clone()])
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let pc_id = association.presentation_contexts()[0].id;
    let command = dimse_command_bytes(&InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, sop_class_uid.as_str()),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0001])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [1])),
        DataElement::new(tags::PRIORITY, VR::US, dicom_value!(U16, [0x0000])),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0000]),
        ),
        DataElement::new(
            tags::AFFECTED_SOP_INSTANCE_UID,
            VR::UI,
            dicom_value!(Str, sop_instance_uid.as_str()),
        ),
    ]));
    let third = data_set.len() / 3;
    association
        .send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![
                dimse_pdv(pc_id, Command, true, command),
                dimse_pdv(pc_id, Data, false, data_set[..third].to_vec()),
            ],
        })
        .unwrap();
    association
        .send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![dimse_pdv(
                pc_id,
                Data,
                false,
                data_set[third..2 * third].to_vec(),
            )],
        })
        .unwrap();
    association
        .send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![dimse_pdv(pc_id, Data, true, data_set[2 * third..].to_vec())],
        })
        .unwrap();

    let status = match association.receive_command().unwrap() {
        dcmnorm_dimse::Incoming::Command { data, .. } => {
            let response =
                InMemDicomObject::read_dataset_with_ts(data.as_slice(), dimse_implicit_vr_le())
                    .unwrap();
            response
                .element(tags::STATUS)
                .unwrap()
                .to_int::<u16>()
                .unwrap()
        }
        other => panic!("expected C-STORE-RSP, got {other:?}"),
    };
    association.release().unwrap();
    assert_eq!(status, 0x0000);

    let stored = wait_for(|| handlers.association_complete.lock().unwrap().clone());
    let paths = stored
        .get(&study_instance_uid)
        .expect("the study was stored");
    assert_eq!(paths.len(), 1);
    assert!(
        paths[0].ends_with(&format!("{sop_instance_uid}.dcm")),
        "unexpected path {}",
        paths[0]
    );
    let written = read_dicom_file(Path::new(&paths[0])).unwrap();
    assert_eq!(
        written
            .element(tags::SOP_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap()
            .trim(),
        sop_instance_uid
    );
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

// ---------------------------------------------------------------------------------------------
// SCP C-FIND SOP classes and C-CANCEL: a Modality Worklist (or any non-study) C-FIND used to be
// answered as a Study Root study search, and a C-CANCEL-RQ closed the association.
// ---------------------------------------------------------------------------------------------

/// Records every C-FIND the SCP hands over, with its SOP class. With a `gate`, the first call waits for the test to signal
/// before returning (so a C-CANCEL-RQ can be on the wire before the matches go out).
struct SopClassFindHandlers {
    calls: std::sync::Mutex<Vec<(String, std::collections::HashMap<String, String>)>>,
    response: Vec<std::collections::HashMap<String, String>>,
    gate: std::sync::Mutex<Option<std::sync::mpsc::Receiver<()>>>,
}

impl SopClassFindHandlers {
    fn new(
        response: Vec<std::collections::HashMap<String, String>>,
        gate: Option<std::sync::mpsc::Receiver<()>>,
    ) -> Self {
        Self {
            calls: std::sync::Mutex::new(Vec::new()),
            response,
            gate: std::sync::Mutex::new(gate),
        }
    }
}

impl ScpHandlers for SopClassFindHandlers {
    fn on_find(
        &self,
        _filter: &std::collections::HashMap<String, String>,
    ) -> Result<Vec<std::collections::HashMap<String, String>>, String> {
        panic!("the SCP calls on_find_with_sop_class");
    }

    fn on_find_with_sop_class(
        &self,
        sop_class_uid: &str,
        filter: &std::collections::HashMap<String, String>,
    ) -> Result<Vec<std::collections::HashMap<String, String>>, String> {
        self.calls
            .lock()
            .unwrap()
            .push((sop_class_uid.to_owned(), filter.clone()));
        let gate = self.gate.lock().unwrap().take();
        if let Some(gate) = gate {
            gate.recv_timeout(std::time::Duration::from_secs(10))
                .unwrap();
        }
        Ok(self.response.clone())
    }

    fn on_move(
        &self,
        _study_instance_uid: &str,
        _move_destination_ae: &str,
    ) -> Result<bool, String> {
        Ok(false)
    }

    fn on_association_complete(
        &self,
        _stored_instances_by_study: &std::collections::HashMap<String, Vec<String>>,
    ) {
    }
}

fn study_match(study_instance_uid: &str) -> std::collections::HashMap<String, String> {
    std::collections::HashMap::from([(
        "StudyInstanceUID".to_owned(),
        study_instance_uid.to_owned(),
    )])
}

fn context_id(
    association: &dcmnorm_dimse::ClientAssociation<std::net::TcpStream>,
    abstract_syntax: &str,
) -> u8 {
    association
        .presentation_contexts()
        .iter()
        .find(|pc| pc.abstract_syntax == abstract_syntax)
        .unwrap_or_else(|| panic!("no presentation context for {abstract_syntax}"))
        .id
}

/// A C-FIND-RQ for any SOP class (`find_scu` only speaks Study Root), its Identifier in the same PDU.
fn send_raw_find(
    association: &mut dcmnorm_dimse::ClientAssociation<std::net::TcpStream>,
    pc_id: u8,
    sop_class_uid: &str,
    message_id: u16,
    identifier: &InMemDicomObject,
) {
    use dcmnorm_dimse::pdu::PDataValueType::{Command, Data};
    let command = dimse_command_bytes(&InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, sop_class_uid),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0020])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [message_id])),
        DataElement::new(tags::PRIORITY, VR::US, dicom_value!(U16, [0x0000])),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0000]),
        ),
    ]));
    let mut data = Vec::new();
    identifier
        .write_dataset_with_ts(&mut data, dimse_implicit_vr_le())
        .unwrap();
    association
        .send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![
                dimse_pdv(pc_id, Command, true, command),
                dimse_pdv(pc_id, Data, true, data),
            ],
        })
        .unwrap();
}

fn send_raw_cancel(
    association: &mut dcmnorm_dimse::ClientAssociation<std::net::TcpStream>,
    pc_id: u8,
    message_id: u16,
) {
    use dcmnorm_dimse::pdu::PDataValueType::Command;
    let command = dimse_command_bytes(&InMemDicomObject::command_from_element_iter([
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0FFF])),
        DataElement::new(
            tags::MESSAGE_ID_BEING_RESPONDED_TO,
            VR::US,
            dicom_value!(U16, [message_id]),
        ),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0101]),
        ),
    ]));
    association
        .send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![dimse_pdv(pc_id, Command, true, command)],
        })
        .unwrap();
}

fn receive_raw_command(
    association: &mut dcmnorm_dimse::ClientAssociation<std::net::TcpStream>,
) -> InMemDicomObject {
    match association.receive_command().unwrap() {
        dcmnorm_dimse::Incoming::Command { data, .. } => {
            InMemDicomObject::read_dataset_with_ts(data.as_slice(), dimse_implicit_vr_le()).unwrap()
        }
        other => panic!("expected a DIMSE response, got {other:?}"),
    }
}

/// Reads C-FIND-RSPs up to the final one: (the StudyInstanceUID of each pending match, the final response command).
fn receive_raw_find_responses(
    association: &mut dcmnorm_dimse::ClientAssociation<std::net::TcpStream>,
) -> (Vec<String>, InMemDicomObject) {
    let mut matches = Vec::new();
    loop {
        let response = receive_raw_command(association);
        assert_eq!(
            response
                .element(tags::COMMAND_FIELD)
                .unwrap()
                .to_int::<u16>()
                .unwrap(),
            0x8020
        );
        let status = response
            .element(tags::STATUS)
            .unwrap()
            .to_int::<u16>()
            .unwrap();
        if status != 0xFF00 && status != 0xFF01 {
            return (matches, response);
        }
        let data = association.receive_data_set().unwrap();
        let identifier =
            InMemDicomObject::read_dataset_with_ts(data.as_slice(), dimse_implicit_vr_le())
                .unwrap();
        matches.push(
            identifier
                .element(tags::STUDY_INSTANCE_UID)
                .unwrap()
                .to_str()
                .unwrap()
                .trim_end_matches(['\0', ' '])
                .to_owned(),
        );
    }
}

fn response_status(response: &InMemDicomObject) -> u16 {
    response
        .element(tags::STATUS)
        .unwrap()
        .to_int::<u16>()
        .unwrap()
}

fn mwl_identifier() -> InMemDicomObject {
    // A typical worklist query: no PatientName/PatientID, so as a study search it would have matched every study.
    let mut identifier = InMemDicomObject::new_empty();
    identifier.put_str(tags::PATIENT_NAME, VR::PN, "");
    identifier.put_str(tags::PATIENT_ID, VR::LO, "");
    identifier.put_str(tags::ACCESSION_NUMBER, VR::SH, "");
    identifier
}

fn study_identifier(patient_id: &str) -> InMemDicomObject {
    let mut identifier = InMemDicomObject::new_empty();
    identifier.put_str(tags::QUERY_RETRIEVE_LEVEL, VR::CS, "STUDY");
    identifier.put_str(tags::PATIENT_ID, VR::LO, patient_id);
    identifier.put_str(tags::STUDY_INSTANCE_UID, VR::UI, "");
    identifier
}

#[test]
fn scp_answers_a_worklist_find_with_sop_class_not_supported_and_keeps_serving_the_association() {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-mwl-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();
    let handlers = std::sync::Arc::new(SopClassFindHandlers::new(
        vec![study_match("1.2.3.4.5")],
        None,
    ));
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers.clone(),
        ScpOptions {
            ae_title: "TEST-SCP".to_owned(),
            on_log: Some(logger.clone()),
            ..Default::default()
        },
    )
    .unwrap();

    let object = read_dicom_file(fixture_path("sr.dcm")).unwrap();
    let storage_sop_class = object
        .meta()
        .media_storage_sop_class_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let sop_instance_uid = object
        .meta()
        .media_storage_sop_instance_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let ts_uid = object
        .meta()
        .transfer_syntax()
        .trim_end_matches('\0')
        .to_owned();
    let ts = {
        use dcmnorm_encoding::TransferSyntaxIndex;
        dcmnorm_transcode::TransferSyntaxRegistry
            .get(&ts_uid)
            .unwrap()
    };
    let implicit = uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned();
    let mwl = uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND;
    let study_root = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let patient_root = uids::PATIENT_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;

    // A modality proposing its worklist alongside Storage: the association (and Storage) must still be accepted.
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("MODALITY")
        .called_ae_title("TEST-SCP")
        .with_presentation_context(mwl, vec![implicit.clone()])
        .with_presentation_context(study_root, vec![implicit.clone()])
        .with_presentation_context(patient_root, vec![implicit.clone()])
        .with_presentation_context(storage_sop_class.clone(), vec![ts_uid.clone()])
        .read_timeout(std::time::Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();

    // MWL C-FIND: 0x0122 with an Error Comment, no matches, the handler never called.
    let mwl_pc = context_id(&association, mwl);
    send_raw_find(&mut association, mwl_pc, mwl, 1, &mwl_identifier());
    let (matches, final_response) = receive_raw_find_responses(&mut association);
    assert!(
        matches.is_empty(),
        "an MWL query must not be answered with studies: {matches:?}"
    );
    assert_eq!(response_status(&final_response), 0x0122);
    assert_eq!(
        final_response
            .element(tags::MESSAGE_ID_BEING_RESPONDED_TO)
            .unwrap()
            .to_int::<u16>()
            .unwrap(),
        1
    );
    let comment = final_response
        .element(tags::ERROR_COMMENT)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();
    assert!(
        comment.contains(mwl) && comment.len() <= 64,
        "unexpected Error Comment {comment:?}"
    );
    assert!(
        handlers.calls.lock().unwrap().is_empty(),
        "the handler must not see a worklist query"
    );

    // C-STORE on the same association still works.
    use dcmnorm_dimse::pdu::PDataValueType::{Command, Data};
    let store_pc = context_id(&association, &storage_sop_class);
    let mut data_set = Vec::new();
    object.write_dataset_with_ts(&mut data_set, ts).unwrap();
    let store = dimse_command_bytes(&InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, storage_sop_class.as_str()),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0001])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [2])),
        DataElement::new(tags::PRIORITY, VR::US, dicom_value!(U16, [0x0000])),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0000]),
        ),
        DataElement::new(
            tags::AFFECTED_SOP_INSTANCE_UID,
            VR::UI,
            dicom_value!(Str, sop_instance_uid.as_str()),
        ),
    ]));
    association
        .send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![
                dimse_pdv(store_pc, Command, true, store),
                dimse_pdv(store_pc, Data, true, data_set),
            ],
        })
        .unwrap();
    let store_response = receive_raw_command(&mut association);
    assert_eq!(
        store_response
            .element(tags::COMMAND_FIELD)
            .unwrap()
            .to_int::<u16>()
            .unwrap(),
        0x8001
    );
    assert_eq!(response_status(&store_response), 0x0000);

    // Study Root and Patient Root still reach the handler, with their SOP class.
    let study_pc = context_id(&association, study_root);
    send_raw_find(
        &mut association,
        study_pc,
        study_root,
        3,
        &study_identifier("MRN123"),
    );
    let (matches, final_response) = receive_raw_find_responses(&mut association);
    assert_eq!(matches, vec!["1.2.3.4.5".to_owned()]);
    assert_eq!(response_status(&final_response), 0x0000);

    let patient_pc = context_id(&association, patient_root);
    send_raw_find(
        &mut association,
        patient_pc,
        patient_root,
        4,
        &study_identifier("MRN456"),
    );
    let (matches, final_response) = receive_raw_find_responses(&mut association);
    assert_eq!(matches.len(), 1);
    assert_eq!(response_status(&final_response), 0x0000);
    association.release().unwrap();

    let calls = handlers.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, study_root);
    assert_eq!(
        calls[0].1.get("PatientID").map(String::as_str),
        Some("MRN123")
    );
    assert_eq!(calls[1].0, patient_root);
    assert_eq!(
        calls[1].1.get("PatientID").map(String::as_str),
        Some("MRN456")
    );

    let lines = wait_for(|| {
        let lines = logger.lines.lock().unwrap().clone();
        lines
            .iter()
            .any(|line| line.contains("released"))
            .then_some(lines)
    });
    assert!(
        lines.iter().any(|line| line
            == &format!("received C-FIND-RQ (message id 1); SOP class {mwl} not supported")),
        "{lines:#?}"
    );
    assert!(
        lines
            .iter()
            .any(|line| line == "sending C-FIND-RSP: 0 match(es), final status=0x0122"),
        "{lines:#?}"
    );
    assert!(
        lines.iter().any(|line| line
            == &format!(
            "received C-FIND-RQ (message id 3); query key(s): [PatientID]; SOP class {study_root}"
        )),
        "{lines:#?}"
    );
    assert!(
        !lines.iter().any(|line| line.contains("closed")),
        "the association must not close: {lines:#?}"
    );

    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

#[test]
fn scp_find_sop_classes_option_controls_which_find_reaches_the_handler() {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-find-classes-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();
    let handlers = std::sync::Arc::new(SopClassFindHandlers::new(vec![study_match("1.2.3")], None));
    let study_root = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let patient_root = uids::PATIENT_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers.clone(),
        ScpOptions {
            find_sop_classes: vec![study_root.to_owned()],
            ..Default::default()
        },
    )
    .unwrap();
    let implicit = uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned();
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("TEST-SCU")
        .called_ae_title("ANY-SCP")
        .with_presentation_context(patient_root, vec![implicit.clone()])
        .read_timeout(std::time::Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let pc = context_id(&association, patient_root);
    send_raw_find(
        &mut association,
        pc,
        patient_root,
        1,
        &study_identifier("MRN"),
    );
    let (matches, final_response) = receive_raw_find_responses(&mut association);
    association.release().unwrap();
    assert!(matches.is_empty());
    assert_eq!(response_status(&final_response), 0x0122);
    assert!(handlers.calls.lock().unwrap().is_empty());
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

#[test]
fn scp_c_cancel_during_find_ends_it_with_fe00_and_the_association_stays_usable() {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-cancel-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();
    let (release_handler, gate) = std::sync::mpsc::channel();
    let handlers = std::sync::Arc::new(SopClassFindHandlers::new(
        vec![study_match("1.1"), study_match("1.2"), study_match("1.3")],
        Some(gate),
    ));
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers.clone(),
        ScpOptions {
            ae_title: "TEST-SCP".to_owned(),
            on_log: Some(logger.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let implicit = uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned();
    let study_root = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("TEST-SCU")
        .called_ae_title("TEST-SCP")
        .with_presentation_context(study_root, vec![implicit.clone()])
        .with_presentation_context(uids::VERIFICATION, vec![implicit.clone()])
        .read_timeout(std::time::Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let find_pc = context_id(&association, study_root);

    // The handler is still working when the C-CANCEL-RQ arrives: no match may follow, the final status is 0xFE00.
    send_raw_find(
        &mut association,
        find_pc,
        study_root,
        7,
        &study_identifier(""),
    );
    wait_for(|| (!handlers.calls.lock().unwrap().is_empty()).then_some(()));
    send_raw_cancel(&mut association, find_pc, 7);
    std::thread::sleep(std::time::Duration::from_millis(100));
    release_handler.send(()).unwrap();
    let (matches, final_response) = receive_raw_find_responses(&mut association);
    assert!(
        matches.is_empty(),
        "matches sent after the C-CANCEL-RQ: {matches:?}"
    );
    assert_eq!(response_status(&final_response), 0xFE00);
    assert_eq!(
        final_response
            .element(tags::MESSAGE_ID_BEING_RESPONDED_TO)
            .unwrap()
            .to_int::<u16>()
            .unwrap(),
        7
    );

    // A late C-CANCEL-RQ (after the final response) is ignored: the association keeps working.
    send_raw_cancel(&mut association, find_pc, 7);
    let echo_pc = context_id(&association, uids::VERIFICATION);
    dimse_send_client_echo(&mut association, echo_pc, 8);
    let echo_response = receive_raw_command(&mut association);
    assert_eq!(
        echo_response
            .element(tags::COMMAND_FIELD)
            .unwrap()
            .to_int::<u16>()
            .unwrap(),
        0x8030
    );
    assert_eq!(response_status(&echo_response), 0x0000);

    // And a C-FIND that is not cancelled returns every match.
    send_raw_find(
        &mut association,
        find_pc,
        study_root,
        9,
        &study_identifier(""),
    );
    let (matches, final_response) = receive_raw_find_responses(&mut association);
    assert_eq!(
        matches,
        vec!["1.1".to_owned(), "1.2".to_owned(), "1.3".to_owned()]
    );
    assert_eq!(response_status(&final_response), 0x0000);
    association.release().unwrap();

    let lines = wait_for(|| {
        let lines = logger.lines.lock().unwrap().clone();
        lines
            .iter()
            .any(|line| line.contains("released"))
            .then_some(lines)
    });
    assert!(
        lines
            .iter()
            .any(|line| line == "received C-CANCEL-RQ (message id being responded to 7)"),
        "{lines:#?}"
    );
    assert!(
        lines
            .iter()
            .any(|line| line == "sending C-FIND-RSP: 0 match(es), final status=0xFE00"),
        "{lines:#?}"
    );
    assert!(
        lines
            .iter()
            .any(|line| line.contains("with no C-FIND in progress; ignored")),
        "{lines:#?}"
    );
    assert!(
        !lines.iter().any(|line| line.contains("closed")),
        "the association must not close: {lines:#?}"
    );

    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

fn dimse_send_client_echo(
    association: &mut dcmnorm_dimse::ClientAssociation<std::net::TcpStream>,
    pc_id: u8,
    message_id: u16,
) {
    use dcmnorm_dimse::pdu::PDataValueType::Command;
    let command = dimse_command_bytes(&InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, uids::VERIFICATION),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0030])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [message_id])),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0101]),
        ),
    ]));
    association
        .send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![dimse_pdv(pc_id, Command, true, command)],
        })
        .unwrap();
}

// ---------------------------------------------------------------------------------------------
// C-MOVE retrieve levels (STUDY / SERIES / IMAGE)
// ---------------------------------------------------------------------------------------------

fn encode_identifier(identifier: &InMemDicomObject) -> Vec<u8> {
    let mut bytes = Vec::new();
    identifier
        .write_dataset_with_ts(&mut bytes, dimse_implicit_vr_le())
        .unwrap();
    bytes
}

fn identifier_strings(identifier: &InMemDicomObject, tag: Tag) -> Vec<String> {
    identifier
        .element(tag)
        .unwrap()
        .to_multi_str()
        .unwrap()
        .iter()
        .cloned()
        .collect()
}

#[test]
fn move_identifier_study_level_is_byte_for_byte_unchanged() {
    // What `move_scu` sent before retrieve levels existed: QueryRetrieveLevel=STUDY (CS, padded
    // with a space) + StudyInstanceUID (UI, padded with NUL), implicit VR little endian.
    let mut legacy = InMemDicomObject::new_empty();
    legacy.put_str(tags::QUERY_RETRIEVE_LEVEL, VR::CS, "STUDY");
    legacy.put_str(tags::STUDY_INSTANCE_UID, VR::UI, "1.2.3.4.5");
    let legacy_bytes = encode_identifier(&legacy);
    let expected: &[u8] = &[
        0x08, 0x00, 0x52, 0x00, 0x06, 0x00, 0x00, 0x00, b'S', b'T', b'U', b'D', b'Y', b' ', 0x20,
        0x00, 0x0D, 0x00, 0x0A, 0x00, 0x00, 0x00, b'1', b'.', b'2', b'.', b'3', b'.', b'4', b'.',
        b'5', 0x00,
    ];
    assert_eq!(legacy_bytes, expected);

    for level in [None, Some(QueryRetrieveLevel::Study)] {
        let identifier =
            build_move_identifier("1.2.3.4.5", level.unwrap_or_default(), None, &[]).unwrap();
        assert_eq!(encode_identifier(&identifier), expected);
    }
    // Series/SOP options are ignored at STUDY level, and the study UID isn't validated there (as before).
    let identifier = build_move_identifier(
        "1.2.3.4.5",
        QueryRetrieveLevel::Study,
        Some("1.2.3.4.5.6"),
        &["1.2.3.4.5.6.7".to_owned()],
    )
    .unwrap();
    assert_eq!(encode_identifier(&identifier), expected);
    assert!(build_move_identifier("not-a-uid", QueryRetrieveLevel::Study, None, &[]).is_ok());
}

#[test]
fn move_identifier_series_level_carries_series_instance_uid() {
    let identifier =
        build_move_identifier("1.2.3", QueryRetrieveLevel::Series, Some("1.2.3.4"), &[]).unwrap();
    let decoded = InMemDicomObject::read_dataset_with_ts(
        encode_identifier(&identifier).as_slice(),
        dimse_implicit_vr_le(),
    )
    .unwrap();
    assert_eq!(
        decoded
            .element(tags::QUERY_RETRIEVE_LEVEL)
            .unwrap()
            .to_str()
            .unwrap(),
        "SERIES"
    );
    assert_eq!(
        decoded
            .element(tags::STUDY_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        "1.2.3"
    );
    assert_eq!(
        decoded
            .element(tags::SERIES_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        "1.2.3.4"
    );
    assert!(decoded.element(tags::SOP_INSTANCE_UID).is_err());
    assert_eq!(decoded.iter().count(), 3);
}

#[test]
fn move_identifier_image_level_sends_sop_instance_uids_as_one_uid_list() {
    let sop_instance_uids = vec![
        "1.2.3.4.1".to_owned(),
        "1.2.3.4.22".to_owned(),
        "1.2.3.4.333".to_owned(),
    ];
    let identifier = build_move_identifier(
        "1.2.3",
        QueryRetrieveLevel::Image,
        Some("1.2.3.4"),
        &sop_instance_uids,
    )
    .unwrap();
    let bytes = encode_identifier(&identifier);

    // One (0008,0018) element, values joined by `\`, NUL-padded to even length: 9+1+10+1+11 = 32
    // bytes, already even.
    let mut sop_element = vec![0x08, 0x00, 0x18, 0x00, 32, 0x00, 0x00, 0x00];
    sop_element.extend_from_slice(b"1.2.3.4.1\\1.2.3.4.22\\1.2.3.4.333");
    assert!(bytes
        .windows(sop_element.len())
        .any(|window| window == sop_element.as_slice()));

    let decoded =
        InMemDicomObject::read_dataset_with_ts(bytes.as_slice(), dimse_implicit_vr_le()).unwrap();
    assert_eq!(
        decoded
            .element(tags::QUERY_RETRIEVE_LEVEL)
            .unwrap()
            .to_str()
            .unwrap(),
        "IMAGE"
    );
    assert_eq!(
        decoded
            .element(tags::STUDY_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        "1.2.3"
    );
    assert_eq!(
        decoded
            .element(tags::SERIES_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        "1.2.3.4"
    );
    assert_eq!(
        decoded.element(tags::SOP_INSTANCE_UID).unwrap().vr(),
        VR::UI
    );
    assert_eq!(
        decoded
            .element(tags::SOP_INSTANCE_UID)
            .unwrap()
            .value()
            .multiplicity(),
        3
    );
    assert_eq!(
        identifier_strings(&decoded, tags::SOP_INSTANCE_UID),
        sop_instance_uids
    );

    // An odd total length gets one trailing NUL, not a space.
    let identifier = build_move_identifier(
        "1.2.3",
        QueryRetrieveLevel::Image,
        Some("1.2.3.4"),
        &["1.2.3.4.5".to_owned()],
    )
    .unwrap();
    let bytes = encode_identifier(&identifier);
    let mut sop_element = vec![0x08, 0x00, 0x18, 0x00, 10, 0x00, 0x00, 0x00];
    sop_element.extend_from_slice(b"1.2.3.4.5\0");
    assert!(bytes
        .windows(sop_element.len())
        .any(|window| window == sop_element.as_slice()));
}

#[test]
fn move_identifier_rejects_incomplete_or_malformed_lower_level_keys() {
    let invalid = |result: Result<InMemDicomObject, DimseError>| match result {
        Err(DimseError::InvalidMoveIdentifier(message)) => message,
        Err(other) => panic!("expected InvalidMoveIdentifier, got {other}"),
        Ok(_) => panic!("expected InvalidMoveIdentifier, got an identifier"),
    };

    assert!(invalid(build_move_identifier(
        "1.2.3",
        QueryRetrieveLevel::Series,
        None,
        &[]
    ))
    .contains("SeriesInstanceUID"));
    assert!(invalid(build_move_identifier(
        "1.2.3",
        QueryRetrieveLevel::Series,
        Some(""),
        &[]
    ))
    .contains("SeriesInstanceUID"));
    assert!(invalid(build_move_identifier(
        "1.2.3",
        QueryRetrieveLevel::Image,
        None,
        &["1.2".to_owned()]
    ))
    .contains("SeriesInstanceUID"));
    assert!(invalid(build_move_identifier(
        "1.2.3",
        QueryRetrieveLevel::Image,
        Some("1.2.3.4"),
        &[]
    ))
    .contains("SOPInstanceUID"));
    // A backslash would silently split one UID into two values.
    assert!(invalid(build_move_identifier(
        "1.2.3",
        QueryRetrieveLevel::Image,
        Some("1.2.3.4"),
        &["1.2.3.4.5\\1.2.3.4.6".to_owned()],
    ))
    .contains("SOPInstanceUID"));
    assert!(invalid(build_move_identifier(
        "1.2.3",
        QueryRetrieveLevel::Image,
        Some("1.2.3.4"),
        &["".to_owned()]
    ))
    .contains("SOPInstanceUID"));
    assert!(invalid(build_move_identifier(
        "1.2.3",
        QueryRetrieveLevel::Series,
        Some("1.2.3.4 "),
        &[]
    ))
    .contains("SeriesInstanceUID"));
    assert!(invalid(build_move_identifier(
        "1.2.3",
        QueryRetrieveLevel::Series,
        Some(&"1".repeat(65)),
        &[]
    ))
    .contains("SeriesInstanceUID"));
    assert!(invalid(build_move_identifier(
        "x.1",
        QueryRetrieveLevel::Series,
        Some("1.2.3.4"),
        &[]
    ))
    .contains("StudyInstanceUID"));
    // Lax by design: a leading-zero component (seen in the wild) is still retrievable.
    assert!(
        build_move_identifier("1.2.3", QueryRetrieveLevel::Series, Some("1.02.3"), &[]).is_ok()
    );

    assert_eq!(
        "series".parse::<QueryRetrieveLevel>().unwrap(),
        QueryRetrieveLevel::Series
    );
    assert_eq!(
        " IMAGE ".parse::<QueryRetrieveLevel>().unwrap(),
        QueryRetrieveLevel::Image
    );
    assert_eq!(
        "STUDY".parse::<QueryRetrieveLevel>().unwrap(),
        QueryRetrieveLevel::Study
    );
    assert!(matches!(
        "PATIENT".parse::<QueryRetrieveLevel>(),
        Err(DimseError::InvalidMoveIdentifier(_))
    ));
}

/// Runs a `move_scu` against a mock SCP that answers with one successful terminal response and
/// hands back the Identifier it received (decoded in the negotiated transfer syntax).
fn move_scu_capturing_identifier(
    level: QueryRetrieveLevel,
    series_instance_uid: Option<&str>,
    sop_instance_uids: &[&str],
) -> InMemDicomObject {
    let abstract_syntax = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_MOVE;
    let (sender, receiver) = std::sync::mpsc::channel();
    let (scp_handle, addr) = spawn_mock_scp(abstract_syntax, move |association| {
        let pc = association.presentation_contexts()[0].clone();
        let ts = {
            use dcmnorm_encoding::TransferSyntaxIndex;
            dcmnorm_transcode::TransferSyntaxRegistry
                .get(&pc.transfer_syntax)
                .unwrap()
        };
        let (pc_id, request, identifier_bytes) = dimse_recv_command_with_data(association);
        let message_id = dimse_message_id(&request);
        sender
            .send(InMemDicomObject::read_dataset_with_ts(identifier_bytes.as_slice(), ts).unwrap())
            .unwrap();

        let final_response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, abstract_syntax),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8021])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
            DataElement::new(
                tags::NUMBER_OF_REMAINING_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
            DataElement::new(
                tags::NUMBER_OF_COMPLETED_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [2]),
            ),
            DataElement::new(
                tags::NUMBER_OF_FAILED_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
            DataElement::new(
                tags::NUMBER_OF_WARNING_SUBOPERATIONS,
                VR::US,
                dicom_value!(U16, [0]),
            ),
        ]);
        dimse_send_command(association, pc_id, &final_response);
    });

    let result = move_scu(
        &addr.to_string(),
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: Some("MOCK-SCP".to_owned()),
            max_pdu_length: 16384,
            timeout: Some(std::time::Duration::from_secs(10)),
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: None,
            query_retrieve_level: Some(level),
            series_instance_uid: series_instance_uid.map(str::to_owned),
            sop_instance_uids: sop_instance_uids
                .iter()
                .map(|uid| (*uid).to_owned())
                .collect(),
        },
    )
    .unwrap();
    assert_eq!(result.status, 0);
    assert_eq!(result.completed, 2);
    scp_handle.join().unwrap();
    receiver.recv().unwrap()
}

#[test]
fn move_scu_series_level_sends_series_identifier_to_scp() {
    let identifier =
        move_scu_capturing_identifier(QueryRetrieveLevel::Series, Some("1.2.3.4.5.6"), &[]);
    assert_eq!(
        identifier
            .element(tags::QUERY_RETRIEVE_LEVEL)
            .unwrap()
            .to_str()
            .unwrap(),
        "SERIES"
    );
    assert_eq!(
        identifier
            .element(tags::STUDY_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        "1.2.3.4.5"
    );
    assert_eq!(
        identifier
            .element(tags::SERIES_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        "1.2.3.4.5.6"
    );
    assert!(identifier.element(tags::SOP_INSTANCE_UID).is_err());
}

#[test]
fn move_scu_image_level_sends_sop_instance_uid_list_to_scp() {
    let identifier = move_scu_capturing_identifier(
        QueryRetrieveLevel::Image,
        Some("1.2.3.4.5.6"),
        &["1.2.3.4.5.6.1", "1.2.3.4.5.6.2"],
    );
    assert_eq!(
        identifier
            .element(tags::QUERY_RETRIEVE_LEVEL)
            .unwrap()
            .to_str()
            .unwrap(),
        "IMAGE"
    );
    assert_eq!(
        identifier
            .element(tags::STUDY_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        "1.2.3.4.5"
    );
    assert_eq!(
        identifier
            .element(tags::SERIES_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        "1.2.3.4.5.6"
    );
    assert_eq!(
        identifier_strings(&identifier, tags::SOP_INSTANCE_UID),
        vec!["1.2.3.4.5.6.1".to_owned(), "1.2.3.4.5.6.2".to_owned()]
    );
}

#[test]
fn move_scu_rejects_invalid_level_options_before_connecting() {
    // Nothing listens on this address; the identifier check must fail first.
    let error = move_scu(
        "127.0.0.1:1",
        "MOVE-DEST",
        "1.2.3.4.5",
        MoveScuOptions {
            calling_ae_title: "TEST-SCU".to_owned(),
            called_ae_title: None,
            max_pdu_length: 16384,
            timeout: Some(std::time::Duration::from_secs(1)),
            stale_data_path: None,
            stale_data_timeout: None,
            on_log: None,
            cancel: None,
            query_retrieve_level: Some(QueryRetrieveLevel::Image),
            series_instance_uid: Some("1.2.3.4.5.6".to_owned()),
            sop_instance_uids: Vec::new(),
        },
    )
    .unwrap_err();
    assert!(
        matches!(error, DimseError::InvalidMoveIdentifier(_)),
        "got {error}"
    );
}

/// The big-endian bytes of `values`, as they must appear in an Explicit VR Big Endian file.
fn be_u16_bytes(values: &[u16]) -> Vec<u8> {
    values
        .iter()
        .flat_map(|value| value.to_be_bytes())
        .collect()
}

const BE_NESTED_SEQUENCE: Tag = Tag(0x0029, 0x1010);
const BE_NESTED_OW: Tag = Tag(0x0029, 0x1011);
const BE_SMALL_OW: Tag = Tag(0x0029, 0x1020);
const BE_OF: Tag = Tag(0x0029, 0x1021);
const BE_OD: Tag = Tag(0x0029, 0x1022);
const BE_OL: Tag = Tag(0x0029, 0x1023);
const BE_OB: Tag = Tag(0x0029, 0x1024);
const BE_OVERLAY_DATA: Tag = Tag(0x6000, 0x3000);

fn be_ramp(seed: u16, count: u16) -> Vec<u16> {
    (0..count)
        .map(|i| seed.wrapping_add(i.wrapping_mul(257)))
        .collect()
}

/// A small Explicit VR Big Endian file holding every byte-ordered bulk VR, the same tag nested in
/// two sequence items with different values, and an OW small enough to stay inline. No value is a
/// palindrome under byte swapping, so a swap anywhere shows up.
fn write_big_endian_bulk_file() -> (PathBuf, Vec<u8>) {
    use dcmnorm_core::value::Value as DicomValue;
    use dcmnorm_core::Length;

    let nested = |seed| {
        InMemDicomObject::from_element_iter([DataElement::new(
            BE_NESTED_OW,
            VR::OW,
            PrimitiveValue::U16(be_ramp(seed, 40).into()),
        )])
    };
    let dataset = InMemDicomObject::from_element_iter([
        DataElement::new(
            tags::SOP_CLASS_UID,
            VR::UI,
            PrimitiveValue::from("1.2.840.10008.5.1.4.1.1.7"),
        ),
        DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from("1.2.3.4.5.6.9"),
        ),
        DataElement::new(
            Tag(0x0029, 0x0010),
            VR::LO,
            PrimitiveValue::from("TESTCREATOR "),
        ),
        DataElement::new(
            BE_NESTED_SEQUENCE,
            VR::SQ,
            DicomValue::new_sequence(vec![nested(0x0102), nested(0x0304)], Length::UNDEFINED),
        ),
        DataElement::new(
            BE_SMALL_OW,
            VR::OW,
            PrimitiveValue::U16(be_ramp(0x0506, 4).into()),
        ),
        DataElement::new(
            BE_OF,
            VR::OF,
            PrimitiveValue::F32(
                vec![1.5f32, -2.25, 3.125, 4.0, 5.5, 6.75, 7.0, 8.5, 9.25, 10.0].into(),
            ),
        ),
        DataElement::new(
            BE_OD,
            VR::OD,
            PrimitiveValue::F64(vec![1.5f64, -2.25, 3.125, 4.0, 5.5].into()),
        ),
        DataElement::new(
            BE_OL,
            VR::OL,
            PrimitiveValue::U32(
                (0..12u32)
                    .map(|i| 0x0102_0304 + i)
                    .collect::<Vec<_>>()
                    .into(),
            ),
        ),
        DataElement::new(
            BE_OB,
            VR::OB,
            PrimitiveValue::U8((0..64u8).collect::<Vec<_>>().into()),
        ),
        DataElement::new(
            BE_OVERLAY_DATA,
            VR::OW,
            PrimitiveValue::U16(be_ramp(0x0708, 50).into()),
        ),
        DataElement::new(
            tags::PIXEL_DATA,
            VR::OW,
            PrimitiveValue::U16(be_ramp(0x090A, 200).into()),
        ),
    ]);
    let path = temp_file_path("dcmnorm-big-endian-bulk");
    write_dataset_as_dicom_file(dataset, &path, EXPLICIT_VR_BIG_ENDIAN_UID).unwrap();
    let bytes = fs::read(&path).unwrap();
    (path, bytes)
}

#[test]
fn big_endian_bulk_values_become_uris_at_their_file_bytes() {
    let (path, bytes) = write_big_endian_bulk_file();

    let mut expected_values = vec![
        be_u16_bytes(&be_ramp(0x0102, 40)),
        be_u16_bytes(&be_ramp(0x0304, 40)),
        [1.5f32, -2.25, 3.125, 4.0, 5.5, 6.75, 7.0, 8.5, 9.25, 10.0]
            .iter()
            .flat_map(|v| v.to_be_bytes())
            .collect(),
        [1.5f64, -2.25, 3.125, 4.0, 5.5]
            .iter()
            .flat_map(|v| v.to_be_bytes())
            .collect(),
        (0..12u32)
            .flat_map(|i| (0x0102_0304 + i).to_be_bytes())
            .collect(),
        (0..64u8).collect(),
        be_u16_bytes(&be_ramp(0x0708, 50)),
        be_u16_bytes(&be_ramp(0x090A, 200)),
    ];
    expected_values.sort();

    for (format, pixel_key, overlay_key, small_key) in [
        (
            DicomJsonFormat::Flat,
            "PixelData",
            "OverlayData",
            "00291020",
        ),
        (
            DicomJsonFormat::Standard,
            "7FE00010",
            "60003000",
            "00291020",
        ),
    ] {
        let json = json_via_deferred_read(&path, format);
        assert_eq!(
            json_via_full_read_and_scan(&path, format),
            json,
            "{format:?}: the scan must agree with the parser"
        );

        let value: JsonValue = serde_json::from_str(&json).unwrap();
        assert!(
            value[pixel_key]["BulkDataURI"].is_string(),
            "{format:?}: PixelData must be a URI"
        );
        assert!(
            value[overlay_key]["BulkDataURI"].is_string(),
            "{format:?}: OverlayData must be a URI"
        );
        assert!(
            value[small_key]["InlineBinary"].is_string(),
            "{format:?}: small OW stays inline"
        );

        let mut uris = Vec::new();
        bulk_data_uris(&value, &mut uris);
        let mut referenced: Vec<Vec<u8>> = uris
            .iter()
            .map(|&(offset, length)| bytes[offset..offset + length].to_vec())
            .collect();
        referenced.sort();
        assert_eq!(
            expected_values, referenced,
            "{format:?}: URIs must reference each value's big-endian file bytes"
        );
    }
    fs::remove_file(&path).ok();
}

/// Compares decoded values, which is what a double swap would change.
fn assert_big_endian_round_trip_values(
    original: &dcmnorm_object::DefaultDicomObject,
    roundtrip: &dcmnorm_object::DefaultDicomObject,
) {
    assert_eq!(
        roundtrip.meta().transfer_syntax(),
        EXPLICIT_VR_BIG_ENDIAN_UID
    );
    for tag in [
        tags::PIXEL_DATA,
        BE_OVERLAY_DATA,
        BE_SMALL_OW,
        BE_OF,
        BE_OD,
        BE_OL,
        BE_OB,
    ] {
        assert_eq!(
            original.element(tag).unwrap().to_bytes().unwrap(),
            roundtrip.element(tag).unwrap().to_bytes().unwrap(),
            "{tag} changed",
        );
    }
    assert_eq!(
        roundtrip
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_multi_int::<u16>()
            .unwrap(),
        be_ramp(0x090A, 200)
    );
    let nested = |object: &dcmnorm_object::DefaultDicomObject| -> Vec<Vec<u16>> {
        object
            .element(BE_NESTED_SEQUENCE)
            .unwrap()
            .items()
            .unwrap()
            .iter()
            .map(|item| {
                item.element(BE_NESTED_OW)
                    .unwrap()
                    .to_multi_int::<u16>()
                    .unwrap()
            })
            .collect()
    };
    assert_eq!(
        nested(roundtrip),
        vec![be_ramp(0x0102, 40), be_ramp(0x0304, 40)]
    );
    assert_eq!(nested(original), nested(roundtrip));
}

#[test]
fn big_endian_json_round_trips_without_swapping_values() {
    let (path, bytes) = write_big_endian_bulk_file();
    let original = read_dicom_file(&path).unwrap();

    for format in [DicomJsonFormat::Flat, DicomJsonFormat::Standard] {
        // BulkDataURIs resolved against the source, next to InlineBinary for the small value...
        let with_uris = json_via_deferred_read(&path, format);
        let options = DicomJsonReadOptions {
            format,
            bulk_data_source: Some(&bytes),
        };
        let mut roundtrip = read_dicom_json_with_options(&with_uris, options).unwrap();
        assert_big_endian_round_trip_values(&original, &roundtrip);

        // ...and through the bytes of a written file, which must hold the same big-endian values
        let written = write_dicom_bytes(&mut roundtrip).unwrap();
        assert_big_endian_round_trip_values(&original, &read_dicom_bytes(&written).unwrap());
        let pixels = be_u16_bytes(&be_ramp(0x090A, 200));
        assert!(
            written.windows(pixels.len()).any(|window| window == pixels),
            "{format:?}: written PixelData isn't big-endian"
        );

        // everything inline
        let inline = dicom_file_to_json(
            &path,
            DicomJsonWriteOptions {
                format,
                bulk_data_mode: DicomJsonBulkDataMode::InlineBinary,
                ..Default::default()
            },
        )
        .unwrap();
        let roundtrip = read_dicom_json_with_options(
            &inline,
            DicomJsonReadOptions {
                format,
                bulk_data_source: None,
            },
        )
        .unwrap();
        assert_big_endian_round_trip_values(&original, &roundtrip);
    }
    fs::remove_file(&path).ok();
}

/// A file transcoded to big-endian keeps the pixel values through JSON with URIs.
#[test]
fn transcoded_big_endian_fixture_round_trips_through_bulk_data_uris() {
    let original = read_dicom_file(fixture_path("dx.dcm")).unwrap();
    let mut big_endian = transcode_dcmnorm_object(&original, EXPLICIT_VR_BIG_ENDIAN_UID).unwrap();
    let path = temp_file_path("dcmnorm-big-endian-dx");
    write_dicom_file(&mut big_endian, &path).unwrap();
    let bytes = fs::read(&path).unwrap();

    let json = json_via_deferred_read(&path, DicomJsonFormat::Standard);
    let value: JsonValue = serde_json::from_str(&json).unwrap();
    assert!(value["7FE00010"]["BulkDataURI"].is_string());
    let roundtrip = read_dicom_json_full_with_source(&json, &bytes).unwrap();
    assert_eq!(
        original
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_multi_int::<u16>()
            .unwrap(),
        roundtrip
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_multi_int::<u16>()
            .unwrap(),
    );
    fs::remove_file(&path).ok();
}

/// Whether any attribute, at any depth of standard JSON, has `member`.
fn standard_json_has_member(value: &JsonValue, member: &str) -> bool {
    match value {
        JsonValue::Object(map) => {
            map.contains_key(member)
                || map
                    .values()
                    .any(|child| standard_json_has_member(child, member))
        }
        JsonValue::Array(items) => items
            .iter()
            .any(|child| standard_json_has_member(child, member)),
        _ => false,
    }
}

#[test]
fn omit_keyword_vm_leaves_only_ps3_18_members_at_every_level() {
    let (path, bytes) = write_big_endian_bulk_file();
    let standard = DicomJsonWriteOptions {
        format: DicomJsonFormat::Standard,
        bulk_data_mode: DicomJsonBulkDataMode::Uri,
        ..Default::default()
    };

    let default_json = dicom_file_to_json(&path, standard).unwrap();
    let default_value: JsonValue = serde_json::from_str(&default_json).unwrap();
    assert_eq!(
        default_value["7FE00010"]["Keyword"], "PixelData",
        "the default output keeps Keyword"
    );
    assert_eq!(
        default_value["7FE00010"]["VM"], 1,
        "the default output keeps VM"
    );

    let bare_json = dicom_file_to_json(
        &path,
        DicomJsonWriteOptions {
            omit_keyword_vm: true,
            ..standard
        },
    )
    .unwrap();
    let bare: JsonValue = serde_json::from_str(&bare_json).unwrap();
    assert!(!standard_json_has_member(&bare, "Keyword"), "{bare_json}");
    assert!(!standard_json_has_member(&bare, "VM"), "{bare_json}");
    assert_eq!(
        bare["00080018"].as_object().unwrap().len(),
        2,
        "vr and Value only"
    );
    assert_eq!(
        bare["00291010"]["Value"].as_array().unwrap().len(),
        2,
        "sequence items are still there"
    );
    assert!(bare["00291010"]["Value"][1]["00291011"]["BulkDataURI"].is_string());

    // nothing else differs, and it still reads back as the same data set
    let mut stripped = default_value.clone();
    for attribute in stripped.as_object_mut().unwrap().values_mut() {
        let attribute = attribute.as_object_mut().unwrap();
        attribute.remove("Keyword");
        attribute.remove("VM");
    }
    assert_eq!(stripped, bare);
    let original = read_dicom_file(&path).unwrap();
    assert_big_endian_round_trip_values(
        &original,
        &read_dicom_json_full_with_source(&bare_json, &bytes).unwrap(),
    );

    // the option only concerns standard JSON
    let flat = DicomJsonWriteOptions {
        format: DicomJsonFormat::Flat,
        ..standard
    };
    assert_eq!(
        dicom_file_to_json(&path, flat).unwrap(),
        dicom_file_to_json(
            &path,
            DicomJsonWriteOptions {
                omit_keyword_vm: true,
                ..flat
            }
        )
        .unwrap(),
    );
    fs::remove_file(&path).ok();
}

// ---------------------------------------------------------------------------------------------
// Regression tests for the GitHub issues of pohcee/dcmnorm, over the synthetic fixtures in
// test/files/issues (regenerate them with test/files/issues/make_fixtures.py).
// ---------------------------------------------------------------------------------------------

fn issue_fixture(name: &str) -> Vec<u8> {
    fixture_bytes(fixture_path(&format!("issues/{name}")))
}

/// Standard DICOM JSON with hex keys and no Keyword/VM, as in the issues' reproductions.
fn issue_standard_json(bytes: &[u8]) -> JsonValue {
    let object = read_dicom_bytes(bytes).unwrap();
    let text = write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            format: DicomJsonFormat::Standard,
            bulk_data_mode: DicomJsonBulkDataMode::Uri,
            key_style: DicomJsonKeyStyle::Hex,
            bulk_data_source: Some(bytes),
            bulk_data_uri_base: Some("urn:test"),
            omit_keyword_vm: true,
            ..Default::default()
        },
    )
    .unwrap();
    serde_json::from_str(&text).unwrap()
}

/// Reads standard JSON back (the reader must accept what the writer produces).
fn issue_standard_json_round_trip(json: &JsonValue) -> dcmnorm_object::DefaultDicomObject {
    read_dicom_json_with_options(
        &json.to_string(),
        DicomJsonReadOptions {
            format: DicomJsonFormat::Standard,
            ..Default::default()
        },
    )
    .unwrap()
}

/// pohcee/dcmnorm#23: AT values are eight uppercase hex digits in standard JSON.
#[test]
fn issue_23_standard_json_writes_at_values_as_hex() {
    let json = issue_standard_json(&issue_fixture("at_values.dcm"));
    assert_eq!(
        json["00280009"],
        serde_json::json!({"vr": "AT", "Value": ["00181063", "00181065"]})
    );

    let object = issue_standard_json_round_trip(&json);
    assert_eq!(
        object
            .element(tags::FRAME_INCREMENT_POINTER)
            .unwrap()
            .value()
            .primitive()
            .unwrap(),
        &PrimitiveValue::Tags([Tag(0x0018, 0x1063), Tag(0x0018, 0x1065)].as_ref().into())
    );
}

/// pohcee/dcmnorm#24: ISO 2022 code extension (`\ISO 2022 IR 87`, `\ISO 2022 IR 149`) decodes to
/// Unicode, and writing the object back re-encodes the same bytes.
#[test]
fn issue_24_iso_2022_person_names_decode_to_unicode() {
    for (name, text) in [
        ("charset_iso2022_ir87.dcm", "試験^文字"),
        ("charset_iso2022_ir149.dcm", "테스트^문자"),
    ] {
        let bytes = issue_fixture(name);
        let json = issue_standard_json(&bytes);
        assert_eq!(
            json["00100010"],
            serde_json::json!({"vr": "PN", "Value": [{"Alphabetic": text}]}),
            "{name}"
        );

        let mut object = read_dicom_bytes(&bytes).unwrap();
        assert_eq!(
            object
                .element(tags::PATIENT_NAME)
                .unwrap()
                .to_str()
                .unwrap(),
            text
        );
        let written = write_dicom_bytes(&mut object).unwrap();
        let reread = read_dicom_bytes(&written).unwrap();
        assert_eq!(
            reread
                .element(tags::PATIENT_NAME)
                .unwrap()
                .to_str()
                .unwrap(),
            text,
            "{name}"
        );
        // the encoded bytes are the ones pydicom wrote
        let needle: &[u8] = if name.contains("87") {
            b"\x1b$B;n83\x1b(B^\x1b$BJ8;z\x1b(B"
        } else {
            b"\x1b$)C\xc5\xd7\xbd\xba\xc6\xae^\x1b$)C\xb9\xae\xc0\xda"
        };
        assert!(
            bytes.windows(needle.len()).any(|w| w == needle),
            "{name}: fixture bytes"
        );
        assert!(
            written.windows(needle.len()).any(|w| w == needle),
            "{name}: written bytes"
        );
    }
}

/// pohcee/dcmnorm#25: (50F1,0010) in Implicit VR is a private creator (LO), not (50xx,0010) US.
#[test]
fn issue_25_odd_group_private_creator_is_lo_in_implicit_vr() {
    let json = issue_standard_json(&issue_fixture("private_creator_50f1_implicit.dcm"));
    assert_eq!(
        json["50F10010"],
        serde_json::json!({"vr": "LO", "Value": ["SYNTHETIC"]})
    );
}

/// pohcee/dcmnorm#26: an undefined-length UN in Explicit VR holds an Implicit VR sequence.
#[test]
fn issue_26_undefined_length_un_reads_as_implicit_vr_sequence() {
    let bytes = issue_fixture("un_undefined_length_sequence.dcm");
    let object = read_dicom_bytes(&bytes).unwrap();
    let sequence = object.element(Tag(0x0011, 0x1010)).unwrap();
    let items = sequence.items().expect("a sequence");
    assert_eq!(items.len(), 1);
    assert_eq!(
        items[0]
            .element(tags::SERIES_DESCRIPTION)
            .unwrap()
            .to_str()
            .unwrap(),
        "TEST"
    );
    // the elements after it are read again as Explicit VR
    assert_eq!(
        object
            .element(tags::STUDY_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        "2.25.91002"
    );
    assert_eq!(
        object
            .element(tags::SERIES_INSTANCE_UID)
            .unwrap()
            .to_str()
            .unwrap(),
        "2.25.91003"
    );
    issue_standard_json(&bytes);
}

/// pohcee/dcmnorm#27: an explicit `US` VOI LUT Descriptor stays `US [4, 40000, 16]` with signed
/// pixels whose rescale output is unsigned.
#[test]
fn issue_27_explicit_unsigned_voi_lut_descriptor_is_kept() {
    let json = issue_standard_json(&issue_fixture("voi_lut_unsigned_after_rescale.dcm"));
    assert_eq!(
        json["00283010"]["Value"][0]["00283002"],
        serde_json::json!({"vr": "US", "Value": [4, 40000, 16]})
    );
}

/// pohcee/dcmnorm#28: a zero-length SQ has no "Value"; an empty multi-value component is null.
#[test]
fn issue_28_standard_json_empty_sequence_and_null_components() {
    let json = issue_standard_json(&issue_fixture("empty_values.dcm"));
    assert_eq!(json["00081111"], serde_json::json!({"vr": "SQ"}));
    assert_eq!(
        json["00111010"],
        serde_json::json!({"vr": "LO", "Value": ["one", null, "three"]})
    );

    let object = issue_standard_json_round_trip(&json);
    assert_eq!(
        object
            .element(Tag(0x0011, 0x1010))
            .unwrap()
            .to_multi_str()
            .unwrap()
            .as_ref(),
        ["one", "", "three"]
    );
    assert_eq!(
        object
            .element(Tag(0x0008, 0x1111))
            .unwrap()
            .items()
            .unwrap()
            .len(),
        0
    );

    // a PN empty component is null too, and a sequence with one empty item is [{}]
    let mut object = object;
    object.put(DataElement::new(
        tags::PATIENT_NAME,
        VR::PN,
        PrimitiveValue::Strs(["A^B".to_owned(), String::new()].as_ref().into()),
    ));
    object.put(DataElement::new(
        tags::REFERENCED_SERIES_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![InMemDicomObject::new_empty()]),
    ));
    let text = write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            format: DicomJsonFormat::Standard,
            key_style: DicomJsonKeyStyle::Hex,
            omit_keyword_vm: true,
            ..Default::default()
        },
    )
    .unwrap();
    let json: JsonValue = serde_json::from_str(&text).unwrap();
    assert_eq!(
        json["00100010"]["Value"],
        serde_json::json!([{"Alphabetic": "A^B"}, null])
    );
    assert_eq!(
        json["00081115"],
        serde_json::json!({"vr": "SQ", "Value": [{}]})
    );
}

/// pohcee/dcmnorm#29: decoding a 10-bit JPEG 2000 codestream declared as BitsStored 8 gives a
/// native object whose BitsStored/HighBit describe the decoded samples.
#[test]
fn issue_29_jpeg2000_decode_corrects_bits_stored_to_codestream_precision() {
    let output = transcode_dicom_bytes(
        issue_fixture("j2k_codestream_precision_above_bits_stored.dcm"),
        uids::EXPLICIT_VR_LITTLE_ENDIAN,
    )
    .unwrap();
    let object = read_dicom_bytes(&output).unwrap();
    assert_eq!(
        object
            .element(tags::BITS_STORED)
            .unwrap()
            .to_int::<u16>()
            .unwrap(),
        10
    );
    assert_eq!(
        object
            .element(tags::HIGH_BIT)
            .unwrap()
            .to_int::<u16>()
            .unwrap(),
        9
    );
    assert_eq!(
        object
            .element(tags::BITS_ALLOCATED)
            .unwrap()
            .to_int::<u16>()
            .unwrap(),
        16
    );
    let words: Vec<u16> = object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap()
        .chunks_exact(2)
        .map(|w| u16::from_le_bytes([w[0], w[1]]))
        .collect();
    assert_eq!(words, [0, 1, 256, 644]);
}

/// pohcee/dcmnorm#58 (fixture: test/files/issues/make_fixtures.py, "58"): 8-bit YBR_RCT JPEG 2000
/// Lossless stored as a JP2 file whose ICC profile holds an `FF51` (and `FF52`) byte pair. It
/// renders and decodes to its RGB samples; before, rendering failed with exactly "failed to
/// decode encapsulated pixel data from 1.2.840.10008.1.2.4.90 (JPEG 2000): the JPEG 2000
/// codestream has 24-bit samples, more than BitsAllocated 8", and the decoy COD's MCT 0 would
/// have left the decoded YBR_RCT samples unconverted.
#[cfg(feature = "render")]
#[test]
fn jp2_wrapped_ybr_rct_fixture_with_marker_like_icc_bytes_renders_and_decodes() {
    let expected: [u8; 12] = [255, 0, 0, 0, 255, 0, 0, 0, 255, 17, 128, 250];
    let bytes = issue_fixture("jp2_ybr_rct_icc_marker_bytes.dcm");
    let object = read_dicom_bytes(&bytes).unwrap();
    let rendered = render_dicom_frame(
        &object,
        RenderOutputFormat::Png,
        &RenderPipelineOptions::default(),
    )
    .unwrap();
    assert_eq!(
        image::load_from_memory(&rendered.bytes)
            .unwrap()
            .to_rgb8()
            .as_raw()
            .as_slice(),
        expected
    );

    let native =
        read_dicom_bytes(transcode_dicom_bytes(bytes, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap())
            .unwrap();
    assert_eq!(
        native
            .element(tags::PHOTOMETRIC_INTERPRETATION)
            .unwrap()
            .to_str()
            .unwrap()
            .trim(),
        "RGB"
    );
    assert_eq!(
        native
            .element(tags::BITS_STORED)
            .unwrap()
            .to_int::<u16>()
            .unwrap(),
        8
    );
    assert_eq!(
        native
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .as_ref(),
        expected
    );
}

/// A JP2 box: LBox, TBox, payload.
fn issue_jp2_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let mut out = ((8 + payload.len()) as u32).to_be_bytes().to_vec();
    out.extend_from_slice(kind);
    out.extend_from_slice(payload);
    out
}

/// `codestream` wrapped in a JP2 file (as some encoders store it in a DICOM fragment) whose colr
/// box carries an ICC-profile-like payload with an `FF51` byte pair and, 40 bytes on, `0x97`: a
/// search for the first `FF51` reads that as a SIZ with 24-bit samples (and a nonsense Csiz).
/// Real ICC profiles' 16-bit tone curves contain such pairs (e.g. colord's Bluish.icc).
fn issue_jp2_with_marker_like_icc(codestream: &[u8], components: u16) -> Vec<u8> {
    let mut icc = vec![0x11u8; 128];
    icc.extend_from_slice(&[0xFF, 0x51]);
    icc.extend(std::iter::repeat_n(0x22, 38));
    icc.push(0x97);
    // and a COD-like pair whose "MCT" byte is 0
    icc.extend_from_slice(&[0xFF, 0x52, 0x00, 0x0C, 0x00, 0x00, 0x00, 0x01, 0x00]);
    icc.extend(std::iter::repeat_n(0x33, 64));
    let mut file = dcmnorm_jpeg2000::codestream::JP2_SIGNATURE.to_vec();
    file.extend(issue_jp2_box(b"ftyp", b"jp2 \0\0\0\0jp2 "));
    let mut ihdr = vec![0, 0, 0, 2, 0, 0, 0, 2];
    ihdr.extend_from_slice(&components.to_be_bytes());
    ihdr.extend_from_slice(&[7, 7, 0, 0]);
    let mut header = issue_jp2_box(b"ihdr", &ihdr);
    let mut colr = vec![2, 0, 0];
    colr.extend_from_slice(&icc);
    header.extend(issue_jp2_box(b"colr", &colr));
    file.extend(issue_jp2_box(b"jp2h", &header));
    file.extend(issue_jp2_box(b"jp2c", codestream));
    file
}

/// pohcee/dcmnorm#58: JPEG 2000 / HTJ2K fragments that are JP2 files, not raw codestreams,
/// decode and render: the main header is read from the jp2c box's codestream (SIZ right after
/// SOC), not from the first `FF51` in the fragment. Before, an `FF51` inside the colr box's ICC profile was read as SIZ:
/// "the JPEG 2000 codestream has 24-bit samples, more than BitsAllocated 8" on 8-bit RGB.
#[cfg(feature = "render")]
#[test]
fn jp2_wrapped_jpeg2000_fragment_with_icc_profile_decodes_and_renders() {
    use dcmnorm_core::value::PixelFragmentSequence;
    let expected: [u8; 12] = [255, 0, 0, 0, 255, 0, 0, 0, 255, 17, 128, 250];
    for target in ["1.2.840.10008.1.2.4.90", "1.2.840.10008.1.2.4.201"] {
        let encoded = transcode_dicom_bytes(issue_fixture("rgb_planar_2x2.dcm"), target).unwrap();
        let (_, fragments) = issue_fragments(&encoded);
        let wrapped = issue_jp2_with_marker_like_icc(&fragments[0], 3);
        let mut object = read_dicom_bytes(&encoded).unwrap();
        object.put(DataElement::new(
            tags::PIXEL_DATA,
            VR::OB,
            PixelFragmentSequence::new(Vec::new(), vec![wrapped]),
        ));
        let bytes = write_dicom_bytes(&mut object).unwrap();

        let native = transcode_dicom_bytes(bytes.clone(), uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .unwrap_or_else(|error| panic!("{target}: {error}"));
        let native = read_dicom_bytes(&native).unwrap();
        assert_eq!(
            native
                .element(tags::BITS_STORED)
                .unwrap()
                .to_int::<u16>()
                .unwrap(),
            8,
            "{target}"
        );
        assert_eq!(
            native
                .element(tags::SAMPLES_PER_PIXEL)
                .unwrap()
                .to_int::<u16>()
                .unwrap(),
            3,
            "{target}"
        );
        assert_eq!(
            native
                .element(tags::PIXEL_DATA)
                .unwrap()
                .to_bytes()
                .unwrap()
                .as_ref(),
            expected,
            "{target}"
        );

        let object = read_dicom_bytes(&bytes).unwrap();
        let rendered = render_dicom_frame(
            &object,
            RenderOutputFormat::Png,
            &RenderPipelineOptions::default(),
        )
        .unwrap_or_else(|error| panic!("{target}: {error}"));
        let image = image::load_from_memory(&rendered.bytes).unwrap().to_rgb8();
        assert_eq!(image.as_raw().as_slice(), expected, "{target}");
    }
}

/// The fragments of an encapsulated Pixel Data, after reading `bytes`.
fn issue_fragments(bytes: &[u8]) -> (Vec<u32>, Vec<Vec<u8>>) {
    let object = read_dicom_bytes(bytes).unwrap();
    let element = object.element(tags::PIXEL_DATA).unwrap();
    let dcmnorm_core::value::Value::PixelSequence(sequence) = element.value() else {
        panic!("expected encapsulated pixel data");
    };
    (
        sequence.offset_table().to_vec(),
        sequence.fragments().iter().map(|f| f.to_vec()).collect(),
    )
}

/// Decodes a JPEG 2000 family codestream with OpenJPEG (independent of the OpenHTJ2K encoder)
/// into interleaved samples.
fn issue_decode_interleaved(codestream: &[u8]) -> Vec<i32> {
    let image = dcmnorm_jpeg2000::openjpeg::decode(codestream).unwrap();
    let pixels = image.components[0].data.len();
    (0..pixels)
        .flat_map(|i| image.components.iter().map(move |c| c.data[i]))
        .collect()
}

/// pohcee/dcmnorm#30: planar RGB is encoded to HTJ2K and classic JPEG 2000 with every sample at
/// its pixel and channel, and the output is PlanarConfiguration 0.
#[test]
fn issue_30_planar_rgb_encodes_to_jpeg2000_with_samples_in_place() {
    for target in ["1.2.840.10008.1.2.4.201", "1.2.840.10008.1.2.4.90"] {
        let output = transcode_dicom_bytes(issue_fixture("rgb_planar_1x2.dcm"), target).unwrap();
        let object = read_dicom_bytes(&output).unwrap();
        assert_eq!(
            object
                .element(tags::PLANAR_CONFIGURATION)
                .unwrap()
                .to_int::<u16>()
                .unwrap(),
            0,
            "{target}"
        );
        let (_, fragments) = issue_fragments(&output);
        assert_eq!(fragments.len(), 1);
        assert_eq!(
            issue_decode_interleaved(&fragments[0]),
            [1, 2, 255, 4, 5, 254],
            "{target}"
        );

        // and back to native: the interleaved samples of the source image
        let native = transcode_dicom_bytes(&output, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
        let native = read_dicom_bytes(&native).unwrap();
        assert_eq!(
            native
                .element(tags::PIXEL_DATA)
                .unwrap()
                .to_bytes()
                .unwrap()
                .as_ref(),
            [1, 2, 255, 4, 5, 254]
        );
    }
}

/// pohcee/dcmnorm#31: a multi-frame encode writes a Basic Offset Table with every frame.
#[test]
fn issue_31_multiframe_jpeg2000_encode_writes_complete_basic_offset_table() {
    for target in ["1.2.840.10008.1.2.4.201", "1.2.840.10008.1.2.4.90"] {
        let output =
            transcode_dicom_bytes(issue_fixture("rgb_interleaved_1x2_2frames.dcm"), target)
                .unwrap();
        let (offsets, fragments) = issue_fragments(&output);
        assert_eq!(fragments.len(), 2, "{target}");
        assert!(
            fragments.iter().all(|f| f.len() % 2 == 0),
            "{target}: even fragments"
        );
        assert_eq!(offsets, [0, 8 + fragments[0].len() as u32], "{target}");
        assert_eq!(
            issue_decode_interleaved(&fragments[0]),
            [1, 2, 255, 4, 5, 254]
        );
        assert_eq!(
            issue_decode_interleaved(&fragments[1]),
            [0, 1, 254, 3, 4, 253]
        );
    }
}

#[test]
fn issue_31_basic_offset_table_is_complete_or_empty() {
    use super::io::basic_offset_table;
    let fragments = vec![vec![0u8; 10], vec![0u8; 4], vec![0u8; 6]];
    assert_eq!(basic_offset_table(&fragments, 3), [0, 18, 30]);
    assert_eq!(basic_offset_table(&fragments[..1], 1), [0]);
    // fragments that are not one per frame (a video stream): empty, never partial
    assert!(basic_offset_table(&fragments, 1).is_empty());
    assert!(basic_offset_table(&fragments[..1], 4).is_empty());
}

/// pohcee/dcmnorm#32: a JPEG Baseline RGB stream with component identifiers 0,1,2 and no
/// JFIF/Adobe marker is RGB (Photometric Interpretation), not YCbCr; the Adobe control agrees.
#[test]
fn issue_32_jpeg_baseline_rgb_without_color_marker_is_not_ycbcr_converted() {
    for name in [
        "jpeg_rgb_adobe_transform0.dcm",
        "jpeg_rgb_no_color_marker.dcm",
    ] {
        let output =
            transcode_dicom_bytes(issue_fixture(name), uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
        let object = read_dicom_bytes(&output).unwrap();
        assert_eq!(
            object
                .element(tags::PHOTOMETRIC_INTERPRETATION)
                .unwrap()
                .to_str()
                .unwrap(),
            "RGB"
        );
        let pixels = object
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .to_vec();
        assert_eq!(pixels.len(), 8 * 8 * 3);
        for (i, pixel) in pixels.chunks_exact(3).enumerate() {
            for (channel, expected) in [200i32, 50, 10].into_iter().enumerate() {
                let delta = (i32::from(pixel[channel]) - expected).abs();
                assert!(
                    delta <= 1,
                    "{name}: pixel {i} channel {channel} is {}, expected {expected}",
                    pixel[channel]
                );
            }
        }
    }
}

/// pohcee/dcmnorm#3: lossless JPEG XL encoding (`.110`), checked by decoding with jxl-oxide (a
/// separate implementation from the zune-jpegxl encoder): 12-bit samples in 16 bits, several
/// frames, planar RGB.
#[cfg(feature = "jpeg-xl-codec")]
#[test]
fn issue_3_jpeg_xl_lossless_encode_round_trips() {
    const JXL_LOSSLESS: &str = "1.2.840.10008.1.2.4.110";
    for name in ["mono12_3x4_2frames.dcm", "rgb_planar_2x2.dcm"] {
        let source = issue_fixture(name);
        let encoded = transcode_dicom_bytes(&source, JXL_LOSSLESS).unwrap();
        let object = read_dicom_bytes(&encoded).unwrap();
        assert_eq!(
            object.meta().transfer_syntax().trim_end_matches('\0'),
            JXL_LOSSLESS
        );
        let (offsets, fragments) = issue_fragments(&encoded);
        let frames = if name.contains("2frames") { 2 } else { 1 };
        assert_eq!(fragments.len(), frames, "{name}");
        assert_eq!(offsets.len(), frames, "{name}: complete Basic Offset Table");
        assert!(
            fragments.iter().all(|f| f.starts_with(&[0xFF, 0x0A])),
            "{name}: JPEG XL codestreams"
        );

        let decoded = transcode_dicom_bytes(&encoded, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
        let decoded = read_dicom_bytes(&decoded).unwrap();
        let original = read_dicom_bytes(&source).unwrap();
        let expected = if name.starts_with("rgb") {
            // planar in, interleaved out
            vec![255, 0, 0, 0, 255, 0, 0, 0, 255, 17, 128, 250]
        } else {
            original
                .element(tags::PIXEL_DATA)
                .unwrap()
                .to_bytes()
                .unwrap()
                .to_vec()
        };
        assert_eq!(
            decoded
                .element(tags::PIXEL_DATA)
                .unwrap()
                .to_bytes()
                .unwrap()
                .as_ref(),
            expected.as_slice(),
            "{name}"
        );
        if name.starts_with("rgb") {
            assert_eq!(
                decoded
                    .element(tags::PLANAR_CONFIGURATION)
                    .unwrap()
                    .to_int::<u16>()
                    .unwrap(),
                0
            );
        }
    }

    // unsupported inputs fail explicitly instead of producing changed samples
    let one_row =
        transcode_dicom_bytes(issue_fixture("rgb_planar_1x2.dcm"), JXL_LOSSLESS).unwrap_err();
    assert!(one_row.to_string().contains("2x2"), "{one_row}");
    let signed = transcode_dicom_bytes(
        issue_fixture("voi_lut_unsigned_after_rescale.dcm"),
        JXL_LOSSLESS,
    )
    .unwrap_err();
    assert!(signed.to_string().contains("unsigned"), "{signed}");
}

/// IS/DS text values with leading or trailing spaces (which are not part of the number, PS3.5
/// Table 6.2-1) come out trimmed in flat JSON, the same as in standard JSON, so a consumer
/// converting one format to the other gets identical values.
#[test]
fn flat_and_standard_json_trim_padded_number_strings_alike() {
    let mut object = read_dicom_bytes(issue_fixture("at_values.dcm")).unwrap();
    object.put(DataElement::new(
        tags::SERIES_NUMBER,
        VR::IS,
        PrimitiveValue::from(" 107".to_owned()),
    ));
    object.put(DataElement::new(
        tags::WINDOW_CENTER,
        VR::DS,
        PrimitiveValue::Strs(["1.5 ".to_owned(), " 2".to_owned()].as_ref().into()),
    ));

    let flat: JsonValue = serde_json::from_str(&write_dicom_json(&object).unwrap()).unwrap();
    assert_eq!(flat["SeriesNumber"], "107");
    assert_eq!(flat["WindowCenter"], "1.5\\2");

    let standard = write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            format: DicomJsonFormat::Standard,
            key_style: DicomJsonKeyStyle::Hex,
            omit_keyword_vm: true,
            ..Default::default()
        },
    )
    .unwrap();
    let standard: JsonValue = serde_json::from_str(&standard).unwrap();
    assert_eq!(standard["00200011"]["Value"], serde_json::json!(["107"]));
    assert_eq!(
        standard["00281050"]["Value"],
        serde_json::json!(["1.5", "2"])
    );
}

/// An RLE frame (PS3.5 G.5) built by hand: the 64-byte header, then each segment exactly as
/// stored (padding included), so the expected samples are known without any RLE encoder.
fn hand_built_rle_frame(segments: &[&[u8]]) -> Vec<u8> {
    let mut frame = vec![0u8; 64];
    frame[..4].copy_from_slice(&(segments.len() as u32).to_le_bytes());
    let mut offset = 64u32;
    for (i, segment) in segments.iter().enumerate() {
        frame[4 + 4 * i..8 + 4 * i].copy_from_slice(&offset.to_le_bytes());
        offset += segment.len() as u32;
    }
    for segment in segments {
        frame.extend_from_slice(segment);
    }
    frame
}

/// A synthetic Secondary Capture RLE Lossless file (no patient data), one fragment per frame.
fn synthetic_rle_dicom(
    rows: u16,
    cols: u16,
    bits_allocated: u16,
    samples_per_pixel: u16,
    planar_configuration: Option<u16>,
    frames: Vec<Vec<u8>>,
) -> Vec<u8> {
    use dcmnorm_core::value::PixelFragmentSequence;
    use dcmnorm_object::FileMetaTableBuilder;

    let photometric = if samples_per_pixel == 3 {
        "RGB"
    } else {
        "MONOCHROME2"
    };
    let mut elements = vec![
        DataElement::new(
            tags::SOP_CLASS_UID,
            VR::UI,
            PrimitiveValue::from(uids::SECONDARY_CAPTURE_IMAGE_STORAGE),
        ),
        DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from("2.25.110101"),
        ),
        DataElement::new(
            tags::SAMPLES_PER_PIXEL,
            VR::US,
            PrimitiveValue::from(samples_per_pixel),
        ),
        DataElement::new(
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            PrimitiveValue::from(photometric),
        ),
        DataElement::new(tags::ROWS, VR::US, PrimitiveValue::from(rows)),
        DataElement::new(tags::COLUMNS, VR::US, PrimitiveValue::from(cols)),
        DataElement::new(
            tags::BITS_ALLOCATED,
            VR::US,
            PrimitiveValue::from(bits_allocated),
        ),
        DataElement::new(
            tags::BITS_STORED,
            VR::US,
            PrimitiveValue::from(bits_allocated),
        ),
        DataElement::new(
            tags::HIGH_BIT,
            VR::US,
            PrimitiveValue::from(bits_allocated - 1),
        ),
        DataElement::new(
            tags::PIXEL_REPRESENTATION,
            VR::US,
            PrimitiveValue::from(0u16),
        ),
    ];
    if frames.len() > 1 {
        elements.push(DataElement::new(
            tags::NUMBER_OF_FRAMES,
            VR::IS,
            PrimitiveValue::from(frames.len().to_string()),
        ));
    }
    if let Some(planar_configuration) = planar_configuration {
        elements.push(DataElement::new(
            tags::PLANAR_CONFIGURATION,
            VR::US,
            PrimitiveValue::from(planar_configuration),
        ));
    }
    elements.push(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(Vec::new(), frames),
    ));
    let mut object = InMemDicomObject::from_element_iter(elements)
        .with_meta(
            FileMetaTableBuilder::new()
                .media_storage_sop_class_uid(uids::SECONDARY_CAPTURE_IMAGE_STORAGE)
                .media_storage_sop_instance_uid("2.25.110101")
                .transfer_syntax(uids::RLE_LOSSLESS),
        )
        .unwrap();
    write_dicom_bytes(&mut object).unwrap()
}

/// `transcode_dicom_bytes` RLE Lossless -> Explicit VR Little Endian yields exactly `expected`
/// as native PixelData; returns the decoded object for further checks.
fn assert_rle_transcodes_to(input: Vec<u8>, expected: &[u8]) -> dcmnorm_object::DefaultDicomObject {
    let output = transcode_dicom_bytes(input, uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    let object = read_dicom_bytes(&output).unwrap();
    assert_eq!(
        object.meta().transfer_syntax().trim_end_matches('\0'),
        uids::EXPLICIT_VR_LITTLE_ENDIAN
    );
    let pixel_data = object
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap();
    assert_eq!(pixel_data.as_ref(), expected);
    object
}

/// pohcee/dcmnorm#41, the issue's reproduction: a 2x2 8-bit MONOCHROME2 frame of one segment
/// (`01 11 22 01 33 44`, a 2-byte literal run per row) decoded to `[0, 17, 34, 51]` - a
/// leading zero, every sample shifted by one, the last dropped - and still succeeded.
#[test]
fn rle_8_bit_monochrome_transcodes_to_the_exact_samples() {
    let frame = hand_built_rle_frame(&[&[0x01, 0x11, 0x22, 0x01, 0x33, 0x44]]);
    let input = synthetic_rle_dicom(2, 2, 8, 1, None, vec![frame]);
    assert_rle_transcodes_to(input, &[17, 34, 51, 68]);
}

/// Odd width, a zero padding byte after an odd-length segment, and a replicate run.
#[test]
fn rle_8_bit_monochrome_with_odd_width_padding_and_a_replicate_run_transcodes_exactly() {
    let segment: &[u8] = &[0x01, 10, 11, 0x00, 12, 0xFE, 5, 0x00];
    let input = synthetic_rle_dicom(2, 3, 8, 1, None, vec![hand_built_rle_frame(&[segment])]);
    assert_rle_transcodes_to(input, &[10, 11, 12, 5, 5, 5]);
}

/// 16-bit: the high-byte segment comes first, the output is little endian.
#[test]
fn rle_16_bit_monochrome_transcodes_to_little_endian_samples() {
    let msb: &[u8] = &[0x01, 0x01, 0x03, 0x01, 0xFF, 0x00];
    let lsb: &[u8] = &[0x01, 0x02, 0x04, 0x01, 0x00, 0xFF];
    let input = synthetic_rle_dicom(2, 2, 16, 1, None, vec![hand_built_rle_frame(&[msb, lsb])]);
    assert_rle_transcodes_to(input, &[0x02, 0x01, 0x04, 0x03, 0x00, 0xFF, 0xFF, 0x00]);
}

/// 8-bit RGB: three colour-plane segments, decoded to interleaved pixels with Planar
/// Configuration 0, whichever value the RLE data set carried.
#[test]
fn rle_8_bit_rgb_transcodes_to_interleaved_pixels() {
    let red: &[u8] = &[0x01, 1, 4, 0x00];
    let green: &[u8] = &[0x01, 2, 5, 0x00];
    let blue: &[u8] = &[0xFF, 7];
    for planar_configuration in [None, Some(0), Some(1)] {
        let frame = hand_built_rle_frame(&[red, green, blue]);
        let input = synthetic_rle_dicom(1, 2, 8, 3, planar_configuration, vec![frame]);
        let object = assert_rle_transcodes_to(input, &[1, 2, 7, 4, 5, 7]);
        assert_eq!(
            object
                .element(tags::PLANAR_CONFIGURATION)
                .unwrap()
                .uint16()
                .unwrap(),
            0
        );
    }
}

/// 16-bit RGB: before #41 every sample came out byte-swapped.
#[test]
fn rle_16_bit_rgb_transcodes_to_little_endian_interleaved_pixels() {
    let frame = hand_built_rle_frame(&[
        &[0x01, 0x11, 0x77],
        &[0x01, 0x22, 0x88],
        &[0x01, 0x33, 0x99],
        &[0x01, 0x44, 0xAA],
        &[0x01, 0x55, 0xBB],
        &[0x01, 0x66, 0xCC],
    ]);
    let input = synthetic_rle_dicom(1, 2, 16, 3, Some(1), vec![frame]);
    assert_rle_transcodes_to(
        input,
        &[
            0x22, 0x11, 0x44, 0x33, 0x66, 0x55, 0x88, 0x77, 0xAA, 0x99, 0xCC, 0xBB,
        ],
    );
}

/// Multi-frame, one fragment per frame (decoded frame-parallel by the transcoder).
#[test]
fn rle_multi_frame_8_bit_monochrome_transcodes_every_frame_exactly() {
    let frames = vec![
        hand_built_rle_frame(&[&[0x01, 0x11, 0x22, 0x01, 0x33, 0x44]]),
        hand_built_rle_frame(&[&[0xFF, 9, 0xFF, 10]]),
        hand_built_rle_frame(&[&[0x01, 0, 255, 0x01, 128, 1]]),
    ];
    let input = synthetic_rle_dicom(2, 2, 8, 1, None, frames);
    assert_rle_transcodes_to(input, &[17, 34, 51, 68, 9, 9, 10, 10, 0, 255, 128, 1]);
}

/// A header with more segments than BitsAllocated x SamplesPerPixel calls for is an error,
/// not a success with the wrong samples.
#[test]
fn rle_with_a_segment_count_mismatch_fails_to_transcode() {
    let frame = hand_built_rle_frame(&[&[0x01, 1, 2], &[0x01, 3, 4]]);
    let input = synthetic_rle_dicom(1, 2, 8, 1, None, vec![frame]);
    assert!(transcode_dicom_bytes(input, uids::EXPLICIT_VR_LITTLE_ENDIAN).is_err());
}

fn synthetic_multiframe_u16_dimse_object(
    sop_instance_uid: &str,
    study_instance_uid: &str,
    vr: VR,
    rows: u16,
    cols: u16,
    frames: usize,
) -> (dcmnorm_object::DefaultDicomObject, Vec<u8>) {
    let mut raw_le = Vec::with_capacity(usize::from(rows) * usize::from(cols) * frames * 2);
    let mut raw_words = Vec::with_capacity(usize::from(rows) * usize::from(cols) * frames);
    for f in 0..frames {
        for r in 0..usize::from(rows) {
            for c in 0..usize::from(cols) {
                let sample = ((f * 173 + r * 19 + c * 7) & 0x03FF) as u16;
                raw_words.push(sample);
                raw_le.extend_from_slice(&sample.to_le_bytes());
            }
        }
    }
    let meta = dcmnorm_object::FileMetaTableBuilder::new()
        .transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .media_storage_sop_class_uid(uids::DIGITAL_MAMMOGRAPHY_X_RAY_IMAGE_STORAGE_FOR_PRESENTATION)
        .media_storage_sop_instance_uid(sop_instance_uid);
    let mut obj = InMemDicomObject::new_empty().with_meta(meta).unwrap();
    for elem in [
        DataElement::new(
            tags::SOP_CLASS_UID,
            VR::UI,
            PrimitiveValue::from(
                uids::DIGITAL_MAMMOGRAPHY_X_RAY_IMAGE_STORAGE_FOR_PRESENTATION.to_owned(),
            ),
        ),
        DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from(sop_instance_uid.to_owned()),
        ),
        DataElement::new(
            tags::STUDY_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from(study_instance_uid.to_owned()),
        ),
        DataElement::new(
            tags::SERIES_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from(format!("{study_instance_uid}.1")),
        ),
        DataElement::new(
            tags::MODALITY,
            VR::CS,
            PrimitiveValue::from("MG".to_owned()),
        ),
        DataElement::new(tags::ROWS, VR::US, PrimitiveValue::from(rows)),
        DataElement::new(tags::COLUMNS, VR::US, PrimitiveValue::from(cols)),
        DataElement::new(tags::SAMPLES_PER_PIXEL, VR::US, PrimitiveValue::from(1u16)),
        DataElement::new(tags::BITS_ALLOCATED, VR::US, PrimitiveValue::from(16u16)),
        DataElement::new(tags::BITS_STORED, VR::US, PrimitiveValue::from(10u16)),
        DataElement::new(tags::HIGH_BIT, VR::US, PrimitiveValue::from(9u16)),
        DataElement::new(
            tags::PIXEL_REPRESENTATION,
            VR::US,
            PrimitiveValue::from(0u16),
        ),
        DataElement::new(
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            PrimitiveValue::from("MONOCHROME2".to_owned()),
        ),
        DataElement::new(
            tags::NUMBER_OF_FRAMES,
            VR::IS,
            PrimitiveValue::from(frames.to_string()),
        ),
    ] {
        obj.put(elem);
    }
    // Nested IconImageSequence with its own PixelData to verify top-level streaming boundary.
    let mut icon = InMemDicomObject::new_empty();
    icon.put(DataElement::new(
        tags::ROWS,
        VR::US,
        PrimitiveValue::from(2u16),
    ));
    icon.put(DataElement::new(
        tags::COLUMNS,
        VR::US,
        PrimitiveValue::from(2u16),
    ));
    icon.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PrimitiveValue::from(vec![11u8, 22, 33, 44]),
    ));
    obj.put(DataElement::new(
        Tag(0x0088, 0x0200),
        VR::SQ,
        dcmnorm_core::value::Value::Sequence(dcmnorm_core::value::DataSetSequence::from(vec![
            icon,
        ])),
    ));
    // Trailing element after PixelData.
    obj.put(DataElement::new(
        Tag(0xFFFC, 0xFFFC),
        VR::OB,
        PrimitiveValue::from(vec![0xDEu8, 0xAD, 0xBE, 0xEF]),
    ));
    let pixel_val = if vr == VR::OB {
        PrimitiveValue::from(raw_le.clone())
    } else {
        PrimitiveValue::U16(raw_words.into())
    };
    obj.put(DataElement::new(tags::PIXEL_DATA, vr, pixel_val));
    (obj, raw_le)
}

fn empty_test_scp_handlers() -> std::sync::Arc<TestScpHandlers> {
    std::sync::Arc::new(TestScpHandlers {
        find_query: std::sync::Mutex::new(None),
        find_response: Vec::new(),
        move_calls: std::sync::Mutex::new(Vec::new()),
        move_result: true,
        association_complete: std::sync::Mutex::new(None),
    })
}

fn unique_dimse_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "dcmnorm-{label}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn store_scu_and_scp_stream_multiframe_native_passthrough() {
    let dir = unique_dimse_temp_dir("stream-passthrough");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();

    let study_uid = "1.2.826.0.1.3680043.8.498.10001";
    let (mut ob_obj, ob_pixels) = synthetic_multiframe_u16_dimse_object(
        "1.2.826.0.1.3680043.8.498.10001.1",
        study_uid,
        VR::OB,
        128,
        128,
        4,
    );
    let (mut ow_obj, ow_pixels) = synthetic_multiframe_u16_dimse_object(
        "1.2.826.0.1.3680043.8.498.10001.2",
        study_uid,
        VR::OW,
        128,
        128,
        4,
    );

    let ob_path = dir.join("in_ob.dcm");
    let ow_path = dir.join("in_ow.dcm");
    write_dicom_file(&mut ob_obj, &ob_path).unwrap();
    write_dicom_file(&mut ow_obj, &ow_path).unwrap();

    let scp = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "STREAM-SCP".to_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    let dest = format!("127.0.0.1:{}", scp.local_port());

    let results = store_scu(
        &dest,
        &[ob_path, ow_path],
        StoreScuOptions {
            calling_ae_title: "STREAM-SCU".to_owned(),
            called_ae_title: Some("STREAM-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results.len(), 2);
    assert!(results.iter().all(|r| r.status == 0));

    for (sop_uid, expected_pixels) in [
        ("1.2.826.0.1.3680043.8.498.10001.1", &ob_pixels),
        ("1.2.826.0.1.3680043.8.498.10001.2", &ow_pixels),
    ] {
        let stored_path = cache_dir
            .join(format!("S_{study_uid}"))
            .join(format!("MG_{sop_uid}.dcm"));
        let stored = read_dicom_file(&stored_path).unwrap();
        assert_eq!(
            stored.meta().transfer_syntax().trim_end_matches('\0'),
            uids::EXPLICIT_VR_LITTLE_ENDIAN
        );
        assert_eq!(
            stored
                .element(tags::PIXEL_DATA)
                .unwrap()
                .to_bytes()
                .unwrap()
                .as_ref(),
            expected_pixels.as_slice()
        );
        assert_eq!(
            stored
                .element(Tag(0xFFFC, 0xFFFC))
                .unwrap()
                .to_bytes()
                .unwrap()
                .as_ref(),
            &[0xDE, 0xAD, 0xBE, 0xEF]
        );
        assert!(stored.element(Tag(0x0088, 0x0200)).is_ok());
    }

    scp.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn store_scu_streams_multiframe_encapsulated_fallback_transcode() {
    use dcmnorm_encoding::TransferSyntaxIndex;
    use dcmnorm_transcode::TransferSyntaxRegistry;

    let dir = unique_dimse_temp_dir("stream-scu-fallback");
    let study_uid = "1.2.826.0.1.3680043.8.498.10002";
    let sop_uid = "1.2.826.0.1.3680043.8.498.10002.1";
    let (mut native_obj, expected_pixels) =
        synthetic_multiframe_u16_dimse_object(sop_uid, study_uid, VR::OW, 128, 128, 4);
    let raw_path = dir.join("raw.dcm");
    let htj2k_path = dir.join("htj2k.dcm");
    write_dicom_file(&mut native_obj, &raw_path).unwrap();
    crate::dicom_io::transcode_dicom_file(&raw_path, &htj2k_path, "1.2.840.10008.1.2.4.201")
        .unwrap();

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let sop_class = uids::DIGITAL_MAMMOGRAPHY_X_RAY_IMAGE_STORAGE_FOR_PRESENTATION.to_owned();
    let expected_pixels_clone = expected_pixels.clone();

    let scp_handle = std::thread::spawn(move || {
        let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
            .ae_title("NATIVE-ONLY-SCP")
            .with_abstract_syntax(sop_class.clone())
            .with_transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN);
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();

        let (pc_id, request, dataset_bytes) = dimse_recv_command_with_data(&mut association);
        let ts = TransferSyntaxRegistry
            .get(uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .unwrap();
        let parsed = InMemDicomObject::read_dataset_with_ts(dataset_bytes.as_slice(), ts).unwrap();
        assert_eq!(
            parsed
                .element(tags::PIXEL_DATA)
                .unwrap()
                .to_bytes()
                .unwrap()
                .as_ref(),
            expected_pixels_clone.as_slice(),
        );
        assert_eq!(
            parsed
                .element(Tag(0xFFFC, 0xFFFC))
                .unwrap()
                .to_bytes()
                .unwrap()
                .as_ref(),
            &[0xDE, 0xAD, 0xBE, 0xEF],
        );

        let message_id = dimse_message_id(&request);
        let response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, sop_class),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
        ]);
        dimse_send_command(&mut association, pc_id, &response);
        let pdu = association.receive().unwrap();
        assert_eq!(pdu, dcmnorm_dimse::pdu::Pdu::ReleaseRQ);
        association
            .send(&dcmnorm_dimse::pdu::Pdu::ReleaseRP)
            .unwrap();
    });

    let results = store_scu(
        &addr.to_string(),
        &[htj2k_path],
        StoreScuOptions {
            calling_ae_title: "STREAM-SCU".to_owned(),
            called_ae_title: Some("NATIVE-ONLY-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: false,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].status, 0);
    scp_handle.join().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn scp_on_the_fly_transcodes_native_multiframe_to_htj2k() {
    let dir = unique_dimse_temp_dir("scp-otf-native");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();

    let study_uid = "1.2.826.0.1.3680043.8.498.10003";
    let (mut ob_obj, ob_pixels) = synthetic_multiframe_u16_dimse_object(
        "1.2.826.0.1.3680043.8.498.10003.1",
        study_uid,
        VR::OB,
        128,
        128,
        4,
    );
    let (mut ow_obj, ow_pixels) = synthetic_multiframe_u16_dimse_object(
        "1.2.826.0.1.3680043.8.498.10003.2",
        study_uid,
        VR::OW,
        128,
        128,
        4,
    );

    let ob_path = dir.join("ob.dcm");
    let ow_path = dir.join("ow.dcm");
    write_dicom_file(&mut ob_obj, &ob_path).unwrap();
    write_dicom_file(&mut ow_obj, &ow_path).unwrap();

    let scp = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "OTF-SCP".to_owned(),
            max_pdu_length: 16384,
            storage_transfer_syntax: Some("1.2.840.10008.1.2.4.201".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let dest = format!("127.0.0.1:{}", scp.local_port());

    let results = store_scu(
        &dest,
        &[ob_path, ow_path],
        StoreScuOptions {
            calling_ae_title: "OTF-SCU".to_owned(),
            called_ae_title: Some("OTF-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results.len(), 2);
    assert!(results.iter().all(|r| r.status == 0));

    for (sop_uid, expected_pixels) in [
        ("1.2.826.0.1.3680043.8.498.10003.1", &ob_pixels),
        ("1.2.826.0.1.3680043.8.498.10003.2", &ow_pixels),
    ] {
        let stored_path = cache_dir
            .join(format!("S_{study_uid}"))
            .join(format!("MG_{sop_uid}.dcm"));
        let stored = read_dicom_file(&stored_path).unwrap();
        assert_eq!(
            stored.meta().transfer_syntax().trim_end_matches('\0'),
            "1.2.840.10008.1.2.4.201"
        );
        let dcmnorm_core::value::Value::PixelSequence(seq) =
            stored.element(tags::PIXEL_DATA).unwrap().value()
        else {
            panic!("expected encapsulated pixel data");
        };
        assert_eq!(seq.fragments().len(), 4);
        assert_eq!(
            seq.offset_table().len(),
            4,
            "Basic Offset Table should be populated for every frame",
        );
        assert_eq!(
            stored
                .element(Tag(0xFFFC, 0xFFFC))
                .unwrap()
                .to_bytes()
                .unwrap()
                .as_ref(),
            &[0xDE, 0xAD, 0xBE, 0xEF]
        );
        assert!(stored.element(Tag(0x0088, 0x0200)).is_ok());

        let decoded = crate::dicom_io::transcode_dcmnorm_object_owned(
            stored,
            uids::EXPLICIT_VR_LITTLE_ENDIAN,
        )
        .unwrap();
        assert_eq!(
            decoded
                .element(tags::PIXEL_DATA)
                .unwrap()
                .to_bytes()
                .unwrap()
                .as_ref(),
            expected_pixels.as_slice(),
        );
    }

    scp.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(feature = "jpeg-ls-codec")]
#[test]
fn scp_on_the_fly_transcodes_encapsulated_multiframe_to_htj2k() {
    let dir = unique_dimse_temp_dir("scp-otf-encap");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();

    let study_uid = "1.2.826.0.1.3680043.8.498.10004";
    let sop_uid = "1.2.826.0.1.3680043.8.498.10004.1";
    let (mut native_obj, expected_pixels) =
        synthetic_multiframe_u16_dimse_object(sop_uid, study_uid, VR::OW, 128, 128, 4);
    let raw_path = dir.join("raw.dcm");
    let jpegls_path = dir.join("jpegls.dcm");
    write_dicom_file(&mut native_obj, &raw_path).unwrap();
    crate::dicom_io::transcode_dicom_file(&raw_path, &jpegls_path, uids::JPEGLS_LOSSLESS).unwrap();

    let dx2_path = fixture_path("dx2.dcm");
    let dx2_orig = read_dicom_file(&dx2_path).unwrap();
    let dx2_sop_uid = dx2_orig
        .element(tags::SOP_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let dx2_study_uid = dx2_orig
        .element(tags::STUDY_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();
    let dx2_modality = dx2_orig
        .element(tags::MODALITY)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();
    let dx2_expected_pixels =
        crate::dicom_io::transcode_dcmnorm_object_owned(dx2_orig, uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .unwrap()
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .to_vec();

    let scp = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "OTF-SCP".to_owned(),
            max_pdu_length: 16384,
            storage_transfer_syntax: Some("1.2.840.10008.1.2.4.201".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let dest = format!("127.0.0.1:{}", scp.local_port());

    let results = store_scu(
        &dest,
        &[jpegls_path, dx2_path],
        StoreScuOptions {
            calling_ae_title: "OTF-SCU".to_owned(),
            called_ae_title: Some("OTF-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results.len(), 2);
    assert!(results.iter().all(|r| r.status == 0));

    // Check 4-frame JPEG-LS -> HTJ2K
    let stored_jls = read_dicom_file(
        cache_dir
            .join(format!("S_{study_uid}"))
            .join(format!("MG_{sop_uid}.dcm")),
    )
    .unwrap();
    assert_eq!(
        stored_jls.meta().transfer_syntax().trim_end_matches('\0'),
        "1.2.840.10008.1.2.4.201"
    );
    let dcmnorm_core::value::Value::PixelSequence(jls_seq) =
        stored_jls.element(tags::PIXEL_DATA).unwrap().value()
    else {
        panic!("expected encapsulated pixel data");
    };
    assert_eq!(jls_seq.offset_table().len(), 4);
    assert_eq!(
        stored_jls
            .element(Tag(0xFFFC, 0xFFFC))
            .unwrap()
            .to_bytes()
            .unwrap()
            .as_ref(),
        &[0xDE, 0xAD, 0xBE, 0xEF],
    );
    let decoded_jls = crate::dicom_io::transcode_dcmnorm_object_owned(
        stored_jls,
        uids::EXPLICIT_VR_LITTLE_ENDIAN,
    )
    .unwrap();
    assert_eq!(
        decoded_jls
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .as_ref(),
        expected_pixels.as_slice(),
    );

    // Check real fixture dx2.dcm (Classic J2K .90 -> HTJ2K .201)
    let stored_dx2 = read_dicom_file(
        cache_dir
            .join(format!("S_{dx2_study_uid}"))
            .join(format!("{dx2_modality}_{dx2_sop_uid}.dcm")),
    )
    .unwrap();
    assert_eq!(
        stored_dx2.meta().transfer_syntax().trim_end_matches('\0'),
        "1.2.840.10008.1.2.4.201"
    );
    let decoded_dx2 = crate::dicom_io::transcode_dcmnorm_object_owned(
        stored_dx2,
        uids::EXPLICIT_VR_LITTLE_ENDIAN,
    )
    .unwrap();
    assert_eq!(
        decoded_dx2
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .as_ref(),
        dx2_expected_pixels.as_slice(),
    );

    scp.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn scp_on_the_fly_transcode_passes_through_non_image_objects() {
    let dir = unique_dimse_temp_dir("scp-otf-nonimage");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();

    let sr_path = fixture_path("sr.dcm");
    let sr_orig = read_dicom_file(&sr_path).unwrap();
    let sr_ts = sr_orig
        .meta()
        .transfer_syntax()
        .trim_end_matches('\0')
        .to_owned();
    let sr_sop_uid = sr_orig
        .meta()
        .media_storage_sop_instance_uid
        .trim_end_matches(['\0', ' '])
        .to_owned();
    let sr_study_uid = sr_orig
        .element(tags::STUDY_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();
    let sr_modality = sr_orig
        .element(tags::MODALITY)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();

    let study_uid = "1.2.826.0.1.3680043.8.498.10005";
    let img_sop_uid = "1.2.826.0.1.3680043.8.498.10005.1";
    let (mut img_obj, _) =
        synthetic_multiframe_u16_dimse_object(img_sop_uid, study_uid, VR::OW, 32, 32, 2);
    let img_path = dir.join("img.dcm");
    write_dicom_file(&mut img_obj, &img_path).unwrap();

    let scp = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "OTF-SCP".to_owned(),
            max_pdu_length: 16384,
            storage_transfer_syntax: Some("1.2.840.10008.1.2.4.201".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let dest = format!("127.0.0.1:{}", scp.local_port());

    let results = store_scu(
        &dest,
        &[sr_path, img_path],
        StoreScuOptions {
            calling_ae_title: "OTF-SCU".to_owned(),
            called_ae_title: Some("OTF-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results.len(), 2);
    assert!(results.iter().all(|r| r.status == 0));

    let stored_sr = read_dicom_file(
        cache_dir
            .join(format!("S_{sr_study_uid}"))
            .join(format!("{sr_modality}_{sr_sop_uid}.dcm")),
    )
    .unwrap();
    assert_eq!(
        stored_sr.meta().transfer_syntax().trim_end_matches('\0'),
        sr_ts
    );

    let stored_img = read_dicom_file(
        cache_dir
            .join(format!("S_{study_uid}"))
            .join(format!("MG_{img_sop_uid}.dcm")),
    )
    .unwrap();
    assert_eq!(
        stored_img.meta().transfer_syntax().trim_end_matches('\0'),
        "1.2.840.10008.1.2.4.201"
    );

    scp.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn scp_on_the_fly_transcode_drains_corrupt_dataset_and_keeps_association_alive() {
    use dcmnorm_encoding::TransferSyntaxIndex;
    use dcmnorm_transcode::TransferSyntaxRegistry;

    let dir = unique_dimse_temp_dir("scp-otf-drain");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();

    let scp = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "OTF-SCP".to_owned(),
            max_pdu_length: 16384,
            storage_transfer_syntax: Some("1.2.840.10008.1.2.4.201".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let dest = format!("127.0.0.1:{}", scp.local_port());

    let sop_class = uids::DIGITAL_MAMMOGRAPHY_X_RAY_IMAGE_STORAGE_FOR_PRESENTATION;
    let mut assoc = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("DRAIN-SCU")
        .called_ae_title("OTF-SCP")
        .max_pdu_length(16384)
        .with_presentation_context(sop_class, vec![uids::EXPLICIT_VR_LITTLE_ENDIAN.to_owned()])
        .with_presentation_context(sop_class, vec!["1.2.840.10008.1.2.4.90".to_owned()])
        .establish_with(&dest)
        .unwrap();
    let explicit_pc_id = assoc
        .presentation_contexts()
        .iter()
        .find(|pc| pc.transfer_syntax == uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .unwrap()
        .id;
    let j2k_pc_id = assoc
        .presentation_contexts()
        .iter()
        .find(|pc| pc.transfer_syntax == "1.2.840.10008.1.2.4.90")
        .unwrap()
        .id;

    // 1) Send a multi-PDU encapsulated dataset whose PixelData item 0 has an invalid item tag
    //    immediately after the Basic Offset Table, followed by 40 KiB of validly framed DIMSE
    //    Data PDVs across multiple PDUs. The SCP fails during item parsing on frame 0 before
    //    reading the trailing PDUs and MUST drain the rest of the dataset before returning 0xC000.
    let bad_sop = "1.2.826.0.1.3680043.8.498.10006.1";
    let bad_cmd = InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, sop_class),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0001])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [1])),
        DataElement::new(tags::PRIORITY, VR::US, dicom_value!(U16, [0])),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0000]),
        ),
        DataElement::new(
            tags::AFFECTED_SOP_INSTANCE_UID,
            VR::UI,
            dicom_value!(Str, bad_sop),
        ),
    ]);
    let mut cmd_bytes = Vec::new();
    bad_cmd
        .write_dataset_with_ts(
            &mut cmd_bytes,
            TransferSyntaxRegistry
                .get(uids::IMPLICIT_VR_LITTLE_ENDIAN)
                .unwrap(),
        )
        .unwrap();
    assoc
        .send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![dcmnorm_dimse::pdu::PDataValue {
                presentation_context_id: j2k_pc_id,
                value_type: dcmnorm_dimse::pdu::PDataValueType::Command,
                is_last: true,
                data: cmd_bytes,
            }],
        })
        .unwrap();

    let bad_header = InMemDicomObject::from_element_iter([
        DataElement::new(
            tags::SOP_CLASS_UID,
            VR::UI,
            PrimitiveValue::from(sop_class.to_owned()),
        ),
        DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from(bad_sop.to_owned()),
        ),
        DataElement::new(
            tags::STUDY_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from("1.2.826.0.1.3680043.8.498.10006".to_owned()),
        ),
        DataElement::new(
            tags::MODALITY,
            VR::CS,
            PrimitiveValue::from("MG".to_owned()),
        ),
        DataElement::new(tags::ROWS, VR::US, PrimitiveValue::from(16u16)),
        DataElement::new(tags::COLUMNS, VR::US, PrimitiveValue::from(16u16)),
        DataElement::new(tags::SAMPLES_PER_PIXEL, VR::US, PrimitiveValue::from(1u16)),
        DataElement::new(tags::BITS_ALLOCATED, VR::US, PrimitiveValue::from(16u16)),
        DataElement::new(tags::BITS_STORED, VR::US, PrimitiveValue::from(10u16)),
        DataElement::new(tags::HIGH_BIT, VR::US, PrimitiveValue::from(9u16)),
        DataElement::new(
            tags::PIXEL_REPRESENTATION,
            VR::US,
            PrimitiveValue::from(0u16),
        ),
        DataElement::new(
            tags::PHOTOMETRIC_INTERPRETATION,
            VR::CS,
            PrimitiveValue::from("MONOCHROME2".to_owned()),
        ),
        DataElement::new(
            tags::NUMBER_OF_FRAMES,
            VR::IS,
            PrimitiveValue::from("2".to_owned()),
        ),
    ]);
    let ts_j2k = TransferSyntaxRegistry
        .get("1.2.840.10008.1.2.4.90")
        .unwrap();
    let ts_explicit = TransferSyntaxRegistry
        .get(uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .unwrap();
    let mut bad_bytes = Vec::new();
    bad_header
        .write_dataset_with_ts(&mut bad_bytes, ts_j2k)
        .unwrap();
    // Append encapsulated PixelData header (7FE0,0010 OB undefined length) + 2-entry BOT +
    // invalid item header (FFFE,E00D) followed by 40 KiB of unread trailing payload across PDUs.
    bad_bytes.extend_from_slice(&[
        0xE0, 0x7F, 0x10, 0x00, b'O', b'B', 0x00, 0x00, 0xFF, 0xFF, 0xFF, 0xFF,
    ]);
    bad_bytes.extend_from_slice(&[0xFE, 0xFF, 0x00, 0xE0, 0x08, 0x00, 0x00, 0x00]); // BOT item (8 bytes)
    bad_bytes.extend_from_slice(&0u32.to_le_bytes());
    bad_bytes.extend_from_slice(&12u32.to_le_bytes());
    bad_bytes.extend_from_slice(&[0xFE, 0xFF, 0x0D, 0xE0, 0x00, 0x00, 0x00, 0x00]); // invalid item tag
    bad_bytes.extend(std::iter::repeat_n(0x5Au8, 40_000));
    {
        let mut writer = assoc.send_pdata(j2k_pc_id);
        std::io::Write::write_all(&mut writer, &bad_bytes).unwrap();
        writer.finish().unwrap();
    }

    // Expect C-STORE-RSP with failure status 0xC000.
    let rsp1_pdu = assoc.receive().unwrap();
    let rsp1_bytes = match rsp1_pdu {
        dcmnorm_dimse::pdu::Pdu::PData { data } => {
            data.into_iter().flat_map(|v| v.data).collect::<Vec<u8>>()
        }
        other => panic!("expected C-STORE-RSP PData, got {other:?}"),
    };
    let rsp1 = InMemDicomObject::read_dataset_with_ts(
        rsp1_bytes.as_slice(),
        TransferSyntaxRegistry
            .get(uids::IMPLICIT_VR_LITTLE_ENDIAN)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        rsp1.element(tags::STATUS).unwrap().uint16().unwrap(),
        0xC000
    );

    // Ensure no leftover .tmp files in cache_dir.
    for entry in fs::read_dir(&cache_dir).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().into_owned();
        assert!(
            !name.ends_with(".tmp"),
            "unexpected leftover temp file: {name}"
        );
    }

    // 2) Send a valid C-STORE-RQ on the exact same association -> must succeed with 0x0000.
    let study_uid = "1.2.826.0.1.3680043.8.498.10006";
    let good_sop = "1.2.826.0.1.3680043.8.498.10006.2";
    let (good_obj, expected_pixels) =
        synthetic_multiframe_u16_dimse_object(good_sop, study_uid, VR::OW, 64, 64, 2);
    let good_cmd = InMemDicomObject::command_from_element_iter([
        DataElement::new(
            tags::AFFECTED_SOP_CLASS_UID,
            VR::UI,
            dicom_value!(Str, sop_class),
        ),
        DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0001])),
        DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [2])),
        DataElement::new(tags::PRIORITY, VR::US, dicom_value!(U16, [0])),
        DataElement::new(
            tags::COMMAND_DATA_SET_TYPE,
            VR::US,
            dicom_value!(U16, [0x0000]),
        ),
        DataElement::new(
            tags::AFFECTED_SOP_INSTANCE_UID,
            VR::UI,
            dicom_value!(Str, good_sop),
        ),
    ]);
    let mut good_cmd_bytes = Vec::new();
    good_cmd
        .write_dataset_with_ts(
            &mut good_cmd_bytes,
            TransferSyntaxRegistry
                .get(uids::IMPLICIT_VR_LITTLE_ENDIAN)
                .unwrap(),
        )
        .unwrap();
    assoc
        .send(&dcmnorm_dimse::pdu::Pdu::PData {
            data: vec![dcmnorm_dimse::pdu::PDataValue {
                presentation_context_id: explicit_pc_id,
                value_type: dcmnorm_dimse::pdu::PDataValueType::Command,
                is_last: true,
                data: good_cmd_bytes,
            }],
        })
        .unwrap();
    {
        let mut writer = assoc.send_pdata(explicit_pc_id);
        good_obj
            .write_dataset_with_ts(&mut writer, ts_explicit)
            .unwrap();
        writer.finish().unwrap();
    }

    let rsp2_pdu = assoc.receive().unwrap();
    let rsp2_bytes = match rsp2_pdu {
        dcmnorm_dimse::pdu::Pdu::PData { data } => {
            data.into_iter().flat_map(|v| v.data).collect::<Vec<u8>>()
        }
        other => panic!("expected second C-STORE-RSP PData, got {other:?}"),
    };
    let rsp2 = InMemDicomObject::read_dataset_with_ts(
        rsp2_bytes.as_slice(),
        TransferSyntaxRegistry
            .get(uids::IMPLICIT_VR_LITTLE_ENDIAN)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        rsp2.element(tags::STATUS).unwrap().uint16().unwrap(),
        0x0000
    );
    assoc.release().unwrap();

    let stored = read_dicom_file(
        cache_dir
            .join(format!("S_{study_uid}"))
            .join(format!("MG_{good_sop}.dcm")),
    )
    .unwrap();
    assert_eq!(
        stored.meta().transfer_syntax().trim_end_matches('\0'),
        "1.2.840.10008.1.2.4.201"
    );
    let decoded =
        crate::dicom_io::transcode_dcmnorm_object_owned(stored, uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .unwrap();
    assert_eq!(
        decoded
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .as_ref(),
        expected_pixels.as_slice(),
    );

    scp.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn store_scu_prefers_dataset_sop_uids_over_stale_file_meta_uids() {
    let dir = unique_dimse_temp_dir("stale-file-meta-uids");
    let stale_sop_class = uids::SECONDARY_CAPTURE_IMAGE_STORAGE;
    let stale_sop_instance = "1.2.826.0.1.3680043.8.498.99999.1";
    let real_sop_class = uids::DIGITAL_MAMMOGRAPHY_X_RAY_IMAGE_STORAGE_FOR_PRESENTATION;
    let real_sop_instance = "1.2.826.0.1.3680043.8.498.99999.2";

    // Build a Part 10 file whose Group 0002 MediaStorageSOP*UID values are stale and differ from
    // dataset (0008,0016) SOPClassUID / (0008,0018) SOPInstanceUID.
    let stale_meta = dcmnorm_object::FileMetaTableBuilder::new()
        .transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .media_storage_sop_class_uid(stale_sop_class)
        .media_storage_sop_instance_uid(stale_sop_instance);
    let obj = InMemDicomObject::from_element_iter([
        DataElement::new(
            tags::SOP_CLASS_UID,
            VR::UI,
            PrimitiveValue::from(real_sop_class.to_owned()),
        ),
        DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from(real_sop_instance.to_owned()),
        ),
        DataElement::new(
            tags::STUDY_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from("1.2.826.0.1.3680043.8.498.99999".to_owned()),
        ),
        DataElement::new(
            tags::SERIES_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from("1.2.826.0.1.3680043.8.498.99999.0".to_owned()),
        ),
        DataElement::new(
            tags::MODALITY,
            VR::CS,
            PrimitiveValue::from("MG".to_owned()),
        ),
    ])
    .with_meta(stale_meta)
    .unwrap();
    let path = dir.join("stale_meta.dcm");
    obj.write_to_file(&path).unwrap();

    // Verify the file on disk genuinely carries the stale Group 0002 values.
    let mut file = fs::File::open(&path).unwrap();
    let on_disk_meta = dcmnorm_object::FileMetaTable::read_from(&mut file)
        .unwrap()
        .unwrap();
    assert_eq!(
        on_disk_meta
            .media_storage_sop_class_uid
            .trim_end_matches(['\0', ' ']),
        stale_sop_class
    );
    assert_eq!(
        on_disk_meta
            .media_storage_sop_instance_uid
            .trim_end_matches(['\0', ' ']),
        stale_sop_instance
    );

    // Mock SCP accepts ONLY the authoritative dataset SOPClassUID and asserts the C-STORE-RQ
    // carries the dataset's AffectedSOPClassUID and AffectedSOPInstanceUID.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let expected_class = real_sop_class.to_owned();
    let expected_instance = real_sop_instance.to_owned();
    let scp_handle = std::thread::spawn(move || {
        let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
            .ae_title("UID-CHECK-SCP")
            .with_abstract_syntax(expected_class.clone())
            .with_transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN);
        let (stream, _) = listener.accept().unwrap();
        let mut association = scp.establish(stream).unwrap();

        let (pc_id, request, dataset_bytes) = dimse_recv_command_with_data(&mut association);
        assert!(!dataset_bytes.is_empty());
        assert_eq!(
            request
                .element(tags::AFFECTED_SOP_CLASS_UID)
                .unwrap()
                .to_str()
                .unwrap()
                .trim_end_matches(['\0', ' ']),
            expected_class,
        );
        assert_eq!(
            request
                .element(tags::AFFECTED_SOP_INSTANCE_UID)
                .unwrap()
                .to_str()
                .unwrap()
                .trim_end_matches(['\0', ' ']),
            expected_instance,
        );

        let message_id = dimse_message_id(&request);
        let response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, expected_class),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
        ]);
        dimse_send_command(&mut association, pc_id, &response);
        let pdu = association.receive().unwrap();
        assert_eq!(pdu, dcmnorm_dimse::pdu::Pdu::ReleaseRQ);
        association
            .send(&dcmnorm_dimse::pdu::Pdu::ReleaseRP)
            .unwrap();
    });

    let results = store_scu(
        &addr.to_string(),
        &[path],
        StoreScuOptions {
            calling_ae_title: "UID-CHECK-SCU".to_owned(),
            called_ae_title: Some("UID-CHECK-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].status, 0);
    assert_eq!(results[0].sop_instance_uid, real_sop_instance);

    scp_handle.join().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn scp_default_passthrough_rejects_truncated_pixel_data_and_preserves_existing_file() {
    use dcmnorm_encoding::TransferSyntaxIndex;
    use dcmnorm_transcode::TransferSyntaxRegistry;

    let dir = unique_dimse_temp_dir("scp-truncated");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();

    let scp = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "TRUNC-SCP".to_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    let dest = format!("127.0.0.1:{}", scp.local_port());

    // First store a valid instance under this SOP Instance UID.
    let study_uid = "1.2.826.0.1.3680043.8.498.20001";
    let sop_uid = "1.2.826.0.1.3680043.8.498.20001.1";
    let (mut good_obj, expected_pixels) =
        synthetic_multiframe_u16_dimse_object(sop_uid, study_uid, VR::OW, 32, 32, 1);
    let good_path = dir.join("good.dcm");
    write_dicom_file(&mut good_obj, &good_path).unwrap();
    let res = store_scu(
        &dest,
        &[good_path],
        StoreScuOptions {
            calling_ae_title: "TRUNC-SCU".to_owned(),
            called_ae_title: Some("TRUNC-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(res[0].status, 0);
    let stored_path = cache_dir
        .join(format!("S_{study_uid}"))
        .join(format!("MG_{sop_uid}.dcm"));
    let original_bytes = fs::read(&stored_path).unwrap();

    // Now send (a) truncated native PixelData and (b) encapsulated PixelData missing (FFFE,E0DD).
    let sop_class = uids::DIGITAL_MAMMOGRAPHY_X_RAY_IMAGE_STORAGE_FOR_PRESENTATION;
    let ts_implicit = TransferSyntaxRegistry
        .get(uids::IMPLICIT_VR_LITTLE_ENDIAN)
        .unwrap();
    let ts_explicit = TransferSyntaxRegistry
        .get(uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .unwrap();
    let mut assoc = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("TRUNC-SCU")
        .called_ae_title("TRUNC-SCP")
        .max_pdu_length(16384)
        .with_presentation_context(sop_class, vec![uids::EXPLICIT_VR_LITTLE_ENDIAN.to_owned()])
        .with_presentation_context(sop_class, vec![uids::JPEGLS_LOSSLESS.to_owned()])
        .establish_with(&dest)
        .unwrap();
    let explicit_pc = assoc
        .presentation_contexts()
        .iter()
        .find(|pc| pc.transfer_syntax == uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .unwrap()
        .id;
    let encap_pc = assoc
        .presentation_contexts()
        .iter()
        .find(|pc| pc.transfer_syntax == uids::JPEGLS_LOSSLESS)
        .unwrap()
        .id;

    let mut header_bytes = Vec::new();
    let head_obj = InMemDicomObject::from_element_iter([
        DataElement::new(
            tags::SOP_CLASS_UID,
            VR::UI,
            PrimitiveValue::from(sop_class.to_owned()),
        ),
        DataElement::new(
            tags::SOP_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from(sop_uid.to_owned()),
        ),
        DataElement::new(
            tags::STUDY_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from(study_uid.to_owned()),
        ),
        DataElement::new(
            tags::SERIES_INSTANCE_UID,
            VR::UI,
            PrimitiveValue::from(format!("{study_uid}.1")),
        ),
        DataElement::new(
            tags::MODALITY,
            VR::CS,
            PrimitiveValue::from("MG".to_owned()),
        ),
    ]);
    head_obj
        .write_dataset_with_ts(&mut header_bytes, ts_explicit)
        .unwrap();

    // (a) Native PixelData declaring 1024 bytes, sending only 16 bytes.
    let mut trunc_native = header_bytes.clone();
    trunc_native.extend_from_slice(&0x7FE0u16.to_le_bytes());
    trunc_native.extend_from_slice(&0x0010u16.to_le_bytes());
    trunc_native.extend_from_slice(b"OB");
    trunc_native.extend_from_slice(&0u16.to_le_bytes());
    trunc_native.extend_from_slice(&1024u32.to_le_bytes());
    trunc_native.extend_from_slice(&[0xAA; 16]);

    // (b) Encapsulated PixelData with empty BOT + 1 fragment, missing SequenceDelimiter (FFFE,E0DD).
    let mut trunc_encap = header_bytes;
    trunc_encap.extend_from_slice(&0x7FE0u16.to_le_bytes());
    trunc_encap.extend_from_slice(&0x0010u16.to_le_bytes());
    trunc_encap.extend_from_slice(b"OB");
    trunc_encap.extend_from_slice(&0u16.to_le_bytes());
    trunc_encap.extend_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
    // Empty BOT item
    trunc_encap.extend_from_slice(&0xFFFEu16.to_le_bytes());
    trunc_encap.extend_from_slice(&0xE000u16.to_le_bytes());
    trunc_encap.extend_from_slice(&0u32.to_le_bytes());
    // One 4-byte fragment, no (FFFE,E0DD)
    trunc_encap.extend_from_slice(&0xFFFEu16.to_le_bytes());
    trunc_encap.extend_from_slice(&0xE000u16.to_le_bytes());
    trunc_encap.extend_from_slice(&4u32.to_le_bytes());
    trunc_encap.extend_from_slice(&[1, 2, 3, 4]);

    for (msg_id, pc_id, payload) in [
        (1u16, explicit_pc, trunc_native),
        (2u16, encap_pc, trunc_encap),
    ] {
        let cmd = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, sop_class),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x0001])),
            DataElement::new(tags::MESSAGE_ID, VR::US, dicom_value!(U16, [msg_id])),
            DataElement::new(tags::PRIORITY, VR::US, dicom_value!(U16, [0])),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0000]),
            ),
            DataElement::new(
                tags::AFFECTED_SOP_INSTANCE_UID,
                VR::UI,
                dicom_value!(Str, sop_uid),
            ),
        ]);
        let mut cmd_bytes = Vec::new();
        cmd.write_dataset_with_ts(&mut cmd_bytes, ts_implicit)
            .unwrap();
        assoc
            .send(&dcmnorm_dimse::pdu::Pdu::PData {
                data: vec![dcmnorm_dimse::pdu::PDataValue {
                    presentation_context_id: pc_id,
                    value_type: dcmnorm_dimse::pdu::PDataValueType::Command,
                    is_last: true,
                    data: cmd_bytes,
                }],
            })
            .unwrap();
        {
            let mut writer = assoc.send_pdata(pc_id);
            std::io::Write::write_all(&mut writer, &payload).unwrap();
            writer.finish().unwrap();
        }
        let rsp_pdu = assoc.receive().unwrap();
        let rsp_bytes = match rsp_pdu {
            dcmnorm_dimse::pdu::Pdu::PData { data } => {
                data.into_iter().flat_map(|v| v.data).collect::<Vec<u8>>()
            }
            other => panic!("expected C-STORE-RSP, got {other:?}"),
        };
        let rsp =
            InMemDicomObject::read_dataset_with_ts(rsp_bytes.as_slice(), ts_implicit).unwrap();
        assert_eq!(rsp.element(tags::STATUS).unwrap().uint16().unwrap(), 0xC000);
    }
    assoc.release().unwrap();

    // Original valid instance on disk must survive untouched.
    assert_eq!(fs::read(&stored_path).unwrap(), original_bytes);
    let stored = read_dicom_file(&stored_path).unwrap();
    assert_eq!(
        stored
            .element(tags::PIXEL_DATA)
            .unwrap()
            .to_bytes()
            .unwrap()
            .as_ref(),
        expected_pixels.as_slice()
    );

    scp.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn scp_rejects_invalid_storage_ts_at_startup_and_blocks_path_traversal() {
    let dir = unique_dimse_temp_dir("scp-security");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();

    // Invalid storage_transfer_syntax must fail immediately at start_scp().
    assert!(
        start_scp(
            0,
            cache_dir.clone(),
            empty_test_scp_handlers(),
            ScpOptions {
                ae_title: "BAD-TS-SCP".to_owned(),
                storage_transfer_syntax: Some("1.2.3.4.invalid".to_owned()),
                ..Default::default()
            },
        )
        .is_err(),
        "unknown storage_transfer_syntax should fail start_scp"
    );

    // A path traversal attempt in Modality is stored under a sanitized name inside cache_dir
    // (never outside it), with the data set unchanged.
    let scp = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "SEC-SCP".to_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    let dest = format!("127.0.0.1:{}", scp.local_port());

    let sop_uid = "1.2.826.0.1.3680043.8.498.20002.1";
    let (mut evil_obj, _) = synthetic_multiframe_u16_dimse_object(
        sop_uid,
        "1.2.826.0.1.3680043.8.498.20002",
        VR::OB,
        8,
        8,
        1,
    );
    evil_obj.put(DataElement::new(
        tags::MODALITY,
        VR::CS,
        PrimitiveValue::from("../../evil".to_owned()),
    ));
    let evil_path = dir.join("evil.dcm");
    write_dicom_file(&mut evil_obj, &evil_path).unwrap();

    let results = store_scu(
        &dest,
        &[evil_path],
        StoreScuOptions {
            calling_ae_title: "SEC-SCU".to_owned(),
            called_ae_title: Some("SEC-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].status, 0x0000);
    assert!(!dir.join(format!("evil_{sop_uid}.dcm")).exists());
    let stored = cache_dir
        .join("S_1.2.826.0.1.3680043.8.498.20002")
        .join(format!("____evil_{sop_uid}.dcm"));
    assert!(stored.exists(), "expected {}", stored.display());
    let stored_obj = read_dicom_file(&stored).unwrap();
    assert_eq!(
        stored_obj
            .element(tags::MODALITY)
            .unwrap()
            .to_str()
            .unwrap(),
        "../../evil"
    );

    scp.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn scp_stores_instances_whose_modality_and_uids_are_not_file_name_safe() {
    let dir = unique_dimse_temp_dir("scp-unsafe-names");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();
    let scp = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "NAMES-SCP".to_owned(),
            ..Default::default()
        },
    )
    .unwrap();
    let dest = format!("127.0.0.1:{}", scp.local_port());

    // (SOP Instance UID, Study Instance UID, Modality) as a sender might really send them.
    let cases = [
        (
            "1.2.826.0.1.3680043.8.498.20004..1",
            "1.2.826.0.1.3680043.8.498.20004",
            "CT\\PT",
        ),
        (
            "1.2.826.0.1.3680043.8.498.20004.2",
            "1.2.826.0.1.3680043.8.498.20004/x",
            "SR DOC",
        ),
        (
            "1.2.826.0.1.3680043.8.498.20004.3",
            "1.2.826.0.1.3680043.8.498.20004",
            "",
        ),
    ];
    let mut files = Vec::new();
    for (i, (sop, study, modality)) in cases.iter().enumerate() {
        let (mut obj, _) = synthetic_multiframe_u16_dimse_object(sop, study, VR::OB, 8, 8, 1);
        obj.put(DataElement::new(
            tags::MODALITY,
            VR::CS,
            PrimitiveValue::from((*modality).to_owned()),
        ));
        let path = dir.join(format!("in{i}.dcm"));
        write_dicom_file(&mut obj, &path).unwrap();
        files.push(path);
    }

    let results = store_scu(
        &dest,
        &files,
        StoreScuOptions {
            calling_ae_title: "NAMES-SCU".to_owned(),
            called_ae_title: Some("NAMES-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(results.len(), cases.len());
    for r in &results {
        assert_eq!(r.status, 0x0000, "{r:?}");
    }

    let study_dir = cache_dir.join("S_1.2.826.0.1.3680043.8.498.20004");
    let sop0 = scp_safe_path_component("1.2.826.0.1.3680043.8.498.20004..1", true);
    assert!(sop0.starts_with("1.2.826.0.1.3680043.8.498.20004_1_"));
    let expected = [
        (study_dir.join(format!("CT_PT_{sop0}.dcm")), 0usize),
        (
            cache_dir
                .join(format!(
                    "S_{}",
                    scp_safe_path_component("1.2.826.0.1.3680043.8.498.20004/x", true)
                ))
                .join("SR_DOC_1.2.826.0.1.3680043.8.498.20004.2.dcm"),
            1,
        ),
        (
            study_dir.join("UN_1.2.826.0.1.3680043.8.498.20004.3.dcm"),
            2,
        ),
    ];
    for (path, case) in &expected {
        assert!(path.exists(), "expected {}", path.display());
        assert_eq!(
            path.parent().unwrap().parent().unwrap(),
            cache_dir.as_path()
        );
        // The data set is stored exactly as sent: values unchanged.
        let obj = read_dicom_file(path).unwrap();
        let (sop, study, modality) = cases[*case];
        let get = |tag| {
            obj.element(tag)
                .unwrap()
                .to_str()
                .unwrap()
                .trim_end_matches(['\0', ' '])
                .to_owned()
        };
        assert_eq!(get(tags::SOP_INSTANCE_UID), sop);
        assert_eq!(get(tags::STUDY_INSTANCE_UID), study);
        assert_eq!(get(tags::MODALITY), modality);
    }

    scp.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn scp_on_the_fly_preserves_multiframe_empty_bot_and_ineligible_encapsulated_streams() {
    let dir = unique_dimse_temp_dir("scp-otf-fallback");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();

    // 1) Two-frame JPEG Baseline dataset whose first frame is split across two fragments with an
    //    empty BOT -> SCP with HTJ2K target must preserve the negotiated JPEG Baseline file cleanly.
    let study_uid = "1.2.826.0.1.3680043.8.498.20003";
    let sop_uid_split = "1.2.826.0.1.3680043.8.498.20003.1";
    let rgb_obj = read_dicom_file(fixture_path("rgb_planar.dcm")).unwrap();
    let jpeg_one =
        crate::dicom_io::transcode_dcmnorm_object_owned(rgb_obj.clone(), "1.2.840.10008.1.2.4.50")
            .unwrap();
    let dcmnorm_core::value::Value::PixelSequence(orig_seq) =
        jpeg_one.element(tags::PIXEL_DATA).unwrap().value()
    else {
        panic!("expected jpeg pixel sequence");
    };
    let frag_bytes = orig_seq.fragments()[0].clone();
    let mid = (frag_bytes.len() / 2) & !1;
    let mut split_obj = jpeg_one.clone();
    split_obj.meta_mut().media_storage_sop_instance_uid = sop_uid_split.to_owned();
    split_obj.put(DataElement::new(
        tags::SOP_INSTANCE_UID,
        VR::UI,
        PrimitiveValue::from(sop_uid_split.to_owned()),
    ));
    split_obj.put(DataElement::new(
        tags::STUDY_INSTANCE_UID,
        VR::UI,
        PrimitiveValue::from(study_uid.to_owned()),
    ));
    split_obj.put(DataElement::new(
        tags::MODALITY,
        VR::CS,
        PrimitiveValue::from("OT".to_owned()),
    ));
    split_obj.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        PrimitiveValue::from("2".to_owned()),
    ));
    split_obj.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        dcmnorm_core::value::Value::PixelSequence(dcmnorm_core::value::PixelFragmentSequence::new(
            Vec::new(), // empty BOT!
            vec![
                frag_bytes[..mid].to_vec(),
                frag_bytes[mid..].to_vec(),
                frag_bytes.clone(),
            ],
        )),
    ));
    let split_path = dir.join("split_empty_bot.dcm");
    write_dicom_file(&mut split_obj, &split_path).unwrap();
    let expected_input_fragments: Vec<Vec<u8>> = {
        let written = read_dicom_file(&split_path).unwrap();
        let dcmnorm_core::value::Value::PixelSequence(seq) =
            written.element(tags::PIXEL_DATA).unwrap().value()
        else {
            panic!("expected pixel sequence");
        };
        seq.fragments().iter().map(|f| f.to_vec()).collect()
    };

    let scp_htj2k = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "OTF-HTJ2K".to_owned(),
            storage_transfer_syntax: Some("1.2.840.10008.1.2.4.201".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let res = store_scu(
        &format!("127.0.0.1:{}", scp_htj2k.local_port()),
        &[split_path],
        StoreScuOptions {
            calling_ae_title: "OTF-SCU".to_owned(),
            called_ae_title: Some("OTF-HTJ2K".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(res[0].status, 0);
    let stored_split = read_dicom_file(
        cache_dir
            .join(format!("S_{study_uid}"))
            .join(format!("OT_{sop_uid_split}.dcm")),
    )
    .unwrap();
    assert_eq!(
        stored_split.meta().transfer_syntax().trim_end_matches('\0'),
        "1.2.840.10008.1.2.4.50"
    );
    let dcmnorm_core::value::Value::PixelSequence(stored_seq) =
        stored_split.element(tags::PIXEL_DATA).unwrap().value()
    else {
        panic!("expected pixel sequence");
    };
    assert!(
        stored_seq.offset_table().is_empty(),
        "empty Basic Offset Table must be preserved"
    );
    assert_eq!(
        stored_seq.fragments().len(),
        3,
        "all 3 fragments must be preserved intact"
    );
    for (idx, expected) in expected_input_fragments.iter().enumerate() {
        assert_eq!(
            stored_seq.fragments()[idx].as_slice(),
            expected.as_slice(),
            "stored fragment {idx} must match transmitted fragment byte-for-byte"
        );
    }
    scp_htj2k.stop();

    let _ = rgb_obj.meta();
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(feature = "jpeg-xl-codec")]
#[test]
fn scp_on_the_fly_falls_back_for_signed_htj2k_to_jxl() {
    let dir = unique_dimse_temp_dir("scp-otf-signed-jxl");
    let study_uid = "1.2.826.0.1.3680043.8.498.20003";
    // Signed 16-bit HTJ2K sent to SCP targeting JPEG XL Lossless (.110, unsigned-only):
    // must check metadata eligibility before consuming frame 0 and store HTJ2K passthrough cleanly.
    let sop_uid_signed = "1.2.826.0.1.3680043.8.498.20003.2";
    let (mut signed_native, _) =
        synthetic_multiframe_u16_dimse_object(sop_uid_signed, study_uid, VR::OW, 32, 32, 1);
    signed_native.put(DataElement::new(
        tags::PIXEL_REPRESENTATION,
        VR::US,
        PrimitiveValue::from(1u16),
    ));
    let signed_raw_path = dir.join("signed_raw.dcm");
    let signed_htj2k_path = dir.join("signed_htj2k.dcm");
    write_dicom_file(&mut signed_native, &signed_raw_path).unwrap();
    crate::dicom_io::transcode_dicom_file(
        &signed_raw_path,
        &signed_htj2k_path,
        "1.2.840.10008.1.2.4.201",
    )
    .unwrap();

    let cache_jxl = dir.join("cache_jxl");
    fs::create_dir_all(&cache_jxl).unwrap();
    let scp_jxl = start_scp(
        0,
        cache_jxl.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "OTF-JXL".to_owned(),
            storage_transfer_syntax: Some("1.2.840.10008.1.2.4.110".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let res2 = store_scu(
        &format!("127.0.0.1:{}", scp_jxl.local_port()),
        &[signed_htj2k_path],
        StoreScuOptions {
            calling_ae_title: "OTF-SCU".to_owned(),
            called_ae_title: Some("OTF-JXL".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(res2[0].status, 0);
    let stored_signed = read_dicom_file(
        cache_jxl
            .join(format!("S_{study_uid}"))
            .join(format!("MG_{sop_uid_signed}.dcm")),
    )
    .unwrap();
    assert_eq!(
        stored_signed
            .meta()
            .transfer_syntax()
            .trim_end_matches('\0'),
        "1.2.840.10008.1.2.4.201"
    );
    scp_jxl.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn store_scu_reencodes_implicit_in_explicit_recovered_file_and_bounds_unlimited_peer_pdu() {
    use dcmnorm_encoding::TransferSyntaxIndex;
    use dcmnorm_transcode::TransferSyntaxRegistry;

    let dir = unique_dimse_temp_dir("scu-implicit-in-explicit");
    let sop_class = uids::DIGITAL_MAMMOGRAPHY_X_RAY_IMAGE_STORAGE_FOR_PRESENTATION;
    let sop_uid = "1.2.826.0.1.3680043.8.498.20004.1";
    let study_uid = "1.2.826.0.1.3680043.8.498.20004";
    let ts_explicit = TransferSyntaxRegistry
        .get(uids::EXPLICIT_VR_LITTLE_ENDIAN)
        .unwrap();
    let ts_implicit = TransferSyntaxRegistry
        .get(uids::IMPLICIT_VR_LITTLE_ENDIAN)
        .unwrap();

    // Build a Part 10 file claiming Explicit VR LE in Group 0002 while encoding its dataset as
    // Implicit VR LE (exercises read_dicom_file's flexible recovery).
    let (obj, _) = synthetic_multiframe_u16_dimse_object(sop_uid, study_uid, VR::OB, 16, 16, 1);
    let mismatched_path = dir.join("implicit_in_explicit.dcm");
    {
        let mut f = fs::File::create(&mismatched_path).unwrap();
        obj.meta().write_to(&mut f).unwrap();
        obj.write_dataset_with_ts(&mut f, ts_implicit).unwrap();
    }

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let sop_class_owned = sop_class.to_owned();
    let scp_handle = std::thread::spawn(move || {
        let scp = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
            .ae_title("STRICT-SCP")
            .with_abstract_syntax(sop_class_owned.clone())
            .with_transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN);
        let (stream, _) = listener.accept().unwrap();
        let mut assoc = scp.establish(stream).unwrap();

        let (pc_id, request, dataset_bytes) = dimse_recv_command_with_data(&mut assoc);
        // Must parse strictly as Explicit VR LE (would fail if SCU raw-copied the Implicit bytes!).
        let parsed = InMemDicomObject::read_dataset_with_ts(dataset_bytes.as_slice(), ts_explicit)
            .expect("SCU must re-encode recovered implicit-in-explicit file as Explicit VR LE");
        assert_eq!(
            parsed
                .element(tags::SOP_INSTANCE_UID)
                .unwrap()
                .to_str()
                .unwrap()
                .trim(),
            sop_uid
        );

        let message_id = dimse_message_id(&request);
        let response = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                dicom_value!(Str, sop_class_owned),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, dicom_value!(U16, [0x8001])),
            DataElement::new(
                tags::MESSAGE_ID_BEING_RESPONDED_TO,
                VR::US,
                dicom_value!(U16, [message_id]),
            ),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                dicom_value!(U16, [0x0101]),
            ),
            DataElement::new(tags::STATUS, VR::US, dicom_value!(U16, [0x0000])),
        ]);
        dimse_send_command(&mut assoc, pc_id, &response);
        let pdu = assoc.receive().unwrap();
        assert_eq!(pdu, dcmnorm_dimse::pdu::Pdu::ReleaseRQ);
        assoc.send(&dcmnorm_dimse::pdu::Pdu::ReleaseRP).unwrap();
    });

    let res = store_scu(
        &addr.to_string(),
        &[mismatched_path],
        StoreScuOptions {
            calling_ae_title: "STRICT-SCU".to_owned(),
            called_ae_title: Some("STRICT-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(res[0].status, 0);
    scp_handle.join().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn scp_rejects_lossy_storage_targets_and_preserves_utf8_trailing_elements() {
    let dir = unique_dimse_temp_dir("scp-otf-lossy-and-utf8");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();

    // Lossy targets (JPEG-LS Near-Lossless .81, Classic J2K Lossy .91) must be rejected at startup.
    for lossy_uid in ["1.2.840.10008.1.2.4.81", "1.2.840.10008.1.2.4.91"] {
        let err = start_scp(
            0,
            cache_dir.clone(),
            empty_test_scp_handlers(),
            ScpOptions {
                ae_title: "LOSSY-SCP".to_owned(),
                storage_transfer_syntax: Some(lossy_uid.to_owned()),
                ..Default::default()
            },
        )
        .err()
        .expect("lossy storage transfer syntax must be rejected");
        assert!(
            !err.to_string().is_empty(),
            "expected descriptive rejection for {lossy_uid}"
        );
    }

    // Trailing text element after (7FE0,0010) encoded under ISO_IR 192 (UTF-8) must survive
    // SCP on-the-fly transcoding verbatim without reverting to ISO-IR 6.
    let study_uid = "1.2.826.0.1.3680043.8.498.30001";
    let sop_uid = "1.2.826.0.1.3680043.8.498.30001.1";
    let (mut obj, _) = synthetic_multiframe_u16_dimse_object(sop_uid, study_uid, VR::OW, 32, 32, 1);
    obj.put(DataElement::new(
        tags::SPECIFIC_CHARACTER_SET,
        VR::CS,
        PrimitiveValue::from("ISO_IR 192".to_owned()),
    ));
    let utf8_note = "Café — 日本語テスト";
    obj.put(DataElement::new(
        Tag(0x8001, 0x1010),
        VR::LO,
        PrimitiveValue::from(utf8_note.to_owned()),
    ));
    let in_path = dir.join("utf8_trailing.dcm");
    write_dicom_file(&mut obj, &in_path).unwrap();

    let scp = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "UTF8-SCP".to_owned(),
            storage_transfer_syntax: Some("1.2.840.10008.1.2.4.201".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let res = store_scu(
        &format!("127.0.0.1:{}", scp.local_port()),
        &[in_path],
        StoreScuOptions {
            calling_ae_title: "UTF8-SCU".to_owned(),
            called_ae_title: Some("UTF8-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(res[0].status, 0);
    let stored = read_dicom_file(
        cache_dir
            .join(format!("S_{study_uid}"))
            .join(format!("MG_{sop_uid}.dcm")),
    )
    .unwrap();
    assert_eq!(
        stored.meta().transfer_syntax().trim_end_matches('\0'),
        "1.2.840.10008.1.2.4.201"
    );
    assert_eq!(
        stored
            .element(Tag(0x8001, 0x1010))
            .unwrap()
            .to_str()
            .unwrap()
            .trim_end(),
        utf8_note
    );

    scp.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(feature = "jpeg-ls-codec")]
#[test]
fn scp_on_the_fly_jpegls_declines_16bit_allocated_8bit_stored() {
    let dir = unique_dimse_temp_dir("scp-otf-jpegls-16-8");
    let cache_dir = dir.join("cache");
    fs::create_dir_all(&cache_dir).unwrap();
    let study_uid = "1.2.826.0.1.3680043.8.498.20012";
    let sop_uid = "1.2.826.0.1.3680043.8.498.20012.1";
    let (mut obj, _) = synthetic_multiframe_u16_dimse_object(sop_uid, study_uid, VR::OW, 16, 16, 1);
    let expected_pixels: Vec<u16> = (0u16..256).map(|i| (i * 13 + 5) & 0x00ff).collect();
    obj.put(DataElement::new(
        tags::BITS_ALLOCATED,
        VR::US,
        PrimitiveValue::from(16u16),
    ));
    obj.put(DataElement::new(
        tags::BITS_STORED,
        VR::US,
        PrimitiveValue::from(8u16),
    ));
    obj.put(DataElement::new(
        tags::HIGH_BIT,
        VR::US,
        PrimitiveValue::from(7u16),
    ));
    obj.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OW,
        PrimitiveValue::U16(expected_pixels.clone().into()),
    ));
    let in_path = dir.join("u16_8bit_stored.dcm");
    write_dicom_file(&mut obj, &in_path).unwrap();

    let scp = start_scp(
        0,
        cache_dir.clone(),
        empty_test_scp_handlers(),
        ScpOptions {
            ae_title: "JLS-16-8".to_owned(),
            storage_transfer_syntax: Some("1.2.840.10008.1.2.4.80".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let res = store_scu(
        &format!("127.0.0.1:{}", scp.local_port()),
        &[in_path],
        StoreScuOptions {
            calling_ae_title: "JLS-SCU".to_owned(),
            called_ae_title: Some("JLS-16-8".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: None,
            on_log: None,
            cancel: None,
        },
    )
    .unwrap();
    assert_eq!(res[0].status, 0);
    let stored = read_dicom_file(
        cache_dir
            .join(format!("S_{study_uid}"))
            .join(format!("MG_{sop_uid}.dcm")),
    )
    .unwrap();
    assert_eq!(
        stored.meta().transfer_syntax().trim_end_matches('\0'),
        "1.2.840.10008.1.2.1",
        "16-bit allocated with <= 8 bits stored must fall back to native passthrough instead of mis-encoding with CharLS"
    );
    let stored_bytes = stored
        .element(tags::PIXEL_DATA)
        .unwrap()
        .to_bytes()
        .unwrap();
    let stored_pixels: Vec<u16> = stored_bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    assert_eq!(stored_pixels, expected_pixels);

    scp.stop();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn store_scu_cancel_terminates_large_streaming_send() {
    use std::io::Read;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let dir = unique_dimse_temp_dir("scu-cancel-mid-send");
    let sop_uid = "1.2.826.0.1.3680043.8.498.20099.1";
    let study_uid = "1.2.826.0.1.3680043.8.498.20099";
    // ~4 MiB native dataset so streaming spans >250 16 KiB PDUs and outlasts TCP send buffers.
    let (mut obj, _) =
        synthetic_multiframe_u16_dimse_object(sop_uid, study_uid, VR::OW, 512, 512, 8);
    let in_path = dir.join("large_cancel.dcm");
    write_dicom_file(&mut obj, &in_path).unwrap();

    let cancel = CancelSignal::new();
    let cancel_for_server = cancel.clone();
    let triggered = Arc::new(AtomicBool::new(false));
    let triggered_for_server = Arc::clone(&triggered);

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server_thread = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut assoc = dcmnorm_dimse::association::server::ServerAssociationOptions::new()
            .ae_title("SLOW-SCP")
            .max_pdu_length(16384)
            .with_abstract_syntax(uids::DIGITAL_MAMMOGRAPHY_X_RAY_IMAGE_STORAGE_FOR_PRESENTATION)
            .with_transfer_syntax(uids::EXPLICIT_VR_LITTLE_ENDIAN)
            .establish(stream)
            .unwrap();
        let dcmnorm_dimse::Incoming::Command {
            presentation_context_id,
            ..
        } = assoc.receive_command().unwrap()
        else {
            panic!("expected C-STORE-RQ command");
        };
        // Read just the first chunk of the dataset, then fire Abort cancellation while the SCU is
        // actively streaming through `std::io::copy` / `BoundedSendWriter`.
        let mut reader = assoc.receive_data_set_reader(presentation_context_id);
        let mut first_chunk = [0u8; 4096];
        let _ = reader.read(&mut first_chunk);
        triggered_for_server.store(true, Ordering::Release);
        cancel_for_server.request(CancelMode::Abort);
        // Drain slowly until the SCU aborts and closes the socket.
        let mut scratch = [0u8; 4096];
        while let Ok(n) = reader.read(&mut scratch) {
            if n == 0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    });

    let start = std::time::Instant::now();
    let err = store_scu(
        &format!("127.0.0.1:{port}"),
        &[in_path],
        StoreScuOptions {
            calling_ae_title: "CANCEL-SCU".to_owned(),
            called_ae_title: Some("SLOW-SCP".to_owned()),
            max_pdu_length: 16384,
            never_transcode: true,
            timeout: Some(std::time::Duration::from_secs(10)),
            on_log: None,
            cancel: Some(cancel),
        },
    )
    .expect_err("mid-send cancellation must abort store_scu");
    assert!(
        matches!(err, DimseError::Cancelled(CancelMode::Abort)),
        "expected DimseError::Cancelled(Abort), got {err:?}"
    );
    assert!(
        triggered.load(Ordering::Acquire),
        "server should have fired cancellation during dataset streaming"
    );
    assert!(
        start.elapsed() < std::time::Duration::from_secs(5),
        "cancellation must terminate promptly instead of looping"
    );

    let _ = server_thread.join();
    let _ = fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------------------------
// SCP dataset C-FIND (ScpOptions::dataset_find_sop_classes / ScpHandlers::on_find_dataset), the
// Modality Worklist SCU (find_scu_dataset) and provider-side matching (find_matching).
// ---------------------------------------------------------------------------------------------

/// A worklist provider: answers on_find_dataset with `find_matches` over its items, records each request; `fail`
/// answers every request with that status instead; `gate` holds the first answer until the test signals.
struct WorklistHandlers {
    items: Vec<InMemDicomObject>,
    requests: std::sync::Mutex<Vec<(String, String, String, InMemDicomObject)>>,
    study_calls: std::sync::Mutex<usize>,
    fail: Option<(u16, String)>,
    gate: std::sync::Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    /// Set when a gated call saw its request end (cancelled or timed out) while it waited.
    saw_ended: std::sync::atomic::AtomicBool,
}

impl WorklistHandlers {
    fn new(items: Vec<InMemDicomObject>) -> Self {
        Self {
            items,
            requests: std::sync::Mutex::new(Vec::new()),
            study_calls: std::sync::Mutex::new(0),
            fail: None,
            gate: std::sync::Mutex::new(None),
            saw_ended: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

impl ScpHandlers for WorklistHandlers {
    fn on_find(
        &self,
        _filter: &std::collections::HashMap<String, String>,
    ) -> Result<Vec<std::collections::HashMap<String, String>>, String> {
        *self.study_calls.lock().unwrap() += 1;
        Ok(vec![study_match("9.9.9")])
    }

    fn on_find_dataset(
        &self,
        request: &super::FindRequest<'_>,
    ) -> Result<super::FindOutcome, String> {
        self.requests.lock().unwrap().push((
            request.sop_class_uid.to_owned(),
            request.calling_ae_title.to_owned(),
            request.called_ae_title.to_owned(),
            request.identifier.clone(),
        ));
        if let Some(gate) = self.gate.lock().unwrap().take() {
            // Waits for the gate to open (or its sender to go), or for the request to end without this answer.
            let give_up = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while let Err(std::sync::mpsc::RecvTimeoutError::Timeout) =
                gate.recv_timeout(std::time::Duration::from_millis(20))
            {
                if request.ended.is_ended() {
                    self.saw_ended
                        .store(true, std::sync::atomic::Ordering::Release);
                    break;
                }
                if std::time::Instant::now() >= give_up {
                    break;
                }
            }
        }
        if let Some((status, comment)) = &self.fail {
            return Ok(super::FindOutcome::Failed {
                status: *status,
                error_comment: Some(comment.clone()),
            });
        }
        match super::find_matches(
            request.identifier,
            &self.items,
            &super::FindMatchOptions::default(),
        ) {
            Ok(matches) => Ok(super::FindOutcome::matches(matches)),
            Err(error) => Ok(super::FindOutcome::Failed {
                status: 0xA900,
                error_comment: Some(error.to_string()),
            }),
        }
    }

    fn on_move(
        &self,
        _study_instance_uid: &str,
        _move_destination_ae: &str,
    ) -> Result<bool, String> {
        Ok(false)
    }

    fn on_association_complete(
        &self,
        _stored_instances_by_study: &std::collections::HashMap<String, Vec<String>>,
    ) {
    }
}

fn worklist_entry(
    name: &str,
    patient_id: &str,
    modality: &str,
    station: &str,
    date: &str,
) -> InMemDicomObject {
    let mut code = InMemDicomObject::new_empty();
    code.put_str(tags::CODE_VALUE, VR::SH, "CTHEAD");
    code.put_str(tags::CODING_SCHEME_DESIGNATOR, VR::SH, "L");
    code.put_str(tags::CODE_MEANING, VR::LO, "CT head without contrast");
    let mut step = InMemDicomObject::new_empty();
    step.put_str(tags::MODALITY, VR::CS, modality);
    step.put_str(tags::SCHEDULED_STATION_AE_TITLE, VR::AE, station);
    step.put_str(tags::SCHEDULED_PROCEDURE_STEP_START_DATE, VR::DA, date);
    step.put_str(tags::SCHEDULED_PROCEDURE_STEP_START_TIME, VR::TM, "093000");
    step.put_str(tags::SCHEDULED_PROCEDURE_STEP_ID, VR::SH, "SPS-1");
    step.put(DataElement::new(
        tags::SCHEDULED_PROTOCOL_CODE_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![code]),
    ));
    let mut item = InMemDicomObject::new_empty();
    item.put_str(tags::SPECIFIC_CHARACTER_SET, VR::CS, "ISO_IR 192");
    item.put_str(tags::PATIENT_NAME, VR::PN, name);
    item.put_str(tags::PATIENT_ID, VR::LO, patient_id);
    item.put_str(tags::ACCESSION_NUMBER, VR::SH, format!("ACC-{patient_id}"));
    item.put_str(
        tags::STUDY_INSTANCE_UID,
        VR::UI,
        format!("1.2.826.0.1.3680043.10.1.{}", patient_id.len()),
    );
    item.put(DataElement::new(
        tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![step]),
    ));
    item
}

fn worklist_query(modality: &str, date: &str) -> InMemDicomObject {
    let mut step = InMemDicomObject::new_empty();
    step.put_str(tags::MODALITY, VR::CS, modality);
    step.put_str(tags::SCHEDULED_PROCEDURE_STEP_START_DATE, VR::DA, date);
    step.put_str(tags::SCHEDULED_STATION_AE_TITLE, VR::AE, "");
    step.put(DataElement::new(
        tags::SCHEDULED_PROTOCOL_CODE_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(Vec::<InMemDicomObject>::new()),
    ));
    let mut identifier = InMemDicomObject::new_empty();
    identifier.put_str(tags::PATIENT_NAME, VR::PN, "");
    identifier.put_str(tags::PATIENT_ID, VR::LO, "");
    identifier.put_str(tags::PATIENT_SEX, VR::CS, "");
    identifier.put(DataElement::new(
        tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![step]),
    ));
    identifier
}

fn worklist_scp(
    handlers: std::sync::Arc<WorklistHandlers>,
    logger: std::sync::Arc<MockLogger>,
) -> (DicomScp, PathBuf) {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-worklist-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();
    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers,
        ScpOptions {
            ae_title: "WL-SCP".to_owned(),
            on_log: Some(logger),
            dataset_find_sop_classes: vec![
                uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND.to_owned()
            ],
            ..Default::default()
        },
    )
    .unwrap();
    (scp, cache_dir)
}

fn worklist_scu_options(calling_ae: &str) -> FindScuOptions {
    FindScuOptions {
        calling_ae_title: calling_ae.to_owned(),
        called_ae_title: Some("WL-SCP".to_owned()),
        max_pdu_length: 16384,
        timeout: Some(std::time::Duration::from_secs(10)),
        on_log: None,
        cancel: None,
        ..Default::default()
    }
}

#[test]
fn scp_dataset_find_routes_a_worklist_query_with_its_sequences_and_answers_full_items() {
    let handlers = std::sync::Arc::new(WorklistHandlers::new(vec![
        worklist_entry("DOE^JANE", "P1", "CT", "CT1", "20261114"),
        worklist_entry("ROE^RICHARD", "P22", "MR", "MR1", "20261114"),
        worklist_entry("POE^ÉMILE", "P333", "CT", "CT2", "20261116"),
    ]));
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let (scp, cache_dir) = worklist_scp(handlers.clone(), logger.clone());
    let destination = format!("127.0.0.1:{}", scp.local_port());

    let matches = super::find_scu_dataset(
        &destination,
        &worklist_query("CT", "20261114-20261115"),
        super::FindInformationModel::ModalityWorklist,
        worklist_scu_options("CT-ROOM-1"),
    )
    .unwrap();
    assert_eq!(matches.len(), 1, "{matches:?}");
    let item: JsonValue = serde_json::from_str(&matches[0]).unwrap();
    assert_eq!(item["00100010"]["Value"][0]["Alphabetic"], "DOE^JANE");
    assert_eq!(item["00100020"]["Value"][0], "P1");
    // Asked for and absent from the item: returned empty (type 2).
    assert_eq!(item["00100040"]["vr"], "CS");
    assert!(item["00100040"].get("Value").is_none());
    // Not asked for: not returned.
    assert!(item.get("00080050").is_none(), "{item}");
    let step = &item["00400100"]["Value"][0];
    assert_eq!(step["00080060"]["Value"][0], "CT");
    assert_eq!(step["00400001"]["Value"][0], "CT1");
    // A nested sequence asked for with no items comes back whole.
    assert_eq!(
        step["00400008"]["Value"][0]["00080100"]["Value"][0],
        "CTHEAD"
    );
    assert!(
        step.get("00400009").is_none(),
        "ScheduledProcedureStepID was not asked for"
    );

    // The handler saw the SOP class, both AE titles and the nested keys.
    {
        let requests = handlers.requests.lock().unwrap();
        let (sop_class, calling, called, identifier) = &requests[0];
        assert_eq!(sop_class, uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND);
        assert_eq!(calling, "CT-ROOM-1");
        assert_eq!(called, "WL-SCP");
        let step = &identifier
            .get(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE)
            .unwrap()
            .items()
            .unwrap()[0];
        assert_eq!(step.get(tags::MODALITY).unwrap().to_str().unwrap(), "CT");
    }

    // Non-ASCII names go out (the item declares ISO_IR 192).
    let matches = super::find_scu_dataset(
        &destination,
        &worklist_query("CT", "20261116"),
        super::FindInformationModel::ModalityWorklist,
        worklist_scu_options("CT-ROOM-2"),
    )
    .unwrap();
    let item: JsonValue = serde_json::from_str(&matches[0]).unwrap();
    assert_eq!(item["00100010"]["Value"][0]["Alphabetic"], "POE^ÉMILE");

    // Study Root still goes to the study handler.
    let studies = find_scu(
        &destination,
        &std::collections::HashMap::from([("PatientID".to_owned(), "X".to_owned())]),
        worklist_scu_options("TEST-SCU"),
    )
    .unwrap();
    assert_eq!(studies.len(), 1);
    assert_eq!(*handlers.study_calls.lock().unwrap(), 1);
    assert_eq!(handlers.requests.lock().unwrap().len(), 2);

    let lines = wait_for(|| {
        let lines = logger.lines.lock().unwrap().clone();
        (lines
            .iter()
            .filter(|line| line.contains("released"))
            .count()
            >= 3)
            .then_some(lines)
    });
    let query_line = lines
        .iter()
        .find(|line| {
            line.starts_with("received C-FIND-RQ (message id 1); query key(s): [PatientName")
        })
        .unwrap_or_else(|| panic!("{lines:#?}"));
    assert!(
        query_line.contains("ScheduledProcedureStepSequence>Modality")
            && query_line.contains(uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND)
            && query_line.contains("calling AE \"CT-ROOM-1\""),
        "{query_line}"
    );
    assert!(
        !query_line.contains("2026"),
        "values must not be logged: {query_line}"
    );
    assert!(
        lines
            .iter()
            .any(|line| line == "sending C-FIND-RSP: 1 match(es), final status=0x0000"),
        "{lines:#?}"
    );
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

#[test]
fn scp_dataset_find_failure_status_and_error_comment_reach_the_requestor() {
    let mut handlers = WorklistHandlers::new(Vec::new());
    handlers.fail = Some((0xC000, "Modality Worklist is not enabled on this edge, and this text is longer than sixty-four characters".to_owned()));
    let handlers = std::sync::Arc::new(handlers);
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let (scp, cache_dir) = worklist_scp(handlers.clone(), logger);
    let implicit = uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned();
    let mwl = uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND;
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("MODALITY")
        .called_ae_title("WL-SCP")
        .with_presentation_context(mwl, vec![implicit.clone()])
        .read_timeout(std::time::Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let pc = context_id(&association, mwl);
    send_raw_find(&mut association, pc, mwl, 3, &worklist_query("CT", ""));
    let (matches, final_response) = receive_raw_find_responses(&mut association);
    assert!(matches.is_empty());
    assert_eq!(response_status(&final_response), 0xC000);
    let comment = final_response
        .element(tags::ERROR_COMMENT)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();
    assert!(
        comment.starts_with("Modality Worklist is not enabled") && comment.chars().count() <= 64,
        "{comment:?}"
    );

    // The SCU reports a failed worklist query as an error.
    let error = super::find_scu_dataset(
        &format!("127.0.0.1:{}", scp.local_port()),
        &worklist_query("CT", ""),
        super::FindInformationModel::ModalityWorklist,
        worklist_scu_options("MODALITY"),
    )
    .unwrap_err();
    assert!(error.to_string().contains("0xC000"), "{error}");
    association.release().unwrap();
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

#[test]
fn scp_dataset_find_invalid_key_is_a900_from_the_matcher() {
    let handlers = std::sync::Arc::new(WorklistHandlers::new(vec![worklist_entry(
        "DOE^JANE", "P1", "CT", "CT1", "20261114",
    )]));
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let (scp, cache_dir) = worklist_scp(handlers, logger);
    let error = super::find_scu_dataset(
        &format!("127.0.0.1:{}", scp.local_port()),
        &worklist_query("CT", "2026-11-14"),
        super::FindInformationModel::ModalityWorklist,
        worklist_scu_options("MODALITY"),
    )
    .unwrap_err();
    assert!(error.to_string().contains("0xA900"), "{error}");
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

#[test]
fn scp_dataset_find_c_cancel_ends_it_with_fe00_and_the_association_stays_usable() {
    let mut handlers = WorklistHandlers::new(vec![
        worklist_entry("A^A", "P1", "CT", "CT1", "20261114"),
        worklist_entry("B^B", "P2", "CT", "CT1", "20261114"),
    ]);
    let (release_handler, gate) = std::sync::mpsc::channel();
    handlers.gate = std::sync::Mutex::new(Some(gate));
    let handlers = std::sync::Arc::new(handlers);
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let (scp, cache_dir) = worklist_scp(handlers.clone(), logger);
    let implicit = uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned();
    let mwl = uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND;
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("MODALITY")
        .called_ae_title("WL-SCP")
        .with_presentation_context(mwl, vec![implicit.clone()])
        .read_timeout(std::time::Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let pc = context_id(&association, mwl);
    send_raw_find(&mut association, pc, mwl, 5, &worklist_query("CT", ""));
    wait_for(|| (!handlers.requests.lock().unwrap().is_empty()).then_some(()));
    send_raw_cancel(&mut association, pc, 5);
    std::thread::sleep(std::time::Duration::from_millis(100));
    // The handler may already have stopped waiting (it is told the request ended).
    let _ = release_handler.send(());
    let (matches, final_response) = receive_raw_find_responses(&mut association);
    assert!(matches.is_empty(), "{matches:?}");
    assert_eq!(response_status(&final_response), 0xFE00);

    // The same association answers the next query in full.
    send_raw_find(&mut association, pc, mwl, 6, &worklist_query("CT", ""));
    let mut count = 0;
    loop {
        let response = receive_raw_command(&mut association);
        let status = response_status(&response);
        if status != 0xFF00 && status != 0xFF01 {
            assert_eq!(status, 0x0000);
            break;
        }
        association.receive_data_set().unwrap();
        count += 1;
    }
    assert_eq!(count, 2);
    association.release().unwrap();
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

#[test]
fn scp_dataset_find_unencodable_match_ends_the_query_with_c000_not_success() {
    let mut unencodable = worklist_entry("A^A", "P2", "CT", "CT1", "20261114");
    // An explicit empty SpecificCharacterSet is the default repertoire: this name cannot be encoded.
    unencodable.put_str(tags::SPECIFIC_CHARACTER_SET, VR::CS, "");
    unencodable.put_str(tags::PATIENT_NAME, VR::PN, "张^伟");
    let handlers = std::sync::Arc::new(WorklistHandlers::new(vec![
        worklist_entry("DOE^JANE", "P1", "CT", "CT1", "20261114"),
        unencodable,
    ]));
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let (scp, cache_dir) = worklist_scp(handlers, logger.clone());
    let error = super::find_scu_dataset(
        &format!("127.0.0.1:{}", scp.local_port()),
        &worklist_query("CT", ""),
        super::FindInformationModel::ModalityWorklist,
        worklist_scu_options("MODALITY"),
    )
    .unwrap_err();
    assert!(error.to_string().contains("0xC000"), "{error}");
    let lines = wait_for(|| {
        let lines = logger.lines.lock().unwrap().clone();
        lines
            .iter()
            .any(|line| line.starts_with("sending C-FIND-RSP"))
            .then_some(lines)
    });
    assert!(
        lines
            .iter()
            .any(|line| line == "sending C-FIND-RSP: 1 match(es), final status=0xC000"),
        "{lines:#?}"
    );
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

#[test]
fn scp_dataset_find_fragments_a_large_match_to_the_peers_max_pdu() {
    let mut entry = worklist_entry("DOE^JANE", "P1", "CT", "CT1", "20261114");
    // ~30 KiB of protocol codes in one Scheduled Procedure Step, over the SCU's 16 KiB max PDU.
    let codes: Vec<InMemDicomObject> = (0..400)
        .map(|index| {
            let mut code = InMemDicomObject::new_empty();
            code.put_str(tags::CODE_VALUE, VR::SH, format!("CODE{index:05}"));
            code.put_str(tags::CODING_SCHEME_DESIGNATOR, VR::SH, "L");
            code.put_str(
                tags::CODE_MEANING,
                VR::LO,
                format!("Protocol code number {index:05} with a long meaning text"),
            );
            code
        })
        .collect();
    let mut step = entry
        .get(tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE)
        .unwrap()
        .items()
        .unwrap()[0]
        .clone();
    step.put(DataElement::new(
        tags::SCHEDULED_PROTOCOL_CODE_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(codes),
    ));
    entry.put(DataElement::new(
        tags::SCHEDULED_PROCEDURE_STEP_SEQUENCE,
        VR::SQ,
        dcmnorm_core::value::DataSetSequence::from(vec![step]),
    ));
    let handlers = std::sync::Arc::new(WorklistHandlers::new(vec![entry]));
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let (scp, cache_dir) = worklist_scp(handlers, logger);
    let matches = super::find_scu_dataset(
        &format!("127.0.0.1:{}", scp.local_port()),
        &worklist_query("CT", ""),
        super::FindInformationModel::ModalityWorklist,
        worklist_scu_options("MODALITY"),
    )
    .unwrap();
    assert_eq!(matches.len(), 1);
    assert!(matches[0].len() > 20_000, "{}", matches[0].len());
    let item: JsonValue = serde_json::from_str(&matches[0]).unwrap();
    assert_eq!(
        item["00400100"]["Value"][0]["00400008"]["Value"]
            .as_array()
            .unwrap()
            .len(),
        400
    );
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

#[test]
fn scp_dataset_find_non_ascii_error_comment_still_sends_the_failure_status() {
    let mut handlers = WorklistHandlers::new(Vec::new());
    handlers.fail = Some((0xC001, "查询失败: backend \\ down".to_owned()));
    let handlers = std::sync::Arc::new(handlers);
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let (scp, cache_dir) = worklist_scp(handlers, logger);
    let implicit = uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned();
    let mwl = uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND;
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("MODALITY")
        .called_ae_title("WL-SCP")
        .with_presentation_context(mwl, vec![implicit])
        .read_timeout(std::time::Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let pc = context_id(&association, mwl);
    send_raw_find(&mut association, pc, mwl, 3, &worklist_query("CT", ""));
    let (matches, final_response) = receive_raw_find_responses(&mut association);
    assert!(matches.is_empty());
    assert_eq!(response_status(&final_response), 0xC001);
    let comment = final_response
        .element(tags::ERROR_COMMENT)
        .unwrap()
        .to_str()
        .unwrap()
        .trim()
        .to_owned();
    assert_eq!(comment, "????: backend ? down");
    association.release().unwrap();
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

/// A C-CANCEL-RQ while on_find_dataset is still running ends the request with 0xFE00 right away (the handler is
/// still blocked), and the handler's late answer sends nothing on the association.
#[test]
fn scp_dataset_find_c_cancel_is_answered_while_the_handler_is_still_running() {
    let mut handlers = WorklistHandlers::new(vec![
        worklist_entry("A^A", "P1", "CT", "CT1", "20261114"),
        worklist_entry("B^B", "P2", "CT", "CT1", "20261114"),
    ]);
    let (release_handler, gate) = std::sync::mpsc::channel();
    handlers.gate = std::sync::Mutex::new(Some(gate));
    let handlers = std::sync::Arc::new(handlers);
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let (scp, cache_dir) = worklist_scp(handlers.clone(), logger);
    let implicit = uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned();
    let mwl = uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND;
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("MODALITY")
        .called_ae_title("WL-SCP")
        .with_presentation_context(mwl, vec![implicit])
        .read_timeout(std::time::Duration::from_secs(5))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let pc = context_id(&association, mwl);
    send_raw_find(&mut association, pc, mwl, 5, &worklist_query("CT", ""));
    wait_for(|| (!handlers.requests.lock().unwrap().is_empty()).then_some(()));
    send_raw_cancel(&mut association, pc, 5);
    // The handler is still blocked on its gate: the 0xFE00 must not wait for it.
    let started = std::time::Instant::now();
    let (matches, final_response) = receive_raw_find_responses(&mut association);
    assert!(matches.is_empty(), "{matches:?}");
    assert_eq!(response_status(&final_response), 0xFE00);
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "{:?}",
        started.elapsed()
    );

    // The handler is told its request ended, so it can stop waiting on its own.
    wait_for(|| {
        handlers
            .saw_ended
            .load(std::sync::atomic::Ordering::Acquire)
            .then_some(())
    });

    // Whatever the first call answered (two matches) is discarded; query again: exactly this query's
    // responses arrive.
    let _ = release_handler.send(());
    std::thread::sleep(std::time::Duration::from_millis(200));
    send_raw_find(&mut association, pc, mwl, 6, &worklist_query("CT", ""));
    let mut count = 0;
    loop {
        let response = receive_raw_command(&mut association);
        assert_eq!(
            response
                .element(tags::MESSAGE_ID_BEING_RESPONDED_TO)
                .unwrap()
                .to_int::<u16>()
                .unwrap(),
            6
        );
        let status = response_status(&response);
        if status != 0xFF00 && status != 0xFF01 {
            assert_eq!(status, 0x0000);
            break;
        }
        association.receive_data_set().unwrap();
        count += 1;
    }
    assert_eq!(count, 2);
    association.release().unwrap();
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

/// A handler that never answers is given up on after the idle timeout: 0xC000, and the association is not held.
#[test]
fn scp_dataset_find_handler_that_never_answers_times_out_with_c000() {
    let mut handlers = WorklistHandlers::new(Vec::new());
    let (_keep_gate_closed, gate) = std::sync::mpsc::channel();
    handlers.gate = std::sync::Mutex::new(Some(gate));
    let handlers = std::sync::Arc::new(handlers);
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-worklist-timeout-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();
    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers,
        ScpOptions {
            ae_title: "WL-SCP".to_owned(),
            idle_timeout: std::time::Duration::from_millis(600),
            dataset_find_sop_classes: vec![
                uids::MODALITY_WORKLIST_INFORMATION_MODEL_FIND.to_owned()
            ],
            ..Default::default()
        },
    )
    .unwrap();
    let started = std::time::Instant::now();
    let error = super::find_scu_dataset(
        &format!("127.0.0.1:{}", scp.local_port()),
        &worklist_query("CT", ""),
        super::FindInformationModel::ModalityWorklist,
        worklist_scu_options("MODALITY"),
    )
    .unwrap_err();
    assert!(error.to_string().contains("0xC000"), "{error}");
    assert!(
        started.elapsed() < std::time::Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
    scp.stop();
    fs::remove_dir_all(&cache_dir).ok();
}

/// A zero-length bulk attribute (`{"vr":"OB"}`, what the writer emits) is an ordinary empty return key.
#[test]
fn find_matches_json_accepts_a_zero_length_bulk_return_key() {
    let matches = super::find_matches_json(
        r#"{"00100020":{"vr":"LO"},"00420011":{"vr":"OB"}}"#,
        &[r#"{"00100020":{"vr":"LO","Value":["P1"]}}"#.to_owned()],
        &super::FindMatchOptions::default(),
    )
    .unwrap();
    assert_eq!(matches.len(), 1);
    let found = super::dataset_from_standard_json(&matches[0]).unwrap();
    assert!(found.get(Tag(0x0042, 0x0011)).is_some(), "{}", matches[0]);
}

/// How the samples of a colour image are laid out must not change what it shows once compressed.
#[test]
fn colour_in_every_layout_looks_the_same_in_every_transfer_syntax() {
    const SIDE: usize = 32;
    let rgb = |at: usize| {
        let (x, y) = ((at % SIDE) as f64, (at / SIDE) as f64);
        [40.0 + 5.0 * x, 60.0 + 4.0 * y, 200.0 - 2.0 * x - 2.0 * y]
    };
    let ybr = |at: usize| {
        let [r, g, b] = rgb(at);
        let y = 0.299 * r + 0.587 * g + 0.114 * b;
        [y, 128.0 + (b - y) / 1.772, 128.0 + (r - y) / 1.402]
    };
    let options = RenderPipelineOptions::default();
    let mut interleaved = std::collections::HashMap::new();
    for (photometric, pixel) in [
        ("RGB", &rgb as &dyn Fn(usize) -> [f64; 3]),
        ("YBR_FULL", &ybr),
    ] {
        for planar in [0u16, 1] {
            let data: Vec<u8> = (0..3 * SIDE * SIDE)
                .map(|at| match planar {
                    0 => pixel(at / 3)[at % 3],
                    _ => pixel(at % (SIDE * SIDE))[at / (SIDE * SIDE)],
                })
                .map(|value| value.round() as u8)
                .collect();
            let number =
                |tag, value: u16| DataElement::new(tag, VR::US, PrimitiveValue::from(value));
            let object = InMemDicomObject::from_element_iter([
                DataElement::new(
                    tags::SOP_CLASS_UID,
                    VR::UI,
                    PrimitiveValue::from("1.2.840.10008.5.1.4.1.1.7.4"),
                ),
                DataElement::new(
                    tags::SOP_INSTANCE_UID,
                    VR::UI,
                    PrimitiveValue::from("2.25.1"),
                ),
                DataElement::new(
                    tags::PHOTOMETRIC_INTERPRETATION,
                    VR::CS,
                    PrimitiveValue::from(photometric),
                ),
                number(tags::SAMPLES_PER_PIXEL, 3),
                number(tags::PLANAR_CONFIGURATION, planar),
                number(tags::ROWS, SIDE as u16),
                number(tags::COLUMNS, SIDE as u16),
                number(tags::BITS_ALLOCATED, 8),
                number(tags::BITS_STORED, 8),
                number(tags::HIGH_BIT, 7),
                number(tags::PIXEL_REPRESENTATION, 0),
                DataElement::new(tags::PIXEL_DATA, VR::OB, PrimitiveValue::from(data)),
            ]);
            let bytes =
                super::write_dataset_as_dicom_bytes(object, uids::EXPLICIT_VR_LITTLE_ENDIAN);
            let object = super::read_dicom_bytes(bytes.unwrap()).unwrap();
            for syntax in super::list_transfer_syntax_support() {
                let encodes = syntax.encapsulated_pixel_data && syntax.can_encode_pixel_data;
                // Our HEVC encoder is a command that need not be there.
                if !encodes || syntax.uid.ends_with(".4.107") || syntax.uid.ends_with(".4.108") {
                    continue;
                }
                let what = format!("{photometric}, planar {planar}, to {}", syntax.uid);
                let encoded = match super::transcode_dcmnorm_object(&object, &syntax.uid) {
                    Ok(encoded) => encoded,
                    // Pictures of this size are too small for MPEG-2 High Level.
                    Err(_) if syntax.uid.ends_with(".4.101") => continue,
                    Err(error) => panic!("{what}: {error}"),
                };
                let seen = super::render_dicom_frame_pixels(&encoded, &options).unwrap();
                let off = (0..3 * SIDE * SIDE)
                    .map(|at| (f64::from(seen.bytes[at]) - rgb(at / 3)[at % 3]).abs())
                    .sum::<f64>()
                    / (3 * SIDE * SIDE) as f64;
                // YBR_FULL in the others is read back as RGB, however it was laid out.
                if photometric == "RGB" || syntax.uid.ends_with(".4.50") {
                    assert!(off < 10.0, "{what}: {off}");
                }
                let first = interleaved.entry((photometric, syntax.uid.clone()));
                // JPEG-LS takes planes one after the other, which loses other details.
                let first = first.or_insert_with(|| seen.bytes.clone());
                let far = first
                    .iter()
                    .zip(&seen.bytes)
                    .any(|(a, b)| a.abs_diff(*b) > 8);
                assert!(!far, "{what}: not as with interleaved samples");
            }
        }
    }
}

/// Answers `on_find_page` with `pages` of one match each, or fails at page `fail_at`. The cursor is the page number.
struct PagedFindHandlers {
    pages: usize,
    fail_at: Option<usize>,
    cursors: std::sync::Mutex<Vec<Option<String>>>,
    /// If set, every page but the first waits for a message.
    gate: Option<std::sync::Mutex<std::sync::mpsc::Receiver<()>>>,
}

impl ScpHandlers for PagedFindHandlers {
    fn on_find(
        &self,
        _filter: &std::collections::HashMap<String, String>,
    ) -> Result<Vec<std::collections::HashMap<String, String>>, String> {
        panic!("the SCP calls on_find_page");
    }

    fn on_find_page(
        &self,
        request: &super::FindPageRequest<'_>,
    ) -> Result<super::FindPage, String> {
        assert_eq!(request.association.calling_ae_title, "ARCHIVE");
        assert_eq!(request.filter["PatientID"], "A*");
        let page: usize = request.cursor.map_or(0, |cursor| cursor.parse().unwrap());
        if let Some(gate) = self.gate.as_ref().filter(|_| page > 0) {
            gate.lock()
                .unwrap()
                .recv_timeout(std::time::Duration::from_secs(10))
                .unwrap();
        }
        self.cursors
            .lock()
            .unwrap()
            .push(request.cursor.map(str::to_owned));
        if self.fail_at == Some(page) {
            return Err("index unavailable".to_owned());
        }
        Ok(super::FindPage {
            matches: vec![study_match(&format!("1.2.{}", page + 1))],
            next: (page + 1 < self.pages).then(|| (page + 1).to_string()),
            ..Default::default()
        })
    }

    fn on_move(&self, _study: &str, _destination: &str) -> Result<bool, String> {
        Ok(false)
    }

    fn on_association_complete(&self, _stored: &std::collections::HashMap<String, Vec<String>>) {}
}

/// Starts an SCP over `handlers`, sends it one Study Root C-FIND (message id 1) and hands the association to `run`.
/// Returns the SCP's log once the association has ended.
fn with_paged_find(
    handlers: std::sync::Arc<PagedFindHandlers>,
    run: impl FnOnce(dcmnorm_dimse::ClientAssociation<std::net::TcpStream>, u8),
) -> Vec<String> {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-paged-find-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers,
        ScpOptions {
            ae_title: "TEST-SCP".to_owned(),
            on_log: Some(logger.clone()),
            ..Default::default()
        },
    )
    .unwrap();
    let study_root = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("ARCHIVE")
        .called_ae_title("TEST-SCP")
        .with_presentation_context(study_root, vec![uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned()])
        .read_timeout(std::time::Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let pc_id = context_id(&association, study_root);
    send_raw_find(
        &mut association,
        pc_id,
        study_root,
        1,
        &study_identifier("A*"),
    );
    run(association, pc_id);
    let log = wait_for(|| {
        let lines = logger.lines.lock().unwrap();
        lines
            .iter()
            .any(|line| line.contains("ended with no C-STORE"))
            .then(|| lines.clone())
    });
    scp.stop();
    fs::remove_dir_all(&cache_dir).unwrap();
    log
}

/// The next C-FIND-RSP, which must be a match, and its StudyInstanceUID.
fn receive_one_match(
    association: &mut dcmnorm_dimse::ClientAssociation<std::net::TcpStream>,
) -> String {
    assert_eq!(response_status(&receive_raw_command(association)), 0xFF00);
    let data = association.receive_data_set().unwrap();
    InMemDicomObject::read_dataset_with_ts(data.as_slice(), dimse_implicit_vr_le())
        .unwrap()
        .element(tags::STUDY_INSTANCE_UID)
        .unwrap()
        .to_str()
        .unwrap()
        .trim_end_matches(['\0', ' '])
        .to_owned()
}

#[test]
fn scp_sends_each_find_page_before_asking_for_the_next() {
    let (open, gate) = std::sync::mpsc::channel();
    let handlers = std::sync::Arc::new(PagedFindHandlers {
        pages: 3,
        fail_at: None,
        cursors: std::sync::Mutex::new(Vec::new()),
        gate: Some(std::sync::Mutex::new(gate)),
    });
    let log = with_paged_find(handlers.clone(), |mut association, _| {
        // Each match arrives while the handler still waits for permission to answer the next page.
        assert_eq!(receive_one_match(&mut association), "1.2.1");
        open.send(()).unwrap();
        assert_eq!(receive_one_match(&mut association), "1.2.2");
        open.send(()).unwrap();
        let (matches, last) = receive_raw_find_responses(&mut association);
        assert_eq!(matches, ["1.2.3"]);
        assert_eq!(response_status(&last), 0x0000);
        association.release().unwrap();
    });
    assert_eq!(
        *handlers.cursors.lock().unwrap(),
        [None, Some("1".to_owned()), Some("2".to_owned())]
    );
    assert!(log
        .iter()
        .any(|line| line == "sending C-FIND-RSP: 3 match(es), final status=0x0000"));
}

#[test]
fn scp_asks_for_no_further_find_page_after_a_cancel() {
    let (open, gate) = std::sync::mpsc::channel();
    let handlers = std::sync::Arc::new(PagedFindHandlers {
        pages: 100,
        fail_at: None,
        cursors: std::sync::Mutex::new(Vec::new()),
        gate: Some(std::sync::Mutex::new(gate)),
    });
    with_paged_find(handlers.clone(), |mut association, pc_id| {
        assert_eq!(receive_one_match(&mut association), "1.2.1");
        send_raw_cancel(&mut association, pc_id, 1);
        std::thread::sleep(std::time::Duration::from_millis(200));
        open.send(()).unwrap();
        let (matches, last) = receive_raw_find_responses(&mut association);
        assert!(matches.is_empty(), "matches after the cancel: {matches:?}");
        assert_eq!(response_status(&last), 0xFE00);
        association.release().unwrap();
    });
    // The second page may already have been asked for when the cancel arrived.
    assert!(handlers.cursors.lock().unwrap().len() <= 2);
}

#[test]
fn scp_asks_for_no_further_find_page_after_a_release() {
    let (open, gate) = std::sync::mpsc::channel();
    let handlers = std::sync::Arc::new(PagedFindHandlers {
        pages: 100,
        fail_at: None,
        cursors: std::sync::Mutex::new(Vec::new()),
        gate: Some(std::sync::Mutex::new(gate)),
    });
    let log = with_paged_find(handlers.clone(), |mut association, _| {
        assert_eq!(receive_one_match(&mut association), "1.2.1");
        association
            .send(&dcmnorm_dimse::pdu::Pdu::ReleaseRQ)
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(200));
        for _ in 0..3 {
            let _ = open.send(());
        }
        drop(open);
        let (matches, last) = receive_raw_find_responses(&mut association);
        assert!(matches.is_empty(), "matches after the release: {matches:?}");
        assert_eq!(response_status(&last), 0xFE00);
        assert!(matches!(
            association.receive().unwrap(),
            dcmnorm_dimse::pdu::Pdu::ReleaseRP
        ));
    });
    // The second page may already have been asked for when the release arrived.
    assert!(handlers.cursors.lock().unwrap().len() <= 2);
    assert!(
        log.iter().any(|line| line
            == "the requestor released the association during C-FIND, after 1 match(es) had been sent"),
        "{log:?}"
    );
}

#[test]
fn scp_answers_a_failure_after_the_find_pages_already_sent() {
    let handlers = std::sync::Arc::new(PagedFindHandlers {
        pages: 3,
        fail_at: Some(1),
        cursors: std::sync::Mutex::new(Vec::new()),
        gate: None,
    });
    with_paged_find(handlers, |mut association, _| {
        let (matches, last) = receive_raw_find_responses(&mut association);
        assert_eq!(matches, ["1.2.1"]);
        assert_eq!(response_status(&last), 0xC000);
        association.release().unwrap();
    });
}

#[test]
fn scp_log_says_when_the_requestor_left_during_a_find() {
    for abort in [false, true] {
        let (open, gate) = std::sync::mpsc::channel();
        let handlers = std::sync::Arc::new(PagedFindHandlers {
            pages: 100,
            fail_at: None,
            cursors: std::sync::Mutex::new(Vec::new()),
            gate: Some(std::sync::Mutex::new(gate)),
        });
        let log = with_paged_find(handlers.clone(), |mut association, _| {
            assert_eq!(receive_one_match(&mut association), "1.2.1");
            if abort {
                association.abort().unwrap();
            } else {
                drop(association);
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
            open.send(()).unwrap();
        });
        let expected = if abort {
            "closed: aborted by the requestor during C-FIND, after 1 match(es) had been sent"
        } else {
            "closed: the requestor closed the connection during C-FIND, after 1 match(es) had been sent"
        };
        assert!(
            log.iter().any(|line| line.ends_with(expected)),
            "no {expected:?} in {log:?}"
        );
        // The second page may already have been asked for when it left.
        assert!(
            handlers.cursors.lock().unwrap().len() <= 2,
            "no page is asked for once the requestor is gone"
        );
    }
}

/// Two pages of made-up studies; records the level it was asked for.
struct PatientFindHandlers {
    as_given: bool,
    levels: std::sync::Mutex<Vec<String>>,
}

impl ScpHandlers for PatientFindHandlers {
    fn on_find(
        &self,
        _filter: &std::collections::HashMap<String, String>,
    ) -> Result<Vec<std::collections::HashMap<String, String>>, String> {
        panic!("the SCP calls on_find_page");
    }

    fn on_find_page(
        &self,
        request: &super::FindPageRequest<'_>,
    ) -> Result<super::FindPage, String> {
        self.levels.lock().unwrap().push(request.level.to_owned());
        let study = |uid: &str, id: &str, name: &str, born: &str| {
            [
                ("QueryRetrieveLevel", "STUDY"),
                ("StudyInstanceUID", uid),
                ("StudyDate", "20200101"),
                ("PatientID", id),
                ("PatientName", name),
                ("PatientBirthDate", born),
            ]
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .into_iter()
            .collect()
        };
        let first = request.cursor.is_none();
        let mut other_issuer: std::collections::HashMap<String, String> =
            study("1.2.8", "P1", "TEST^ELSEWHERE", "19900101");
        other_issuer.insert("IssuerOfPatientID".to_owned(), "SITE-B".to_owned());
        Ok(super::FindPage {
            matches: if first {
                vec![
                    study("1.2.1", "P1", "TEST^ONE", "19700101"),
                    study("1.2.2", "P1", "Test^One^^", "19700101"),
                    study("1.2.3", "P2", "TEST^TWO", "19800101"),
                    study("1.2.4", "", "TEST^NOID", ""),
                ]
            } else {
                vec![
                    study("1.2.5", "P1", "TEST^ONE", "19700101"),
                    study("1.2.6", "P1", "TEST^MARRIED", "19700101"),
                    study("1.2.7", "", "TEST^NOID", ""),
                    other_issuer,
                ]
            },
            next: first.then(|| "1".to_owned()),
            as_given: self.as_given,
            ..Default::default()
        })
    }

    fn on_move(&self, _study: &str, _destination: &str) -> Result<bool, String> {
        Ok(false)
    }

    fn on_association_complete(&self, _stored: &std::collections::HashMap<String, Vec<String>>) {}
}

/// The matches and the final response of one C-FIND of `sop_class` at `level`, and the levels the handler was given.
fn patient_find(
    sop_class: &str,
    level: Option<&str>,
    as_given: bool,
) -> (Vec<InMemDicomObject>, InMemDicomObject, Vec<String>) {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-patient-find-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();
    let handlers = std::sync::Arc::new(PatientFindHandlers {
        as_given,
        levels: std::sync::Mutex::new(Vec::new()),
    });
    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers.clone(),
        ScpOptions::default(),
    )
    .unwrap();
    let mut association = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("ARCHIVE")
        .with_presentation_context(sop_class, vec![uids::IMPLICIT_VR_LITTLE_ENDIAN.to_owned()])
        .read_timeout(std::time::Duration::from_secs(10))
        .establish_with(&format!("127.0.0.1:{}", scp.local_port()))
        .unwrap();
    let pc_id = context_id(&association, sop_class);
    let mut identifier = InMemDicomObject::new_empty();
    if let Some(level) = level {
        identifier.put_str(tags::QUERY_RETRIEVE_LEVEL, VR::CS, level);
    }
    identifier.put_str(tags::PATIENT_ID, VR::LO, "*");
    send_raw_find(&mut association, pc_id, sop_class, 1, &identifier);
    let mut matches = Vec::new();
    let last = loop {
        let response = receive_raw_command(&mut association);
        if response_status(&response) != 0xFF00 {
            break response;
        }
        let data = association.receive_data_set().unwrap();
        matches.push(
            InMemDicomObject::read_dataset_with_ts(data.as_slice(), dimse_implicit_vr_le())
                .unwrap(),
        );
    };
    association.release().unwrap();
    scp.stop();
    fs::remove_dir_all(&cache_dir).unwrap();
    let levels = handlers.levels.lock().unwrap().clone();
    (matches, last, levels)
}

#[test]
fn scp_sends_each_patient_once_at_patient_level() {
    let patient_root = uids::PATIENT_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let (matches, last, levels) = patient_find(patient_root, Some("PATIENT"), false);
    assert_eq!(response_status(&last), 0x0000);
    assert_eq!(levels, ["PATIENT", "PATIENT"]);
    let names: Vec<String> = matches
        .iter()
        .map(|found| {
            let name = found.element(tags::PATIENT_NAME).unwrap();
            name.to_str().unwrap().trim().to_owned()
        })
        .collect();
    assert_eq!(
        names,
        [
            "TEST^ONE",
            "TEST^TWO",
            "TEST^NOID",
            "TEST^NOID",
            "TEST^ELSEWHERE"
        ]
    );
    for found in &matches {
        let level = found.element(tags::QUERY_RETRIEVE_LEVEL).unwrap();
        assert_eq!(level.to_str().unwrap().trim(), "PATIENT");
        assert!(found.element(tags::STUDY_INSTANCE_UID).is_err());
        assert!(found.element(tags::STUDY_DATE).is_err());
    }
}

#[test]
fn scp_sends_every_study_at_any_other_level() {
    let patient_root = uids::PATIENT_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let study_root = uids::STUDY_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    for (sop_class, level) in [
        (patient_root, Some("STUDY")),
        (patient_root, None),
        (study_root, Some("STUDY")),
        // Study Root has no PATIENT level.
        (study_root, Some("PATIENT")),
    ] {
        let (matches, last, levels) = patient_find(sop_class, level, false);
        assert_eq!(response_status(&last), 0x0000);
        assert_eq!(levels[0], level.unwrap_or_default());
        assert_eq!(matches.len(), 8, "{sop_class} {level:?}");
        assert!(matches
            .iter()
            .all(|found| found.element(tags::STUDY_INSTANCE_UID).is_ok()));
    }
}

#[test]
fn scp_sends_a_page_as_given_when_the_handler_says_so() {
    let patient_root = uids::PATIENT_ROOT_QUERY_RETRIEVE_INFORMATION_MODEL_FIND;
    let (matches, last, _) = patient_find(patient_root, Some("PATIENT"), true);
    assert_eq!(response_status(&last), 0x0000);
    let studies: Vec<String> = matches
        .iter()
        .map(|found| {
            let uid = found.element(tags::STUDY_INSTANCE_UID).unwrap();
            uid.to_str().unwrap().trim_end_matches('\0').to_owned()
        })
        .collect();
    let given: Vec<String> = (1..=8).map(|i| format!("1.2.{i}")).collect();
    assert_eq!(studies, given);
    // The handler's own level, not one the SCP adds.
    for found in &matches {
        let level = found.element(tags::QUERY_RETRIEVE_LEVEL).unwrap();
        assert_eq!(level.to_str().unwrap().trim(), "STUDY");
    }
}

// ---------------------------------------------------------------------------------------------
// Study C-FIND: every key, each type of matching, unsupported keys, and what a match is sent with
// ---------------------------------------------------------------------------------------------

type FindFields = std::collections::HashMap<String, String>;

fn find_fields(fields: &[(&str, &str)]) -> FindFields {
    fields
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect()
}

/// What a [`KeyFindHandlers`] was asked.
#[derive(Debug, Clone, Default)]
struct SeenFind {
    level: String,
    filter: FindFields,
    keys: Vec<super::FindKey>,
    negotiated: super::FindNegotiation,
    timezone_offset: Option<String>,
}

/// Answers every C-FIND with `page`.
struct KeyFindHandlers {
    page: super::FindPage,
    seen: std::sync::Mutex<Option<SeenFind>>,
}

impl ScpHandlers for KeyFindHandlers {
    fn on_find(&self, _filter: &FindFields) -> Result<Vec<FindFields>, String> {
        panic!("the SCP calls on_find_page");
    }

    fn on_find_page(
        &self,
        request: &super::FindPageRequest<'_>,
    ) -> Result<super::FindPage, String> {
        *self.seen.lock().unwrap() = Some(SeenFind {
            level: request.level.to_owned(),
            filter: request.filter.clone(),
            keys: request.keys.to_vec(),
            negotiated: request.negotiated,
            timezone_offset: request.timezone_offset.map(str::to_owned),
        });
        Ok(self.page.clone())
    }

    fn on_move(&self, _study: &str, _destination: &str) -> Result<bool, String> {
        Ok(false)
    }

    fn on_association_complete(&self, _stored: &std::collections::HashMap<String, Vec<String>>) {}
}

/// An application written before a handler got more than four keys: gives its studies whatever was asked for.
struct OldFindHandlers;

impl ScpHandlers for OldFindHandlers {
    fn on_find(&self, filter: &FindFields) -> Result<Vec<FindFields>, String> {
        let id = filter.get("PatientID").map_or("P1", String::as_str);
        Ok(vec![find_fields(&[
            ("StudyInstanceUID", "1.2.1"),
            ("PatientID", id),
            ("_id", "internal"),
        ])])
    }

    fn on_move(&self, _study: &str, _destination: &str) -> Result<bool, String> {
        Ok(false)
    }

    fn on_association_complete(&self, _stored: &std::collections::HashMap<String, Vec<String>>) {}
}

struct KeyFind {
    /// The matches as flat DICOM JSON, or the error.
    result: Result<Vec<serde_json::Value>, String>,
    warnings: Vec<String>,
    log: Vec<String>,
}

/// Sends `query` with `find_scu`, proposing `propose`, to an SCP over `handlers` that does `supported`.
fn key_find(
    handlers: std::sync::Arc<dyn ScpHandlers>,
    query: &[(&str, &str)],
    propose: super::FindNegotiation,
    supported: super::FindNegotiation,
) -> KeyFind {
    let cache_dir = std::env::temp_dir().join(format!(
        "dcmnorm-scp-key-find-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&cache_dir).unwrap();
    let logger = std::sync::Arc::new(MockLogger {
        lines: std::sync::Mutex::new(Vec::new()),
    });
    let warnings = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let scp = start_scp(
        0,
        cache_dir.clone(),
        handlers,
        ScpOptions {
            ae_title: "KEY-SCP".to_owned(),
            on_log: Some(logger.clone()),
            find_negotiation: supported,
            ..Default::default()
        },
    )
    .unwrap();

    struct Warnings(std::sync::Arc<std::sync::Mutex<Vec<String>>>);
    impl super::DimseLogger for Warnings {
        fn log(&self, message: String) {
            self.0.lock().unwrap().push(message);
        }
    }
    let result = find_scu(
        &format!("127.0.0.1:{}", scp.local_port()),
        &find_fields(query),
        FindScuOptions {
            timeout: Some(std::time::Duration::from_secs(10)),
            negotiation: propose,
            on_warning: Some(Box::new(Warnings(warnings.clone()))),
            ..Default::default()
        },
    )
    .map(|matches| {
        matches
            .iter()
            .map(|json| serde_json::from_str(json).unwrap())
            .collect()
    })
    .map_err(|error| error.to_string());
    scp.stop();
    fs::remove_dir_all(&cache_dir).unwrap();
    let warnings = warnings.lock().unwrap().clone();
    let log = logger.lines.lock().unwrap().clone();
    KeyFind {
        result,
        warnings,
        log,
    }
}

/// What the handler gets for `query`.
fn seen_find(query: &[(&str, &str)]) -> SeenFind {
    let handlers = std::sync::Arc::new(KeyFindHandlers {
        page: super::FindPage::default(),
        seen: std::sync::Mutex::new(None),
    });
    let none = super::FindNegotiation::default();
    let found = key_find(handlers.clone(), query, none, none);
    assert_eq!(found.result.unwrap().len(), 0);
    let seen = handlers.seen.lock().unwrap().clone();
    seen.expect("the handler was called")
}

/// Answers `query` with `page`.
fn answered_find(query: &[(&str, &str)], page: super::FindPage) -> KeyFind {
    let handlers = std::sync::Arc::new(KeyFindHandlers {
        page,
        seen: std::sync::Mutex::new(None),
    });
    let none = super::FindNegotiation::default();
    key_find(handlers, query, none, none)
}

/// The value of an attribute in a flat match; `Some(null)` for an empty one, `None` for a missing one.
fn sent<'a>(found: &'a serde_json::Value, tag: &str) -> Option<&'a serde_json::Value> {
    found.get(tag)
}

#[test]
fn scp_gives_a_study_find_handler_every_key() {
    // Each on its own: what used to be dropped, and so matched every study.
    for (keyword, value) in [
        ("StudyInstanceUID", "1.2\\1.3"),
        ("StudyDate", "20261201-"),
        ("StudyTime", "1000-1200"),
        ("AccessionNumber", "A123"),
        ("StudyID", "7"),
        ("PatientName", "SMI*"),
        ("PatientID", "P1"),
        ("PatientBirthDate", "19700101"),
        ("PatientSex", "F"),
        ("ModalitiesInStudy", "CT\\PT"),
        ("Modality", "CT"),
        ("StudyDescription", "*HEAD*"),
        ("ReferringPhysicianName", "DOE^*"),
        ("NumberOfStudyRelatedInstances", "12"),
    ] {
        let seen = seen_find(&[(keyword, value)]);
        assert_eq!(seen.level, "STUDY");
        assert_eq!(seen.filter, find_fields(&[(keyword, value)]));
        assert_eq!(seen.keys.len(), 1);
        assert_eq!(seen.keys[0].keyword, keyword);
        assert_eq!(seen.keys[0].value, value);
    }
}

#[test]
fn scp_tells_the_types_of_matching_apart_at_every_level() {
    use super::FindKeyMatch::*;
    for level in ["PATIENT", "STUDY", "SERIES", "IMAGE"] {
        let seen = seen_find(&[
            ("QueryRetrieveLevel", level),
            ("SpecificCharacterSet", "ISO_IR 192"),
            ("TimezoneOffsetFromUTC", "-0600"),
            ("RetrieveAETitle", ""),
            ("StudyInstanceUID", "1.2\\1.3"),
            ("StudyDate", "20261201-20261203"),
            ("StudyTime", "1130"),
            ("PatientName", "M\u{fc}l*"),
            ("SeriesNumber", "2"),
            ("StudyDescription", ""),
            ("StudyID", "*"),
        ]);
        assert_eq!(seen.level, level);
        assert_eq!(seen.timezone_offset.as_deref(), Some("-0600"));
        assert!(!seen.negotiated.timezone);
        let keys: Vec<_> = seen
            .keys
            .iter()
            .map(|key| (key.keyword.as_str(), key.matching, key.value.as_str()))
            .collect();
        assert_eq!(
            keys,
            [
                ("StudyDate", Range, "20261201-20261203"),
                ("StudyTime", Single, "1130"),
                ("StudyDescription", Universal, ""),
                ("PatientName", Wildcard, "M\u{fc}l*"),
                ("StudyInstanceUID", List, "1.2\\1.3"),
                ("StudyID", Universal, ""),
                ("SeriesNumber", Single, "2"),
            ]
        );
        assert_eq!(seen.keys[0].from.as_deref(), Some("20261201"));
        assert_eq!(seen.keys[0].to.as_deref(), Some("20261203"));
        assert_eq!(seen.filter["PatientName"], "M\u{fc}l*");
        assert!(!seen.filter.contains_key("TimezoneOffsetFromUTC"));
    }
}

#[test]
fn scp_leaves_an_invalid_key_to_the_handler() {
    let mut page = super::FindPage {
        matches: vec![find_fields(&[("StudyInstanceUID", "1.2.1")])],
        ..Default::default()
    };
    let query = [("StudyTime", "2200-0600")];
    let seen = seen_find(&query);
    assert_eq!(seen.keys[0].matching, super::FindKeyMatch::Invalid);
    assert!(seen.keys[0].problem.is_some());
    assert_eq!(answered_find(&query, page.clone()).result.unwrap().len(), 1);

    page.failure = Some(super::FindFailure {
        status: 0xA900,
        error_comment: Some("StudyTime ends before it starts".to_owned()),
    });
    let found = answered_find(&query, page.clone());
    assert!(
        found.result.unwrap_err().contains("0xA900"),
        "{:?}",
        found.log
    );
    assert!(found
        .log
        .iter()
        .any(|line| line.contains("0 match(es), final status=0xA900")));

    // A failure can't be a success, which would say that there are no matches.
    for status in [0x0000, 0xFF00, 0xFF01] {
        page.failure.as_mut().unwrap().status = status;
        let found = answered_find(&query, page.clone());
        assert!(found.result.unwrap_err().to_uppercase().contains("0XC000"));
    }
}

#[test]
fn scp_tells_the_requestor_which_answers_ignore_a_key() {
    let page = |unsupported: Option<&[&str]>| super::FindPage {
        matches: vec![find_fields(&[("StudyInstanceUID", "1.2.1")])],
        unsupported_keys: unsupported.map(|names| names.iter().map(|&n| n.to_owned()).collect()),
        ..Default::default()
    };
    let query = [
        ("AccessionNumber", "A123"),
        ("PatientSex", "F"),
        ("PatientID", "P1"),
    ];
    for names in [
        &["PatientSex"][..],
        &["00100040"],
        &["(0010,0040)"],
        &["StudyID", "PatientSex"],
    ] {
        let found = answered_find(&query, page(Some(names)));
        assert_eq!(found.result.unwrap().len(), 1);
        assert_eq!(found.warnings.len(), 1, "{names:?}");
        assert!(found.warnings[0].contains("0xFF01"));
    }
    // All supported, or only what wasn't asked for is not: an ordinary answer.
    for names in [&[][..], &["StudyID"], &["NoSuchKeyword"]] {
        let found = answered_find(&query, page(Some(names)));
        assert_eq!(found.result.unwrap().len(), 1);
        assert_eq!(found.warnings, [""; 0], "{names:?}");
        assert!(!found.log.iter().any(|line| line.contains("does not say")));
    }
    // A handler that doesn't say: the log names what it may have missed, but not the keys it has always got.
    let found = answered_find(&query, page(None));
    assert_eq!(found.warnings, [""; 0]);
    let line = found
        .log
        .iter()
        .find(|line| line.contains("does not say"))
        .unwrap();
    assert!(line.contains("[AccessionNumber, PatientSex]"), "{line}");
    assert!(!found.log.iter().any(|line| line.contains("A123")));
}

#[test]
fn scp_keeps_answering_through_a_handler_that_knows_four_keys() {
    let none = super::FindNegotiation::default();
    let found = key_find(
        std::sync::Arc::new(OldFindHandlers),
        &[("PatientID", "P7"), ("AccessionNumber", "A123")],
        none,
        none,
    );
    let matches = found.result.unwrap();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0]["00100020"], "P7");
    assert_eq!(found.warnings, [""; 0]);
    assert!(found
        .log
        .iter()
        .any(|line| line.contains("does not say whether it matches key(s) [AccessionNumber]")));
}

#[test]
fn scp_sends_the_attributes_that_the_request_asks_for() {
    let study = find_fields(&[
        ("StudyInstanceUID", "1.2.1"),
        ("StudyDescription", "HEAD"),
        ("StudyID", "7"),
        ("PatientSex", "F"),
        ("PatientAge", "050Y"),
        ("_id", "internal"),
    ]);
    let page = super::FindPage {
        matches: vec![study],
        unsupported_keys: Some(vec!["AccessionNumber".to_owned()]),
        ..Default::default()
    };
    let found = answered_find(
        &[
            ("StudyID", ""),
            ("PatientSex", ""),
            ("StudyTime", ""),
            ("AccessionNumber", "A*"),
            ("ReferringPhysicianName", ""),
        ],
        page,
    );
    let matches = found.result.unwrap();
    let found = &matches[0];
    assert_eq!(found["00080052"], "STUDY");
    assert_eq!(found["00080054"], "KEY-SCP");
    assert_eq!(found["0020000D"], "1.2.1");
    assert_eq!(found["00081030"], "HEAD", "sent unasked, as ever");
    assert_eq!(found["00200010"], "7");
    assert_eq!(found["00100040"], "F");
    // A Required key without a value is there and empty; an Optional one, and one the handler hasn't got, is not.
    assert!(sent(found, "00080030").is_some());
    assert!(sent(found, "00080050").is_none());
    assert!(sent(found, "00080090").is_none());
    assert!(sent(found, "00101010").is_none(), "not asked for");
}

#[test]
fn scp_answers_series_and_image_level_with_their_unique_keys() {
    let page = |fields| super::FindPage {
        matches: vec![find_fields(fields)],
        ..Default::default()
    };
    let found = answered_find(
        &[
            ("QueryRetrieveLevel", "SERIES"),
            ("StudyInstanceUID", "1.2.1"),
            ("Modality", "CT"),
            ("SeriesNumber", ""),
        ],
        page(&[
            ("StudyInstanceUID", "1.2.1"),
            ("SeriesInstanceUID", "1.2.1.1"),
            ("Modality", "CT"),
            ("SeriesDescription", "AXIAL"),
        ]),
    );
    let matches = found.result.unwrap();
    assert_eq!(matches[0]["00080052"], "SERIES");
    assert_eq!(matches[0]["0020000E"], "1.2.1.1");
    assert_eq!(matches[0]["00080060"], "CT");
    assert!(sent(&matches[0], "00200011").is_some());
    assert!(sent(&matches[0], "0008103E").is_none());

    let found = answered_find(
        &[
            ("QueryRetrieveLevel", "IMAGE"),
            ("StudyInstanceUID", "1.2.1"),
            ("SeriesInstanceUID", "1.2.1.1"),
            ("Rows", ""),
        ],
        page(&[
            ("SeriesInstanceUID", "1.2.1.1"),
            ("SOPInstanceUID", "1.2.1.1.1"),
            ("Rows", "512"),
        ]),
    );
    let matches = found.result.unwrap();
    assert_eq!(matches[0]["00080018"], "1.2.1.1.1");
    assert_eq!(matches[0]["00280010"].to_string().trim_matches('"'), "512");
}

#[test]
fn scp_and_scu_agree_on_what_both_do() {
    let names = |names: &[&str]| super::FindNegotiation::from_names(names).unwrap();
    let query = [
        ("StudyDate", "20261201-20261202"),
        ("StudyTime", "2200-0600"),
    ];
    for (propose, supported, agreed) in [
        (
            &["combinedDateTime"][..],
            &["combinedDateTime"][..],
            &["combinedDateTime"][..],
        ),
        (
            &["combinedDateTime", "fuzzyNames"],
            &["combinedDateTime"],
            &["combinedDateTime"],
        ),
        (&["combinedDateTime"], &[], &[]),
        (&[], &["combinedDateTime"], &[]),
    ] {
        let handlers = std::sync::Arc::new(KeyFindHandlers {
            page: super::FindPage::default(),
            seen: std::sync::Mutex::new(None),
        });
        let found = key_find(handlers.clone(), &query, names(propose), names(supported));
        assert!(found.result.is_ok());
        let seen = handlers.seen.lock().unwrap().clone().unwrap();
        assert_eq!(seen.negotiated, names(agreed), "{propose:?} {supported:?}");
        let expected = if agreed.is_empty() {
            super::FindKeyMatch::Invalid
        } else {
            super::FindKeyMatch::Range
        };
        assert_eq!(seen.keys[1].matching, expected);
        assert_eq!(
            found.warnings.len(),
            usize::from(propose.len() > agreed.len()),
            "{:?}",
            found.warnings
        );
    }
}

#[test]
fn find_page_json_is_read_strictly() {
    let page = super::find_page_from_json(
        r#"{"matches":[{"PatientID":"1"}],"next":"2","unsupportedKeys":["StudyID"]}"#,
        "onFindPage",
    )
    .unwrap();
    assert_eq!(page.matches[0]["PatientID"], "1");
    assert_eq!(page.next.as_deref(), Some("2"));
    assert_eq!(page.unsupported_keys.unwrap(), ["StudyID"]);
    let page = super::find_page_from_json(
        r#"{"status":43264,"error_comment":"bad date"}"#,
        "on_find_page",
    )
    .unwrap();
    assert_eq!(page.failure.unwrap().status, 0xA900);
    for wrong in [
        "[]",
        "{}",
        r#"{"status":0}"#,
        r#"{"matches":[{"PatientID":1}]}"#,
        r#"{"matches":[],"unsupportedKeys":"StudyID"}"#,
        r#"{"matches":[],"asGiven":7}"#,
        r#"{"status":"A900"}"#,
        r#"{"status":70000}"#,
    ] {
        let error = super::find_page_from_json(wrong, "onFindPage").unwrap_err();
        assert!(error.starts_with("onFindPage"), "{error}");
    }
}

/// Refuses nothing itself; keeps what [`ScpHandlers::on_store_refused`] was told and the order of the events.
#[derive(Default)]
struct RefusalHandlers {
    refusals: std::sync::Mutex<Vec<serde_json::Value>>,
    stored: std::sync::Mutex<Vec<String>>,
    events: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
}

impl ScpHandlers for RefusalHandlers {
    fn on_find(
        &self,
        _filter: &std::collections::HashMap<String, String>,
    ) -> Result<Vec<std::collections::HashMap<String, String>>, String> {
        Ok(Vec::new())
    }

    fn on_move(&self, _study: &str, _destination: &str) -> Result<bool, String> {
        Ok(false)
    }

    fn on_association_complete(&self, stored: &std::collections::HashMap<String, Vec<String>>) {
        self.events.lock().unwrap().push("complete".to_owned());
        self.stored
            .lock()
            .unwrap()
            .extend(stored.values().flatten().cloned());
    }

    fn on_store_refused(&self, refusal: &super::StoreRefusal<'_>) {
        // Slow, so that an order that isn't guaranteed shows.
        std::thread::sleep(std::time::Duration::from_millis(50));
        self.events.lock().unwrap().push("refused".to_owned());
        let json = super::store_refusal_json(refusal, super::FindJsonNaming::CamelCase);
        self.refusals
            .lock()
            .unwrap()
            .push(serde_json::from_str(&json).unwrap());
    }
}

struct EventLog(std::sync::Arc<std::sync::Mutex<Vec<String>>>);
impl DimseLogger for EventLog {
    fn log(&self, message: String) {
        self.0.lock().unwrap().push(message);
    }
}

struct StoreAnswer {
    status: u16,
    offending: Vec<dcmnorm_core::Tag>,
    comment: Option<String>,
}

/// Sends the data sets on one association, each with the SOP Instance UID of its request, and returns the answers.
fn raw_stores(
    destination: &str,
    sop_class: &str,
    data_sets: &[(&str, InMemDicomObject)],
) -> Vec<StoreAnswer> {
    use dcmnorm_dimse::pdu::{PDataValue, PDataValueType, Pdu};
    use dcmnorm_encoding::TransferSyntaxIndex;
    let registry = dcmnorm_transcode::TransferSyntaxRegistry;
    let implicit = registry.get(uids::IMPLICIT_VR_LITTLE_ENDIAN).unwrap();
    let explicit = registry.get(uids::EXPLICIT_VR_LITTLE_ENDIAN).unwrap();
    let mut assoc = dcmnorm_dimse::association::client::ClientAssociationOptions::new()
        .calling_ae_title("RAW-SCU")
        .called_ae_title("REFUSE-SCP")
        .with_presentation_context(
            sop_class.to_owned(),
            vec![uids::EXPLICIT_VR_LITTLE_ENDIAN.to_owned()],
        )
        .establish_with(destination)
        .unwrap();
    let pc = assoc.presentation_contexts()[0].id;
    let mut answers = Vec::new();
    for (index, (sop_instance, data_set)) in data_sets.iter().enumerate() {
        let command = InMemDicomObject::command_from_element_iter([
            DataElement::new(
                tags::AFFECTED_SOP_CLASS_UID,
                VR::UI,
                PrimitiveValue::from(sop_class),
            ),
            DataElement::new(tags::COMMAND_FIELD, VR::US, PrimitiveValue::from(1u16)),
            DataElement::new(
                tags::MESSAGE_ID,
                VR::US,
                PrimitiveValue::from(index as u16 + 1),
            ),
            DataElement::new(tags::PRIORITY, VR::US, PrimitiveValue::from(0u16)),
            DataElement::new(
                tags::COMMAND_DATA_SET_TYPE,
                VR::US,
                PrimitiveValue::from(0u16),
            ),
            DataElement::new(
                tags::AFFECTED_SOP_INSTANCE_UID,
                VR::UI,
                PrimitiveValue::from(*sop_instance),
            ),
        ]);
        let mut command_data = Vec::new();
        command
            .write_dataset_with_ts(&mut command_data, implicit)
            .unwrap();
        let mut data = Vec::new();
        data_set.write_dataset_with_ts(&mut data, explicit).unwrap();
        for (value_type, data) in [
            (PDataValueType::Command, command_data),
            (PDataValueType::Data, data),
        ] {
            assoc
                .send(&Pdu::PData {
                    data: vec![PDataValue {
                        presentation_context_id: pc,
                        value_type,
                        is_last: true,
                        data,
                    }],
                })
                .unwrap();
        }
        let Pdu::PData { data } = assoc.receive().unwrap() else {
            panic!("no C-STORE-RSP");
        };
        let response =
            InMemDicomObject::read_dataset_with_ts(data[0].data.as_slice(), implicit).unwrap();
        answers.push(StoreAnswer {
            status: response
                .element(tags::STATUS)
                .unwrap()
                .to_int::<u16>()
                .unwrap(),
            offending: response
                .get(tags::OFFENDING_ELEMENT)
                .map(|element| match element.value().primitive() {
                    Some(PrimitiveValue::Tags(found)) => found.to_vec(),
                    other => panic!("Offending Element {other:?}"),
                })
                .unwrap_or_default(),
            comment: response
                .get(tags::ERROR_COMMENT)
                .map(|element| element.to_str().unwrap().trim().to_owned()),
        });
    }
    assoc.release().unwrap();
    answers
}

const REFUSE_STUDY: &str = "1.2.826.0.1.3680043.8.498.312";

/// A small data set of `sop_class` with every UID but the ones in `without`, which are left out.
fn data_set_without(
    sop_class: &str,
    sop_instance: &str,
    without: &[dcmnorm_core::Tag],
) -> InMemDicomObject {
    let mut data_set = InMemDicomObject::from_element_iter(
        [
            (tags::SOP_CLASS_UID, VR::UI, sop_class),
            (tags::SOP_INSTANCE_UID, VR::UI, sop_instance),
            (tags::MODALITY, VR::CS, "OT"),
            (tags::PATIENT_NAME, VR::PN, "SECRET^NAME"),
            (tags::STUDY_INSTANCE_UID, VR::UI, REFUSE_STUDY),
            (
                tags::SERIES_INSTANCE_UID,
                VR::UI,
                "1.2.826.0.1.3680043.8.498.312.1",
            ),
        ]
        .map(|(tag, vr, value)| DataElement::new(tag, vr, PrimitiveValue::from(value))),
    );
    for tag in without {
        data_set.remove_element(*tag);
    }
    data_set
}

fn refusing_scp(
    cache: &Path,
    storage_transfer_syntax: Option<&str>,
    required: Option<&[&str]>,
) -> (std::sync::Arc<RefusalHandlers>, super::DicomScp, String) {
    let handlers = std::sync::Arc::new(RefusalHandlers::default());
    let scp = start_scp(
        0,
        cache.to_owned(),
        handlers.clone(),
        ScpOptions {
            ae_title: "REFUSE-SCP".to_owned(),
            storage_transfer_syntax: storage_transfer_syntax.map(str::to_owned),
            required_store_attributes: required
                .map(|names| names.iter().map(|name| (*name).to_owned()).collect()),
            on_log: Some(std::sync::Arc::new(EventLog(handlers.events.clone()))),
            ..Default::default()
        },
    )
    .unwrap();
    let destination = format!("127.0.0.1:{}", scp.local_port());
    (handlers, scp, destination)
}

/// Everything in the cache folder, by relative path.
fn files_below(folder: &Path) -> Vec<String> {
    let mut found = Vec::new();
    for entry in fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if path.is_dir() {
            found.extend(
                files_below(&path)
                    .iter()
                    .map(|file| format!("{name}/{file}")),
            );
        } else {
            found.push(name);
        }
    }
    found.sort();
    found
}

#[test]
fn scp_refuses_a_data_set_without_its_uids_and_says_which() {
    let sop_class = uids::SECONDARY_CAPTURE_IMAGE_STORAGE;
    // As received, and with transcoding while receiving, which is code of its own.
    for storage_transfer_syntax in [None, Some("1.2.840.10008.1.2.4.201")] {
        let dir = unique_dimse_temp_dir("scp-missing-uids");
        let (handlers, scp, destination) = refusing_scp(&dir, storage_transfer_syntax, None);
        let study = tags::STUDY_INSTANCE_UID;
        let series = tags::SERIES_INSTANCE_UID;
        let instance = tags::SOP_INSTANCE_UID;
        let mut empty = data_set_without(sop_class, "1.2.5", &[]);
        empty.put(DataElement::new(study, VR::UI, PrimitiveValue::from("")));
        let mut blank = data_set_without(sop_class, "1.2.6", &[]);
        blank.put(DataElement::new(
            series,
            VR::UI,
            PrimitiveValue::from(" \0"),
        ));
        let mut other = data_set_without(sop_class, "1.2.99", &[]);
        other.put(DataElement::new(
            series,
            VR::UI,
            PrimitiveValue::from("1.9"),
        ));
        let answers = raw_stores(
            &destination,
            sop_class,
            &[
                ("1.2.1", data_set_without(sop_class, "1.2.1", &[study])),
                ("1.2.2", data_set_without(sop_class, "1.2.2", &[series])),
                ("1.2.3", data_set_without(sop_class, "1.2.3", &[instance])),
                (
                    "1.2.4",
                    data_set_without(sop_class, "1.2.4", &[study, series, instance]),
                ),
                ("1.2.5", empty),
                ("1.2.6", blank),
                // Refused for another reason: it isn't the instance that the request names.
                ("1.2.7", other),
                // No SOP Instance UID in the request.
                ("", data_set_without(sop_class, "1.2.8", &[])),
                // The association stays usable.
                ("1.2.9", data_set_without(sop_class, "1.2.9", &[])),
            ],
        );
        let expected: [(&[dcmnorm_core::Tag], Option<&str>); 9] = [
            (&[study], Some("missing attribute: StudyInstanceUID")),
            (&[series], Some("missing attribute: SeriesInstanceUID")),
            (&[instance], Some("missing attribute: SOPInstanceUID")),
            // At most 64 characters.
            (
                &[study, series, instance],
                Some("missing StudyInstanceUID, SeriesInstanceUID, SOPInstanceUID"),
            ),
            (&[study], Some("missing attribute: StudyInstanceUID")),
            (&[series], Some("missing attribute: SeriesInstanceUID")),
            (&[], None),
            (&[], None),
            (&[], None),
        ];
        for (index, (answer, (offending, comment))) in answers.iter().zip(expected).enumerate() {
            let status = if index == 8 { 0 } else { 0xC000 };
            assert_eq!(answer.status, status, "#{index}");
            assert_eq!(answer.offending, offending, "#{index}");
            assert_eq!(answer.comment.as_deref(), comment, "#{index}");
        }

        wait_for(|| (!handlers.stored.lock().unwrap().is_empty()).then_some(()));
        let kept = format!("S_{REFUSE_STUDY}/OT_1.2.9.dcm");
        assert_eq!(files_below(&dir), [kept]);

        let refusals = handlers.refusals.lock().unwrap().clone();
        assert_eq!(refusals.len(), 8);
        let peer = refusals[0]["peer"].as_str().unwrap().to_owned();
        assert_eq!(
            refusals[0],
            serde_json::json!({
                "status": 0xC000,
                "error": "missing attribute: StudyInstanceUID",
                "missingAttributes": ["StudyInstanceUID"],
                "sopClassUid": sop_class,
                "sopInstanceUid": "1.2.1",
                "studyInstanceUid": null,
                "seriesInstanceUid": "1.2.826.0.1.3680043.8.498.312.1",
                "callingAeTitle": "RAW-SCU",
                "calledAeTitle": "REFUSE-SCP",
                "peer": peer,
            })
        );
        assert_eq!(refusals[1]["studyInstanceUid"], REFUSE_STUDY);
        assert_eq!(
            refusals[3]["missingAttributes"],
            serde_json::json!(["StudyInstanceUID", "SeriesInstanceUID", "SOPInstanceUID"])
        );
        assert_eq!(refusals[6]["missingAttributes"], serde_json::json!([]));
        assert_eq!(
            refusals[6]["error"],
            "dataset SOPInstanceUID does not match C-STORE-RQ AffectedSOPInstanceUID"
        );

        // Every refusal comes before the end of its association, in the log and as an event.
        let events = handlers.events.lock().unwrap().clone();
        let at = |wanted: &str| events.iter().position(|event| event.contains(wanted));
        let last = events.iter().rposition(|event| event == "refused").unwrap();
        assert!(last < at(&format!("association with {peer} released")).unwrap());
        assert!(last < at("complete").unwrap());
        assert!(events
            .iter()
            .any(|event| event.ends_with("missing attribute: StudyInstanceUID")));
        assert!(!events.iter().any(|event| event.contains("SECRET")));
        scp.stop();
        fs::remove_dir_all(&dir).ok();
    }
}

#[test]
fn scp_asks_no_study_of_objects_that_belong_to_no_patient() {
    let sop_class = uids::HANGING_PROTOCOL_STORAGE;
    let no_study = [tags::STUDY_INSTANCE_UID, tags::SERIES_INSTANCE_UID];
    let all = [no_study[0], no_study[1], tags::SOP_INSTANCE_UID];
    let data_sets = [
        ("1.2.1", data_set_without(sop_class, "1.2.1", &no_study)),
        ("1.2.2", data_set_without(sop_class, "1.2.2", &all)),
    ];
    let dir = unique_dimse_temp_dir("scp-non-patient");
    let (_, scp, destination) = refusing_scp(&dir, None, None);
    let answers = raw_stores(&destination, sop_class, &data_sets);
    assert_eq!((answers[0].status, answers[1].status), (0, 0xC000));
    assert_eq!(answers[1].offending, [tags::SOP_INSTANCE_UID]);
    scp.stop();

    // A list goes for these too.
    let (_, scp, destination) = refusing_scp(&dir, None, Some(&["StudyInstanceUID"]));
    let answers = raw_stores(&destination, sop_class, &data_sets);
    assert_eq!((answers[0].status, answers[1].status), (0xC000, 0xC000));
    scp.stop();
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn scp_requires_the_attributes_it_is_told_to() {
    let sop_class = uids::SECONDARY_CAPTURE_IMAGE_STORAGE;
    let bare = data_set_without(
        sop_class,
        "1.2.1",
        &[
            tags::STUDY_INSTANCE_UID,
            tags::SERIES_INSTANCE_UID,
            tags::SOP_INSTANCE_UID,
        ],
    );
    for storage_transfer_syntax in [None, Some("1.2.840.10008.1.2.4.201")] {
        // None: everything is kept.
        let dir = unique_dimse_temp_dir("scp-required");
        let (handlers, scp, destination) = refusing_scp(&dir, storage_transfer_syntax, Some(&[]));
        let answers = raw_stores(&destination, sop_class, &[("1.2.1", bare.clone())]);
        assert_eq!(answers[0].status, 0);
        assert_eq!(files_below(&dir), ["S_/OT_1.2.1.dcm"]);
        assert!(handlers.refusals.lock().unwrap().is_empty());
        scp.stop();

        // Others, by keyword or tag, a sequence among them.
        let (_, scp, destination) = refusing_scp(
            &dir,
            storage_transfer_syntax,
            Some(&["PatientName", "0010,0020", "ProcedureCodeSequence"]),
        );
        let answers = raw_stores(&destination, sop_class, &[("1.2.1", bare.clone())]);
        assert_eq!(answers[0].status, 0xC000);
        assert_eq!(
            answers[0].comment.as_deref(),
            Some("missing attribute: PatientID, ProcedureCodeSequence")
        );
        scp.stop();
        fs::remove_dir_all(&dir).ok();
    }

    for name in ["StudyUID", "PixelData", "TransferSyntaxUID", ""] {
        let started = start_scp(
            0,
            std::env::temp_dir(),
            empty_test_scp_handlers(),
            ScpOptions {
                required_store_attributes: Some(vec![name.to_owned()]),
                ..Default::default()
            },
        );
        let error = started.err().expect(name).to_string();
        assert!(error.contains(&format!("{name:?}")), "{error}");
    }
}
