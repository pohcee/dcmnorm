//! Decoding HEVC by segment and by frame.
#![cfg(feature = "video-hevc")]

mod common;

use common::hevc::{
    b, idr, p, pps, slice, without, Block, Slice, Sps, BLA, CRA, END_OF_SEQUENCE, RASL_N, SPS,
};
use common::{bytes, clip, hash, is_damaged, manifest, one, read_marker, run};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{
    decode_segment, hevc, index, ChromaFormat, Frame, FrameStatus, Limits, Samples, VideoCodec,
    VideoError, VideoIndex,
};

fn index_of(stream: &[u8]) -> VideoIndex {
    index(stream, VideoCodec::Hevc, &Limits::default()).unwrap()
}

/// All frames, each of which must also come out alone, and with its segment, as it does here.
#[track_caller]
fn all_frames(stream: &[u8]) -> Vec<Frame> {
    let ix = index_of(stream);
    let (out, result) = run(stream, &ix, 0..ix.frame_count());
    result.unwrap();
    assert!(out.iter().map(|(n, _)| *n).eq(0..ix.frame_count()));
    let all: Vec<Frame> = out.into_iter().map(|(_, f)| f).collect();
    let segments = 0..ix.segments.len();
    let joined: Vec<Frame> = segments
        .flat_map(|s| decode_segment(stream, &ix, s, 0..ix.frame_count()).unwrap())
        .collect();
    assert!(joined == all, "segments joined");
    for (n, frame) in all.iter().enumerate() {
        assert!(one(stream, &ix, n as u32) == *frame, "frame {n} alone");
    }
    all
}

/// The bare stream of every clip that is not damaged, with its manifest entry.
fn good_clips() -> Vec<(serde_json::Value, Vec<u8>)> {
    let all = manifest().into_iter();
    let good = all.filter(|e| e["codec"] == "hevc" && e["damaged_frames"] == serde_json::json!([]));
    good.map(|entry| {
        let data = clip(entry["file"].as_str().unwrap()).data;
        let track = elementary_stream(&data, VideoCodec::Hevc).unwrap();
        (entry, track.stream.into_owned())
    })
    .collect()
}

/// The small streams of the decoder that ours is forked from.
const UPSTREAM: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../test/files/video/hevc/upstream"
);

fn upstream(name: &str) -> Vec<u8> {
    std::fs::read(format!("{UPSTREAM}/{name}.h265")).unwrap()
}

#[test]
fn every_frame_is_the_one_that_ffmpeg_decodes() {
    let mut marked = 0;
    let clips = good_clips();
    assert_eq!(clips.len(), 8);
    for (entry, stream) in clips {
        let name = &entry["file"];
        let frames = all_frames(&stream);
        let hashes = entry["decoded_sha256"].as_array().unwrap();
        assert_eq!(frames.len(), hashes.len(), "{name}");
        for (n, (frame, expected)) in frames.iter().zip(hashes).enumerate() {
            assert_eq!(frame.status, FrameStatus::Good, "{name} frame {n}");
            assert!(hash(frame) == *expected, "{name} frame {n}");
            if entry["markers"] == true && frame.bit_depth == 8 {
                assert_eq!(usize::from(read_marker(frame)), n, "{name}");
                marked += 1;
            }
        }
    }
    assert!(marked > 150, "{marked}");
}

/// [`hevc::decode_stream`] finds the pictures and their order by itself, as the standard says it.
#[test]
fn the_frames_are_those_of_a_decoder_without_an_index() {
    let mut streams: Vec<(String, Vec<u8>)> = good_clips()
        .into_iter()
        .map(|(entry, stream)| (entry["file"].to_string(), stream))
        .collect();
    for file in std::fs::read_dir(UPSTREAM).unwrap() {
        let path = file.unwrap().path();
        if path.extension().is_some_and(|e| e == "h265") {
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            streams.push((name, std::fs::read(path).unwrap()));
        }
    }
    let (mut compared, mut refused) = (0, Vec::new());
    for (name, stream) in streams {
        match index(&stream, VideoCodec::Hevc, &Limits::default()) {
            Ok(_) => compared += 1,
            Err(VideoError::Unsupported(_)) => {
                refused.push(name);
                continue;
            }
            Err(error) => panic!("{name}: {error}"),
        }
        let mut expected = Vec::new();
        hevc::decode_stream(&stream, &Limits::default(), &mut |planes| {
            expected.push(planes.concat());
            Ok(())
        })
        .unwrap();
        let frames = all_frames(&stream);
        assert!(!frames.iter().any(is_damaged), "{name}");
        assert!(frames.iter().map(bytes).eq(expected), "{name}");
    }
    refused.sort();
    assert_eq!(
        refused,
        ["tiles_resize.h265", "unsupported_422_x265_64x64.h265"]
    );
    assert_eq!(compared, 8 + 32);
}

#[test]
fn the_number_of_threads_changes_nothing() {
    for (entry, stream) in good_clips() {
        let ix = index_of(&stream);
        let with = |threads| {
            let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build();
            pool.unwrap()
                .install(|| run(&stream, &ix, 0..ix.frame_count()))
        };
        let single = with(1);
        assert_eq!(single.0.len(), ix.units.len());
        assert!(with(8) == single, "{}", entry["file"]);
    }
}

#[test]
fn frames_have_the_planes_of_their_format() {
    let hd = clip("hevc/hevc_hd.hevc").data;
    let frame = one(&hd, &index_of(&hd), 0);
    assert_eq!((frame.width, frame.height), (1920, 1080));
    let sizes: Vec<_> = frame.planes.iter().map(|p| (p.width, p.height)).collect();
    // The coded picture has 8 rows more.
    assert_eq!(sizes, [(1920, 1080), (960, 540), (960, 540)]);
    for plane in &frame.planes {
        assert_eq!(plane.samples.len(), plane.width * plane.height);
    }

    let colours = clip("hevc/hevc_full_range_709.hevc").data;
    assert!(one(&colours, &index_of(&colours), 0).color.full_range);

    let deep = clip("hevc/hevc_main10.hevc").data;
    let frame = one(&deep, &index_of(&deep), 0);
    assert_eq!((frame.chroma, frame.bit_depth), (ChromaFormat::Yuv420, 10));
    let Samples::U16(luma) = &frame.planes[0].samples else {
        panic!("10 bits don't fit into a byte");
    };
    assert!(luma.iter().any(|&v| v > 255) && luma.iter().all(|&v| v < 1024));

    let full = upstream("inter444_100x68");
    let frame = one(&full, &index_of(&full), 0);
    assert_eq!(frame.chroma, ChromaFormat::Yuv444);
    assert_eq!((frame.planes[2].width, frame.planes[2].height), (100, 68));
}

/// The parameter sets are often only at the start of the stream, and every segment needs them.
#[test]
fn segments_have_the_parameter_sets_that_hold_there() {
    for name in ["hevc/hevc_open_gop.hevc", "hevc/hevc_main10.hevc"] {
        let data = clip(name).data;
        let mut sets = 0;
        let once = without(&data, |kind, _| {
            sets += usize::from(matches!(kind, 32..=34));
            matches!(kind, 32..=34) && sets > 3
        });
        assert!(once.len() < data.len(), "{name}");
        assert!(all_frames(&once) == all_frames(&data), "{name}");
    }

    // A set with the same number and another content, behind the last picture that uses it.
    let data = clip("hevc/hevc_main.hevc").data;
    let later = [&data[..], &pps(0, 0)].concat();
    assert!(all_frames(&later) == all_frames(&data));
}

// ---- What is decoded for a frame ---------------------------------------------------------------

/// Only the reference pictures from the keyframe on, and the frame itself.
#[test]
fn one_frame_takes_no_more_pictures_than_it_may_need() {
    let data = clip("hevc/hevc_one_keyframe.hevc").data;
    let ix = index_of(&data);
    assert_eq!(ix.segments.len(), 1);
    let middle = ix.units.len() / 2;
    let unit = ix.units[middle..].iter().position(|u| !u.reference);
    let unit = middle + unit.unwrap();
    let before = ix.units[..unit].iter().filter(|u| u.reference).count();
    let frame = ix.units[unit].display_index;
    let decoded = hevc::decoded_pictures(&data, &ix, 0, frame..frame + 1).unwrap();
    assert_eq!(decoded, before + 1);
    assert!(decoded < unit, "{decoded} of {unit}");
}

// ---- Pictures of a single colour ---------------------------------------------------------------

/// Pictures of one block.
const TINY: Sps = Sps {
    size: (16, 16),
    raw: true,
    ..SPS
};

fn head() -> Vec<u8> {
    [TINY.nal(), pps(0, 0)].concat()
}

/// The colour of each good frame, and why the others are damaged.
#[track_caller]
fn colours(stream: &[u8]) -> Vec<Result<u8, String>> {
    let colour = |f: &Frame| {
        let Samples::U8(luma) = &f.planes[0].samples else {
            panic!("8 bits");
        };
        assert!(luma.iter().all(|v| *v == luma[0]));
        match &f.status {
            FrameStatus::Good => Ok(luma[0]),
            FrameStatus::Damaged(reason) => Err(reason.clone()),
        }
    };
    all_frames(stream).iter().map(colour).collect()
}

fn flat(slice: Slice, value: u8) -> Vec<u8> {
    slice.with(&[Block::Flat(value)])
}

/// A copy of the picture at `place` of the slice's references, all of which it lists.
fn copy(slice: Slice, place: u32) -> Vec<u8> {
    let active = slice.references.len() as u32;
    Slice { active, ..slice }.with(&[Block::Copy(place)])
}

const MISSING: &str = "a picture it is predicted from is missing from the stream";

#[test]
fn a_picture_copies_from_the_references_it_names() {
    let stream = [
        head(),
        flat(idr(), 10),
        flat(p(1, &[-1]), 20),
        copy(p(2, &[-1, -2]), 1),
        copy(b(3, &[-1, -2]), 1),
    ]
    .concat();
    assert_eq!(colours(&stream), [Ok(10), Ok(20), Ok(10), Ok(20)]);
}

/// A missing reference keeps its place in the list, and is only a fault of those that use it.
#[test]
fn a_missing_reference_counts_if_a_block_uses_it() {
    let last = |place| {
        // Picture 1 is lost.
        let pictures = [flat(idr(), 10), flat(p(2, &[-2]), 30)].concat();
        [head(), pictures, copy(p(3, &[-1, -2, -3]), place)].concat()
    };
    assert_eq!(colours(&last(0)), [Ok(10), Ok(30), Ok(30)]);
    assert_eq!(colours(&last(1)), [Ok(10), Ok(30), Err(MISSING.into())]);
    assert_eq!(colours(&last(2)), [Ok(10), Ok(30), Ok(10)]);
}

/// Damage is passed on, and the reason says where it is from.
#[test]
fn what_is_predicted_from_a_damaged_picture_is_damaged() {
    let stream = [
        head(),
        flat(idr(), 10),
        copy(p(2, &[-1, -2]), 0),
        copy(p(3, &[-1, -3]), 0),
        copy(p(4, &[-1, -4]), 1),
    ]
    .concat();
    let from = "it is predicted from frame 1, which is damaged";
    let expected = [Ok(10), Err(MISSING.into()), Err(from.into()), Ok(10)];
    assert_eq!(colours(&stream), expected);
}

/// The standard allows nobody to predict from such a picture, and it is not decoded if it isn't
/// wanted itself. So one that does it is damaged in any case, not only then.
#[test]
fn a_picture_that_nobody_may_use_is_missing_for_everybody() {
    let stream = [head(), flat(idr(), 10), flat(b(1, &[-1]), 20)].concat();
    let stream = [stream, copy(p(2, &[-1]), 0)].concat();
    assert_eq!(colours(&stream), [Ok(10), Ok(20), Err(MISSING.into())]);
}

// ---- Leading pictures --------------------------------------------------------------------------

/// Pictures 10 and 20, the CRA picture 50 at 5, two before it that copy 20 and 50, and one behind it.
fn around(cra: Slice) -> [Vec<u8>; 3] {
    let start = [flat(idr(), 10), flat(p(1, &[-1]), 20)].concat();
    let leading = [
        copy(slice(RASL_N, 3, &[-2, 2]), 0),
        copy(slice(RASL_N, 4, &[-3, 1]), 1),
    ];
    let key = flat(cra, 50);
    [
        start,
        [key, leading.concat()].concat(),
        copy(p(6, &[-1]), 0),
    ]
}

#[test]
fn leading_pictures_are_decoded_from_the_segment_before() {
    let [start, middle, end] = around(slice(CRA, 5, &[-4]));
    let stream = [head(), start, middle, end].concat();
    assert_eq!(index_of(&stream).segments.len(), 2);
    let expected = [10, 20, 20, 50, 50, 50].map(Ok);
    assert_eq!(colours(&stream), expected);
}

/// Without what comes before their keyframe they cannot be decoded, and the standard leaves them out
/// of the output (8.1.3), as FFmpeg does. They are no frames of the index then.
#[test]
fn leading_pictures_without_their_references_are_no_frames() {
    let [start, middle, end] = around(slice(CRA, 5, &[-4]));
    let at_the_start = [head(), middle.clone(), end.clone()].concat();
    assert_eq!(colours(&at_the_start), [Ok(50), Ok(50)]);
    // The CRA picture tells the one that still waits to go.
    let ended = [head(), start, END_OF_SEQUENCE.into(), middle, end].concat();
    let frames = colours(&ended);
    assert_eq!(frames[frames.len() - 2..], [Ok(50), Ok(50)]);
    assert_eq!(frames.len(), index_of(&ended).frame_count() as usize);

    let [start, middle, end] = around(slice(BLA, 5, &[-4]));
    let spliced = [head(), start, middle, end].concat();
    assert_eq!(colours(&spliced), [10, 20, 50, 50].map(Ok));
}

/// One that is shown behind its keyframe, against the standard, is a frame of the keyframe's
/// segment, where its references aren't. It shows that its own keyframe was lost, so those behind it
/// can't be trusted to mean the one that is there.
#[test]
fn a_leading_picture_behind_its_keyframe_is_damaged() {
    let stream = [
        head(),
        flat(idr(), 10),
        flat(p(1, &[-1]), 20),
        flat(slice(CRA, 5, &[-4]), 50),
        copy(slice(RASL_N, 6, &[-5, -1]), 1),
        copy(p(7, &[-2]), 0),
    ]
    .concat();
    let frames = colours(&stream);
    assert_eq!(frames.len(), 5);
    assert_eq!(frames[..3], [10, 20, 50].map(Ok));
    let reason = frames[3].as_ref().unwrap_err();
    assert!(reason.contains("in front of the keyframe"), "{reason}");
    assert_eq!(frames[4], Err(MISSING.into()));
}

/// Against the standard, too: a picture behind a CRA picture may use nothing from before it. From
/// the start of the stream it could be decoded, from its segment it can't, so it never is.
#[test]
fn a_picture_that_reaches_over_its_keyframe_is_damaged() {
    let stream = [
        head(),
        flat(idr(), 10),
        flat(p(1, &[-1]), 20),
        flat(slice(CRA, 2, &[-1]), 50),
        copy(p(3, &[-1, -2]), 1),
        copy(p(4, &[-2]), 0),
    ]
    .concat();
    let expected = [Ok(10), Ok(20), Ok(50), Err(MISSING.into()), Ok(50)];
    assert_eq!(colours(&stream), expected);
}

// ---- Hidden pictures ---------------------------------------------------------------------------

#[test]
fn hidden_pictures_are_decoded_for_those_that_use_them() {
    let hidden = |slice: Slice| Slice {
        shown: false,
        ..slice
    };
    // In front of the first frame, too.
    let stream = [
        head(),
        flat(hidden(idr()), 10),
        copy(p(1, &[-1]), 0),
        flat(hidden(p(2, &[-1])), 20),
        copy(p(3, &[-1, -2]), 0),
        copy(p(4, &[-2]), 0),
    ]
    .concat();
    assert_eq!(colours(&stream), [10, 20, 20].map(Ok));

    let stream = [
        head(),
        flat(idr(), 10),
        copy(hidden(p(2, &[-1])), 0),
        copy(p(3, &[-1]), 0),
    ]
    .concat();
    let reason = "it is predicted from a damaged picture that isn't shown";
    assert_eq!(colours(&stream), [Ok(10), Err(reason.into())]);
}

// ---- Wrong calls -------------------------------------------------------------------------------

#[test]
fn an_index_of_another_stream_is_an_error_and_no_panic() {
    let data = clip("hevc/hevc_open_gop.hevc").data;
    let ix = index_of(&data);
    let other = clip("hevc/hevc_hd.hevc").data;
    let h264 = clip("h264/h264_hd.h264").data;
    for (stream, ix) in [
        (&other[..], &ix),
        (&data[..], &index_of(&other)),
        (&h264[..], &ix),
        (&[][..], &ix),
    ] {
        for frame in [0, ix.frame_count() - 1] {
            let (_, result) = run(stream, ix, frame..frame + 1);
            assert!(
                matches!(result, Err(VideoError::InvalidInput(_))),
                "{result:?}"
            );
        }
    }
    let mut broken = ix.clone();
    broken.units.truncate(3);
    assert!(decode_segment(&data, &broken, broken.segments.len() - 1, 0..3).is_err());
    let mut broken = ix;
    broken.units[2].offset = usize::MAX;
    let frame = broken.units[2].display_index;
    assert!(run(&data, &broken, frame..frame + 1).1.is_err());
}
