//! JPEG 2000 frames that are decoded although something is wrong with them: every way to show one says so.

use std::io::Cursor;
use std::path::PathBuf;

use dcmnorm_core::value::PixelFragmentSequence;
use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::DefaultDicomObject;

use super::{
    build_volume, build_volume_from_objects, check_dicom_logic, frame_warning, frame_warnings,
    frame_warnings_source, index_frames, mark_missing_image_data, pack_dicom_frame_stack_texture,
    pack_dicom_frame_texture, pack_volume_texture, read_dicom_bytes, read_dicom_file,
    redact_dicom_pixels_to_transfer_syntax, render_all_dicom_frames, render_all_dicom_video_frames,
    render_dicom_frame, render_dicom_frame_pixels, transcode_dcmnorm_object, transcode_dicom_bytes,
    transcode_dicom_file, write_dicom_bytes, DicomSource, FrameDecoder, FrameWarning,
    IndexFramesOptions, RenderOutputFormat, RenderPipelineOptions, TextureCompression,
};

/// One tile in 12 tile-parts, 64x64, one component of 12 bits.
const WHOLE: &[u8] =
    include_bytes!("../../crates/dcmnorm-jpeg2000/src/testdata/lrcp-12-tile-parts.j2k");
const MISSING: Option<&str> = Some("image_data_missing");

/// `WHOLE` without its last 4 tile-parts, but with an end marker.
fn incomplete() -> Vec<u8> {
    let mut at = WHOLE.windows(2).position(|m| m == [0xFF, 0x90]).unwrap();
    for _ in 0..8 {
        at += u32::from_be_bytes(WHOLE[at + 6..at + 10].try_into().unwrap()) as usize;
    }
    [&WHOLE[..at], &[0xFF, 0xD9]].concat()
}

fn without_end_marker() -> Vec<u8> {
    [&WHOLE[..WHOLE.len() - 2], &[0, 0]].concat()
}

/// `WHOLE` cut off inside its 9th tile-part: what is left to show is `incomplete`.
fn cut_off() -> Vec<u8> {
    WHOLE[..incomplete().len() + 40].to_vec()
}

/// An MR slice at `z` whose frames are `frames`, a fragment for each.
fn object(z: f64, frames: &[Vec<u8>]) -> DefaultDicomObject {
    let fixture = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/test/files/mr_jpeg2000_lossless.dcm"
    );
    let mut object = read_dicom_bytes(std::fs::read(fixture).unwrap()).unwrap();
    for (tag, value) in [
        (tags::IMAGE_POSITION_PATIENT, format!("0\\0\\{z}")),
        (
            tags::IMAGE_ORIENTATION_PATIENT,
            "1\\0\\0\\0\\1\\0".to_owned(),
        ),
        (tags::PIXEL_SPACING, "1\\1".to_owned()),
    ] {
        object.put_str(tag, VR::DS, value);
    }
    for (tag, value) in [
        (tags::BITS_STORED, 12u16),
        (tags::HIGH_BIT, 11),
        (tags::PIXEL_REPRESENTATION, 0),
    ] {
        object.put(DataElement::new(tag, VR::US, PrimitiveValue::from(value)));
    }
    object.remove_element(tags::SMALLEST_IMAGE_PIXEL_VALUE);
    object.remove_element(tags::LARGEST_IMAGE_PIXEL_VALUE);
    object.put_str(tags::NUMBER_OF_FRAMES, VR::IS, frames.len().to_string());
    let even = |frame: &Vec<u8>| [&frame[..], &vec![0; frame.len() % 2]].concat();
    let fragments = frames.iter().map(even).collect::<Vec<_>>();
    object.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(Vec::<u32>::new(), fragments),
    ));
    object
}

#[test]
fn the_frame_decoder_says_that_image_data_is_missing() {
    let mut object = object(0.0, &[WHOLE.to_vec(), incomplete(), without_end_marker()]);
    let bytes = write_dicom_bytes(&mut object).unwrap();
    let index = index_frames(&mut Cursor::new(&bytes[..]), &IndexFramesOptions::default()).unwrap();
    let mut decoder = FrameDecoder::new(index.pixel.as_ref().unwrap()).unwrap();
    let mut decode = |frame: usize| {
        let (offset, length) = index.spans.as_ref().unwrap()[frame];
        let mut out = vec![0u8; decoder.frame_bytes()];
        decoder
            .decode_into(
                &bytes[offset as usize..(offset + length) as usize],
                &mut out,
            )
            .unwrap();
        (out, decoder.warning())
    };
    let (whole, warning) = decode(0);
    assert_eq!(warning, None);
    let (left, warning) = decode(1);
    assert_eq!(warning, MISSING);
    assert_ne!(left, whole);
    assert_eq!(decode(2), (whole.clone(), Some("end_marker_missing")));
    assert_eq!(decode(0), (whole, None), "the warning is the last frame's");
}

#[test]
fn a_frame_that_is_refused_has_no_warning() {
    let mut object = object(0.0, &[incomplete()]);
    let bytes = write_dicom_bytes(&mut object).unwrap();
    let index = index_frames(&mut Cursor::new(&bytes[..]), &IndexFramesOptions::default()).unwrap();
    let mut decoder = FrameDecoder::new(index.pixel.as_ref().unwrap()).unwrap();
    let mut out = vec![0u8; decoder.frame_bytes()];
    let (offset, length) = index.spans.as_ref().unwrap()[0];
    let mut span = bytes[offset as usize..(offset + length) as usize].to_vec();
    decoder.decode_into(&span, &mut out).unwrap();
    assert_eq!(decoder.warning(), MISSING);
    let first = span.windows(2).position(|m| m == [0xFF, 0x90]).unwrap();
    span[first + 4] = 0x7F; // a tile that the image doesn't have
    decoder.decode_into(&span, &mut out).unwrap_err();
    assert_eq!(decoder.warning(), None);
}

/// A frame that is cut off is shown like one that lacks the same tile-parts but has an end marker.
#[test]
fn cut_off_frames_are_shown_with_a_warning() {
    let mut cine = object(0.0, &[WHOLE.to_vec(), incomplete(), cut_off()]);
    let texture = |frame| {
        pack_dicom_frame_texture(&cine, frame, None, None, TextureCompression::None).unwrap()
    };
    let (left, cut) = (texture(1), texture(2));
    assert_eq!(cut.meta.warning, MISSING);
    assert_eq!(cut.payload, left.payload);
    assert_ne!(cut.payload, texture(0).payload);
    assert_eq!(frame_warning(&cine, 2), MISSING);

    let options = |frame_index| RenderPipelineOptions {
        frame_index,
        ..Default::default()
    };
    let render = |frame| {
        let png = RenderOutputFormat::Png;
        render_dicom_frame(&cine, png, &options(frame)).unwrap()
    };
    let all = render_all_dicom_frames(&cine, RenderOutputFormat::Png, &options(0)).unwrap();
    assert_eq!(all.len(), 3);
    for (frame, rendered) in all.iter().enumerate() {
        assert_eq!(rendered.bytes, render(frame).bytes, "{frame}");
    }
    assert_eq!(all[2].bytes, all[1].bytes);

    let bytes = write_dicom_bytes(&mut cine).unwrap();
    let index = index_frames(&mut Cursor::new(&bytes[..]), &IndexFramesOptions::default()).unwrap();
    let mut decoder = FrameDecoder::new(index.pixel.as_ref().unwrap()).unwrap();
    let mut decode = |frame: usize| {
        let (offset, length) = index.spans.as_ref().unwrap()[frame];
        let mut out = vec![0u8; decoder.frame_bytes()];
        let span = &bytes[offset as usize..(offset + length) as usize];
        decoder.decode_into(span, &mut out).unwrap();
        (out, decoder.warning())
    };
    assert_eq!(decode(2), decode(1));
}

/// Nothing may be set aside for frames that a file only claims to have: this would take 24 GB.
#[test]
fn a_false_number_of_frames_is_an_error() {
    let mut object = object(0.0, &[cut_off()]);
    object.put_str(tags::NUMBER_OF_FRAMES, VR::IS, "1000000000");
    let options = RenderPipelineOptions::default();
    render_all_dicom_frames(&object, RenderOutputFormat::Png, &options).unwrap_err();
}

const EXPLICIT: &str = "1.2.840.10008.1.2.1";
const HTJ2K_LOSSLESS: &str = "1.2.840.10008.1.2.4.201";
const BASELINE: &str = "1.2.840.10008.1.2.4.50";

/// The file that each way to convert `source` gives.
fn conversions(
    source: &mut DefaultDicomObject,
    uid: &str,
) -> Vec<(&'static str, DefaultDicomObject)> {
    static COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let count = COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = format!("dcmnorm-missing-data-{}-{count}", std::process::id());
    let folder = std::env::temp_dir().join(name);
    std::fs::create_dir_all(&folder).unwrap();
    let (input, output) = (folder.join("in.dcm"), folder.join("out.dcm"));
    let bytes = write_dicom_bytes(source).unwrap();
    std::fs::write(&input, &bytes).unwrap();
    transcode_dicom_file(&input, &output, uid).unwrap();
    let again = |bytes: Vec<u8>| read_dicom_bytes(bytes).unwrap();
    let mut all = vec![
        ("file", read_dicom_file(&output).unwrap()),
        ("bytes", again(transcode_dicom_bytes(&bytes, uid).unwrap())),
        ("object", transcode_dcmnorm_object(source, uid).unwrap()),
        (
            "redaction",
            redact_dicom_pixels_to_transfer_syntax(source, uid, &[], [0; 3]).unwrap(),
        ),
    ];
    #[cfg(not(target_arch = "wasm32"))]
    {
        use super::streaming_transcode::{
            prepare_streaming_dataset_for_dimse, receive_and_transcode_stream_to_file,
        };
        use dcmnorm_encoding::transfer_syntax::TransferSyntaxIndex as _;
        use dcmnorm_transcode::TransferSyntaxRegistry;
        let syntax = |uid: &str| TransferSyntaxRegistry.get(uid).unwrap();
        if let Some(sending) = prepare_streaming_dataset_for_dimse(&input, uid).unwrap() {
            let mut sent = Vec::new();
            sending.write_to(&mut sent).unwrap();
            let sent =
                dcmnorm_object::InMemDicomObject::read_dataset_with_ts(&sent[..], syntax(uid))
                    .unwrap();
            let meta = dcmnorm_object::FileMetaTableBuilder::new().transfer_syntax(uid);
            all.push(("sent", sent.with_meta(meta).unwrap()));
        }
        let source_syntax = syntax(source.meta().transfer_syntax());
        if uid != BASELINE {
            let mut wire = Vec::new();
            source
                .write_dataset_with_ts(&mut wire, source_syntax)
                .unwrap();
            let received = folder.join("received.dcm");
            let mut file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&received)
                .unwrap();
            let meta = source.meta();
            receive_and_transcode_stream_to_file(
                &mut &wire[..],
                source_syntax,
                uid,
                &meta.media_storage_sop_class_uid,
                &meta.media_storage_sop_instance_uid,
                &mut |_| Ok(()),
                &mut file,
                &received,
            )
            .unwrap();
            all.push(("received", read_dicom_file(&received).unwrap()));
            assert_eq!(
                std::fs::read_dir(&folder).unwrap().count(),
                3,
                "no file is left over"
            );
        }
    }
    std::fs::remove_dir_all(&folder).ok();
    all
}

fn text(object: &DefaultDicomObject, tag: dcmnorm_core::Tag) -> Option<String> {
    let element = object.get(tag)?;
    Some(element.to_str().unwrap().trim().to_owned())
}

/// The new file looks whole, so it says for good that it isn't.
#[test]
fn converted_files_say_that_image_data_was_missing() {
    let note = "Image data missing: frames 2 to 3, 5 of 5 lacked part of their JPEG 2000 data when this file was \
                converted. They have less detail than the original or blank parts.";
    let frames = [
        WHOLE.to_vec(),
        incomplete(),
        cut_off(),
        without_end_marker(),
        incomplete(),
    ];
    let mut source = object(0.0, &frames);
    source.remove_element(tags::LOSSY_IMAGE_COMPRESSION);
    source.put_str(tags::DERIVATION_DESCRIPTION, VR::ST, "Sharpened");
    // A receiver converts several frames only if a table says where each begins.
    let fragments = source.get(tags::PIXEL_DATA).unwrap().fragments().unwrap();
    let fragments = fragments.to_vec();
    let offsets = fragments.iter().scan(0, |at, fragment| {
        let start = *at;
        *at += 8 + fragment.len() as u32;
        Some(start)
    });
    source.put(DataElement::new(
        tags::PIXEL_DATA,
        VR::OB,
        PixelFragmentSequence::new(offsets.collect::<Vec<_>>(), fragments),
    ));
    let shown = |object: &DefaultDicomObject| {
        let options = RenderPipelineOptions::default();
        let all = render_all_dicom_frames(object, RenderOutputFormat::Raw, &options).unwrap();
        all.into_iter().map(|frame| frame.bytes).collect::<Vec<_>>()
    };
    let wanted = shown(&source);
    for uid in [EXPLICIT, HTJ2K_LOSSLESS] {
        let all = conversions(&mut source, uid);
        assert_eq!(all.len(), if uid == EXPLICIT { 6 } else { 5 });
        for (way, new) in all {
            assert_eq!(
                text(&new, tags::LOSSY_IMAGE_COMPRESSION).as_deref(),
                Some("01"),
                "{way}"
            );
            let method = text(&new, tags::LOSSY_IMAGE_COMPRESSION_METHOD);
            assert_eq!(method.as_deref(), Some("ISO_15444_1"), "{way}");
            let ratio = text(&new, tags::LOSSY_IMAGE_COMPRESSION_RATIO).unwrap();
            let stored: usize = frames
                .iter()
                .map(|frame| frame.len().next_multiple_of(2))
                .sum();
            let measured = (5 * 64 * 64 * 2) as f64 / stored as f64;
            assert_eq!(ratio, format!("{measured:.2}"), "{way}");
            let description = text(&new, tags::DERIVATION_DESCRIPTION).unwrap();
            assert_eq!(description, format!("Sharpened\r\n{note}"), "{way}");
            for tag in [
                tags::IMAGE_TYPE,
                tags::SOP_INSTANCE_UID,
                tags::IMAGE_COMMENTS,
            ] {
                assert_eq!(text(&new, tag), text(&source, tag), "{way}");
            }
            assert_eq!(shown(&new), wanted, "{way}");
            // The next conversion adds nothing.
            let next = transcode_dcmnorm_object(&new, "1.2.840.10008.1.2.5").unwrap();
            assert_eq!(
                text(&next, tags::DERIVATION_DESCRIPTION).unwrap(),
                description
            );
        }
    }
}

#[test]
fn whole_images_get_no_note() {
    let mut source = object(0.0, &[WHOLE.to_vec(), without_end_marker()]);
    source.remove_element(tags::LOSSY_IMAGE_COMPRESSION);
    for (way, new) in conversions(&mut source, EXPLICIT) {
        assert!(new.get(tags::LOSSY_IMAGE_COMPRESSION).is_none(), "{way}");
        assert!(new.get(tags::DERIVATION_DESCRIPTION).is_none(), "{way}");
    }
    // Nor one that is copied as it is: its frames still tell.
    let source = object(0.0, &[incomplete()]);
    let same = transcode_dcmnorm_object(&source, source.meta().transfer_syntax()).unwrap();
    assert!(same.get(tags::DERIVATION_DESCRIPTION).is_none());
    assert_eq!(frame_warnings(&same).len(), 1);
}

#[test]
fn a_ratio_that_is_there_stays_and_a_full_description_too() {
    let mut source = object(0.0, &[incomplete()]);
    source.put_str(tags::LOSSY_IMAGE_COMPRESSION, VR::CS, "01");
    source.put_str(tags::LOSSY_IMAGE_COMPRESSION_RATIO, VR::DS, "12.5");
    source.put_str(tags::LOSSY_IMAGE_COMPRESSION_METHOD, VR::CS, "ISO_15444_1");
    let long = "x".repeat(1000);
    source.put_str(tags::DERIVATION_DESCRIPTION, VR::ST, long.as_str());
    source.put_str(tags::IMAGE_COMMENTS, VR::LT, "Good");
    for (way, new) in conversions(&mut source, EXPLICIT) {
        assert_eq!(
            text(&new, tags::LOSSY_IMAGE_COMPRESSION_RATIO).as_deref(),
            Some("12.5"),
            "{way}"
        );
        assert_eq!(
            text(&new, tags::DERIVATION_DESCRIPTION),
            Some(long.clone()),
            "{way}"
        );
        let comments = text(&new, tags::IMAGE_COMMENTS).unwrap();
        assert!(
            comments.starts_with("Good\r\nImage data missing: the image lacked part of its"),
            "{way}"
        );
    }
    // Encoding with loss after that is a step of its own.
    source.remove_element(tags::LOSSY_IMAGE_COMPRESSION);
    source.remove_element(tags::LOSSY_IMAGE_COMPRESSION_RATIO);
    source.remove_element(tags::LOSSY_IMAGE_COMPRESSION_METHOD);
    let new = transcode_dcmnorm_object(&source, "1.2.840.10008.1.2.4.91").unwrap();
    assert_eq!(
        text(&new, tags::LOSSY_IMAGE_COMPRESSION).as_deref(),
        Some("01")
    );
}

#[test]
fn a_caller_can_write_the_note_again() {
    let source = object(0.0, &[incomplete(), without_end_marker(), cut_off()]);
    let warnings = frame_warnings(&source);
    let converted = transcode_dcmnorm_object(&source, EXPLICIT).unwrap();
    let mut edited = converted.clone();
    mark_missing_image_data(&mut edited, &warnings);
    assert!(edited == converted, "it is there already");
    edited.put_str(tags::DERIVATION_DESCRIPTION, VR::ST, "Edited");
    mark_missing_image_data(&mut edited, &warnings);
    mark_missing_image_data(&mut edited, &warnings);
    let note = text(&converted, tags::DERIVATION_DESCRIPTION).unwrap();
    let wanted = format!("Edited\r\n{note}");
    assert_eq!(text(&edited, tags::DERIVATION_DESCRIPTION), Some(wanted));
    // Nothing to say.
    let mut whole = object(0.0, &[WHOLE.to_vec(), WHOLE.to_vec()]);
    let before = write_dicom_bytes(&mut whole).unwrap();
    mark_missing_image_data(&mut whole, &warnings[1..2]);
    mark_missing_image_data(&mut whole, &[]);
    assert_eq!(write_dicom_bytes(&mut whole).unwrap(), before);
}

#[test]
fn textures_say_which_layers_lack_image_data() {
    let good = object(0.0, &[WHOLE.to_vec()]);
    let cine = object(0.0, &[WHOLE.to_vec(), incomplete(), without_end_marker()]);
    let one = |object, frame| {
        pack_dicom_frame_texture(object, frame, None, None, TextureCompression::None)
            .unwrap()
            .meta
    };
    assert_eq!(one(&good, 0).warning, None);
    assert_eq!(one(&cine, 0).warning, None);
    assert_eq!(one(&cine, 1).warning, MISSING);
    assert_eq!(one(&cine, 1).to_json()["warning"], "image_data_missing");
    assert_eq!(one(&cine, 2).warning, Some("end_marker_missing"));

    let stack = |sources: &[(&DefaultDicomObject, usize)]| {
        pack_dicom_frame_stack_texture(sources, None, TextureCompression::None)
            .unwrap()
            .meta
    };
    let whole = stack(&[(&good, 0), (&cine, 0)]);
    assert_eq!(whole.warning, None);
    assert!(whole.layer_warnings.is_empty());
    let mixed = stack(&[(&cine, 2), (&cine, 1), (&good, 0)]);
    assert_eq!(mixed.warning, MISSING, "the worst of them");
    assert_eq!(
        mixed.layer_warnings,
        [Some("end_marker_missing"), MISSING, None]
    );
    assert_eq!(
        mixed.to_json()["layerWarnings"],
        serde_json::json!(["end_marker_missing", "image_data_missing", null])
    );
}

#[test]
fn a_frame_can_be_asked_for_its_warning_alone() {
    let cine = object(0.0, &[WHOLE.to_vec(), incomplete(), without_end_marker()]);
    let warnings = [0, 1, 2, 3].map(|frame| frame_warning(&cine, frame));
    assert_eq!(warnings, [None, MISSING, Some("end_marker_missing"), None]);
}

const END: Option<&str> = Some("end_marker_missing");
const UNKNOWN: Option<&str> = Some("completeness_unknown");

/// What writes new pixels from these can find out that a frame lacks some.
#[test]
fn rendered_frames_carry_their_warning() {
    let cine = object(
        0.0,
        &[
            WHOLE.to_vec(),
            incomplete(),
            without_end_marker(),
            cut_off(),
        ],
    );
    let wanted = [None, MISSING, END, MISSING];
    let options = |frame_index| RenderPipelineOptions {
        frame_index,
        ..Default::default()
    };
    for format in [RenderOutputFormat::Png, RenderOutputFormat::Raw] {
        let all = render_all_dicom_frames(&cine, format, &options(0)).unwrap();
        assert_eq!(all.iter().map(|f| f.warning).collect::<Vec<_>>(), wanted);
        for (frame, warning) in wanted.iter().enumerate() {
            let one = render_dicom_frame(&cine, format, &options(frame)).unwrap();
            assert_eq!(one.warning, *warning, "{frame}");
        }
    }
    let pixels = render_dicom_frame_pixels(&cine, &options(1)).unwrap();
    assert_eq!(pixels.warning, MISSING);
    let movie = render_all_dicom_video_frames(&cine, &options(0)).unwrap();
    assert_eq!(movie.iter().map(|f| f.warning).collect::<Vec<_>>(), wanted);
}

#[test]
fn the_warnings_of_all_frames() {
    let listed = |object: &DefaultDicomObject| {
        let warnings = frame_warnings(object);
        let pair = |w: &FrameWarning| (w.frame_index, w.warning);
        warnings.iter().map(pair).collect::<Vec<_>>()
    };
    let whole = || WHOLE.to_vec();
    assert_eq!(listed(&object(0.0, &[whole(), whole()])), []);
    let unreadable = WHOLE[..60].to_vec();
    let frames = [whole(), incomplete(), without_end_marker(), unreadable];
    let mut cine = object(0.0, &frames);
    let wanted = [(1, MISSING), (2, END), (3, UNKNOWN)].map(|(i, w)| (i, w.unwrap()));
    assert_eq!(listed(&cine), wanted);
    let bytes = write_dicom_bytes(&mut cine).unwrap();
    let from_source = frame_warnings_source(DicomSource::Bytes(&bytes)).unwrap();
    assert_eq!(from_source, frame_warnings(&cine));

    // 4 fragments for 3 frames, and nothing says which is whose.
    cine.put_str(tags::NUMBER_OF_FRAMES, VR::IS, "3");
    let unknown = UNKNOWN.unwrap();
    assert_eq!(listed(&cine), [(0, unknown), (1, unknown), (2, unknown)]);
    // Frames that aren't there take no time.
    cine.put_str(tags::NUMBER_OF_FRAMES, VR::IS, "1000000000");
    assert_eq!(listed(&cine).len(), 4);

    // The source of a transcode tells; the new object can't.
    let source = object(0.0, &[incomplete()]);
    assert_eq!(listed(&source), [(0, "image_data_missing")]);
    let new = transcode_dcmnorm_object(&source, "1.2.840.10008.1.2.1").unwrap();
    assert_eq!(listed(&new), []);
}

/// Every JPEG 2000 file of the tests that decodes was checked in full, and none is called incomplete by mistake.
#[test]
fn whole_files_have_no_warnings() {
    let folder = concat!(env!("CARGO_MANIFEST_DIR"), "/test/files");
    let mut checked = 0;
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if !name.ends_with(".dcm") || name == "jpeg2000_missing_data.dcm" {
            continue;
        }
        let Ok(object) = read_dicom_file(&path) else {
            continue;
        };
        if super::io::is_jpeg2000_transfer_syntax(object.meta().transfer_syntax()) {
            // Its data is all there, too.
            let warning =
                (name == "sc_rgb_in_one_component.dcm").then_some((0, "color_order_uncertain"));
            let listed = frame_warnings(&object)
                .iter()
                .map(|w| (w.frame_index, w.warning))
                .collect::<Vec<_>>();
            assert_eq!(listed, Vec::from_iter(warning), "{name}");
            checked += 1;
        }
    }
    assert!(checked > 3, "{checked}");
}

#[test]
fn volumes_say_that_a_slice_lacks_image_data() {
    let warning = |frames: [Vec<u8>; 3]| {
        let mut objects: Vec<DefaultDicomObject> = frames
            .into_iter()
            .zip([0.0, 1.0, 2.0])
            .map(|(frame, z)| object(z, &[frame]))
            .collect();
        let volume = build_volume_from_objects(&objects.iter().collect::<Vec<_>>()).unwrap();

        // The same from files.
        let folder = std::env::temp_dir().join(format!(
            "dcmnorm-jpeg2000-defect-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&folder).unwrap();
        let paths: Vec<PathBuf> = objects
            .iter_mut()
            .enumerate()
            .map(|(index, object)| {
                let path = folder.join(format!("{index}.dcm"));
                std::fs::write(&path, write_dicom_bytes(object).unwrap()).unwrap();
                path
            })
            .collect();
        let from_files = build_volume(&paths).unwrap();
        std::fs::remove_dir_all(&folder).ok();
        assert_eq!(from_files.warning, volume.warning);

        let packed = pack_volume_texture(&volume, None, None, TextureCompression::None).unwrap();
        assert_eq!(packed.meta.warning, volume.warning);
        volume.warning
    };
    let whole = || WHOLE.to_vec();
    assert_eq!(warning([whole(), whole(), whole()]), None);
    assert_eq!(
        warning([whole(), incomplete(), without_end_marker()]),
        MISSING
    );
    assert_eq!(warning([whole(), cut_off(), whole()]), MISSING);
    assert_eq!(
        warning([whole(), whole(), without_end_marker()]),
        Some("end_marker_missing")
    );
}

#[test]
fn the_logic_check_counts_frames_that_lack_image_data() {
    let found = |frames: &[Vec<u8>]| {
        check_dicom_logic(&object(0.0, frames))
            .findings
            .iter()
            .filter(|finding| finding.rule_id.starts_with("pixel/jpeg2000"))
            .map(|finding| (finding.rule_id, finding.message[..6].to_owned()))
            .collect::<Vec<_>>()
    };
    assert_eq!(found(&[WHOLE.to_vec()]), []);
    assert_eq!(
        found(&[
            WHOLE.to_vec(),
            incomplete(),
            cut_off(),
            without_end_marker()
        ]),
        [
            ("pixel/jpeg2000-image-data-missing", "2 of 4".to_owned()),
            ("pixel/jpeg2000-end-marker-missing", "1 of 4".to_owned())
        ]
    );
}
