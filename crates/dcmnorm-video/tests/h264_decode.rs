//! Decoding H.264 by segment and by frame.
#![cfg(feature = "video-h264")]

mod common;

use common::h264::{b, i, idr, p, pps, pps_with, recovery, Slice, Sps, SPS};
use common::{clip, hash, manifest, one, read_marker, run};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{
    decode_segment, h264, index, ChromaFormat, ColorInfo, Frame, FrameStatus, Limits, Matrix,
    Samples, VideoCodec, VideoError, VideoIndex,
};

fn index_of(stream: &[u8]) -> VideoIndex {
    index(stream, VideoCodec::H264, &Limits::default()).unwrap()
}

fn all_frames(stream: &[u8]) -> Vec<Frame> {
    let ix = index_of(stream);
    let (out, result) = run(stream, &ix, 0..ix.frame_count());
    result.unwrap();
    assert!(out.iter().map(|(n, _)| *n).eq(0..ix.frame_count()));
    out.into_iter().map(|(_, f)| f).collect()
}

/// The bare stream of every clip that is not damaged, with its manifest entry.
fn good_clips() -> Vec<(serde_json::Value, Vec<u8>)> {
    let all = manifest().into_iter();
    let good = all.filter(|e| e["codec"] == "h264" && e["damaged_frames"] == serde_json::json!([]));
    good.map(|entry| {
        let data = clip(entry["file"].as_str().unwrap()).data;
        let track = elementary_stream(&data, VideoCodec::H264).unwrap();
        (entry, track.stream.into_owned())
    })
    .collect()
}

#[test]
fn every_frame_is_the_one_that_ffmpeg_decodes() {
    let mut marked = 0;
    let clips = good_clips();
    assert_eq!(clips.len(), 15);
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
    assert!(marked > 300, "{marked}");
}

#[test]
fn segments_and_single_frames_are_those_of_a_full_decode() {
    for (entry, stream) in good_clips() {
        let name = &entry["file"];
        let ix = index_of(&stream);
        let all = all_frames(&stream);
        let segments = 0..ix.segments.len();
        let joined: Vec<Frame> = segments
            .flat_map(|s| decode_segment(&stream, &ix, s, 0..ix.frame_count()).unwrap())
            .collect();
        assert!(joined == all, "{name}");
        for (n, frame) in all.iter().enumerate() {
            assert!(
                one(&stream, &ix, n as u32) == *frame,
                "{name} frame {n} alone"
            );
        }
    }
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
    let hd = clip("h264/h264_hd.h264").data;
    let frame = one(&hd, &index_of(&hd), 0);
    assert_eq!((frame.width, frame.height), (1920, 1080));
    let sizes: Vec<_> = frame.planes.iter().map(|p| (p.width, p.height)).collect();
    // The coded picture has 8 rows more.
    assert_eq!(sizes, [(1920, 1080), (960, 540), (960, 540)]);
    for plane in &frame.planes {
        assert_eq!(plane.samples.len(), plane.width * plane.height);
    }

    let grey = clip("h264/h264_grey.h264").data;
    let frame = one(&grey, &index_of(&grey), 0);
    assert_eq!((frame.chroma, frame.planes.len()), (ChromaFormat::Grey, 1));
    assert!(frame.color.full_range);

    let deep = clip("h264/h264_422_10bit.h264").data;
    let frame = one(&deep, &index_of(&deep), 0);
    assert_eq!((frame.chroma, frame.bit_depth), (ChromaFormat::Yuv422, 10));
    assert_eq!(frame.planes[1].height, frame.height);
    let Samples::U16(luma) = &frame.planes[0].samples else {
        panic!("10 bits don't fit into a byte");
    };
    assert!(luma.iter().any(|&v| v > 255) && luma.iter().all(|&v| v < 1024));
}

// ---- What is decoded for a frame ---------------------------------------------------------------

/// Only the reference pictures from the keyframe on, and the frame itself.
#[test]
fn one_frame_takes_no_more_pictures_than_it_may_need() {
    let data = clip("h264/h264_one_keyframe.h264").data;
    let ix = index_of(&data);
    assert_eq!(ix.segments.len(), 1);
    let middle = ix.units.len() / 2;
    let unit = ix.units[middle..].iter().position(|u| !u.reference);
    let unit = middle + unit.unwrap();
    let before = ix.units[..unit].iter().filter(|u| u.reference).count();
    let frame = ix.units[unit].display_index;
    let decoded = h264::decoded_pictures(&data, &ix, 0, frame..frame + 1).unwrap();
    assert_eq!(decoded, before + 1);
    assert!(decoded < unit, "{decoded} of {unit}");
}

// ---- Slices ------------------------------------------------------------------------------------

/// A second, coarser copy of a picture is only for those that lost the first.
#[test]
fn redundant_slices_are_passed_over() {
    let coded = |value, count| {
        let slice = Slice {
            redundant: Some(count),
            ..idr(0)
        };
        slice.flat(&tiny(), value)
    };
    let sets = [tiny().nal(), pps_with(0, 0, 0, true)].concat();
    let stream = [sets, coded(10, 0), coded(99, 1)].concat();
    assert_eq!(colours(&all_frames(&stream)), [10]);
}

/// Every macroblock can be a slice of its own, which is more than 16 bits can count.
#[test]
fn a_picture_may_have_very_many_slices() {
    let sps = Sps {
        size: (300, 240),
        ..SPS
    };
    let count = 300 * 240;
    let grey = idr(0).with(&sps, |w| {
        // Intra_16x16 with DC prediction and no coefficients.
        (0..count).for_each(|_| _ = w.ue(3).ue(0).se(0).ue(0));
    });
    let skipped = (0..count).flat_map(|first_mb| {
        let slice = Slice {
            first_mb,
            ..p(1, 2)
        };
        slice.with(&sps, |w| _ = w.ue(1))
    });
    let stream: Vec<u8> = [sps.nal(), pps(0, 0), grey].concat();
    let stream: Vec<u8> = stream.into_iter().chain(skipped).collect();
    assert_eq!(colours(&all_frames(&stream)), [128, 128]);
}

/// The colours of a recording can change where another one begins.
#[test]
fn each_frame_has_the_colours_of_its_own_parameter_set() {
    let part = |color, n| {
        let sps = Sps { color, ..tiny() };
        let rest = p(1, 2).copy(&sps, 0);
        [sps.nal(), pps(0, 0), idr(n).flat(&sps, 99), rest].concat()
    };
    let parts = [None, Some((1, false)), Some((1, true)), Some((9, true))];
    let stream: Vec<u8> = (0..).zip(parts).flat_map(|(n, c)| part(c, n)).collect();
    let found = all_frames(&stream).into_iter().map(|f| f.color);
    let of = |matrix, full_range| ColorInfo { matrix, full_range };
    let expected = [
        of(Matrix::Bt601, false),
        of(Matrix::Bt709, false),
        of(Matrix::Bt709, true),
        of(Matrix::Bt2020, true),
    ];
    let expected = expected.into_iter().flat_map(|color| [color; 2]);
    assert_eq!(found.collect::<Vec<_>>(), expected.collect::<Vec<_>>());
    assert_eq!(index_of(&stream).color, of(Matrix::Bt601, false));
}

// ---- Recovery points ---------------------------------------------------------------------------

/// Pictures of one macroblock, and every one a single colour.
fn tiny() -> Sps {
    Sps {
        size: (1, 1),
        ..SPS
    }
}

fn head() -> Vec<u8> {
    [tiny().nal(), pps(0, 0)].concat()
}

/// The colour of each frame, all of which must be good.
fn colours(frames: &[Frame]) -> Vec<u8> {
    let colour = |f: &Frame| {
        assert_eq!(f.status, FrameStatus::Good);
        let Samples::U8(luma) = &f.planes[0].samples else {
            panic!("8 bits");
        };
        assert!(luma.iter().all(|v| *v == luma[0]));
        luma[0]
    };
    frames.iter().map(colour).collect()
}

/// References 10 and 20, the keyframe 30 in front of which those are held, and a B picture behind
/// it in both orders, which copies entry `reference` of its second list.
fn behind_a_recovery_point(reference: u32) -> Vec<u8> {
    let last = Slice {
        active: [1, 2],
        ..b(3, 12)
    };
    [
        head(),
        idr(0).flat(&tiny(), 10),
        i(1, 2).flat(&tiny(), 20),
        recovery(0, true, false),
        i(2, 8).flat(&tiny(), 30),
        last.copy(&tiny(), reference),
    ]
    .concat()
}

/// The second list of the B picture is 20, 30, 10: as all of them are shown before it, the list
/// would be the same as the first one, and then its first two entries change places. From the
/// keyframe alone it would be 30, and the picture could not be decoded. So the decoder must know
/// what was held.
#[test]
fn what_is_held_before_a_recovery_point_keeps_its_place_in_the_lists() {
    let stream = behind_a_recovery_point(1);
    let ix = index_of(&stream);
    assert_eq!(ix.segments.len(), 2);
    assert_eq!(colours(&all_frames(&stream)), [10, 20, 30, 30]);
    // The keyframe is enough for it.
    let decoded = h264::decoded_pictures(&stream, &ix, 1, 3..4).unwrap();
    assert_eq!(decoded, 2);
}

/// The same, but it copies a picture from before the recovery point, which the message promised
/// would not happen. It is the right picture all the same.
#[test]
fn a_false_promise_sends_the_decoder_back_to_the_idr_picture() {
    let stream = behind_a_recovery_point(0);
    let ix = index_of(&stream);
    assert_eq!(ix.segments.len(), 2);
    let all = all_frames(&stream);
    assert_eq!(colours(&all), [10, 20, 30, 20]);
    for n in 0..4 {
        assert!(one(&stream, &ix, n) == all[n as usize], "frame {n} alone");
    }
    // The keyframe and the picture, and then from the start.
    let decoded = h264::decoded_pictures(&stream, &ix, 1, 3..4).unwrap();
    assert_eq!(decoded, 2 + 4);
}

/// A hostile stream can claim a recovery point at every picture. Going back to the start from each
/// would take time with the square of their number.
#[test]
fn many_false_promises_do_not_add_up() {
    let mut stream = [head(), idr(0).flat(&tiny(), 10)].concat();
    let count = 10_000u32;
    let mut pictures = 1;
    for n in 1..count {
        // The keyframe 30 + n, and a picture that copies the one before that.
        let key = i((2 * n - 1) % 16, ((4 * n - 2) % 64) as i32);
        stream.extend(recovery(0, true, false));
        stream.extend(key.flat(&tiny(), (30 + n % 200) as u8));
        let copy = Slice {
            active: [2, 1],
            ..p((2 * n) % 16, ((4 * n) % 64) as i32)
        };
        stream.extend(copy.copy(&tiny(), 1));
        pictures += 2;
    }
    let ix = index_of(&stream);
    assert_eq!(ix.units.len() as u32, pictures);
    assert!(ix.segments.len() as u32 >= count - 1);
    let start = std::time::Instant::now();
    let frames = all_frames(&stream);
    let colours = colours(&frames);
    // Each copy is of the copy before it, so of the first picture.
    for n in 1..count as usize {
        assert_eq!(colours[2 * n], 10, "copy {n}");
    }
    for frame in [0, 1, 2, 10_001, pictures - 1] {
        assert!(one(&stream, &ix, frame) == frames[frame as usize]);
    }
    assert!(start.elapsed().as_secs() < 20);
}

// ---- Wrong calls -------------------------------------------------------------------------------

#[test]
fn an_index_of_another_stream_is_an_error_and_no_panic() {
    let data = clip("h264/h264_open_gop.h264").data;
    let ix = index_of(&data);
    let other = clip("h264/h264_hd.h264").data;
    let mpeg2 = clip("mpeg2/intra.m2v").data;
    for (stream, ix) in [
        (&other[..], &ix),
        (&data[..], &index_of(&other)),
        (&mpeg2[..], &ix),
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
