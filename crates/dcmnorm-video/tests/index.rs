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
    "mpeg2/interlaced_field.m2v",
    "mpeg2/interlaced_field_modes.m2v",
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
    "mpeg2/interlaced_field.m2v",
    "mpeg2/interlaced_field_modes.m2v",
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
    // Every unit of a segment shows one of its frames, or is a leading B picture of its own
    // keyframe (shown earlier, skipped here), or is the next keyframe (the reference of that
    // next GOP's leading pictures, which are this segment's frames).
    for s in &ix.segments {
        for u in s.units.clone() {
            let unit = &ix.units[u as usize];
            assert!(
                s.frames.contains(&unit.display_index)
                    || (!unit.reference && unit.display_index < s.frames.start)
                    || (unit.keyframe && unit.display_index == s.frames.end),
                "unit {u} shows frame {} outside {:?}",
                unit.display_index,
                s.frames
            );
        }
    }
}

/// Every frame of a segment has its units, and the references they predict from (the last
/// reference before a P, the last two before a B), inside the segment's `units`.
fn assert_references_inside(ix: &VideoIndex) {
    for seg in &ix.segments {
        for u in seg.units.clone() {
            let unit = &ix.units[u as usize];
            if !seg.frames.contains(&unit.display_index) {
                continue;
            }
            let refs: Vec<usize> = (0..u as usize)
                .rev()
                .filter(|&i| ix.units[i].reference)
                .collect();
            let need = if unit.reference { 1 } else { 2 };
            if unit.keyframe {
                continue;
            }
            for &r in refs.iter().take(need) {
                assert!(
                    r as u32 >= seg.units.start,
                    "unit {u} needs reference {r} before its segment {:?}",
                    seg.units
                );
            }
        }
    }
}

#[test]
fn segments_hold_the_references_their_frames_need() {
    for name in [
        "mpeg2/ipb_open.m2v",
        "mpeg2/ipb_closed.m2v",
        "mpeg2/one_keyframe.m2v",
    ] {
        let (ix, _) = index_clip(name);
        assert_references_inside(&ix);
    }
    // Consecutive open GOPs: K B B P-less, each GOP only a keyframe and two leading Bs.
    let s = build(&[
        header(),
        gop(0),
        pic(2, 1, 3),
        pic(0, 3, 3),
        pic(1, 3, 3),
        gop(0),
        pic(5, 1, 3),
        pic(3, 3, 3),
        pic(4, 3, 3),
        gop(0),
        pic(8, 1, 3),
        pic(6, 3, 3),
        pic(7, 3, 3),
    ]);
    let ix = idx(&s).unwrap();
    assert_eq!(ix.segments.len(), 3);
    assert_frames_cover(&ix);
    assert_references_inside(&ix);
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
    seq_rate(w, h, 3)
}

fn seq_rate(w: u64, h: u64, rate_code: u64) -> Vec<u8> {
    code(
        0xB3,
        &pack(&[
            (w, 12),
            (h, 12),
            (1, 4),
            (rate_code, 4),
            (0x3FFFF, 18),
            (1, 1),
            (112, 10),
            (0, 1),
            (0, 2),
        ]),
    )
}

fn seq_ext(chroma: u64, progressive: u64) -> Vec<u8> {
    seq_ext_full(chroma, progressive, (0, 0), (0, 0))
}

/// `size_ext` is the (horizontal, vertical) size extension, `rate_ext` the (n, d) multiplier.
fn seq_ext_full(
    chroma: u64,
    progressive: u64,
    size_ext: (u64, u64),
    rate_ext: (u64, u64),
) -> Vec<u8> {
    code(
        0xB5,
        &pack(&[
            (1, 4),
            (0x48, 8),
            (progressive, 1),
            (chroma, 2),
            (size_ext.0, 2),
            (size_ext.1, 2),
            (0, 12),
            (1, 1),
            (0, 8),
            (0, 1),
            (rate_ext.0, 2),
            (rate_ext.1, 5),
        ]),
    )
}

/// A sequence display extension naming `matrix` (colour description present).
fn display_ext(matrix: u64) -> Vec<u8> {
    code(
        0xB5,
        &pack(&[
            (2, 4),
            (5, 3),
            (1, 1),
            (1, 8),
            (1, 8),
            (matrix, 8),
            (64, 14),
            (1, 1),
            (48, 14),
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

/// Asserts the units' (offset, len) are those of `groups[i]` consecutive `parts` each; the
/// last unit runs to the end of the stream.
fn assert_units(ix: &VideoIndex, parts: &[Vec<u8>], groups: &[usize]) {
    let mut at = 0;
    let mut expected = Vec::new();
    let mut part = 0;
    for &g in groups {
        let len: usize = parts[part..part + g].iter().map(Vec::len).sum();
        expected.push((at, len));
        at += len;
        part += g;
    }
    assert_eq!(part, parts.len(), "groups must use every part");
    let got: Vec<_> = ix.units.iter().map(|u| (u.offset, u.len)).collect();
    assert_eq!(got, expected);
}

#[test]
fn a_field_without_its_partner_is_a_unit_by_itself() {
    // top, top, bottom: the first top has no bottom; the next two pair.
    let parts = [header(), pic(0, 1, 1), pic(1, 2, 1), pic(1, 2, 2)];
    let ix = idx(&build(&parts)).unwrap();
    assert_units(&ix, &parts, &[2, 2]);
    // bottom (frame 0), then the top and bottom of frame 1: bottom | top+bottom.
    let parts = [header(), pic(0, 1, 2), pic(1, 2, 1), pic(1, 2, 2)];
    let ix = idx(&build(&parts)).unwrap();
    assert_units(&ix, &parts, &[2, 2]);
    // Opposite parity but types that cannot be two fields of one frame.
    let parts = [header(), pic(0, 2, 1), pic(0, 3, 2)];
    let ix = idx(&build(&parts)).unwrap();
    assert_units(&ix, &parts, &[2, 1]);
    // Opposite parity, adjacent, types fit, but they belong to different frames.
    let parts = [header(), pic(0, 2, 1), pic(1, 2, 2)];
    let ix = idx(&build(&parts)).unwrap();
    assert_units(&ix, &parts, &[2, 1]);
}

#[test]
fn one_lost_field_does_not_shift_every_later_pair() {
    // 8 frames of I/P fields; the top field of frame 2 is lost.
    let mut parts = vec![header(), pic(0, 1, 1), pic(0, 2, 2)];
    for n in 1..8 {
        if n != 2 {
            parts.push(pic(n, 2, 1));
        }
        parts.push(pic(n, 2, 2));
    }
    let ix = idx(&build(&parts)).unwrap();
    assert_eq!(ix.frame_count(), 8);
    // header+f0 (3 parts), f1 (2), f2 bottom alone (1), then five whole frames.
    assert_units(&ix, &parts, &[3, 2, 1, 2, 2, 2, 2, 2]);
}

#[test]
fn fields_do_not_pair_across_a_gop_or_sequence_header() {
    let parts = [header(), pic(0, 1, 1), gop(1), pic(0, 1, 2)];
    let ix = idx(&build(&parts)).unwrap();
    assert_units(&ix, &parts, &[2, 2]);
    let parts = [header(), pic(0, 1, 1), header(), pic(0, 1, 2)];
    let ix = idx(&build(&parts)).unwrap();
    assert_units(&ix, &parts, &[2, 2]);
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
    // Decode I P B B P with temporal references that say nothing useful.
    let s = build(&[
        header(),
        pic(1023, 1, 3),
        pic(7, 2, 3),
        pic(1023, 3, 3),
        pic(0, 3, 3),
        pic(7, 2, 3),
    ]);
    let ix = idx(&s).unwrap();
    let d: Vec<u32> = ix.units.iter().map(|u| u.display_index).collect();
    assert_eq!(d, vec![0, 3, 1, 2, 4]);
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

#[test]
fn extension_values_are_applied() {
    // 30000/1001 times (1+1)/(4+1) = 12000/1001; 704x480 with both size extensions 1.
    let s = build(&[
        seq_rate(704, 480, 4),
        seq_ext_full(1, 1, (1, 1), (1, 4)),
        pic(0, 1, 3),
    ]);
    let ix = idx(&s).unwrap();
    assert_eq!((ix.width, ix.height), (4800, 4576));
    assert_eq!(
        ix.frame_rate,
        Some(Rational {
            num: 12000,
            den: 1001
        })
    );
}

#[test]
fn the_display_extension_sets_the_matrix() {
    use dcmnorm_video::Matrix;
    for (code, matrix) in [
        (1, Matrix::Bt709),
        (9, Matrix::Bt2020),
        (5, Matrix::Bt601),
        (2, Matrix::Bt601),
    ] {
        let s = build(&[seq(64, 48), seq_ext(1, 1), display_ext(code), pic(0, 1, 3)]);
        let ix = idx(&s).unwrap();
        assert_eq!(ix.color.matrix, matrix, "matrix_coefficients {code}");
        assert!(!ix.color.full_range);
    }
    assert_eq!(
        idx(&build(&[header(), pic(0, 1, 3)])).unwrap().color.matrix,
        Matrix::Bt601
    );
}

#[test]
fn picture_level_scalability_is_refused_by_name() {
    for (id, word) in [(9u64, "spatial"), (10, "temporal")] {
        let ext = code(0xB5, &pack(&[(id, 4), (0, 28)]));
        // The extension sits among those after the picture header, ahead of the slice.
        let mut p = pic(0, 1, 3);
        let slice = p.split_off(p.len() - 6);
        let s = build(&[header(), p, ext, slice, pic(1, 2, 3)]);
        match idx(&s).unwrap_err() {
            VideoError::Unsupported(m) => assert!(m.contains(word), "{m}"),
            e => panic!("{e}"),
        }
    }
}

#[test]
fn scalable_ids_inside_slice_data_are_not_extensions() {
    // The bytes 00 00 01 B5 5x / 9x / Ax after a slice are corruption, not a header.
    let ext5 = code(0xB5, &pack(&[(5, 4), (0, 28)]));
    let ext9 = code(0xB5, &pack(&[(9, 4), (0, 28)]));
    // pic() ends with a slice, so these extensions follow slice data.
    let s = build(&[header(), pic(0, 1, 3), ext5, pic(1, 2, 3)]);
    assert_eq!(idx(&s).unwrap().frame_count(), 2);
    let s = build(&[header(), pic(0, 1, 3), ext9, pic(1, 2, 3)]);
    assert_eq!(idx(&s).unwrap().frame_count(), 2);
}

#[test]
fn a_stale_sequence_end_does_not_empty_the_last_unit() {
    // picture, sequence end, then a new sequence whose picture header is cut at the end.
    let parts = [
        header(),
        pic(0, 1, 3),
        code(0xB7, &[]),
        header(),
        code(0, &pack(&[(0, 10), (1, 3), (0xFFFF, 16)])),
    ];
    let ix = idx(&build(&parts)).unwrap();
    assert_eq!(ix.frame_count(), 2);
    let last = ix.units.last().unwrap();
    assert!(last.len > 0);
    assert_eq!(last.offset + last.len, build(&parts).len());
}

#[test]
fn an_unreadable_first_extension_is_not_mpeg1() {
    // chroma_format 0 is forbidden: the extension is there but unreadable.
    let bad = seq_ext(0, 1);
    let s = build(&[seq(64, 48), bad.clone(), pic(0, 1, 3)]);
    assert!(!matches!(idx(&s), Err(VideoError::Unsupported(m)) if m.contains("MPEG-1")),);
    // A later good header makes the stream indexable.
    let s = build(&[seq(64, 48), bad, header(), pic(0, 1, 3)]);
    let ix = idx(&s).unwrap();
    assert_eq!((ix.width, ix.height), (64, 48));
    assert_eq!(ix.frame_count(), 1);
}

#[test]
fn a_change_of_progressive_sequence_is_refused() {
    let s = build(&[
        header(),
        pic(0, 1, 3),
        seq(64, 48),
        seq_ext(1, 0),
        pic(0, 1, 3),
    ]);
    match idx(&s).unwrap_err() {
        VideoError::Unsupported(m) => assert!(m.contains("progressive"), "{m}"),
        e => panic!("{e}"),
    }
}

// ---- pictures without a readable header ---------------------------------------------------

/// `picture` without its picture header: the coding extension and the slice are left.
fn headless(picture: &[u8]) -> Vec<u8> {
    picture[8..].to_vec()
}

/// A picture of a forbidden type, which makes its header unreadable.
fn unreadable(tr: u64, structure: u64) -> Vec<u8> {
    pic(tr, 0, structure)
}

fn display(ix: &VideoIndex) -> Vec<u32> {
    let mut sorted: Vec<u32> = ix.units.iter().map(|u| u.display_index).collect();
    let order = sorted.clone();
    sorted.sort_unstable();
    assert!(sorted.into_iter().eq(0..ix.frame_count()));
    order
}

#[test]
fn a_picture_with_an_unreadable_header_keeps_its_unit_and_its_place() {
    // Decode I0 P3 B1 B2 | I2 B0 B1 P5 B3 B4, each picture lost in turn.
    let kinds = [
        (0, 1),
        (3, 2),
        (1, 3),
        (2, 3),
        (2, 1),
        (0, 3),
        (1, 3),
        (5, 2),
        (3, 3),
        (4, 3),
    ];
    let order = [0, 3, 1, 2, 6, 4, 5, 9, 7, 8];
    for lost in 0..kinds.len() {
        let mut parts = vec![header(), gop(1)];
        for (n, &(tr, ty)) in kinds.iter().enumerate() {
            if n == 4 {
                parts.push(gop(0));
            }
            parts.push(if n == lost {
                unreadable(tr, 3)
            } else {
                pic(tr, ty, 3)
            });
        }
        let ix = idx(&build(&parts)).unwrap();
        assert_units(&ix, &parts, &[3, 1, 1, 1, 2, 1, 1, 1, 1, 1]);
        assert_eq!(display(&ix), order, "picture {lost} lost");
        assert!(!ix.units[lost].keyframe);
        assert!(ix.units[lost].reference);
        assert_frames_cover(&ix);
    }
}

#[test]
fn place_of_an_unreadable_picture_when_temporal_references_wrap() {
    // One long GOP: the B pictures before P0 (that is 1024) have 1022 and 1023.
    let parts = [
        header(),
        gop(1),
        pic(1021, 1, 3),
        pic(0, 2, 3),
        unreadable(1022, 3),
        pic(1023, 3, 3),
        unreadable(3, 3),
        pic(1, 3, 3),
    ];
    let ix = idx(&build(&parts)).unwrap();
    assert_eq!(display(&ix), [0, 3, 1, 2, 5, 4]);
}

#[test]
fn slices_behind_a_gop_or_sequence_header_are_a_picture() {
    for lead in [gop(1), header()] {
        let parts = [
            header(),
            pic(0, 1, 3),
            lead,
            headless(&pic(0, 1, 3)),
            pic(1, 2, 3),
        ];
        let ix = idx(&build(&parts)).unwrap();
        assert_units(&ix, &parts, &[2, 2, 1]);
        assert_eq!(display(&ix), [0, 1, 2]);
        assert!(!ix.units[1].keyframe && ix.units[1].reference);
    }
}

#[test]
fn headers_without_slices_are_not_a_picture() {
    let cut = code(0, &[0]);
    let no_type = code(0, &pack(&[(1, 10), (0, 3), (0xFFFF, 16)]));
    for tail in [cut, no_type, gop(1), [header(), gop(1)].concat()] {
        // At the end of a cut file, and in front of a whole picture.
        let parts = [header(), pic(0, 1, 3), tail.clone()];
        let ix = idx(&build(&parts)).unwrap();
        assert_units(&ix, &parts, &[3]);
        let parts = [header(), pic(0, 1, 3), gop(1), tail, pic(0, 1, 3)];
        let ix = idx(&build(&parts)).unwrap();
        assert_units(&ix, &parts, &[2, 3]);
    }
    // A readable picture header counts by itself.
    let readable = code(0, &pack(&[(1, 10), (1, 3), (0xFFFF, 16)]));
    let parts = [header(), pic(0, 1, 3), readable];
    assert_units(&idx(&build(&parts)).unwrap(), &parts, &[2, 1]);
}

#[test]
fn a_field_without_a_readable_header_still_pairs() {
    let (top, bottom) = (pic(1, 1, 1), pic(1, 2, 2));
    // Its start code taken for a slice's: the extension comes after that slice.
    let mut as_slice = top.clone();
    as_slice[3] = 0x20;
    for (first, second) in [
        (unreadable(1, 1), bottom.clone()),
        (headless(&top), bottom.clone()),
        (as_slice, bottom),
        (top, unreadable(1, 2)),
    ] {
        let parts = [
            header(),
            pic(0, 1, 1),
            pic(0, 2, 2),
            gop(1),
            first,
            second,
            pic(2, 2, 1),
            pic(2, 2, 2),
        ];
        let ix = idx(&build(&parts)).unwrap();
        assert_units(&ix, &parts, &[3, 3, 2]);
    }
}

#[test]
fn one_stray_slice_in_front_of_a_picture_is_not_a_picture() {
    // A damaged start code of a GOP header or an extension can read as a slice's.
    let stray = code(0x35, &[0x14, 0x8A, 0, 1]);
    let parts = [header(), pic(0, 1, 3), gop(1), stray.clone(), pic(0, 1, 3)];
    let ix = idx(&build(&parts)).unwrap();
    assert_units(&ix, &parts, &[2, 3]);
    // Two are a picture, even if its coding extension is lost with its header.
    let parts = [
        header(),
        pic(0, 1, 3),
        gop(1),
        stray.clone(),
        stray,
        pic(1, 2, 3),
    ];
    let ix = idx(&build(&parts)).unwrap();
    assert_units(&ix, &parts, &[2, 3, 1]);
}
