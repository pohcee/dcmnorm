//! Indexing a video file once and decoding its segments from their bytes alone.

use std::io::Cursor;

use dcmnorm_core::value::PixelFragmentSequence;
use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;

use super::io::{read_dicom_bytes, write_dicom_bytes};
use super::mpeg::{decode_mpeg_pixel_data, decode_video_frame, video_fragments};
use super::video_segments::*;

fn file(name: &str) -> Vec<u8> {
    let root = env!("CARGO_MANIFEST_DIR");
    std::fs::read(format!("{root}/test/files/video/{name}.dcm")).unwrap()
}

/// A build may leave a codec out.
fn is_built_in(clip: &str) -> bool {
    (cfg!(feature = "video-h264") || !clip.starts_with("h264"))
        && (cfg!(feature = "video-hevc") || !clip.starts_with("hevc"))
}

fn index_of(data: &[u8]) -> VideoFileIndex {
    index_video(&mut Cursor::new(data)).unwrap()
}

/// What a worker reads of `data` for `segment`.
fn bytes_of(data: &[u8], index: &VideoFileIndex, segment: &VideoSegment) -> Vec<u8> {
    let from = index.stream.as_deref().unwrap_or(data);
    let parts = segment.spans.iter();
    let parts = parts.map(|&(offset, length)| &from[offset as usize..(offset + length) as usize]);
    parts.collect::<Vec<_>>().concat()
}

fn shape_of(index: &VideoFileIndex) -> FrameShape {
    FrameShape {
        rows: index.rows,
        columns: index.columns,
        samples_per_pixel: index.samples_per_pixel,
    }
}

fn decode(data: &[u8], index: &VideoFileIndex) -> Vec<VideoFrame> {
    let mut frames = Vec::new();
    for segment in &index.segments {
        let (bytes, wanted) = (bytes_of(data, index, segment), segment.frames.clone());
        let mut decoder =
            VideoSegmentDecoder::new(bytes, &[&segment.index], shape_of(index), wanted).unwrap();
        while let Some(frame) = decoder.next_frame().unwrap() {
            frames.push(frame);
        }
    }
    frames
}

/// Grey as it is, RGB with an alpha of 255.
fn as_drawn(pixels: &[u8], samples: u16) -> Vec<u8> {
    if samples == 1 {
        return pixels.to_vec();
    }
    let rgb = pixels.chunks_exact(3);
    rgb.flat_map(|p| [p[0], p[1], p[2], 255]).collect()
}

#[test]
fn segments_decode_to_the_frames_of_the_file() {
    let mpeg2 = [
        "ipb_closed",
        "ipb_open",
        "one_keyframe",
        "grey",
        "odd_size",
        "interlaced_field",
        "ipb_closed_ts",
        "ipb_closed_ps",
        "ipb_closed_mp4",
        "real_us_phantom",
    ];
    let h264 = [
        "h264_cabac",
        "h264_open_gop",
        "h264_one_keyframe",
        "h264_grey",
        "h264_mbaff",
        "h264_422_10bit",
        "h264_hd",
        "h264_small",
        "h264_open_gop_ts",
        "h264_open_gop_mp4",
    ];
    let mpeg2 = mpeg2.map(|clip| ("mpeg2", "MPEG-2", clip));
    let h264 = h264.map(|clip| ("h264", "H.264", clip));
    let hevc = [
        "hevc_main",
        "hevc_main10",
        "hevc_open_gop",
        "hevc_one_keyframe",
        "hevc_slices",
        "hevc_hd",
        "hevc_small",
    ];
    let hevc = hevc.map(|clip| ("hevc", "HEVC", clip));
    let clips = mpeg2.into_iter().chain(h264).chain(hevc);
    for (folder, codec, clip) in clips.filter(|(folder, ..)| is_built_in(folder)) {
        let data = file(&format!("{folder}/{clip}"));
        let index = index_of(&data);
        assert_eq!(index.codec, codec);
        assert_eq!(index.frames, index.declared_frames, "{clip}");
        assert_eq!(
            (&index.incomplete, &index.unreadable),
            (&None, &vec![]),
            "{clip}"
        );
        let wrapped = ["_ts", "_ps", "_mp4", "_small"];
        let wrapped = wrapped.iter().any(|end| clip.ends_with(end));
        assert_eq!(index.stream.is_some(), wrapped, "{clip}");

        let object = read_dicom_bytes(&data).unwrap();
        let all = as_drawn(
            &decode_mpeg_pixel_data(&object).unwrap(),
            index.samples_per_pixel,
        );
        let frames = decode(&data, &index);
        assert_eq!(frames.len(), index.frames as usize, "{clip}");
        for (n, (frame, expected)) in frames
            .iter()
            .zip(all.chunks(frames[0].pixels.len()))
            .enumerate()
        {
            assert_eq!((frame.number, &frame.damage), (n as u32, &None), "{clip}");
            assert!(frame.pixels == expected, "{clip} frame {n}");
        }
    }
}

#[test]
fn the_rate_is_that_of_the_stream() {
    let index = index_of(&file("mpeg2/ipb_closed"));
    assert_eq!(index.frame_rate, Some(25.0));
}

#[test]
fn a_damaged_frame_comes_with_its_reason_and_the_others_are_good() {
    for (clip, damaged) in [
        ("mpeg2/flipped", vec![11]),
        ("mpeg2/truncated", vec![20]),
        ("h264/h264_flipped", vec![13]),
        ("h264/h264_truncated", vec![21]),
        ("hevc/hevc_truncated", vec![21]),
    ]
    .into_iter()
    .filter(|(clip, _)| is_built_in(clip))
    {
        let data = file(clip);
        let object = read_dicom_bytes(&data).unwrap();
        let index = index_of(&data);
        for frame in decode(&data, &index) {
            let alone = decode_video_frame(&object, frame.number as usize);
            if damaged.contains(&frame.number) {
                let reason = frame.damage.unwrap();
                assert!(alone.unwrap_err().contains(&reason), "{clip}");
            } else {
                assert_eq!(frame.damage, None, "{clip} frame {}", frame.number);
                let expected = alone.unwrap().0.unwrap();
                assert!(frame.pixels == as_drawn(&expected, index.samples_per_pixel));
            }
        }
    }
}

#[test]
fn a_stream_in_several_fragments_is_read_from_the_file() {
    let mut object = read_dicom_bytes(file("mpeg2/ipb_open")).unwrap();
    let stream = video_fragments(&object).unwrap().concat();
    // Not at picture borders, and one that is empty.
    let mut parts: Vec<Vec<u8>> = stream.chunks(1234).map(<[u8]>::to_vec).collect();
    parts.insert(3, Vec::new());
    let pixels = PixelFragmentSequence::new(vec![], parts);
    object.put(DataElement::new(tags::PIXEL_DATA, VR::OB, pixels));
    let data = write_dicom_bytes(&mut object).unwrap();

    let index = index_of(&data);
    assert!(index.stream.is_none());
    let whole = file("mpeg2/ipb_open");
    assert!(decode(&data, &index) == decode(&whole, &index_of(&whole)));
}

#[test]
fn a_file_that_ends_early_shows_what_is_there() {
    let data = file("mpeg2/ipb_closed");
    let whole = index_of(&data);
    let cut = &data[..data.len() * 2 / 3];
    let index = index_of(cut);
    assert!(index.frames < whole.frames && index.frames > 10);
    assert_eq!(index.declared_frames, 36);
    assert!(index.incomplete.as_ref().unwrap().contains("the file ends"));
    let frames = decode(cut, &index);
    assert!(frames.iter().filter(|f| f.damage.is_none()).count() >= frames.len() - 2);
}

#[test]
fn what_cannot_be_decoded_is_named() {
    let error = |data: &[u8]| index_video(&mut Cursor::new(data)).unwrap_err();
    let no_dicom = error(b"nothing of the kind");
    assert!(matches!(no_dicom, VideoSegmentsError::Read(_)));

    let root = env!("CARGO_MANIFEST_DIR");
    let image = std::fs::read(format!("{root}/test/files/ct.dcm")).unwrap();
    assert!(matches!(error(&image), VideoSegmentsError::Unsupported(_)));

    for (like, name, said) in [
        (H264, "h264/upstream/unsupported_444.h264", "4:4:4"),
        (H264, "h264/upstream/unsupported_lossless.h264", "lossless"),
        (H264, "h264/upstream/unsupported_420_9bit.h264", "bit depth"),
        (
            HEVC,
            "hevc/upstream/unsupported_422_x265_64x64.h265",
            "4:2:2",
        ),
    ]
    .into_iter()
    .filter(|(like, ..)| is_built_in(like))
    {
        let stream = std::fs::read(format!("{root}/test/files/video/{name}")).unwrap();
        let refused = error(&with_stream(like, stream, 64, 1));
        assert!(matches!(refused, VideoSegmentsError::Unsupported(_)));
        assert!(refused.to_string().contains(said), "{refused}");
    }
}

#[test]
fn mixed_up_arguments_are_errors() {
    let data = file("mpeg2/ipb_closed");
    let index = index_of(&data);
    let first = &index.segments[0];
    let bytes = bytes_of(&data, &index, first);
    let shape = shape_of(&index);
    let huge = FrameShape {
        rows: 60000,
        ..shape
    };
    let beyond = 0..first.frames.end + 1;
    for (index, shape, wanted) in [
        ("{}", shape, 0..1),
        (first.index.as_str(), huge, 0..1),
        (first.index.as_str(), shape, beyond),
    ] {
        let made = VideoSegmentDecoder::new(bytes.clone(), &[index], shape, wanted);
        assert!(matches!(made, Err(VideoSegmentsError::Argument(_))));
    }
    // Other bytes than the index is about: an error or damage, no panic.
    let wrong = VideoSegmentDecoder::new(vec![0; 10], &[&first.index], shape, 0..1);
    let frame = wrong.and_then(|mut decoder| decoder.next_frame());
    assert!(!matches!(frame, Ok(Some(VideoFrame { damage: None, .. }))));
}

#[test]
fn a_decoder_may_be_dropped_at_any_time() {
    let data = file("mpeg2/one_keyframe");
    let index = index_of(&data);
    let first = &index.segments[0];
    for taken in 0..4 {
        let bytes = bytes_of(&data, &index, first);
        let mut decoder =
            VideoSegmentDecoder::new(bytes, &[&first.index], shape_of(&index), 3..9).unwrap();
        // It is moved between frames, too.
        for n in 0..taken {
            let mut moved = Box::new(decoder);
            assert_eq!(moved.next_frame().unwrap().unwrap().number, 3 + n);
            decoder = *moved;
        }
    }
}

/// Four H.264 frames of 16x16, each of one colour: 10 and 20; a keyframe of 30, which promises that
/// nothing behind it depends on those two; and a copy of the 20 all the same.
fn broken_promise() -> Vec<u8> {
    let coded = |header: &[u8], luma: u8| {
        let mut slice = [&[0, 0, 0, 1], header].concat();
        slice.extend([luma; 384]);
        slice.push(0x80);
        slice
    };
    let stream = [
        // The two parameter sets.
        &[0, 0, 0, 1, 0x67, 0x4D, 0x00, 0x28, 0xEC, 0xAF, 0x20][..],
        &[0, 0, 0, 1, 0x68, 0xCE, 0x38, 0x80],
        &coded(&[0x45, 0x88, 0x84, 0x02, 0x1A], 10),
        &coded(&[0x41, 0x88, 0x88, 0x48, 0x68], 20),
        // The recovery point.
        &[0, 0, 0, 1, 0x06, 0x06, 0x01, 0xC4, 0x80],
        &coded(&[0x41, 0x88, 0x91, 0x08, 0x68], 30),
        &[0, 0, 0, 1, 0x01, 0x9E, 0x66, 0x74, 0x6F, 0xE0],
    ]
    .concat();
    with_stream(H264, stream, 16, 4)
}

const H264: &str = "h264/h264_open_gop";
const HEVC: &str = "hevc/hevc_main";

/// A file like another, with `frames` square frames.
fn with_stream(like: &str, stream: Vec<u8>, size: u16, frames: u16) -> Vec<u8> {
    let mut object = read_dicom_bytes(file(like)).unwrap();
    for tag in [tags::ROWS, tags::COLUMNS] {
        object.put(DataElement::new(tag, VR::US, PrimitiveValue::from(size)));
    }
    let frames = PrimitiveValue::from(frames.to_string());
    object.put(DataElement::new(tags::NUMBER_OF_FRAMES, VR::IS, frames));
    let pixels = PixelFragmentSequence::new(vec![], vec![stream]);
    object.put(DataElement::new(tags::PIXEL_DATA, VR::OB, pixels));
    write_dicom_bytes(&mut object).unwrap()
}

#[test]
#[cfg_attr(not(feature = "video-h264"), ignore = "takes video-h264")]
fn a_segment_may_need_the_ones_before_it() {
    let data = broken_promise();
    let index = index_of(&data);
    let frames: Vec<_> = index.segments.iter().map(|s| s.frames.clone()).collect();
    assert_eq!(frames, [0..2, 2..4]);
    let earlier: Vec<_> = index.segments.iter().map(|s| s.earlier).collect();
    assert_eq!(earlier, [0, 1]);

    let shape = shape_of(&index);
    let decode = |segments: &[VideoSegment], wanted| {
        let bytes: Vec<_> = segments
            .iter()
            .map(|s| bytes_of(&data, &index, s))
            .collect();
        let indexes: Vec<_> = segments.iter().map(|s| &s.index).collect();
        VideoSegmentDecoder::new(bytes.concat(), &indexes, shape, wanted).unwrap()
    };
    let mut alone = decode(&index.segments[1..], 2..4);
    assert_eq!(alone.next_frame().unwrap().unwrap().number, 2);
    let error = alone.next_frame().unwrap_err();
    assert!(matches!(error, VideoSegmentsError::NeedsEarlier), "{error}");

    let mut together = decode(&index.segments, 2..4);
    let all = decode_mpeg_pixel_data(&read_dicom_bytes(&data).unwrap()).unwrap();
    for n in 2..4 {
        let frame = together.next_frame().unwrap().unwrap();
        assert_eq!((frame.number, frame.damage), (n, None));
        let expected = &all[n as usize * 768..][..768];
        assert!(frame.pixels == as_drawn(expected, 3), "frame {n}");
    }
    assert!(all[768..1536] == all[2304..], "the last is the second");
    assert_eq!(together.next_frame().unwrap(), None);
}
