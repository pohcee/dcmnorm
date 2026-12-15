mod common;

use std::ops::Range;

use common::{clip, read_marker};
use dcmnorm_video::{
    decode_frames, decode_segment, index, Frame, FrameStatus, Limits, Samples, VideoCodec,
    VideoError, VideoIndex,
};

fn index_of(stream: &[u8]) -> VideoIndex {
    index(stream, VideoCodec::Mpeg2, &Limits::default()).unwrap()
}

/// What `decode_frames` passes to its sink, and how it ended.
fn run(
    stream: &[u8],
    ix: &VideoIndex,
    wanted: Range<u32>,
) -> (Vec<(u32, Frame)>, Result<(), VideoError>) {
    let mut out = Vec::new();
    let result = decode_frames(stream, ix, wanted, &mut |n, f| {
        out.push((n, f));
        Ok(())
    });
    (out, result)
}

fn all_frames(stream: &[u8]) -> Vec<Frame> {
    let ix = index_of(stream);
    let (out, result) = run(stream, &ix, 0..ix.frame_count());
    result.unwrap();
    assert_eq!(out.len(), ix.units.len());
    out.into_iter()
        .enumerate()
        .map(|(n, (i, f))| {
            assert_eq!(n, i as usize, "frames must come in display order");
            f
        })
        .collect()
}

fn keyframes(ix: &VideoIndex) -> Vec<u32> {
    let keys = ix.units.iter().filter(|u| u.keyframe);
    keys.map(|u| u.display_index).collect()
}

fn one(stream: &[u8], ix: &VideoIndex, frame: u32) -> Frame {
    let segment = ix.segment_of(frame).unwrap();
    let mut frames = decode_segment(stream, ix, segment, frame..frame + 1).unwrap();
    assert_eq!(frames.len(), 1);
    frames.remove(0)
}

fn bytes(frame: &Frame, plane: usize) -> &[u8] {
    match &frame.planes[plane].samples {
        Samples::U8(v) => v,
        Samples::U16(_) => panic!("MPEG-2 is 8-bit"),
    }
}

/// Positions of every `00 00 01 code`.
fn find_codes(stream: &[u8], code: u8) -> Vec<usize> {
    let found = stream.windows(4).enumerate();
    found
        .filter(|(_, w)| **w == [0, 0, 1, code])
        .map(|(i, _)| i)
        .collect()
}

#[test]
fn intra_frames_have_their_markers() {
    let c = clip("mpeg2/intra.m2v");
    let frames = all_frames(&c.data);
    assert_eq!(frames.len() as u64, c.entry["frames"].as_u64().unwrap());
    for (n, f) in frames.iter().enumerate() {
        assert_eq!(f.status, FrameStatus::Good, "frame {n}");
        assert_eq!(read_marker(f) as usize, n);
    }

    // The other clips have P and B pictures between their keyframes, which Task 6 decodes.
    for name in [
        "mpeg2/grey.m2v",
        "mpeg2/ipb_open.m2v",
        "mpeg2/interlaced_frame.m2v",
        "mpeg2/odd_size.m2v",
        "mpeg2/hd.m2v",
    ] {
        let c = clip(name);
        let ix = index_of(&c.data);
        for n in keyframes(&ix) {
            let f = one(&c.data, &ix, n);
            assert_eq!(f.status, FrameStatus::Good, "{name} frame {n}");
            assert_eq!(u32::from(read_marker(&f)), n, "{name}");
        }
    }
}

#[test]
fn planes_are_cropped_to_the_display_size() {
    let c = clip("mpeg2/odd_size.m2v");
    let ix = index_of(&c.data);
    let f = one(&c.data, &ix, 0);
    assert_eq!((f.width, f.height), (355, 287));
    let sizes: Vec<_> = f.planes.iter().map(|p| (p.width, p.height)).collect();
    assert_eq!(sizes, [(355, 287), (178, 144), (178, 144)]);
    for p in &f.planes {
        assert_eq!(p.samples.len(), p.width * p.height);
    }
}

#[test]
fn a_grey_clip_has_neutral_chroma() {
    let c = clip("mpeg2/grey.m2v");
    let f = one(&c.data, &index_of(&c.data), 0);
    assert!(bytes(&f, 1).iter().chain(bytes(&f, 2)).all(|&v| v == 128));
    assert!(bytes(&f, 0).iter().any(|&v| v != bytes(&f, 0)[0]));
}

#[test]
fn part_of_a_range_gives_the_same_frames() {
    let c = clip("mpeg2/intra.m2v");
    let ix = index_of(&c.data);
    let all = all_frames(&c.data);
    let (some, result) = run(&c.data, &ix, 5..9);
    result.unwrap();
    let expected: Vec<_> = (5..9).map(|n| (n, all[n as usize].clone())).collect();
    assert!(some == expected);
    // Only the wanted frames that the segment holds.
    assert_eq!(decode_segment(&c.data, &ix, 6, 0..24).unwrap().len(), 1);
    assert_eq!(decode_segment(&c.data, &ix, 6, 7..24).unwrap().len(), 0);
}

#[test]
fn pictures_that_need_prediction_are_refused_by_name() {
    let c = clip("mpeg2/ipb_closed.m2v");
    let ix = index_of(&c.data);
    // The keyframe comes out first, however the segments are run.
    let (out, result) = run(&c.data, &ix, 0..ix.frame_count());
    assert_eq!(out.iter().map(|(n, _)| *n).collect::<Vec<_>>(), [0]);
    let Err(VideoError::Unsupported(what)) = result else {
        panic!("{result:?}");
    };
    assert!(what.contains("P picture"), "{what}");
}

#[test]
fn field_pictures_are_refused_by_name() {
    let mut data = clip("mpeg2/intra.m2v").data;
    // Make the first picture a top field: the low two bits of the extension's third byte.
    let picture = find_codes(&data, 0)[0];
    let ext = picture + 8;
    assert_eq!(data[ext..ext + 4], [0, 0, 1, 0xB5]);
    data[ext + 6] = data[ext + 6] & !3 | 1;
    let (out, result) = run(&data, &index_of(&data), 0..1);
    assert!(out.is_empty());
    let Err(VideoError::Unsupported(what)) = result else {
        panic!("{result:?}");
    };
    assert!(what.contains("field picture"), "{what}");
}

#[test]
fn bad_ranges_and_segments() {
    let c = clip("mpeg2/intra.m2v");
    let ix = index_of(&c.data);
    for empty in [0..0, 24..24, 99..99] {
        assert_eq!(run(&c.data, &ix, empty.clone()), (vec![], Ok(())));
        assert_eq!(decode_segment(&c.data, &ix, 0, empty), Ok(vec![]));
    }
    for wanted in [0..25, 24..25, 30..40, 0..u32::MAX] {
        let (out, result) = run(&c.data, &ix, wanted.clone());
        assert!(out.is_empty());
        assert!(matches!(result, Err(VideoError::InvalidInput(_))));
        let result = decode_segment(&c.data, &ix, 0, wanted);
        assert!(matches!(result, Err(VideoError::InvalidInput(_))));
    }
    let result = decode_segment(&c.data, &ix, ix.segments.len(), 0..1);
    assert!(matches!(result, Err(VideoError::InvalidInput(_))));
}

#[test]
fn an_error_from_the_sink_stops_decoding() {
    let c = clip("mpeg2/intra.m2v");
    let ix = index_of(&c.data);
    let mut calls = Vec::new();
    let result = decode_frames(&c.data, &ix, 0..24, &mut |n, _| {
        calls.push(n);
        if n == 3 {
            return Err(VideoError::InvalidInput("enough".into()));
        }
        Ok(())
    });
    assert_eq!(result, Err(VideoError::InvalidInput("enough".into())));
    assert_eq!(calls, [0, 1, 2, 3]);
}

#[test]
fn any_number_of_threads_gives_the_same_frames() {
    let c = clip("mpeg2/intra.m2v");
    let ix = index_of(&c.data);
    let with = |threads| {
        let pool = rayon::ThreadPoolBuilder::new().num_threads(threads).build();
        pool.unwrap().install(|| run(&c.data, &ix, 0..24))
    };
    let single = with(1);
    assert_eq!(single.0.len(), 24);
    for threads in [2, 3, 8] {
        assert!(with(threads) == single, "{threads} threads");
    }
}

// ---- headers that reach past their own segment ------------------------------------------------

/// `intra` with only its first sequence header (and that header's extensions) left.
fn one_sequence_header() -> Vec<u8> {
    let data = clip("mpeg2/intra.m2v").data;
    let mut out = Vec::new();
    let mut from = 0;
    for s in find_codes(&data, 0xB3).into_iter().skip(1) {
        out.extend_from_slice(&data[from..s]);
        from = s + data[s..]
            .windows(4)
            .position(|w| w == [0, 0, 1, 0xB8])
            .unwrap();
    }
    out.extend_from_slice(&data[from..]);
    assert_eq!(find_codes(&out, 0xB3).len(), 1);
    out
}

/// Where picture `n`'s slices start, which is also the end of its extensions.
fn first_slice(data: &[u8], n: usize) -> usize {
    let picture = find_codes(data, 0)[n];
    let slices = find_codes(data, 1);
    slices.into_iter().find(|&s| s > picture).unwrap()
}

/// A quant matrix extension that loads an intra matrix: 8, then `value` everywhere else.
fn intra_matrix_ext(value: u8) -> Vec<u8> {
    // Id 3, the load flag, and the matrix from the next bit on.
    let mut bits = vec![0b0011_1000];
    let matrix: Vec<u8> = [8].into_iter().chain([value; 63]).collect();
    for i in 0..64 {
        let next = matrix.get(i + 1).copied().unwrap_or(0);
        bits.push(matrix[i] << 3 | next >> 5);
    }
    [&[0, 0, 1, 0xB5][..], &bits].concat()
}

fn insert(data: &[u8], at: usize, what: &[u8]) -> Vec<u8> {
    [&data[..at], what, &data[at..]].concat()
}

#[test]
fn a_stream_may_carry_its_sequence_header_once() {
    let stripped = one_sequence_header();
    let frames = all_frames(&stripped);
    assert!(frames == all_frames(&clip("mpeg2/intra.m2v").data));
    // Also when a segment is decoded on its own.
    assert!(one(&stripped, &index_of(&stripped), 17) == frames[17]);
}

#[test]
fn a_matrix_extension_lasts_until_the_next_sequence_header() {
    let original = clip("mpeg2/intra.m2v").data;
    let plain = all_frames(&original);

    // With one sequence header the matrix of picture 4 stays for every later picture.
    let once = one_sequence_header();
    let changed = insert(&once, first_slice(&once, 4), &intra_matrix_ext(60));
    let ix = index_of(&changed);
    let frames = all_frames(&changed);
    for n in 0..24 {
        assert_eq!(frames[n] == plain[n], n < 4, "frame {n}");
        assert!(one(&changed, &ix, n as u32) == frames[n], "frame {n}");
    }

    // A repeated sequence header without a matrix brings the default back.
    let changed = insert(&original, first_slice(&original, 4), &intra_matrix_ext(60));
    let frames = all_frames(&changed);
    for n in 0..24 {
        assert_eq!(frames[n] == plain[n], n != 4, "frame {n}");
    }
}

#[test]
fn the_latest_sequence_header_is_in_force() {
    let data = clip("mpeg2/intra.m2v").data;
    let plain = all_frames(&data);
    // Give the fourth sequence header an intra matrix: its flag is the second lowest bit of
    // byte 7, and the matrix follows with the last bit of that byte as its first.
    let at = find_codes(&data, 0xB3)[3];
    let matrix: Vec<u8> = [8].into_iter().chain([60; 63]).collect();
    let mut header = data[at..at + 12].to_vec();
    assert_eq!(header[11] & 3, 0);
    header[11] |= 2 | matrix[0] >> 7;
    for i in 0..64 {
        let next = matrix.get(i + 1).map_or(0, |m| m >> 7);
        header.push(matrix[i] << 1 | next);
    }
    let changed = [&data[..at], &header, &data[at + 12..]].concat();
    let ix = index_of(&changed);
    for n in 0..24 {
        let same = one(&changed, &ix, n) == plain[n as usize];
        assert_eq!(same, n != 3, "frame {n}");
    }
}

#[test]
fn a_sequence_header_of_another_size_is_an_error() {
    let mut data = clip("mpeg2/intra.m2v").data;
    let ix = index_of(&data);
    // After indexing, so that only the decoder can notice.
    for at in find_codes(&data, 0xB3) {
        data[at + 4] = 0x50;
    }
    for frame in [0, 9] {
        let (out, result) = run(&data, &ix, frame..frame + 1);
        assert!(out.is_empty());
        let Err(VideoError::Unsupported(what)) = result else {
            panic!("{result:?}");
        };
        assert!(what.contains("frame size"), "{what}");
    }
}

#[test]
fn an_index_of_another_stream_is_an_error_not_a_panic() {
    let data = clip("mpeg2/intra.m2v").data;
    let ix = index_of(&data);
    let other = clip("mpeg2/hd.m2v").data;
    for (stream, ix) in [
        (&other[..], ix.clone()),
        (&data[..], index_of(&other)),
        (&[][..], ix.clone()),
    ] {
        let (_, result) = run(stream, &ix, 0..1);
        assert!(result.is_err());
    }
    let mut broken = ix.clone();
    broken.units.truncate(3);
    assert!(decode_segment(&data, &broken, 5, 0..3).is_err());
    let mut broken = ix;
    broken.units[2].offset = usize::MAX;
    assert!(run(&data, &broken, 2..3).1.is_err());
}

// ---- damage ---------------------------------------------------------------------------------

#[test]
fn a_lost_slice_marks_only_its_frame() {
    let data = clip("mpeg2/intra.m2v").data;
    let plain = all_frames(&data);
    let slice = find_codes(&data, 5)[7];
    let end = find_codes(&data, 6)[7];
    let cut = [&data[..slice], &data[end..]].concat();
    for (n, f) in all_frames(&cut).iter().enumerate() {
        assert_eq!(*f == plain[n], n != 7);
        assert_eq!(matches!(f.status, FrameStatus::Damaged(_)), n == 7);
    }
}

#[test]
fn a_cut_stream_marks_its_last_frame() {
    let data = clip("mpeg2/intra.m2v").data;
    let start = find_codes(&data, 0)[6];
    for cut in [start + 8, start + 17, start + 18, start + 22, start + 2000] {
        let frames = all_frames(&data[..cut]);
        assert_eq!(frames.len(), 7);
        for (n, f) in frames.iter().enumerate() {
            assert_eq!(matches!(f.status, FrameStatus::Damaged(_)), n == 6, "{cut}");
        }
    }
}

#[test]
fn random_damage_never_panics() {
    let mut seed = 12345u64;
    let mut random = move |below: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % below as u64) as usize
    };
    let mut damaged = 0;
    for name in ["mpeg2/intra.m2v", "mpeg2/interlaced_frame.m2v"] {
        let clean = clip(name).data;
        for round in 0..60 {
            let mut data = clean[..40_000].to_vec();
            for _ in 0..1 + round % 20 {
                let at = random(data.len());
                data[at] = random(256) as u8;
            }
            if round % 3 == 0 {
                data.truncate(random(data.len()) + 1);
            }
            let Ok(ix) = index(&data, VideoCodec::Mpeg2, &Limits::default()) else {
                continue;
            };
            for n in keyframes(&ix) {
                let segment = ix.segment_of(n).unwrap();
                if let Ok(frames) = decode_segment(&data, &ix, segment, n..n + 1) {
                    assert_eq!(frames.len(), 1);
                    damaged += usize::from(frames[0].status != FrameStatus::Good);
                }
            }
        }
    }
    assert!(damaged > 100, "{damaged}");
}
