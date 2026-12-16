//! H.264 DICOM through our own decoder: part of `video_tests`, and like it never in need of FFmpeg.

use super::*;
use crate::dicom_io::{index_video, VideoSegmentsError};

/// An H.264 clip of test/files/video by its name.
fn h264(name: &str) -> DefaultDicomObject {
    read(&format!("video/h264/{name}.dcm"))
}

/// The frame number in the blocks along the top of a clip's frame.
fn marker(frame: &[u8], width: usize, samples: usize) -> usize {
    (0..16.min(width / 16)).fold(0, |marker, bit| {
        let middle = 8 * width + bit * 16 + 8;
        marker | usize::from(frame[middle * samples] > 126) << bit
    })
}

/// Every H.264 clip that is whole: the size, the attributes and each frame in its place. That covers
/// 10 bits and 4:2:2, fields, all containers and 1088 coded lines for 1080.
#[test]
fn reads_every_h264_clip() {
    let mut read_clips = 0;
    for entry in manifest() {
        let damaged = !entry["damaged_frames"].as_array().unwrap().is_empty();
        if entry["codec"] != "h264" || damaged {
            continue;
        }
        let name = entry["dicom"].as_str().unwrap();
        let object = read(&format!("video/{name}"));
        assert_eq!(video_frame_count_note(&object), None, "{name}");
        let native = to(&object, EXPLICIT);
        let size = |key: &str| entry[key].as_u64().unwrap() as usize;
        let (width, height, frames) = (size("width"), size("height"), size("frames"));
        let grey = entry["grey"].as_bool().unwrap();
        let samples = if grey { 1 } else { 3 };
        assert_eq!(
            text(&native, tags::NUMBER_OF_FRAMES).unwrap(),
            frames.to_string(),
            "{name}"
        );
        let expected = if grey { "MONOCHROME2" } else { "RGB" };
        assert_eq!(
            text(&native, tags::PHOTOMETRIC_INTERPRETATION).unwrap(),
            expected,
            "{name}"
        );
        for (tag, value) in [
            (tags::BITS_ALLOCATED, 8),
            (tags::BITS_STORED, 8),
            (tags::HIGH_BIT, 7),
            (tags::PIXEL_REPRESENTATION, 0),
        ] {
            assert_eq!(number(&native, tag), Some(value), "{name} {tag}");
        }
        let all = pixels(&native);
        assert_eq!(all.len(), width * height * samples * frames, "{name}");
        for (n, frame) in all.chunks(all.len() / frames).enumerate() {
            assert_eq!(marker(frame, width, samples), n, "{name}");
        }
        read_clips += 1;
    }
    assert!(read_clips >= 15, "{read_clips} clips");
}

/// 8-bit RGB as FFmpeg makes it of the same frame (FFmpeg 7.1.5, rgb24, accurate rounding).
#[test]
fn ten_bits_and_422_become_8_bit_rgb() {
    let frame = raw_frame(&h264("h264_422_10bit"), 20).unwrap();
    for (y, x, expected) in [
        (60, 300, [136, 72, 52]),
        (150, 176, [96, 67, 59]),
        (250, 60, [118, 62, 40]),
        (250, 300, [79, 33, 17]),
    ] {
        let at = (y * 352 + x) * 3;
        for (got, expected) in frame[at..at + 3].iter().zip(expected) {
            assert!(got.abs_diff(expected) <= 1, "{y} {x}: {got} {expected}");
        }
    }
}

#[test]
fn one_h264_frame_takes_only_its_segment() {
    for name in ["h264_cabac", "h264_open_gop", "h264_mbaff", "h264_grey"] {
        let object = h264(name);
        let index = video::open(&object).unwrap().index;
        let all = pixels(&to(&object, EXPLICIT));
        let frame_len = all.len() / 36;
        for frame in [0, 17, 18, 35] {
            counters::reset();
            let one = raw_frame(&object, frame).unwrap();
            let segment = &index.segments[index.segment_of(frame as u32).unwrap()];
            let (decoded, most) = (counters::pictures_decoded(), segment.units.len());
            assert!((1..=most).contains(&decoded), "{name} {frame}: {decoded}");
            assert!(most <= 18, "{name} {frame}: a segment of {most}");
            if frame == 0 {
                assert_eq!(decoded, 1, "{name}");
            }
            let range = frame * frame_len..(frame + 1) * frame_len;
            assert!(one == all[range], "{name} frame {frame}");
        }
        counters::reset();
        to(&object, EXPLICIT);
        assert!(counters::segments_decoded() > 1, "{name}");
    }
}

/// The stream is the same whatever level or profile the transfer syntax stands for, 3D included,
/// and in pieces too.
#[test]
fn every_h264_syntax_is_read() {
    let mut object = h264("h264_cabac");
    let expected = pixels(&to(&object, EXPLICIT));
    let stream = fragments(&object).concat();
    let (first, second) = stream.split_at(1000);
    let pieces = vec![first.to_vec(), second.to_vec()];
    for last in 102..=106 {
        let uid = format!("1.2.840.10008.1.2.4.{last}");
        for (uid, held) in [
            (uid.clone(), vec![stream.clone()]),
            (format!("{uid}.1"), pieces.clone()),
        ] {
            set_transfer_syntax(&mut object, &uid);
            set_fragments(&mut object, vec![], held);
            assert!(pixels(&to(&object, EXPLICIT)) == expected, "{uid}");
            assert_eq!(video_engine_name_for(&uid), Some("builtin"), "{uid}");
            let support = list_transfer_syntax_support();
            let entry = support.iter().find(|e| e.uid == uid).unwrap();
            assert!(entry.can_decode_pixel_data, "{uid}");
            // The others ask for more than a level.
            let writes = [H264, H264_42].contains(&uid.as_str());
            assert_eq!(can_encode_transfer_syntax(&uid), writes, "{uid}");
            assert_eq!(entry.can_encode_pixel_data, writes, "{uid}");
        }
    }
}

#[test]
fn the_h264_stream_knows_its_frame_count() {
    for declared in ["999", "5", "junk"] {
        let mut object = h264("h264_open_gop");
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, declared);
        counters::reset();
        let note = video_frame_count_note(&object).expect("a note");
        assert_eq!(counters::segments_decoded(), 0, "counted, not decoded");
        assert!(note.contains(declared) && note.contains("36"), "{note}");
        assert_eq!(note.contains("missing"), declared == "999", "{note}");

        let native = to(&object, EXPLICIT);
        assert_eq!(text(&native, tags::NUMBER_OF_FRAMES).unwrap(), "36");
        assert_eq!(pixels(&native).len(), 36 * 352 * 288 * 3);
        let options = RenderPipelineOptions::default();
        let all = render_all_dicom_frames(&object, RenderOutputFormat::Raw, &options).unwrap();
        assert_eq!(all.len(), 36);
        assert!(raw_frame(&object, 35).unwrap() == all[35].bytes);
        assert!(matches!(
            raw_frame(&object, 36),
            Err(RenderError::InvalidFrameIndex {
                requested: 36,
                number_of_frames: 36
            })
        ));
        // As the command does it.
        let (_, told) = crate::dicom_io::prepare_video_for_rendering(object, true).unwrap();
        assert_eq!(told, Some(note));
    }
}

/// What is taken as a whole must be whole: the first damaged frame ends it, by its number. The
/// frames around it can be had one by one.
#[test]
fn damaged_h264_is_not_converted() {
    let intact = pixels(&to(&h264("h264_cabac"), EXPLICIT));
    let intact: Vec<&[u8]> = intact.chunks(352 * 288 * 3).collect();
    for (name, first, good) in [
        ("h264_truncated", 21, vec![0, 20]),
        ("h264_flipped", 13, vec![12, 14, 35]),
        ("h264_lost_reference", 17, vec![0, 16]),
        ("h264_lost_slice", 18, vec![]),
    ] {
        let object = h264(name);
        let named = format!("frame {first}");
        let message = refusal(&object, EXPLICIT);
        assert!(message.contains(&named), "{name}: {message}");
        let options = RenderPipelineOptions::default();
        for message in [
            render_all_dicom_frames(&object, RenderOutputFormat::Raw, &options).map(|_| ()),
            render_all_dicom_video_frames(&object, &options).map(|_| ()),
            raw_frame(&object, first).map(|_| ()),
        ]
        .map(|result| result.unwrap_err().to_string())
        {
            assert!(message.contains(&named), "{name}: {message}");
        }
        // Those that are cut from h264_cabac are its frames.
        for n in good {
            assert!(raw_frame(&object, n).unwrap() == intact[n], "{name} {n}");
        }
        for n in [first - 1, first + 10] {
            let held = n < 22 || name != "h264_truncated";
            assert_eq!(raw_frame(&object, n).is_ok(), held, "{name} {n}");
        }
    }
}

/// The index says it all, so nothing is decoded, for each of the syntaxes.
#[test]
fn the_logic_check_looks_into_h264() {
    const COUNT: &str = "pixel/video-frame-count-mismatch";
    const UNREADABLE: &str = "pixel/video-stream-unreadable";
    for last in 102..=106 {
        let mut object = h264("h264_cabac");
        set_transfer_syntax(&mut object, &format!("1.2.840.10008.1.2.4.{last}"));
        counters::reset();
        assert_eq!(logic(&object), [], "{last}");
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, "50");
        assert_eq!(logic(&object), [(COUNT, true)], "{last}");
        assert_eq!(counters::segments_decoded(), 0, "{last}");

        let mpeg2 = fragments(&clip("ipb_closed")).concat();
        for stream in [vec![0x55; 4000], mpeg2] {
            set_fragments(&mut object, vec![], vec![stream]);
            assert_eq!(logic(&object), [(UNREADABLE, true)], "{last}");
            let message = &crate::dicom_io::check_dicom_logic(&object).findings[0].message;
            assert!(message.contains("H.264 video stream"), "{message}");
        }
    }
    // Valid H.264 that is not read is no fault of the file, and is named.
    let mut object = h264("h264_cabac");
    let stream = std::fs::read(fixture("video/h264/upstream/unsupported_444.h264")).unwrap();
    set_fragments(&mut object, vec![], vec![stream]);
    assert_eq!(logic(&object), [(UNREADABLE, false)]);
    let message = refusal(&object, EXPLICIT);
    assert!(message.contains("4:4:4"), "{message}");
}

/// FFmpeg reads these, and isn't asked: the message says so and what helps.
#[test]
fn h264_that_is_not_read_comes_with_advice() {
    let mut object = h264("h264_cabac");
    let both = [
        fragments(&object).concat(),
        fragments(&h264("h264_422_10bit")).concat(),
    ]
    .concat();
    let upstream = |name: &str| {
        std::fs::read(fixture(&format!(
            "video/h264/upstream/unsupported_{name}.h264"
        )))
        .unwrap()
    };
    let resized = [
        fragments(&object).concat(),
        fragments(&h264("h264_hd")).concat(),
    ]
    .concat();
    for (stream, named) in [
        (upstream("444"), "4:4:4"),
        (upstream("lossless"), "lossless"),
        (upstream("420_9bit"), "bit depth"),
        (both, "a change of bit depth"),
        (resized, "a change of frame size"),
    ] {
        set_fragments(&mut object, vec![], vec![stream]);
        let logic = crate::dicom_io::check_dicom_logic(&object);
        for message in [
            refusal(&object, EXPLICIT),
            raw_frame(&object, 0).unwrap_err().to_string(),
            logic.findings[0].message.clone(),
        ] {
            for part in [named, "with or without FFmpeg", "4:2:0", "another tool"] {
                assert!(message.contains(part), "{part}: {message}");
            }
        }
    }
}

/// A `.106` file: the base view of `h264_cabac`, and for each of its pictures a slice of another
/// view (nal_unit_type 20), which a decoder of the base view passes over.
fn stereo(declared: &str) -> DefaultDicomObject {
    let mut object = h264("h264_cabac");
    let stream = fragments(&object).concat();
    let mut both = Vec::new();
    let mut rest = &stream[..];
    while let Some(at) = rest[1..].windows(3).position(|w| w == [0, 0, 1]) {
        let (unit, behind) = rest.split_at(at + 1);
        both.extend_from_slice(unit);
        if matches!(unit.iter().find(|&&b| b > 1).map(|b| b & 0x1F), Some(1 | 5)) {
            both.extend_from_slice(&[0, 0, 1, 0x74, 0x40, 0, 0x2F, 0x88, 0x84]);
        }
        rest = behind;
    }
    both.extend_from_slice(rest);
    set_transfer_syntax(&mut object, "1.2.840.10008.1.2.4.106");
    set_fragments(&mut object, vec![], vec![both]);
    put_text(&mut object, tags::STEREO_PAIRS_PRESENT, VR::CS, "YES");
    put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, declared);
    object
}

/// Only the base view is read. Native frames that claim to be stereo are left and right in turn
/// (PS3.3 C.7.6.6.1.3), which these are not.
#[test]
fn one_view_of_stereo_is_not_stereo() {
    let flat = pixels(&to(&h264("h264_cabac"), EXPLICIT));
    for declared in ["72", "36"] {
        let object = stereo(declared);
        let claim = mpeg::VideoFrameClaim::of(&object).unwrap();
        let native = to(&object, EXPLICIT);
        assert!(pixels(&native) == flat);
        assert_eq!(text(&native, tags::STEREO_PAIRS_PRESENT).unwrap(), "NO");
        assert_eq!(text(&native, tags::NUMBER_OF_FRAMES).unwrap(), "36");
        // Either way of counting them is no fault, and the user hears what is gone.
        assert_eq!(logic(&object), [], "{declared}");
        let note = video_frame_count_note(&object).expect("a note");
        assert!(note.contains("one of its two views"), "{note}");
        assert!(!note.contains("NumberOfFrames is"), "{note}");
        assert_eq!(claim.note_after(&native), Some(note.clone()));
        let (_, told) = crate::dicom_io::prepare_video_for_rendering(object, true).unwrap();
        assert_eq!(told, Some(note));
    }
    let wrong = stereo("50");
    assert_eq!(logic(&wrong), [("pixel/video-frame-count-mismatch", true)]);
    let note = video_frame_count_note(&wrong).unwrap();
    assert!(note.contains("50") && note.contains("36 frames"), "{note}");

    // Without the attribute the stream tells, and nothing is added.
    let mut silent = stereo("72");
    silent.remove_element(tags::STEREO_PAIRS_PRESENT);
    let note = video_frame_count_note(&silent).expect("a note");
    assert!(note.contains("one of its two views"), "{note}");
    assert!(to(&silent, EXPLICIT)
        .get(tags::STEREO_PAIRS_PRESENT)
        .is_none());
}

/// A file that is marked as stereo, but whose stream has one view. Twice its frames may be both views
/// or a video that lost half of itself, so that is a warning. Nobody is told of a view that is left
/// out.
#[test]
fn stereo_without_a_second_view_is_not_taken_at_its_word() {
    const COUNT: &str = "pixel/video-frame-count-mismatch";
    let mut object = h264("h264_cabac");
    set_transfer_syntax(&mut object, "1.2.840.10008.1.2.4.106");
    put_text(&mut object, tags::STEREO_PAIRS_PRESENT, VR::CS, "YES");
    for (declared, finding) in [
        ("36", None),
        ("72", Some((COUNT, false))),
        ("50", Some((COUNT, true))),
    ] {
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, declared);
        assert_eq!(logic(&object), Vec::from_iter(finding), "{declared}");
        let note = video_frame_count_note(&object).expect("a note");
        assert!(!note.contains("two views"), "{note}");
        assert!(note.contains("only one view"), "{note}");
        assert_eq!(note.contains("half"), declared == "72", "{note}");
        assert!(note.contains(declared), "{note}");
        let native = to(&object, EXPLICIT);
        assert_eq!(text(&native, tags::STEREO_PAIRS_PRESENT).unwrap(), "NO");
    }
    // What is there for each frame may be doubtful in the same way, and is no more than that.
    put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, "36");
    let times = PrimitiveValue::Strs(vec!["40".to_string(); 72].into());
    object.put(DataElement::new(tags::FRAME_TIME_VECTOR, VR::DS, times));
    assert_eq!(logic(&object), [(COUNT, false)]);
}

/// A `.105` file whose stream says with a frame packing SEI message how its views are packed.
fn packed(arrangement: Option<u8>) -> DefaultDicomObject {
    let mut object = h264("h264_cabac");
    let mut stream = fragments(&object).concat();
    if let Some(kind) = arrangement {
        // An id of 0, no cancelling, the kind, no quincunx, and the left view first.
        let bits = (0b10 << 14 | u16::from(kind) << 7 | 1).to_be_bytes();
        let slice = stream
            .windows(4)
            .position(|w| w[..3] == [0, 0, 1] && w[3] & 0x1F == 5);
        let message = [&[0, 0, 1, 6, 45, 5], &bits[..], &[0x11, 0x11, 0x11, 0x80]].concat();
        let at = slice.unwrap();
        stream.splice(at..at, message);
    }
    set_transfer_syntax(&mut object, "1.2.840.10008.1.2.4.105");
    set_fragments(&mut object, vec![], vec![stream]);
    put_text(&mut object, tags::STEREO_PAIRS_PRESENT, VR::CS, "YES");
    object
}

/// Frames that hold both views are no pairs of frames, which is what YES means in native data. In the
/// file itself it is right (PS3.5 8.2.8).
#[test]
fn frames_with_both_views_are_no_pairs_of_frames() {
    let flat = pixels(&to(&h264("h264_cabac"), EXPLICIT));
    for arrangement in [None, Some(0), Some(3), Some(4)] {
        let object = packed(arrangement);
        assert_eq!(logic(&object), []);
        let claim = mpeg::VideoFrameClaim::of(&object).unwrap();
        for uid in [EXPLICIT, HTJ2K] {
            let converted = to(&object, uid);
            assert_eq!(text(&converted, tags::STEREO_PAIRS_PRESENT).unwrap(), "NO");
            assert_eq!(text(&converted, tags::NUMBER_OF_FRAMES).unwrap(), "36");
            if uid == EXPLICIT {
                assert!(pixels(&converted) == flat);
            }
            let note = claim.note_after(&converted).expect("a note");
            assert!(note.contains("both views in each frame"), "{note}");
            assert_eq!(video_frame_count_note(&object), Some(note));
        }
        let same = to(&object, "1.2.840.10008.1.2.4.105");
        assert_eq!(text(&same, tags::STEREO_PAIRS_PRESENT).unwrap(), "YES");
    }
    // Left and right in turn: the one arrangement that native data has, too.
    let object = packed(Some(5));
    assert_eq!(video_frame_count_note(&object), None);
    let native = to(&object, EXPLICIT);
    assert_eq!(text(&native, tags::STEREO_PAIRS_PRESENT).unwrap(), "YES");

    // Frames that are 2D, says the stream. So there is one view, whatever the file says.
    let mut object = packed(Some(6));
    let note = video_frame_count_note(&object).expect("a note");
    assert!(note.contains("only one view"), "{note}");
    let native = to(&object, EXPLICIT);
    assert_eq!(text(&native, tags::STEREO_PAIRS_PRESENT).unwrap(), "NO");
    object.remove_element(tags::STEREO_PAIRS_PRESENT);
    assert_eq!(video_frame_count_note(&object), None);
    // Unless others in it are not.
    let streams = [packed(Some(6)), packed(Some(3))].map(|o| fragments(&o).concat());
    set_fragments(&mut object, vec![], vec![streams.concat()]);
    assert_eq!(video::frame_packing(&object), Some(3));
    // And a type that the standard doesn't have hides none that comes later.
    for (known, unknown) in [(3, 7), (5, 9), (6, 127)] {
        let streams = [unknown, known].map(|kind| fragments(&packed(Some(kind))).concat());
        set_fragments(&mut object, vec![], vec![streams.concat()]);
        assert_eq!(video::frame_packing(&object), Some(known));
    }
    // A type that the standard doesn't have says nothing, so the file is taken at its word.
    let note = video_frame_count_note(&packed(Some(9))).expect("a note");
    assert!(note.contains("both views in each frame"), "{note}");

    // Behind another message in the same unit, of the bytes 0 0 1 2. They can't stand like that in a
    // stream, so it has a 3 in between, which doesn't count.
    let mut object = packed(None);
    let unit = [0, 0, 1, 6, 5, 4, 0, 0, 3, 1, 2, 45, 5, 0x81, 0x81];
    let unit = [&unit[..], &[0x11, 0x11, 0x11, 0x80]].concat();
    let stream = [unit, fragments(&object).concat()].concat();
    set_fragments(&mut object, vec![], vec![stream]);
    assert_eq!(video::frame_packing(&object), Some(3));

    // Messages that are cut off say nothing.
    for message in [&[45, 0][..], &[45], &[45, 9], &[45, 9, 0], &[255, 255], &[]] {
        let mut object = packed(None);
        let stream = [&[0, 0, 1, 6], message, &fragments(&object).concat()].concat();
        set_fragments(&mut object, vec![], vec![stream]);
        assert_eq!(video::frame_packing(&object), None, "{message:?}");
    }

    let mut flat = packed(None);
    put_text(&mut flat, tags::STEREO_PAIRS_PRESENT, VR::CS, "NO");
    assert_eq!(video_frame_count_note(&flat), None);
}

/// Attributes for both views agree with such a file, but not with what comes out of it.
#[test]
fn stereo_counts_per_frame_attributes_for_both_views() {
    let mut object = stereo("72");
    let times = PrimitiveValue::Strs(vec!["40".to_string(); 72].into());
    object.put(DataElement::new(tags::FRAME_TIME_VECTOR, VR::DS, times));
    assert_eq!(logic(&object), []);
    let note = video_frame_count_note(&object).unwrap();
    assert!(
        note.contains("FrameTimeVector still describes 72"),
        "{note}"
    );
}

/// The full-range clip with another colour matrix in its sequence parameter sets.
fn with_matrix(code: u8) -> DefaultDicomObject {
    let mut object = h264("h264_full_range_709");
    let mut stream = fragments(&object).concat();
    // Primaries, transfer and matrix are 1 each, at any bit of the parameter set.
    let bit = |stream: &[u8], at: usize| stream[at / 8] >> (7 - at % 8) & 1;
    let sets: Vec<usize> = (0..stream.len() - 4)
        .filter(|&at| stream[at..at + 3] == [0, 0, 1] && stream[at + 3] & 0x1F == 7)
        .collect();
    assert!(!sets.is_empty());
    for set in sets {
        let byte = |from: usize| (0..8).fold(0, |v, i| v << 1 | bit(&stream, from + i));
        let at = (set * 8 + 32..set * 8 + 400)
            .find(|&at| [0, 8, 16].map(|n| byte(at + n)) == [1, 1, 1])
            .expect("a colour description");
        for i in 0..8 {
            let (at, value) = (at + 16 + i, code >> (7 - i) & 1);
            let shift = 7 - at % 8;
            stream[at / 8] = stream[at / 8] & !(1 << shift) | value << shift;
        }
    }
    set_fragments(&mut object, vec![], vec![stream]);
    object
}

/// Colours that are not converted are refused by name, not shown as those of another matrix.
#[test]
fn an_unknown_colour_matrix_is_refused_by_name() {
    let bt709 = raw_frame(&with_matrix(1), 5).unwrap();
    for code in [4, 5, 7, 9] {
        let other = raw_frame(&with_matrix(code), 5).unwrap();
        assert!(other != bt709, "{code}");
    }
    // These name no matrix, or none that a 4:2:0 stream can have.
    let unspecified = raw_frame(&with_matrix(2), 5).unwrap();
    for code in [0, 3, 18, 77, 255] {
        let object = with_matrix(code);
        assert!(raw_frame(&object, 5).unwrap() == unspecified, "{code}");
        assert_eq!(logic(&object), [], "{code}");
    }
    for (code, name) in [(8, "YCgCo"), (10, "constant"), (14, "ICtCp")] {
        let object = with_matrix(code);
        for message in [
            refusal(&object, EXPLICIT),
            raw_frame(&object, 5).unwrap_err().to_string(),
        ] {
            assert!(message.contains(name), "{message}");
        }
        // The viewer hears of it before it has asked for a frame.
        let data = write_dicom_bytes(&mut object.clone()).unwrap();
        let refused = index_video(&mut std::io::Cursor::new(data)).unwrap_err();
        assert!(matches!(&refused, VideoSegmentsError::Unsupported(text) if text.contains(name)));
        assert_eq!(logic(&object), [("pixel/video-stream-unreadable", false)]);
        assert_eq!(video_frame_count_note(&object), None);
        // Brightness needs no matrix.
        let mut grey = object;
        put_number(&mut grey, tags::SAMPLES_PER_PIXEL, 1);
        let tag = tags::PHOTOMETRIC_INTERPRETATION;
        put_text(&mut grey, tag, VR::CS, "MONOCHROME2");
        assert_eq!(raw_frame(&grey, 5).unwrap().len(), 352 * 288);
        assert_eq!(logic(&grey), []);
    }
}

/// As with MPEG-2: one frame can be had despite the loss, the whole cannot, and no frame that is
/// given is a guess.
#[test]
fn h264_with_a_loss_gives_single_frames_only() {
    let object = that_lost_its_end("h264/h264_small", VideoCodec::H264);
    let message = refusal(&object, EXPLICIT);
    assert!(message.contains("incomplete"), "{message}");
    let intact = h264("h264_small");
    for frame in [0, 4] {
        assert!(raw_frame(&object, frame).unwrap() == raw_frame(&intact, frame).unwrap());
    }
    let note = video_frame_count_note(&object).expect("a note");
    assert!(note.contains("incomplete"), "{note}");
    assert!(!note.contains("FFmpeg"), "{note}");
}
