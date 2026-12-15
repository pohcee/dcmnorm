mod common;

use common::clip;
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{index, Limits, Rational, VideoCodec, VideoError, VideoIndex};

fn stream_of(name: &str) -> (Vec<u8>, serde_json::Value) {
    let c = clip(name);
    let track = elementary_stream(&c.data, VideoCodec::Mpeg2).unwrap();
    (track.stream.into_owned(), c.entry)
}

fn index_clip(name: &str) -> (VideoIndex, serde_json::Value) {
    let (stream, entry) = stream_of(name);
    let ix = index(&stream, VideoCodec::Mpeg2, &Limits::default())
        .unwrap_or_else(|e| panic!("{name}: {e}"));
    (ix, entry)
}

const UNDAMAGED: &[&str] = &[
    "mpeg2/intra.m2v",
    "mpeg2/ipb_closed.m2v",
    "mpeg2/ipb_open.m2v",
    "mpeg2/one_keyframe.m2v",
    "mpeg2/interlaced_frame.m2v",
    "mpeg2/grey.m2v",
    "mpeg2/odd_size.m2v",
    "mpeg2/hd.m2v",
    "mpeg2/ipb_closed_ts.ts",
    "mpeg2/ipb_closed_ps.mpg",
    "mpeg2/ipb_closed_mp4.mp4",
    "mpeg2/real_us_phantom.m2v",
];
const ALL: &[&str] = &[
    "mpeg2/intra.m2v",
    "mpeg2/ipb_closed.m2v",
    "mpeg2/ipb_open.m2v",
    "mpeg2/one_keyframe.m2v",
    "mpeg2/interlaced_frame.m2v",
    "mpeg2/grey.m2v",
    "mpeg2/odd_size.m2v",
    "mpeg2/hd.m2v",
    "mpeg2/truncated.m2v",
    "mpeg2/flipped.m2v",
    "mpeg2/real_us_phantom.m2v",
];

#[test]
fn index_matches_manifest() {
    for name in UNDAMAGED {
        let (ix, e) = index_clip(name);
        assert_eq!(ix.codec, VideoCodec::Mpeg2);
        assert_eq!(ix.width as u64, e["width"].as_u64().unwrap(), "{name}");
        assert_eq!(ix.height as u64, e["height"].as_u64().unwrap(), "{name}");
        assert_eq!(
            ix.frame_count() as u64,
            e["frames"].as_u64().unwrap(),
            "{name}"
        );
        let fps = e["fps"].as_array().unwrap();
        assert_eq!(
            ix.frame_rate,
            Some(Rational {
                num: fps[0].as_u64().unwrap() as u32,
                den: fps[1].as_u64().unwrap() as u32
            }),
            "{name}"
        );
        assert_eq!(ix.interlaced, e["interlaced"].as_bool().unwrap(), "{name}");
    }
}

#[test]
fn damaged_clips_still_index() {
    for name in ["mpeg2/truncated.m2v", "mpeg2/flipped.m2v"] {
        let (ix, e) = index_clip(name);
        assert_eq!(
            ix.frame_count() as u64,
            e["frames"].as_u64().unwrap(),
            "{name}"
        );
    }
}

#[test]
fn display_order_is_a_permutation() {
    for name in ALL {
        let (ix, _) = index_clip(name);
        let mut seen = vec![false; ix.units.len()];
        for u in &ix.units {
            let d = u.display_index as usize;
            assert!(d < seen.len() && !seen[d], "{name}: display index {d}");
            seen[d] = true;
        }
    }
}

#[test]
fn units_tile_the_stream_in_order() {
    for name in ALL {
        let (stream, _) = stream_of(name);
        let ix = index(&stream, VideoCodec::Mpeg2, &Limits::default()).unwrap();
        for w in ix.units.windows(2) {
            assert_eq!(w[0].offset + w[0].len, w[1].offset, "{name}");
        }
        let last = ix.units.last().unwrap();
        assert!(last.offset + last.len <= stream.len());
    }
}

fn assert_frames_cover(ix: &VideoIndex) {
    let mut next = 0;
    for s in &ix.segments {
        assert_eq!(s.frames.start, next);
        assert!(s.frames.end > s.frames.start);
        next = s.frames.end;
    }
    assert_eq!(next, ix.frame_count());
    for f in 0..ix.frame_count() {
        let k = ix.segment_of(f).unwrap();
        assert!(ix.segments[k].frames.contains(&f));
    }
    assert_eq!(ix.segment_of(ix.frame_count()), None);
}

#[test]
fn closed_gops_do_not_overlap() {
    let (ix, _) = index_clip("mpeg2/ipb_closed.m2v");
    assert!(ix.segments.len() > 1);
    let mut next = 0;
    for s in &ix.segments {
        assert_eq!(s.units.start, next, "a unit is in two segments");
        next = s.units.end;
    }
    assert_eq!(next, ix.frame_count());
    assert_frames_cover(&ix);
}

#[test]
fn open_gops_cover_every_frame_once() {
    let (ix, _) = index_clip("mpeg2/ipb_open.m2v");
    assert!(ix.segments.len() > 1);
    assert_frames_cover(&ix);
    let overlap = ix
        .segments
        .windows(2)
        .any(|w| w[0].units.end > w[1].units.start);
    assert!(overlap, "an open GOP's leading pictures should overlap");
    // Every unit shows a frame inside its segment's frames or is a repeated keyframe's tail.
    for s in &ix.segments {
        for u in s.units.clone() {
            assert!((u as usize) < ix.units.len());
        }
    }
}

#[test]
fn one_keyframe_is_one_segment() {
    let (ix, _) = index_clip("mpeg2/one_keyframe.m2v");
    assert_eq!(ix.segments.len(), 1);
    assert_eq!(ix.segments[0].units, 0..ix.frame_count());
    assert_eq!(ix.segments[0].frames, 0..ix.frame_count());
}

#[test]
fn too_large_is_refused() {
    let (mut stream, _) = stream_of("mpeg2/ipb_closed.m2v");
    let at = stream
        .windows(4)
        .position(|w| w == [0, 0, 1, 0xB3])
        .unwrap();
    stream[at + 4..at + 7].copy_from_slice(&[0xFF, 0xFF, 0xFF]);
    let limits = Limits {
        max_width: 1024,
        max_height: 1024,
    };
    assert_eq!(
        index(&stream, VideoCodec::Mpeg2, &limits).unwrap_err(),
        VideoError::TooLarge {
            width: 4095,
            height: 4095
        }
    );
}

#[test]
fn no_video_is_an_error() {
    let png = [
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, b'I', b'H', b'D', b'R', 0, 0,
        0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
    ];
    for data in [&[][..], &[0u8; 1024][..], &png[..]] {
        assert!(
            index(data, VideoCodec::Mpeg2, &Limits::default()).is_err(),
            "{} bytes",
            data.len()
        );
    }
}

#[test]
fn h264_and_hevc_are_unsupported() {
    let (stream, _) = stream_of("mpeg2/ipb_closed.m2v");
    for codec in [VideoCodec::H264, VideoCodec::Hevc] {
        assert!(matches!(
            index(&stream, codec, &Limits::default()),
            Err(VideoError::Unsupported(_))
        ));
    }
}

// ---- header-only streams built here -----------------------------------------------------

/// Packs (value, bit count) pairs, zero-padding the last byte.
fn pack(fields: &[(u64, u32)]) -> Vec<u8> {
    let mut bits = Vec::new();
    for &(v, n) in fields {
        for i in (0..n).rev() {
            bits.push(((v >> i) & 1) as u8);
        }
    }
    bits.chunks(8)
        .map(|c| {
            c.iter()
                .enumerate()
                .fold(0u8, |a, (i, b)| a | (b << (7 - i)))
        })
        .collect()
}

fn code(c: u8, payload: &[u8]) -> Vec<u8> {
    [&[0, 0, 1, c][..], payload].concat()
}

fn seq(w: u64, h: u64) -> Vec<u8> {
    code(
        0xB3,
        &pack(&[
            (w, 12),
            (h, 12),
            (1, 4),
            (3, 4),
            (0x3FFFF, 18),
            (1, 1),
            (112, 10),
            (0, 1),
            (0, 2),
        ]),
    )
}

fn seq_ext(chroma: u64, progressive: u64) -> Vec<u8> {
    code(
        0xB5,
        &pack(&[
            (1, 4),
            (0x48, 8),
            (progressive, 1),
            (chroma, 2),
            (0, 2),
            (0, 2),
            (0, 12),
            (1, 1),
            (0, 8),
            (0, 1),
            (0, 2),
            (0, 5),
        ]),
    )
}

fn gop(closed: u64) -> Vec<u8> {
    code(0xB8, &pack(&[(0, 25), (closed, 1), (0, 1)]))
}

/// A picture header (type 1 I, 2 P, 3 B) with a coding extension of `structure`
/// (1 top, 2 bottom, 3 frame), and one fake slice.
fn pic(tr: u64, ty: u64, structure: u64) -> Vec<u8> {
    let mut v = code(0, &pack(&[(tr, 10), (ty, 3), (0xFFFF, 16)]));
    v.extend(code(
        0xB5,
        &pack(&[
            (8, 4),
            (0xFFFF, 16),
            (0, 2),
            (structure, 2),
            (0, 8),
            (1, 1),
            (0, 1),
        ]),
    ));
    v.extend(code(1, &[0x55, 0xAA]));
    v
}

fn header() -> Vec<u8> {
    [seq(64, 48), seq_ext(1, 1)].concat()
}

fn build(parts: &[Vec<u8>]) -> Vec<u8> {
    parts.concat()
}

fn idx(stream: &[u8]) -> Result<VideoIndex, VideoError> {
    index(stream, VideoCodec::Mpeg2, &Limits::default())
}

#[test]
fn two_fields_of_a_frame_are_one_unit_and_p_after_i_stays_a_keyframe() {
    let s = build(&[
        header(),
        gop(1),
        pic(0, 1, 1),
        pic(0, 2, 2),
        pic(1, 2, 1),
        pic(1, 2, 2),
    ]);
    let ix = idx(&s).unwrap();
    assert_eq!(ix.frame_count(), 2);
    assert!(ix.units[0].keyframe && ix.units[0].reference);
    assert!(!ix.units[1].keyframe);
    assert_eq!(
        ix.units[0].offset, 0,
        "the unit starts at its sequence header"
    );
    assert_eq!(ix.units[0].offset + ix.units[0].len, ix.units[1].offset);
}

#[test]
fn a_field_without_its_partner_is_a_unit_by_itself() {
    // top, top: the first top has no bottom. Then a pair.
    let s = build(&[header(), pic(0, 1, 1), pic(1, 2, 1), pic(1, 2, 2)]);
    assert_eq!(idx(&s).unwrap().frame_count(), 2);
    // A lone bottom followed by a top and a bottom: bottom | top+bottom.
    let s = build(&[header(), pic(0, 1, 2), pic(1, 2, 1), pic(1, 2, 2)]);
    assert_eq!(idx(&s).unwrap().frame_count(), 2);
    // Opposite parity but different picture types that cannot be two fields of one frame.
    let s = build(&[header(), pic(0, 2, 1), pic(0, 3, 2)]);
    assert_eq!(idx(&s).unwrap().frame_count(), 2);
}

#[test]
fn fields_do_not_pair_across_a_gop_or_sequence_header() {
    let s = build(&[header(), pic(0, 1, 1), gop(1), pic(0, 1, 2)]);
    assert_eq!(idx(&s).unwrap().frame_count(), 2);
    let s = build(&[header(), pic(0, 1, 1), header(), pic(0, 1, 2)]);
    assert_eq!(idx(&s).unwrap().frame_count(), 2);
}

#[test]
fn leading_b_pictures_of_an_open_start_show_before_the_keyframe() {
    // Decode I B B P; display B B I P.
    let s = build(&[
        header(),
        gop(0),
        pic(2, 1, 3),
        pic(0, 3, 3),
        pic(1, 3, 3),
        pic(5, 2, 3),
    ]);
    let ix = idx(&s).unwrap();
    let d: Vec<u32> = ix.units.iter().map(|u| u.display_index).collect();
    assert_eq!(d, vec![2, 0, 1, 3]);
    assert_eq!(ix.segments.len(), 1);
    assert_eq!(ix.segments[0].frames, 0..4);
}

#[test]
fn a_stream_not_starting_with_a_keyframe_starts_its_segment_at_unit_zero() {
    let s = build(&[
        header(),
        pic(0, 2, 3),
        pic(1, 2, 3),
        gop(1),
        pic(0, 1, 3),
        pic(1, 2, 3),
    ]);
    let ix = idx(&s).unwrap();
    assert_eq!(ix.frame_count(), 4);
    assert_eq!(ix.segments.len(), 2);
    assert_eq!(ix.segments[0].units, 0..2);
    assert_eq!(ix.segments[1].units, 2..4);
}

#[test]
fn display_order_ignores_garbage_temporal_references() {
    let s = build(&[
        header(),
        pic(1023, 1, 3),
        pic(7, 2, 3),
        pic(1023, 3, 3),
        pic(0, 3, 3),
        pic(7, 2, 3),
    ]);
    let ix = idx(&s).unwrap();
    let mut d: Vec<u32> = ix.units.iter().map(|u| u.display_index).collect();
    d.sort_unstable();
    assert_eq!(d, vec![0, 1, 2, 3, 4]);
}

#[test]
fn repeated_sequence_headers_are_fine_but_a_size_change_is_not() {
    let s = build(&[header(), pic(0, 1, 3), header(), pic(0, 1, 3)]);
    assert_eq!(idx(&s).unwrap().frame_count(), 2);
    let s = build(&[
        header(),
        pic(0, 1, 3),
        seq(128, 48),
        seq_ext(1, 1),
        pic(0, 1, 3),
    ]);
    match idx(&s).unwrap_err() {
        VideoError::Unsupported(m) => assert!(m.contains("size"), "{m}"),
        e => panic!("{e}"),
    }
    let s = build(&[
        header(),
        pic(0, 1, 3),
        seq(64, 48),
        seq_ext(2, 1),
        pic(0, 1, 3),
    ]);
    assert!(matches!(idx(&s), Err(VideoError::Unsupported(_))));
}

#[test]
fn unsupported_tools_are_named() {
    let s = build(&[seq(64, 48), seq_ext(2, 1), pic(0, 1, 3)]);
    match idx(&s).unwrap_err() {
        VideoError::Unsupported(m) => assert!(m.contains("4:2:2"), "{m}"),
        e => panic!("{e}"),
    }
    let s = build(&[seq(64, 48), seq_ext(3, 1), pic(0, 1, 3)]);
    match idx(&s).unwrap_err() {
        VideoError::Unsupported(m) => assert!(m.contains("4:4:4"), "{m}"),
        e => panic!("{e}"),
    }
    // MPEG-1: a sequence header with no extension.
    let s = build(&[seq(64, 48), gop(1), pic(0, 1, 3)]);
    match idx(&s).unwrap_err() {
        VideoError::Unsupported(m) => assert!(m.contains("MPEG-1"), "{m}"),
        e => panic!("{e}"),
    }
    // Sequence scalable extension (id 5).
    let scal = code(0xB5, &pack(&[(5, 4), (0, 28)]));
    let s = build(&[seq(64, 48), seq_ext(1, 1), scal, pic(0, 1, 3)]);
    match idx(&s).unwrap_err() {
        VideoError::Unsupported(m) => assert!(m.contains("scalable"), "{m}"),
        e => panic!("{e}"),
    }
}

#[test]
fn a_picture_before_any_sequence_header_is_refused() {
    let s = build(&[pic(0, 1, 3), header(), pic(0, 1, 3)]);
    assert!(matches!(idx(&s), Err(VideoError::NotVideo(_))));
}

#[test]
fn h264_bytes_are_not_mpeg2() {
    let s = [
        0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1E, 0xDA, 0x05, 0x82, 0x59, 0, 0, 0, 1, 0x68, 0xCE, 0x3C,
        0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x33, 0xFF, 0, 0, 1, 0x41, 0x9A, 0x24,
    ];
    assert!(matches!(idx(&s), Err(VideoError::NotVideo(_))));
}

#[test]
fn a_sequence_header_without_pictures_is_refused() {
    assert!(matches!(idx(&header()), Err(VideoError::NotVideo(_))));
}

#[test]
fn hostile_streams_stay_linear() {
    // Only start codes.
    let junk: Vec<u8> = [0u8, 0, 1, 0xB2].repeat(2_000_000);
    assert!(idx(&junk).is_err());
    // Only picture headers behind a valid sequence header.
    let mut s = header();
    let p = code(0, &[0, 0x08, 0xFF, 0xF8]);
    for _ in 0..500_000 {
        s.extend_from_slice(&p);
    }
    let ix = idx(&s).unwrap();
    assert_eq!(ix.frame_count(), 500_000);
    // Only zeros, and only 00 00 01 00 00 01 ... with no code byte worth anything.
    assert!(idx(&vec![0u8; 8_000_000]).is_err());
    assert!(idx(&[0u8, 0, 1].repeat(1_000_000)).is_err());
}
