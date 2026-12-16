//! HEVC DICOM through our own decoder: part of `video_tests`.

use super::*;

const HEVC_10: &str = "1.2.840.10008.1.2.4.108";

/// An HEVC clip of test/files/video by its name.
fn hevc(name: &str) -> DefaultDicomObject {
    read(&format!("video/hevc/{name}.dcm"))
}

#[test]
fn reads_every_hevc_clip() {
    let read_clips = reads_every_clip_of("hevc");
    assert!(read_clips >= 8, "{read_clips} clips");
}

/// 8-bit RGB as FFmpeg makes it of the same frame (FFmpeg 7.1.5, rgb24, accurate rounding).
#[test]
fn ten_bits_of_hevc_become_8_bit_rgb() {
    let frame = raw_frame(&hevc("hevc_main10"), 20).unwrap();
    for (y, x, expected) in [
        (60, 300, [95, 48, 29]),
        (150, 176, [60, 34, 25]),
        (250, 60, [159, 98, 75]),
        (250, 300, [70, 34, 15]),
    ] {
        let at = (y * 352 + x) * 3;
        for (got, expected) in frame[at..at + 3].iter().zip(expected) {
            assert!(got.abs_diff(expected) <= 1, "{y} {x}: {got} {expected}");
        }
    }
}

#[test]
fn one_hevc_frame_takes_only_its_segment() {
    for name in ["hevc_main", "hevc_open_gop", "hevc_main10"] {
        let object = hevc(name);
        let index = video::open(&object).unwrap().index;
        assert!(index.segments.len() > 1, "{name}");
        let all = pixels(&to(&object, EXPLICIT));
        let frame_len = all.len() / 36;
        for frame in [0, 11, 18, 35] {
            counters::reset();
            let one = raw_frame(&object, frame).unwrap();
            let segment = &index.segments[index.segment_of(frame as u32).unwrap()];
            let (decoded, most) = (counters::pictures_decoded(), segment.units.len());
            assert!((1..=most).contains(&decoded), "{name} {frame}: {decoded}");
            assert!(most < 36, "{name} {frame}: a segment of {most}");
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

/// The profile of the stream may be another than that of the transfer syntax, and it may come in
/// pieces: HEVC has no fragmentable syntaxes, the two that it has allow that.
#[test]
fn both_hevc_syntaxes_are_read_and_neither_is_written() {
    for name in ["hevc_main", "hevc_main10", "hevc_small"] {
        let mut object = hevc(name);
        let expected = pixels(&to(&object, EXPLICIT));
        let stream = fragments(&object).concat();
        let (first, second) = stream.split_at((stream.len() / 3) & !1);
        for uid in [HEVC, HEVC_10] {
            set_transfer_syntax(&mut object, uid);
            for held in [vec![stream.clone()], vec![first.to_vec(), second.to_vec()]] {
                set_fragments(&mut object, vec![], held);
                assert!(pixels(&to(&object, EXPLICIT)) == expected, "{name} {uid}");
                assert_eq!(logic(&object), [], "{name} {uid}");
            }
        }
    }
    for uid in [HEVC, HEVC_10] {
        assert_eq!(video_engine_name_for(uid), Some("builtin"), "{uid}");
        let support = list_transfer_syntax_support();
        let entry = support.iter().find(|e| e.uid == uid).unwrap();
        assert!(entry.can_decode_pixel_data && !entry.can_encode_pixel_data);
        assert!(!can_encode_transfer_syntax(uid) && !mpeg::can_encode_video(uid));
        // Before anything is decoded for it.
        counters::reset();
        for object in [cine(320, 240, 3, 1), clip("ipb_closed")] {
            let message = refusal(&object, uid);
            for part in ["HEVC", "does not write", H264_42, "H.264", HTJ2K] {
                assert!(message.contains(part), "{part}: {message}");
            }
            assert!(!message.contains("FFmpeg"), "{message}");
        }
        assert_eq!(counters::segments_decoded(), 0, "{uid}");
    }
    let other = if hevc("hevc_main").meta().transfer_syntax() == HEVC {
        HEVC_10
    } else {
        HEVC
    };
    assert!(refusal(&hevc("hevc_main"), other).contains("does not write"));
}

#[test]
fn the_hevc_stream_knows_its_frame_count() {
    for declared in ["999", "5", "junk"] {
        let mut object = hevc("hevc_open_gop");
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, declared);
        counters::reset();
        let note = video_frame_count_note(&object).expect("a note");
        assert_eq!(logic(&object), [("pixel/video-frame-count-mismatch", true)]);
        assert_eq!(counters::segments_decoded(), 0, "counted, not decoded");
        assert!(note.contains(declared) && note.contains("36"), "{note}");
        assert_eq!(note.contains("missing"), declared == "999", "{note}");
        for said in ["start", "end"] {
            assert!(!note.contains(said), "{note}");
        }

        let native = to(&object, EXPLICIT);
        assert_eq!(text(&native, tags::NUMBER_OF_FRAMES).unwrap(), "36");
        assert!(matches!(
            raw_frame(&object, 36),
            Err(RenderError::InvalidFrameIndex {
                requested: 36,
                number_of_frames: 36
            })
        ));
    }
}

/// The positions of the NAL units of these types, with their start codes.
fn units_of(stream: &[u8], types: &[u8]) -> Vec<usize> {
    let units = (0..stream.len() - 3).filter(|&at| stream[at..at + 3] == [0, 0, 1]);
    units
        .filter(|&at| types.contains(&(stream[at + 3] >> 1 & 0x3F)))
        .collect()
}

/// `hevc_open_gop` from its second keyframe on, as if recorded from there. The three pictures that
/// come behind the keyframe and are shown before it need the part that is gone.
fn recorded_from_the_middle(declared: &str) -> DefaultDicomObject {
    let mut object = hevc("hevc_open_gop");
    let stream = fragments(&object).concat();
    let second = units_of(&stream, &[32])[1];
    set_fragments(&mut object, vec![], vec![stream[second..].to_vec()]);
    put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, declared);
    object
}

/// Pictures that were never complete are no loss, and the user is told why the numbers differ. The
/// count is the stream's all the same.
#[test]
fn pictures_left_out_at_the_start_are_explained() {
    const COUNT: &str = "pixel/video-frame-count-mismatch";
    let whole = pixels(&to(&hevc("hevc_open_gop"), EXPLICIT));
    let right = recorded_from_the_middle("24");
    assert_eq!(video_frame_count_note(&right), None);
    assert_eq!(logic(&right), []);
    assert!(pixels(&to(&right, EXPLICIT)) == whole[12 * 352 * 288 * 3..]);

    let why = "3 pictures at the start";
    let object = recorded_from_the_middle("27");
    let claim = mpeg::VideoFrameClaim::of(&object).unwrap();
    let note = video_frame_count_note(&object).expect("a note");
    assert!(note.contains("27") && note.contains("24 frames"), "{note}");
    // It may also be that as many others are gone: the numbers don't tell.
    assert!(note.contains(why), "{note}");
    assert!(note.contains("may count them"), "{note}");
    assert!(note.contains("3 frames are missing"), "{note}");
    assert_eq!(logic(&object), [(COUNT, false)]);
    let native = to(&object, EXPLICIT);
    assert_eq!(text(&native, tags::NUMBER_OF_FRAMES).unwrap(), "24");
    assert_eq!(claim.note_after(&native), Some(note));

    // They explain no more than themselves.
    let object = recorded_from_the_middle("30");
    let note = video_frame_count_note(&object).expect("a note");
    assert!(note.contains(why), "{note}");
    assert!(note.contains("3 to 6 frames may be missing"), "{note}");
    assert_eq!(logic(&object), [(COUNT, true)]);
    // And nothing where there are fewer of them, or too many frames.
    for declared in ["25", "20"] {
        let object = recorded_from_the_middle(declared);
        let note = video_frame_count_note(&object).expect("a note");
        assert!(!note.contains(why), "{note}");
        assert_eq!(logic(&object), [(COUNT, true)]);
    }
}

/// The same numbers come out where the file was right not to count the pictures at the start, and as
/// many others are lost since.
#[test]
fn a_loss_is_not_explained_away_by_the_pictures_at_the_start() {
    const COUNT: &str = "pixel/video-frame-count-mismatch";
    let hint = "the end of the stream can't be read";
    let right = recorded_from_the_middle("24");
    let stream = fragments(&right).concat();
    let pictures = units_of(&stream, &(0..=21).collect::<Vec<_>>());
    let last_three = pictures[pictures.len() - 3];
    let with = |stream: Vec<u8>| {
        let mut object = right.clone();
        set_fragments(&mut object, vec![], vec![stream]);
        object
    };

    // Cut off: nothing is left to see of them.
    let cut = with(stream[..last_three].to_vec());
    // The last one is there, but its header is damaged by one bit.
    let mut damaged = stream.clone();
    damaged[pictures[pictures.len() - 1] + 3] ^= 0x80;
    damaged.drain(last_three..pictures[pictures.len() - 1]);
    let damaged = with(damaged);
    for (object, hinted) in [(cut, false), (damaged, true)] {
        let note = video_frame_count_note(&object).expect("a note");
        assert!(note.contains("24") && note.contains("21 frames"), "{note}");
        assert!(note.contains("3 pictures at the start"), "{note}");
        assert!(note.contains("3 frames are missing"), "{note}");
        assert_eq!(note.contains(hint), hinted, "{note}");
        // What is known of a loss is an error.
        assert_eq!(logic(&object), [(COUNT, hinted)]);
    }

    // The hint is there whenever the numbers differ, and only then.
    let mut damaged = stream.clone();
    damaged[pictures[pictures.len() - 1] + 3] ^= 0x80;
    let mut object = with(damaged);
    for (declared, noted) in [("24", true), ("23", false), ("20", true), ("26", true)] {
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, declared);
        let note = video_frame_count_note(&object);
        assert_eq!(note.is_some(), noted, "{declared}");
        assert!(note.is_none_or(|note| note.contains(hint)), "{declared}");
        let expected: &[_] = if noted { &[(COUNT, true)] } else { &[] };
        assert_eq!(logic(&object), expected, "{declared}");
    }
}

/// A last picture that is damaged in its header can't be told from stray bytes. It is missed only if
/// the file counted it. Where nothing is left to see of it there is no hint, but the count still tells.
#[test]
fn a_lost_last_picture_is_noticed_by_the_frame_count() {
    const COUNT: &str = "pixel/video-frame-count-mismatch";
    let mut object = hevc("hevc_main");
    let stream = fragments(&object).concat();
    let last = *units_of(&stream, &(0..=21).collect::<Vec<_>>())
        .last()
        .unwrap();
    let hint = "the end of the stream can't be read";
    // The forbidden bit of the header, and the start code.
    for (at, flip, hinted) in [(last + 3, 0x80, true), (last + 2, 0x03, false)] {
        let mut damaged = stream.clone();
        damaged[at] ^= flip;
        set_fragments(&mut object, vec![], vec![damaged]);
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, "36");
        let note = video_frame_count_note(&object).expect("a note");
        assert!(note.contains("35 frames"), "{note}");
        assert!(note.contains("1 frame may be missing"), "{note}");
        assert_eq!(note.contains(hint), hinted, "{note}");
        assert_eq!(logic(&object), [(COUNT, true)]);
        // Nobody claims that there was another one.
        put_text(&mut object, tags::NUMBER_OF_FRAMES, VR::IS, "35");
        assert_eq!(video_frame_count_note(&object), None);
        assert_eq!(logic(&object), []);
    }
}

/// What is taken as a whole must be whole: the first damaged frame ends it, by its number. The
/// frames around it can be had one by one.
#[test]
fn damaged_hevc_is_not_converted() {
    for (name, first, last) in [("hevc_truncated", 21, 21), ("hevc_lost_reference", 17, 22)] {
        let object = hevc(name);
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
        let held = video::open(&object).unwrap().index.frame_count() as usize;
        for n in 0..held {
            let good = !(first..=last).contains(&n);
            assert_eq!(raw_frame(&object, n).is_ok(), good, "{name} {n}");
        }
    }
}

/// The index says it all, so nothing is decoded.
#[test]
fn the_logic_check_looks_into_hevc() {
    const UNREADABLE: &str = "pixel/video-stream-unreadable";
    let mut object = hevc("hevc_main");
    counters::reset();
    for stream in [
        vec![0x55; 4000],
        fragments(&clip("ipb_closed")).concat(),
        fragments(&read("video/h264/h264_cabac.dcm")).concat(),
    ] {
        set_fragments(&mut object, vec![], vec![stream]);
        assert_eq!(logic(&object), [(UNREADABLE, true)]);
        let message = &crate::dicom_io::check_dicom_logic(&object).findings[0].message;
        assert!(message.contains("HEVC video stream"), "{message}");
    }
    assert_eq!(counters::segments_decoded(), 0);
}

/// The message says what it is and what helps.
#[test]
fn hevc_that_is_not_read_comes_with_advice() {
    let mut object = hevc("hevc_main");
    let upstream = fixture("video/hevc/upstream/unsupported_422_x265_64x64.h265");
    let join = |name: &str| {
        [
            fragments(&hevc("hevc_main")).concat(),
            fragments(&hevc(name)).concat(),
        ]
        .concat()
    };
    for (stream, named) in [
        (std::fs::read(upstream).unwrap(), "4:2:2"),
        (join("hevc_main10"), "a change of bit depth"),
        (join("hevc_hd"), "a change of frame size"),
        (join("hevc_full_range_709"), "a change of colour"),
    ] {
        set_fragments(&mut object, vec![], vec![stream]);
        assert_eq!(logic(&object), [("pixel/video-stream-unreadable", false)]);
        let logic = crate::dicom_io::check_dicom_logic(&object);
        for message in [
            refusal(&object, EXPLICIT),
            raw_frame(&object, 0).unwrap_err().to_string(),
            logic.findings[0].message.clone(),
        ] {
            for part in [
                named,
                "dcmnorm can't read this video",
                "4:2:0",
                "another tool",
            ] {
                assert!(message.contains(part), "{part}: {message}");
            }
            assert!(!message.contains("FFmpeg"), "{message}");
        }
    }
}

/// The full-range clip with another colour matrix in its sequence parameter sets.
fn with_matrix(code: u8) -> DefaultDicomObject {
    let mut object = hevc("hevc_full_range_709");
    let mut stream = fragments(&object).concat();
    // Primaries, transfer and matrix are 1 each, at any bit of the parameter set.
    let bit = |stream: &[u8], at: usize| stream[at / 8] >> (7 - at % 8) & 1;
    let sets = units_of(&stream, &[33]);
    assert!(!sets.is_empty());
    for set in sets {
        let byte = |from: usize| (0..8).fold(0, |v, i| v << 1 | bit(&stream, from + i));
        let at = (set * 8 + 160..set * 8 + 800)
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

#[test]
fn an_unknown_colour_matrix_of_hevc_is_refused_by_name() {
    let bt709 = raw_frame(&with_matrix(1), 5).unwrap();
    assert!(bt709 == raw_frame(&hevc("hevc_full_range_709"), 5).unwrap());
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
        assert_eq!(logic(&object), [("pixel/video-stream-unreadable", false)]);
        // Brightness needs no matrix.
        let mut grey = object;
        put_number(&mut grey, tags::SAMPLES_PER_PIXEL, 1);
        let tag = tags::PHOTOMETRIC_INTERPRETATION;
        put_text(&mut grey, tag, VR::CS, "MONOCHROME2");
        assert_eq!(raw_frame(&grey, 5).unwrap().len(), 352 * 288);
    }
}

/// As with MPEG-2: one frame can be had despite the loss, the whole cannot, and no frame that is
/// given is a guess.
#[test]
fn hevc_with_a_loss_gives_single_frames_only() {
    let object = that_lost_its_end("hevc/hevc_small", VideoCodec::Hevc);
    let message = refusal(&object, EXPLICIT);
    assert!(message.contains("incomplete"), "{message}");
    let intact = hevc("hevc_small");
    for frame in [0, 4] {
        assert!(raw_frame(&object, frame).unwrap() == raw_frame(&intact, frame).unwrap());
    }
    let note = video_frame_count_note(&object).expect("a note");
    assert!(note.contains("incomplete"), "{note}");
    assert!(!note.contains("FFmpeg"), "{note}");
}
