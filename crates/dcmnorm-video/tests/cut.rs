//! A segment decodes the same from its cut, sent as text, as from the whole stream.
#![cfg(feature = "video-h264")]

mod common;

use std::ops::Range;
use std::time::{Duration, Instant};

use common::h264::{b, i, idr, p, pps, pps_with, recovery, Slice, Sps, B, I, P, SPS};
use common::{clip, find_codes, insert, is_damaged, manifest, Random};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::h264::index_with_all_states;
use dcmnorm_video::{
    decode_frames, decode_segment, index, Frame, Limits, SegmentCut, VideoCodec, VideoError,
    VideoIndex,
};

/// The cut as another worker gets it, and its bytes.
fn sent(stream: &[u8], ix: &VideoIndex, segment: usize) -> (SegmentCut, Vec<u8>) {
    let cut = ix.cut(stream, segment).unwrap();
    let bytes = cut.parts.iter().flat_map(|p| &stream[p.clone()]).copied();
    let bytes = bytes.collect();
    let text = serde_json::to_string(&cut).unwrap();
    (serde_json::from_str(&text).unwrap(), bytes)
}

/// The frames of segment `n` from its cut, and how many segments it took in front of it.
fn frames_of_cut(
    stream: &[u8],
    ix: &VideoIndex,
    n: usize,
    wanted: Range<u32>,
) -> (Vec<Frame>, usize) {
    let (mut cut, mut bytes) = sent(stream, ix, n);
    let mut from = n;
    loop {
        let frames: Result<Vec<_>, _> = cut.frames(&bytes, wanted.clone()).unwrap().collect();
        let frames = match frames {
            Ok(frames) => frames,
            Err(VideoError::NeedsEarlier) => {
                assert_eq!(from, n, "once is enough");
                from = (0..=n).rev().find(|&n| ix.stands_alone(n)).unwrap();
                assert!(from < n);
                let (cuts, parts): (Vec<_>, Vec<_>) =
                    (from..=n).map(|n| sent(stream, ix, n)).unzip();
                cut = SegmentCut::behind(cuts).unwrap();
                bytes = parts.concat();
                continue;
            }
            Err(error) => panic!("segment {n}: {error}"),
        };
        assert!(frames.iter().map(|(n, _)| *n).eq(wanted));
        return (frames.into_iter().map(|(_, f)| f).collect(), n - from);
    }
}

/// Every segment from its cut against the decode of the whole stream. Returns how many segments the
/// cuts took in front of them, at most.
fn check_cuts(name: &str, stream: &[u8], codec: VideoCodec) -> usize {
    let ix = index(stream, codec, &Limits::default()).unwrap();
    compare_cuts(name, stream, &ix).1
}

/// As `check_cuts`, with the frames.
fn compare_cuts(name: &str, stream: &[u8], ix: &VideoIndex) -> (Vec<Frame>, usize) {
    let mut whole = Vec::new();
    decode_frames(stream, ix, 0..ix.frame_count(), &mut |_, frame| {
        whole.push(frame);
        Ok(())
    })
    .unwrap();
    let mut most = 0;
    for (n, segment) in ix.segments.iter().enumerate() {
        let wanted = segment.frames.clone();
        let (frames, earlier) = frames_of_cut(stream, ix, n, wanted.clone());
        most = most.max(earlier);
        for (frame, number) in frames.iter().zip(wanted.clone()) {
            let expected = &whole[number as usize];
            assert_eq!(frame.status, expected.status, "{name} frame {number}");
            assert!(frame == expected, "{name} frame {number}");
        }
        check_joined(name, stream, ix, n, &frames);
        // One frame from the middle.
        let middle = (wanted.start + wanted.end) / 2;
        let (one, _) = frames_of_cut(stream, ix, n, middle..middle + 1);
        assert!(one[0] == whole[middle as usize], "{name} frame {middle}");
    }
    (whole, most)
}

/// Segment `n` joined with those before it, although it may not need them, must give `expected`: from
/// single cuts, and from all but the last joined before and sent on.
fn check_joined(name: &str, stream: &[u8], ix: &VideoIndex, n: usize, expected: &[Frame]) {
    let from = (0..=n).rev().find(|&n| ix.stands_alone(n)).unwrap();
    // Not all of a long row, which would take forever.
    if from == n || n - from > 12 {
        return;
    }
    let (mut cuts, parts): (Vec<_>, Vec<_>) = (from..=n).map(|n| sent(stream, ix, n)).unzip();
    let bytes = parts.concat();
    let at_once = SegmentCut::behind(cuts.clone()).unwrap();
    let last = cuts.pop().unwrap();
    let text = serde_json::to_string(&SegmentCut::behind(cuts).unwrap()).unwrap();
    let before = serde_json::from_str(&text).unwrap();
    for cut in [at_once, SegmentCut::behind(vec![before, last]).unwrap()] {
        let frames = cut.frames(&bytes, cut.range()).unwrap();
        for (frame, expected) in frames.zip(expected) {
            let (number, frame) = frame.unwrap_or_else(|e| panic!("{name} segment {n}: {e}"));
            assert_eq!(frame.status, expected.status, "{name} frame {number}");
            assert!(&frame == expected, "{name} frame {number}, joined");
        }
    }
}

#[test]
fn every_segment_decodes_the_same_from_its_cut() {
    for (name, codec) in [("mpeg2", VideoCodec::Mpeg2), ("h264", VideoCodec::H264)] {
        let mut clips = 0;
        for entry in manifest().iter().filter(|e| e["codec"] == name) {
            let file = entry["file"].as_str().unwrap();
            let data = clip(file).data;
            let track = elementary_stream(&data, codec).unwrap();
            assert_eq!(check_cuts(file, &track.stream, codec), 0, "{file}");
            clips += 1;
        }
        assert!(clips > 10, "{name}");
    }
}

/// The frames of an open GOP that are shown before its keyframe are the segment's before, which goes
/// on through that keyframe. Neither the keyframe nor they are IDR pictures here.
#[test]
fn an_open_gop_of_h264_is_cut_behind_its_first_pictures() {
    let stream = clip("h264/h264_open_gop.h264").data;
    let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
    assert!(ix.segments.len() > 2);
    assert!(ix.segments[0].units.end > ix.segments[1].units.start);
    assert!(!ix.stands_alone(1));
    // Only a parameter set or two comes along, not what lies between.
    let cut = ix.cut(&stream, 2).unwrap();
    let units = &ix.units[ix.segments[2].units.start as usize..ix.segments[2].units.end as usize];
    let own: usize = units.iter().map(|u| u.len).sum();
    let taken: usize = cut.parts.iter().map(|p| p.len()).sum();
    assert!(taken > own && taken < own + 200, "{taken} for {own}");
}

/// Two references, the keyframe 30 in front of which they are held, which promises that they are not
/// used any more, and a B picture that copies entry `reference` of its second list: 0 is the second
/// of them, and 1 the keyframe.
fn behind_a_recovery_point(reference: u32) -> Vec<u8> {
    let tiny = tiny();
    let last = Slice {
        active: [1, 2],
        ..b(3, 12)
    };
    [
        tiny.nal(),
        pps(0, 0),
        idr(0).flat(&tiny, 10),
        i(1, 2).flat(&tiny, 20),
        recovery(0, true, false),
        i(2, 8).flat(&tiny, 30),
        last.copy(&tiny, reference),
    ]
    .concat()
}

fn tiny() -> Sps {
    Sps {
        size: (1, 1),
        ..SPS
    }
}

/// What was held before the keyframe comes along, and a broken promise is noticed.
#[test]
fn a_cut_that_needs_more_says_so() {
    let kept = behind_a_recovery_point(1);
    assert_eq!(check_cuts("kept", &kept, VideoCodec::H264), 0);
    let broken = behind_a_recovery_point(0);
    assert_eq!(check_cuts("broken", &broken, VideoCodec::H264), 1);
}

/// Every segment copies from the one before it, all the way from the start, and each has a parameter
/// set of its own.
#[test]
fn many_segments_are_joined() {
    let tiny = tiny();
    let mut stream = [tiny.nal(), pps(0, 0), idr(0).flat(&tiny, 10)].concat();
    for n in 1..12u32 {
        stream.extend(recovery(0, true, false));
        // Another set with the same id, which changes what is in a slice header.
        stream.extend(pps_with(0, 0, 0, n % 2 == 1));
        let redundant = (n % 2 == 1).then_some(0);
        let key = Slice {
            redundant,
            ..i((2 * n - 1) % 16, (4 * n - 2) as i32)
        };
        stream.extend(key.flat(&tiny, 30 + n as u8));
        let copy = Slice {
            active: [2, 1],
            redundant,
            ..p((2 * n) % 16, (4 * n) as i32)
        };
        stream.extend(copy.copy(&tiny, 1));
    }
    assert_eq!(check_cuts("chain", &stream, VideoCodec::H264), 11);
}

#[test]
fn only_segments_in_a_row_are_joined() {
    let stream = clip("h264/h264_open_gop.h264").data;
    let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
    let cut = |n| ix.cut(&stream, n).unwrap();
    assert!(SegmentCut::behind(vec![]).is_err());
    assert!(SegmentCut::behind(vec![cut(0), cut(2)]).is_err());
    assert!(SegmentCut::behind(vec![cut(1), cut(0)]).is_err());
    assert!(SegmentCut::behind(vec![cut(0), cut(1), cut(2)]).is_ok());
    let mpeg2 = clip("mpeg2/ipb_closed.m2v").data;
    let of_mpeg2 = index(&mpeg2, VideoCodec::Mpeg2, &Limits::default()).unwrap();
    let first = of_mpeg2.cut(&mpeg2, 0).unwrap();
    assert!(SegmentCut::behind(vec![first, cut(1)]).is_err());
}

/// The last of many segments takes its own bytes and a header, not what lies between them.
#[test]
fn a_cut_is_small() {
    let stream = clip("mpeg2/intra.m2v").data;
    let ix = index(&stream, VideoCodec::Mpeg2, &Limits::default()).unwrap();
    let last = ix.segments.len() - 1;
    let cut = ix.cut(&stream, last).unwrap();
    let taken: usize = cut.parts.iter().map(|p| p.len()).sum();
    assert!(taken < 2 * stream.len() / ix.segments.len(), "{taken}");
    assert!(cut.parts.windows(2).all(|p| p[0].end < p[1].start));
}

/// Matrices that are sent once, at the start or in front of a picture, hold for later segments.
#[test]
fn headers_from_far_before_come_along() {
    // Without the repeated sequence headers of the clip there is only the first one.
    let stream = clip("mpeg2/intra.m2v").data;
    let header = [0, 0, 1, 0xB3];
    let starts: Vec<usize> = (0..stream.len() - 4)
        .filter(|&i| stream[i..i + 4] == header)
        .collect();
    let mut once = Vec::new();
    let mut from = 0;
    for &at in &starts[1..] {
        once.extend_from_slice(&stream[from..at]);
        // Up to the group or picture header behind it.
        let len = (4..).find(|&n| matches!(stream[at + n..], [0, 0, 1, 0xB8 | 0x00, ..]));
        from = at + len.unwrap();
    }
    once.extend_from_slice(&stream[from..]);
    let ix = index(&once, VideoCodec::Mpeg2, &Limits::default()).unwrap();
    let last = ix.segments.len() - 1;
    assert!(last > 2);
    let (cut, bytes) = sent(&once, &ix, last);
    assert!(ix.cut(&once, last).unwrap().parts.len() > 1);
    let frames: Vec<_> = cut.frames(&bytes, cut.range()).unwrap().collect();
    let whole = decode_segment(&once, &ix, last, ix.segments[last].frames.clone()).unwrap();
    for (frame, expected) in frames.iter().zip(&whole) {
        assert!(&frame.as_ref().unwrap().1 == expected);
    }
}

#[test]
fn a_damaged_header_is_known_before_decoding() {
    let mut stream = clip("mpeg2/ipb_closed.m2v").data;
    let good = index(&stream, VideoCodec::Mpeg2, &Limits::default()).unwrap();
    assert!(good.unreadable_frames().is_empty());
    // The picture type of the third picture becomes a forbidden one.
    let pictures: Vec<usize> = (0..stream.len() - 4)
        .filter(|&i| stream[i..i + 4] == [0, 0, 1, 0])
        .collect();
    stream[pictures[2] + 5] &= !0x38;
    let ix = index(&stream, VideoCodec::Mpeg2, &Limits::default()).unwrap();
    assert_eq!(ix.unreadable_frames().len(), 1);
}

#[test]
fn wrong_bytes_and_wrong_frames_are_errors() {
    for (name, codec) in [
        ("mpeg2/ipb_closed.m2v", VideoCodec::Mpeg2),
        ("h264/h264_open_gop.h264", VideoCodec::H264),
    ] {
        wrong_calls(&clip(name).data, codec);
    }
}

fn wrong_calls(stream: &[u8], codec: VideoCodec) {
    let ix = index(stream, codec, &Limits::default()).unwrap();
    assert!(ix.cut(stream, ix.segments.len()).is_err());
    let (cut, bytes) = sent(stream, &ix, 1);
    let range = cut.range();
    assert!(cut.frames(&bytes, range.start - 1..range.end).is_err());
    assert!(cut.frames(&bytes, range.start..range.end + 1).is_err());
    for wrong in [&bytes[1..], &bytes[..bytes.len() / 2], &[]] {
        let frames: Vec<_> = cut.frames(wrong, range.clone()).unwrap().collect();
        assert!(frames.iter().any(|f| f.is_err()));
    }
}

// ---- Damaged streams ---------------------------------------------------------------------------

/// Which frames are damaged, after `compare_cuts`. There must be more than one segment.
fn damaged(name: &str, stream: &[u8], codec: VideoCodec) -> Vec<bool> {
    let ix = index(stream, codec, &Limits::default()).unwrap();
    assert!(ix.segments.len() > 1, "{name}");
    let (frames, _) = compare_cuts(name, stream, &ix);
    frames.iter().map(is_damaged).collect()
}

/// A keyframe by its recovery point, and what its picture is.
fn key(frame_num: u32, poc: i32, value: u8) -> Vec<u8> {
    let picture = i(frame_num, poc).flat(&tiny(), value);
    [recovery(0, true, false), picture].concat()
}

/// A reference that is lost in front of the keyframe may still take up a place in the lists behind
/// it, and the B picture that is shown before the keyframe uses them.
#[test]
fn a_reference_lost_before_the_cut_is_known_behind_it() {
    let tiny = tiny();
    let pictures = [
        [tiny.nal(), pps(0, 0), idr(0).flat(&tiny, 10)].concat(),
        i(1, 2).flat(&tiny, 20),
        i(2, 4).flat(&tiny, 30),
        key(3, 12, 40),
        b(4, 8).copy(&tiny, 0),
        i(4, 16).flat(&tiny, 50),
        b(5, 14).copy(&tiny, 0),
        key(5, 24, 60),
        b(6, 20).copy(&tiny, 0),
    ];
    let name = "nothing lost";
    assert_eq!(
        damaged(name, &pictures.concat(), VideoCodec::H264),
        [false; 9]
    );
    let mut lost = pictures.to_vec();
    lost.remove(2);
    let found = damaged("lost", &lost.concat(), VideoCodec::H264);
    // The B picture in front of the first keyframe, and nothing that is shown behind that up to the
    // next one.
    assert_eq!(found[..6], [false, false, true, false, false, false]);
}

/// The stream starts at a recovery point, so nobody knows what it held before. It matters to B
/// pictures only if the stream has long-term references, wherever it says so.
#[test]
fn long_term_references_elsewhere_count_in_a_cut() {
    let tiny = tiny();
    let head = [tiny.nal(), pps(0, 0)].concat();
    let long = Slice {
        marking: &[4, 1, 6, 0],
        ..i(6, 28)
    };
    let group = |n: u32, middle: Slice| {
        let order = 10 * n as i32;
        [
            key(3 * n, order, 30),
            middle.flat(&tiny, 40),
            b(3 * n + 2, order + 4).copy(&tiny, 0),
        ]
        .concat()
    };
    let plain = |n: u32| group(n, i(3 * n + 1, 10 * n as i32 + 8));
    let ordinary = [&head[..], &plain(0), &plain(1), &plain(2)].concat();
    assert_eq!(damaged("none", &ordinary, VideoCodec::H264), [false; 9]);
    for (with, marked) in [(0, [true; 3]), (1, [true; 3]), (2, [true; 3])] {
        let groups = [0, 1, 2].map(|n| match n == with {
            true => {
                let (frame_num, poc) = (3 * n + 1, 10 * n as i32 + 8);
                group(
                    n,
                    Slice {
                        frame_num,
                        poc,
                        ..long
                    },
                )
            }
            false => plain(n),
        });
        let stream = [&head[..], &groups.concat()].concat();
        let name = format!("long-term references in group {with}");
        let found = damaged(&name, &stream, VideoCodec::H264);
        // The second one of each group in display order is the B picture.
        assert_eq!([found[1], found[4], found[7]], marked, "{name}: {found:?}");
    }
}

/// Pictures that can't be read, in front of a keyframe, behind it, and behind the last slice that can.
#[test]
fn unreadable_pictures_in_a_row_keep_their_places_in_a_cut() {
    let tiny = tiny();
    // With `gap` the numbers show that references are missing. Without it only the unreadable
    // pictures themselves do.
    for (count, gap) in [1, 2, 5, 20].into_iter().flat_map(|n| [(n, 0), (n, 1)]) {
        let unreadable = |poc| p(2, poc).unreadable(&tiny).repeat(count);
        let stream = [
            [tiny.nal(), pps(0, 0), idr(0).flat(&tiny, 10)].concat(),
            p(1, 2).copy(&tiny, 0),
            unreadable(4),
            key(2 + gap, 20, 40),
            unreadable(22),
            p(3 + 2 * gap, 24).copy(&tiny, 0),
            key(4 + 2 * gap, 40, 70),
            // Shown before the keyframe, so it belongs to the segment in front of that.
            b(5 + 2 * gap, 38).copy(&tiny, 0),
            p(5 + 2 * gap, 42).copy(&tiny, 0),
            unreadable(44),
        ]
        .concat();
        let name = format!("{count} unreadable, gap {gap}");
        let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
        assert_eq!(ix.units.len(), 7 + 3 * count, "{name}");
        assert_eq!(ix.segments.len(), 3, "{name}");
        let found = damaged(&name, &stream, VideoCodec::H264);
        assert!(found.iter().filter(|d| **d).count() >= 3 * count, "{name}");
        assert!(!found[0] && !found[1], "{name}");
    }
}

/// However many pictures can't be read, they may have to wait for one that is shown before them, with
/// more that can behind that.
#[test]
fn many_unreadable_pictures_wait_for_an_earlier_one() {
    let tiny = tiny();
    let stream = [
        [tiny.nal(), pps(0, 0), idr(0).flat(&tiny, 10)].concat(),
        p(1, 20).flat(&tiny, 30),
        p(2, 22).unreadable(&tiny).repeat(200),
        b(2, 10).flat(&tiny, 40),
        b(2, 8).flat(&tiny, 50),
        b(2, 6).flat(&tiny, 60),
        key(2, 30, 70),
    ]
    .concat();
    let found = damaged("many wait", &stream, VideoCodec::H264);
    assert_eq!(found.iter().filter(|d| **d).count(), 200);
}

/// The recovery point of a later segment promises too much, so that it is joined with those before
/// it, and what the index found out about its pictures must come along: an unreadable one that was a
/// reference, and a keyframe that says that it stands behind other pictures than it was made behind.
#[test]
fn what_the_index_knows_of_joined_segments_comes_along() {
    let tiny = tiny();
    let broken = |frame_num, poc, reference| {
        let slice = Slice {
            active: [3, 1],
            ..p(frame_num, poc)
        };
        slice.copy(&tiny, reference)
    };
    let stream = [
        [tiny.nal(), pps(0, 0), idr(0).flat(&tiny, 10)].concat(),
        i(1, 2).flat(&tiny, 20),
        key(2, 8, 30),
        broken(3, 10, 1),
        recovery(0, true, true),
        i(4, 20).flat(&tiny, 40),
        broken(5, 22, 1),
        key(6, 40, 50),
        broken(7, 42, 1),
        p(8, 44).unreadable(&tiny),
        b(8, 46).copy(&tiny, 0),
    ]
    .concat();
    let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
    let (frames, earlier) = compare_cuts("marks", &stream, &ix);
    assert_eq!(earlier, 3);
    let found: Vec<bool> = frames.iter().map(is_damaged).collect();
    println!("{found:?}");
    assert!(found[5] && found[8] && !found[3], "{found:?}");
}

/// What follows the last slice of the stream is passed over, and what is left over behind the last
/// one of any other segment is damage. A cut knows which of them it ends with, and so do segments
/// that are joined because a recovery point promised too much.
#[test]
fn a_trailer_counts_only_at_the_end_of_the_stream() {
    let sound = |name: &str, codec| {
        let data = clip(name).data;
        let mut stream = elementary_stream(&data, codec).unwrap().stream.into_owned();
        while stream.last() == Some(&0) {
            stream.pop();
        }
        if stream.ends_with(&[0, 0, 1, 0xB7]) {
            stream.truncate(stream.len() - 4);
        }
        (name.to_string(), codec, stream)
    };
    let (mpeg2, h264) = (VideoCodec::Mpeg2, VideoCodec::H264);
    for (name, codec, stream) in [
        sound("mpeg2/ipb_closed.m2v", mpeg2),
        sound("mpeg2/ipb_open.m2v", mpeg2),
        sound("h264/h264_open_gop.h264", h264),
        sound("h264/h264_cavlc.h264", h264),
        ("joined".into(), h264, behind_a_recovery_point(0)),
    ] {
        let end = [&stream[..], &[0x47, 0x80, 0xFF]].concat();
        let found = damaged(&name, &end, codec);
        assert!(!found.contains(&true), "{name}: {found:?}");
        // The start code of something that is no slice, in front of or behind more of it.
        let end = [&end[..], &[0, 0, 1, 0xBE, 1, 2, 3]].concat();
        compare_cuts(
            &name,
            &end,
            &index(&end, codec, &Limits::default()).unwrap(),
        );

        // The same bytes behind the last picture of each other segment.
        let ix = index(&stream, codec, &Limits::default()).unwrap();
        for segment in &ix.segments[..ix.segments.len() - 1] {
            let unit = &ix.units[segment.units.end as usize - 1];
            if unit.display_index == ix.units.last().unwrap().display_index {
                continue;
            }
            let end = stream[..unit.offset + unit.len]
                .iter()
                .rposition(|b| *b != 0);
            // Headers in front of the next picture may belong to this unit.
            let slices = (unit.offset..end.unwrap()).filter(|&at| {
                let of = |code: u8| match codec {
                    VideoCodec::Mpeg2 => (1..=0xAF).contains(&code),
                    _ => matches!(code & 31, 1 | 5),
                };
                stream[at..].starts_with(&[0, 0, 1]) && of(stream[at + 3])
            });
            let last = slices.max().unwrap();
            let next = (last + 4..stream.len()).find(|&at| stream[at..].starts_with(&[0, 0, 1]));
            let end = stream[..next.unwrap()]
                .iter()
                .rposition(|b| *b != 0)
                .unwrap()
                + 1;
            let middle = insert(&stream, end, &[0x47, 0x80, 0xFF]);
            let found = damaged(&name, &middle, codec);
            assert!(found[unit.display_index as usize], "{name}: {found:?}");
        }
    }
}

/// Streams that are damaged all over: slices and pieces gone, bits changed, bytes left over, the
/// start missing. Whatever becomes of a frame, it becomes of it in the cut as well.
#[test]
fn damage_is_the_same_in_a_cut() {
    const SEED: u64 = 0x6375_745F_6461_6D61;
    let (mpeg2, h264) = (VideoCodec::Mpeg2, VideoCodec::H264);
    for (file, codec) in [
        ("mpeg2/ipb_closed.m2v", mpeg2),
        ("mpeg2/ipb_open.m2v", mpeg2),
        ("mpeg2/interlaced_field_modes.m2v", mpeg2),
        ("h264/h264_open_gop.h264", h264),
        ("h264/h264_cabac.h264", h264),
        ("h264/h264_mbaff.h264", h264),
        ("h264/h264_slices.h264", h264),
    ] {
        let data = clip(file).data;
        let plain = elementary_stream(&data, codec).unwrap().stream;
        let (mut marked, mut good, mut later) = (0, 0, 0);
        for number in 0..40 {
            let mut random = Random::new(SEED, number);
            let mut stream = plain.to_vec();
            for _ in 0..1 + random.below(4) {
                let codes =
                    (0..stream.len() - 4).filter(|&at| stream[at..].starts_with(&[0, 0, 1]));
                let codes: Vec<usize> = codes.collect();
                if codes.len() < 2 {
                    break;
                }
                let n = random.below(codes.len() - 1);
                let at = random.below(stream.len() - 8);
                match random.below(6) {
                    0 => drop(stream.drain(codes[n]..codes[n + 1])),
                    1 => {
                        let end = (n + 1 + random.below(20)).min(codes.len() - 1);
                        drop(stream.drain(codes[n]..codes[end]));
                    }
                    2 => stream[at] ^= 1 << random.below(8),
                    // In a header, where it does more.
                    3 => stream[codes[n] + 3 + random.below(5)] ^= 1 << random.below(8),
                    4 => stream = insert(&stream, codes[n + 1], &[0x80, 0x35]),
                    _ => stream.extend([0x55, 0x80, number as u8]),
                }
            }
            if number % 5 == 0 {
                // Parameter sets and the like, and then from anywhere on.
                let from = random.below(stream.len() / 2);
                stream = [&stream[..200], &stream[from..]].concat();
            }
            let Ok(ix) = index(&stream, codec, &Limits::with_max_size(1024, 1024)) else {
                continue;
            };
            let name = format!("{file}, number {number}");
            let (frames, _) = compare_cuts(&name, &stream, &ix);
            let first = ix.segments[0].frames.end as usize;
            marked += frames.iter().filter(|f| is_damaged(f)).count();
            good += frames.iter().filter(|f| !is_damaged(f)).count();
            later += frames[first..].iter().filter(|f| is_damaged(f)).count();
        }
        println!("{file}: {good} good, {marked} damaged, {later} of them behind the first segment");
        assert!(good > 100 && marked > 100, "{file}");
    }
}

/// The middle one of three segments has no picture that the first doesn't have, as only pictures that
/// are shown before its keyframe follow that. Its bytes are there all the same.
#[test]
fn a_segment_within_the_one_before_is_joined() {
    let tiny = tiny();
    let stream = [
        [tiny.nal(), pps(0, 0), idr(0).flat(&tiny, 10)].concat(),
        i(1, 2).flat(&tiny, 20),
        key(2, 8, 30),
        b(3, 6).flat(&tiny, 40),
        key(3, 10, 50),
        Slice {
            active: [3, 1],
            ..p(4, 12)
        }
        .copy(&tiny, 2),
    ]
    .concat();
    let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
    let units: Vec<_> = ix.segments.iter().map(|s| s.units.clone()).collect();
    assert_eq!(units, [0..4, 2..4, 4..6]);
    let (frames, earlier) = compare_cuts("within", &stream, &ix);
    assert_eq!(earlier, 2);
    assert!(!frames.iter().any(is_damaged));
    let shown = |n: usize| common::bytes(&frames[n])[0];
    assert_eq!([4, 5].map(shown), [50, 20]);
}

#[test]
fn only_the_first_of_the_segments_to_join_may_be_joined() {
    let stream = clip("h264/h264_open_gop.h264").data;
    let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
    let cut = |n| ix.cut(&stream, n).unwrap();
    let joined = |a, b| SegmentCut::behind(vec![cut(a), cut(b)]).unwrap();
    assert!(SegmentCut::behind(vec![joined(0, 1), cut(2)]).is_ok());
    let error = SegmentCut::behind(vec![cut(0), joined(0, 1)]).unwrap_err();
    let text = "only the first of the segments to join may be joined itself";
    assert_eq!(error, VideoError::InvalidInput(text.into()));
}

/// An I picture of MPEG-2 is all that a decoder keeps, so no segment ever needs the ones before it.
/// A B picture that is predicted from a picture in front of its keyframe, though it is shown behind
/// that, is damaged in the whole video as in the cut.
#[test]
fn mpeg2_never_needs_an_earlier_segment() {
    let mut stream = clip("mpeg2/ipb_open.m2v").data;
    let pictures = find_codes(&stream, 0);
    let kind = |at: usize| stream[at + 5] >> 3 & 7;
    let key = (1..pictures.len())
        .find(|&n| kind(pictures[n]) == 1 && kind(pictures[n + 1]) == 3)
        .unwrap();
    // The keyframe changes places with the last of the B pictures that are shown before it.
    let order = |at: usize| u16::from_be_bytes([stream[at + 4], stream[at + 5]]) >> 6;
    let count = (key + 1..pictures.len())
        .take_while(|&n| kind(pictures[n]) == 3)
        .count();
    let (first, second) = (pictures[key], pictures[key + count]);
    let orders = [order(second), order(first)];
    for (at, order) in [first, second].into_iter().zip(orders) {
        stream[at + 4] = (order >> 2) as u8;
        stream[at + 5] = stream[at + 5] & 0x3F | (order << 6) as u8;
    }
    let ix = index(&stream, VideoCodec::Mpeg2, &Limits::default()).unwrap();
    assert!((0..ix.segments.len()).all(|n| ix.stands_alone(n)));
    let (frames, _) = compare_cuts("behind its keyframe", &stream, &ix);
    // The keyframe, and then the B picture that should have been shown before it.
    let start = ix.segments[1].frames.start as usize;
    assert!(!is_damaged(&frames[start]) && is_damaged(&frames[start + 1]));
    let cuts = [0, 1].map(|n| ix.cut(&stream, n).unwrap());
    assert!(SegmentCut::behind(cuts.to_vec()).is_err());
}

/// A huge parameter set that many pictures and segments use must be read once, not for each.
#[test]
fn huge_parameter_sets_cost_their_size_once() {
    let tiny = tiny();
    let filled = [tiny.nal(), vec![0x55; 1 << 20]].concat();
    let mut stream = [filled, pps(0, 0), pps(1, 0)].concat();
    for n in 0..40_000u32 {
        let slice = match n % 4 {
            0 => idr(n / 4 % 2),
            _ => p(n % 4, 2 * (n % 4) as i32),
        };
        // Nothing but the header, as of a picture that is damaged.
        stream.extend(
            Slice {
                pps: n % 2,
                ..slice
            }
            .nal(&tiny),
        );
    }
    let start = Instant::now();
    let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
    assert_eq!(ix.segments.len(), 10_000);
    for n in 0..ix.segments.len() {
        let cut = ix.cut(&stream, n).unwrap();
        let taken: usize = cut.parts.iter().map(|p| p.len()).sum();
        assert!(n == 0 || taken < 20_000, "{taken} bytes for segment {n}");
    }
    let (cut, bytes) = sent(&stream, &ix, 9_999);
    assert_eq!(
        cut.frames(&bytes, cut.range()).unwrap().flatten().count(),
        4
    );
    let mut count = 0;
    decode_frames(&stream, &ix, 0..ix.frame_count(), &mut |_, _| {
        count += 1;
        Ok(())
    })
    .unwrap();
    assert_eq!(count, 40_000);
    // It takes well under a second, and took half a minute.
    assert!(start.elapsed() < Duration::from_secs(10));
}

/// Bytes of another stream, whose pictures are cropped to the same size, but a million macroblocks
/// wide.
#[test]
fn the_coded_size_is_checked_before_anything_is_allocated() {
    let tiny = tiny();
    let huge = Sps {
        size: (1 << 20, 1),
        crop: 8 * ((1 << 20) - 1),
        ..tiny.clone()
    };
    let [small, huge] = [&tiny, &huge].map(|sps| {
        let mut sets = sps.nal();
        sets.resize(40, 0x55);
        [sets, pps(0, 0), idr(0).flat(&tiny, 10)].concat()
    });
    let ix = index(&small, VideoCodec::H264, &Limits::default()).unwrap();
    let (cut, bytes) = sent(&small, &ix, 0);
    assert!(cut.frames(&bytes, 0..1).unwrap().all(|f| f.is_ok()));
    assert!(cut.frames(&huge, 0..1).unwrap().all(|f| f.is_err()));
    assert!(decode_segment(&huge, &ix, 0, 0..1).is_err());
}

// ---- Cuts from anywhere ------------------------------------------------------------------------

/// Calls `change` with each number in `value`, one after another, and then puts it back.
fn each_number(
    root: &mut serde_json::Value,
    path: &mut Vec<String>,
    change: &mut dyn FnMut(&mut serde_json::Value, &str),
) {
    let pointer = path.concat();
    let keys: Vec<String> = match root.pointer(&pointer).unwrap() {
        serde_json::Value::Object(map) => map.keys().cloned().collect(),
        serde_json::Value::Array(list) => (0..list.len()).map(|n| n.to_string()).collect(),
        serde_json::Value::Number(_) | serde_json::Value::Null => {
            let before = root.pointer(&pointer).unwrap().clone();
            change(root, &pointer);
            *root.pointer_mut(&pointer).unwrap() = before;
            return;
        }
        _ => return,
    };
    for key in keys {
        path.push(format!("/{key}"));
        each_number(root, path, change);
        path.pop();
    }
}

/// Whatever the text of a cut says, it decodes, or it is refused: no panic, and no more memory than
/// the largest frames take.
#[test]
fn a_changed_cut_is_refused_or_decoded() {
    let tiny = tiny();
    let long = Slice {
        marking: &[4, 1, 6, 0],
        ..p(1, 2)
    };
    let h264 = [
        [tiny.nal(), pps(0, 0), idr(0).flat(&tiny, 10)].concat(),
        long.flat(&tiny, 20),
        key(2, 8, 30),
        b(3, 6).copy(&tiny, 0),
        p(3, 10).copy(&tiny, 0),
        p(4, 12).unreadable(&tiny),
    ]
    .concat();
    let open = clip("mpeg2/ipb_open.m2v").data;
    let mut runs = 0;
    for (stream, codec) in [(h264, VideoCodec::H264), (open, VideoCodec::Mpeg2)] {
        let ix = index(&stream, codec, &Limits::default()).unwrap();
        let (cut, bytes) = sent(&stream, &ix, 1);
        let (first, of_first) = sent(&stream, &ix, 0);
        let both = [of_first, bytes.clone()].concat();
        let mut value = serde_json::to_value(&cut).unwrap();
        let run = |value: &serde_json::Value| {
            // A number that its field can't hold is refused here.
            let Ok(cut) = serde_json::from_value::<SegmentCut>(value.clone()) else {
                return;
            };
            if let Ok(frames) = cut.frames(&bytes, cut.range()) {
                frames.take(20).for_each(drop);
            }
            if let Ok(joined) = SegmentCut::behind(vec![first.clone(), cut]) {
                if let Ok(frames) = joined.frames(&both, joined.range()) {
                    frames.take(20).for_each(drop);
                }
            }
        };
        each_number(&mut value, &mut Vec::new(), &mut |value, at| {
            let numbers = [0, 1, 7, 255, 8192, 65_536, u32::MAX.into(), u64::MAX];
            let numbers = numbers.map(serde_json::Value::from);
            for number in numbers
                .into_iter()
                .chain([i32::MIN.into(), i32::MAX.into()])
            {
                *value.pointer_mut(at).unwrap() = number;
                run(value);
                runs += 1;
            }
        });
        // Both sizes 0, as in the headers of a stream that says so as well.
        for (width, height) in [(0, 0), (8192, 8192)] {
            value["index"]["width"] = width.into();
            value["index"]["height"] = height.into();
            run(&value);
        }
    }
    assert!(runs > 1000, "{runs}");
}

/// No stream holds more references than 16 frames, and each takes memory for a whole picture.
#[test]
fn a_cut_with_very_many_references_is_refused() {
    let stream = clip("h264/h264_open_gop.h264").data;
    let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
    let (cut, bytes) = sent(&stream, &ix, 1);
    let mut value = serde_json::to_value(&cut).unwrap();
    let held = value
        .pointer_mut("/index/headers/H264/starts/0/1/references")
        .unwrap();
    let held = held.as_array_mut().unwrap();
    let one = held[0].clone();
    held.resize(1000, one);
    let cut: SegmentCut = serde_json::from_value(value).unwrap();
    let frames = cut.frames(&bytes, cut.range());
    assert!(frames.is_err() || frames.unwrap().all(|f| f.is_err()));
}

/// Commands that make the current picture the long-term reference with each index there is.
const LONG_TERM: [[u32; 2]; 32] = {
    let mut commands = [[6, 0]; 32];
    let mut n = 0;
    while n < 32 {
        commands[n][1] = n as u32;
        n += 1;
    }
    commands
};

/// The standard allows 16 frames, but nothing in a stream that marks more can't be read. Whatever the
/// index writes down, the decoder takes.
#[test]
fn as_many_long_term_references_as_can_be_marked_fit_in_a_cut() {
    for interlaced in [false, true] {
        let sps = Sps {
            size: (1, 1),
            interlaced,
            ..SPS
        };
        let coded = |slice: Slice, value| match interlaced {
            false => slice.flat(&sps, value),
            true => [false, true]
                .map(|bottom| {
                    let field = Slice {
                        field: Some(bottom),
                        poc: slice.poc + i32::from(bottom),
                        ..slice
                    };
                    // Only the first field of an IDR picture is one itself.
                    match (slice.nal_type, bottom) {
                        (5, true) => Slice {
                            nal_type: 1,
                            ..field
                        },
                        _ => field,
                    }
                    .flat(&sps, value)
                })
                .concat(),
        };
        let mut stream = [sps.nal(), pps(0, 0), coded(idr(0), 10)].concat();
        for (n, marking) in (1..).zip(&LONG_TERM) {
            let slice = Slice {
                marking,
                ..i(n % 16, (2 * n % 64) as i32)
            };
            stream.extend(coded(slice, 20 + n as u8));
        }
        stream.extend(recovery(0, true, false));
        stream.extend(coded(i(33 % 16, 66 % 64), 70));
        stream.extend(coded(p(34 % 16, 68 % 64), 80));
        let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
        assert_eq!(ix.segments.len(), 2);
        let value = serde_json::to_value(ix.cut(&stream, 1).unwrap()).unwrap();
        let held = value.pointer("/index/headers/H264/starts/0/1/references");
        let count = held.unwrap().as_array().unwrap().len();
        assert_eq!(count, if interlaced { 64 } else { 32 });
        compare_cuts("long-term references", &stream, &ix);
    }
}

// ---- Random streams ----------------------------------------------------------------------------

/// A stream of pictures of one macroblock, with about everything that the order of pictures and the
/// references depend on, mostly in the way an encoder would write it, and now and then not.
fn random_stream(random: &mut Random) -> Vec<u8> {
    let fields = random.below(2) == 0;
    let sps = Sps {
        size: (1, 1),
        interlaced: fields,
        refs: match random.below(8) {
            0 => 16,
            _ => 1 + random.below(4) as u32,
        },
        gaps_allowed: random.below(4) == 0,
        reorder: [None, Some(2)][random.below(2)],
        ..SPS
    };
    let mut stream = [sps.nal(), pps(0, 0), pps(1, 0)].concat();
    let (mut frame_num, mut order) = (0u32, 0i32);
    // A few are long, and make more long-term references than the standard allows.
    let many = random.below(24) == 0;
    let count = if many { 40 } else { 6 } + random.below(14);
    for n in 0..count {
        let mut slice = Slice {
            pps: u32::from(random.below(8) == 0),
            ..p(frame_num % 16, order)
        };
        let mut head = Vec::new();
        match random.below(12) {
            0 if !many || n == 0 => {
                (frame_num, order) = (0, 0);
                slice = idr(n as u32 % 2);
            }
            _ if n == 0 && random.below(4) > 0 => slice = idr(0),
            // Room for pictures that are shown before it.
            1..=3 => {
                order += 2 * random.below(4) as i32;
                head = recovery(0, true, random.below(8) == 0);
                (slice.kind, slice.poc) = (I, order);
            }
            4..=6 => {
                (slice.kind, slice.ref_idc) = (B, 0);
                slice.poc -= 2 * random.below(5) as i32;
            }
            7 => slice.ref_idc = 0,
            8 => slice.kind = I,
            _ => {}
        }
        if slice.kind != I {
            slice.active = [(); 2].map(|_| 1 + random.below(3) as u32);
        }
        if slice.ref_idc > 0 && slice.nal_type == 1 && (many || random.below(4) == 0) {
            const MARKING: [&[u32]; 9] = [
                &[1, 0],
                &[1, 1],
                &[2, 0],
                &[3, 0, 0],
                &[3, 1, 1],
                &[4, 1, 6, 0],
                &[4, 0],
                &[6, 0],
                &[6, 1],
            ];
            slice.marking = match random.below(if many { 8 } else { 4 }) {
                0 | 4.. => &LONG_TERM[random.below(32)],
                _ => MARKING[random.below(MARKING.len())],
            };
            slice.mmco5 = !many && random.below(12) == 0;
        }
        // The other modulus is that of the order counts in the header.
        slice.poc = slice.poc.rem_euclid(64);

        let bottom_first = random.below(8) == 0;
        let halves = match fields && random.below(10) > 0 {
            true => vec![Some(bottom_first), Some(!bottom_first)],
            false => vec![None],
        };
        let mut unit = head;
        for (second, field) in halves.into_iter().enumerate() {
            let mut half = Slice { field, ..slice };
            if second == 1 {
                half.poc = (half.poc + 1) % 64;
                if half.nal_type == 5 {
                    (half.nal_type, half.kind) = (1, [I, P][random.below(2)]);
                }
                half.marking = &[];
            }
            let value = random.below(200) as u8 + 16;
            let half = match random.below(40) {
                0..=2 => half.unreadable(&sps),
                // Lost.
                3 => Vec::new(),
                4..=20 if half.kind != I => {
                    let active = half.active[usize::from(half.kind == B)];
                    half.copy(&sps, random.below(active as usize) as u32)
                }
                _ => half.flat(&sps, value),
            };
            unit.extend(half);
        }
        if random.below(30) > 0 {
            stream.extend(&unit);
        }
        if random.below(40) == 0 {
            stream.extend(&unit);
        }
        if slice.mmco5 {
            (frame_num, order) = (0, 0);
        }
        if slice.ref_idc > 0 {
            frame_num += 1;
        }
        if random.below(25) == 0 {
            frame_num += 1 + random.below(3) as u32;
        }
        order += 2;
    }
    stream
}

/// The clips are what encoders make. Here the pictures depend on each other in ways that none of
/// those has, and still each frame must come out of a cut as it does of the whole stream.
#[test]
fn random_streams_decode_the_same_from_every_cut() {
    const SEED: u64 = 0x7261_6E64_6F6D;
    let (mut good, mut marked, mut joined) = (0, 0, 0);
    for number in 0..RANDOM_STREAMS {
        let stream = random_stream(&mut Random::new(SEED, number));
        let Ok(ix) = index(&stream, VideoCodec::H264, &Limits::default()) else {
            continue;
        };
        let (frames, earlier) = compare_cuts(&format!("stream {number}"), &stream, &ix);
        joined += u32::from(earlier > 0);
        // The decoder holds what the index says in front of each picture, not only where a cut starts.
        let all = index_with_all_states(&stream, &Limits::default()).unwrap();
        decode_frames(&stream, &all, 0..all.frame_count(), &mut |_, _| Ok(()))
            .unwrap_or_else(|e| panic!("stream {number}: {e}"));
        marked += frames.iter().filter(|f| is_damaged(f)).count();
        good += frames.iter().filter(|f| !is_damaged(f)).count();
    }
    println!("{good} good, {marked} damaged, {joined} with a cut that needed earlier ones");
    assert!(good > 1000 && marked > 1000 && joined > 20);
}

const RANDOM_STREAMS: u32 = 4000;
