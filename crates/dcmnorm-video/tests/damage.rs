//! What damaged and incomplete files decode to. tests/mpeg2_decode.rs has the single kinds of
//! damage; here are the damaged clips, whole files with their containers, and random damage.

mod common;

use std::io::Write;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use common::{
    all_frames, assert_damaged, assert_good_means_good, assert_index_holds, clip, code, cut,
    find_codes, first_slice, index_of, insert, intra_matrix_ext, is_damaged, manifest, one,
    one_sequence_header, pack, run, unit_bytes, with_sequence_matrix,
    without_repeated_sequence_headers,
};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{index, Frame, FrameStatus, Limits, VideoCodec};

const TS: &str = "mpeg2/ipb_closed_ts.ts";

/// The frames of the clip that the damaged ones were made from.
fn closed() -> Vec<Frame> {
    all_frames(&clip("mpeg2/ipb_closed.m2v").data)
}

/// The manifest's `damaged_frames` of a clip.
fn listed_as_damaged(entry: &serde_json::Value) -> Vec<usize> {
    let listed = entry["damaged_frames"].as_array().unwrap().iter();
    listed.map(|n| n.as_u64().unwrap() as usize).collect()
}

#[test]
fn damage_stays_where_it_is() {
    let flipped = clip("mpeg2/flipped.m2v");
    let damaged = listed_as_damaged(&flipped.entry);
    assert_eq!(damaged.len(), 1);
    assert_damaged("flipped", &flipped.data, &closed(), |n| {
        damaged.contains(&n)
    });
}

#[test]
fn truncation_marks_the_cut_frame() {
    let truncated = clip("mpeg2/truncated.m2v");
    let count = truncated.entry["frames"].as_u64().unwrap() as usize;
    assert_eq!(listed_as_damaged(&truncated.entry), [count - 1]);
    let plain = &closed()[..count];
    assert_damaged("truncated", &truncated.data, plain, |n| n == count - 1);
}

#[test]
fn trailing_padding_is_not_damage() {
    let bare = clip("mpeg2/ipb_closed.m2v").data;
    let plain = closed();
    for zeros in [1, 4096] {
        let padded = [&bare[..], &vec![0; zeros]].concat();
        assert_damaged(&format!("{zeros} zeros"), &padded, &plain, |_| false);
        // In front of a sequence end code, and behind it.
        let ended = [&padded[..], &[0, 0, 1, 0xB7], &vec![0; zeros]].concat();
        assert_damaged(&format!("{zeros} zeros, end"), &ended, &plain, |_| false);
    }

    let mut null = [0xFF; 188];
    null[..4].copy_from_slice(&[0x47, 0x1F, 0xFF, 0x10]);
    let mut ts = clip(TS).data;
    ts.extend_from_slice(&null.repeat(10));
    let track = elementary_stream(&ts, VideoCodec::Mpeg2).unwrap();
    assert_eq!(track.incomplete, None);
    assert_damaged("null packets", &track.stream, &plain, |_| false);
}

#[test]
fn a_cut_transport_stream_marks_its_last_picture() {
    let ts = clip(TS).data;
    let bare = clip("mpeg2/ipb_closed.m2v").data;
    let plain = all_frames(&bare);
    let whole = index_of(&bare);
    let mut whole_at_the_end = 0;
    // From the first GOP's last pictures on. (Cut right behind I0 P3, nothing tells whether the
    // gap between those two is where B pictures were cut off.)
    for (n, packet) in (100..ts.len() / 188).step_by(7).enumerate() {
        // Between packets, or in the middle of one.
        let end = packet * 188 + [0, 1, 100, 187][n % 4];
        let track = elementary_stream(&ts[..end], VideoCodec::Mpeg2).unwrap();
        assert_eq!(track.incomplete, None, "the container cannot tell");
        let units = index_of(&track.stream).units;
        let last = whole.units[units.len() - 1];
        let cut = track.stream.len() < last.offset + last.len;
        let what = format!("cut at {end}");
        let damaged = assert_good_means_good(&what, &track.stream, &plain);
        let shown = units[units.len() - 1].display_index as usize;
        for (n, damaged) in damaged.into_iter().enumerate() {
            assert_eq!(damaged, cut && n == shown, "{what}: frame {n}");
        }
        whole_at_the_end += u32::from(!cut);
    }
    assert!((1..20).contains(&whole_at_the_end), "{whole_at_the_end}");
}

#[test]
fn a_burst_that_the_packet_counter_misses_shows_in_the_frames() {
    // The counter has 4 bits, so it goes on as before when a multiple of 16 video packets is lost.
    let ts = clip(TS).data;
    let plain = all_frames(&clip("mpeg2/ipb_closed.m2v").data);
    let packets = ts.len() / 188;
    let mut missed = 0;
    for lost in [16, 32, 48, 64] {
        // Behind the first packets, which have the tables and the first sequence header.
        for at in (8..packets - lost).step_by(9) {
            let stream = [&ts[..at * 188], &ts[(at + lost) * 188..]].concat();
            let track = elementary_stream(&stream, VideoCodec::Mpeg2).unwrap();
            if track.incomplete.is_none() {
                let what = format!("{lost} packets lost at {at}");
                assert_good_means_good(&what, &track.stream, &plain);
                missed += 1;
            }
        }
    }
    assert!(missed > 60, "{missed}");
}

// ---- lost quantiser matrices ------------------------------------------------------------------

/// A quant matrix extension that loads both matrices: 8 and `intra`, and `other` throughout.
fn both_matrices_ext(intra: u64, other: u64) -> Vec<u8> {
    let mut fields = vec![(3, 4), (1, 1), (8, 8)];
    fields.extend([(intra, 8); 63]);
    fields.push((1, 1));
    fields.extend([(other, 8); 64]);
    // No matrices for chroma.
    fields.push((0, 2));
    code(0xB5, &pack(&fields))
}

/// A picture display extension with `offsets` frame centre offsets.
fn picture_display_ext(offsets: usize) -> Vec<u8> {
    let offset = [(0xFFFF, 16), (1, 1), (0x7FFF, 16), (1, 1)];
    code(
        0xB5,
        &pack(&[&[(7, 4)], &offset.repeat(offsets)[..]].concat()),
    )
}

fn flip_bit(data: &[u8], bit: usize) -> Vec<u8> {
    let mut data = data.to_vec();
    data[bit / 8] ^= 0x80 >> (bit % 8);
    data
}

#[test]
fn a_damaged_matrix_extension_is_never_ignored() {
    // Picture 4 loads a matrix for all later ones; or the first P picture, up to the next GOP's
    // sequence header.
    let intra = one_sequence_header();
    let closed = clip("mpeg2/ipb_closed.m2v").data;
    let p3 = unit_bytes(&index_of(&closed), 1);
    let p3 = p3.start + find_codes(&closed[p3], 1)[0];
    for (what, data, at, ext, affected) in [
        (
            "one",
            &intra,
            first_slice(&intra, 4),
            intra_matrix_ext(60),
            4..24,
        ),
        ("both", &closed, p3, both_matrices_ext(40, 30), 1..10),
    ] {
        for before in [vec![], picture_display_ext(1)] {
            let whole = insert(data, at, &[&before[..], &ext].concat());
            let expected = all_frames(&whole);
            assert!(!expected.iter().any(is_damaged));
            // Its start code, its id and the flags that say which matrices follow.
            let first = (at + before.len()) * 8;
            for bit in (0..37).chain([37 + 512]) {
                let what = format!("{what}, {} bytes before, bit {bit}", before.len());
                let stream = flip_bit(&whole, first + bit);
                assert_damaged(&what, &stream, &expected, |n| affected.contains(&n));
            }
        }
    }
}

#[test]
fn a_damaged_code_of_a_coding_extension_costs_only_its_frame() {
    let data = one_sequence_header();
    let plain = all_frames(&data);
    let ext = find_codes(&data, 0)[4] + 8;
    assert_eq!(data[ext..ext + 4], [0, 0, 1, 0xB5]);
    // Its start code and its id, which can turn into that of a scalable stream.
    for bit in 0..36 {
        let stream = flip_bit(&data, ext * 8 + bit);
        assert_damaged(&format!("bit {bit}"), &stream, &plain, |n| n == 4);
    }
}

#[test]
fn a_damaged_flag_of_a_sequence_header_does_not_hide_its_matrix() {
    let data = with_sequence_matrix(&one_sequence_header(), 0, 60);
    let plain = all_frames(&data);
    assert!(!plain.iter().any(is_damaged));
    let mut stream = data.clone();
    stream[11] &= !2;
    assert_damaged("flag lost", &stream, &plain, |_| true);
}

/// `plain` without frame `lost`.
fn without(plain: &[Frame], lost: usize) -> Vec<Frame> {
    let mut frames = plain.to_vec();
    frames.remove(lost);
    frames
}

#[test]
fn a_gap_makes_the_matrices_of_a_stream_that_changes_them_unknown() {
    // Pictures 1, 4 and 12 load a matrix each, for all pictures up to the next of them.
    let mut whole = one_sequence_header();
    for (n, value) in [(12, 50), (4, 60), (1, 40)] {
        whole = insert(&whole, first_slice(&whole, n), &intra_matrix_ext(value));
    }
    let plain = all_frames(&whole);
    assert!(!plain.iter().any(is_damaged));
    let picture = |n: usize| find_codes(&whole, 0)[n];
    let slices = first_slice(&whole, 4);

    // From inside picture 3 to inside the slices of picture 4, so that the two are one.
    let stream = cut(&whole, picture(3) + 300..slices + 200);
    assert_damaged("joined", &stream, &without(&plain, 4), |n| {
        (3..11).contains(&n)
    });
    // Picture 4 keeps its headers, but not its matrix and its first slices.
    let stream = cut(&whole, slices - 69..slices + 200);
    assert_damaged("cut", &stream, &plain, |n| (4..12).contains(&n));
    // It keeps its slices alone.
    let stream = cut(&whole, picture(4)..slices);
    assert_damaged("headless", &stream, &plain, |n| (4..12).contains(&n));
    // A gap elsewhere may have held a matrix too.
    let sixth = picture(6) + find_codes(&whole[picture(6)..], 6)[0];
    let stream = cut(&whole, sixth..sixth + 200);
    assert_damaged("another", &stream, &plain, |n| (6..12).contains(&n));
}

#[test]
fn a_missing_picture_may_take_a_matrix_with_it() {
    // Closed GOPs of 10 frames: I0 P3 B1 B2 P6 B4 B5 P9 B7 B8, under one sequence header.
    let data = without_repeated_sequence_headers(&clip("mpeg2/ipb_closed.m2v").data);
    let slices = |data: &[u8], unit: usize| {
        let at = unit_bytes(&index_of(data), unit);
        at.start + find_codes(&data[at], 1)[0]
    };
    // P3 and P6 load matrices, and so does the third GOP's I picture.
    let mut whole = data.clone();
    for (unit, value) in [(20, 30), (4, 50), (1, 40)] {
        let at = slices(&whole, unit);
        whole = insert(&whole, at, &both_matrices_ext(value, value));
    }
    assert!(!all_frames(&whole).iter().any(is_damaged));
    // Without P6, B4 and B5, the reference of P9 is the wrong one, and that shows. The next GOP has
    // the right one, but maybe the wrong matrix.
    let lost = |data: &[u8]| {
        let ix = index_of(data);
        cut(data, unit_bytes(&ix, 4).start..unit_bytes(&ix, 7).start)
    };
    for (what, data, damaged) in [("matrices", &whole, 4..17), ("no matrices", &data, 4..7)] {
        let mut plain = all_frames(data);
        plain.drain(4..7);
        assert_damaged(what, &lost(data), &plain, |n| damaged.contains(&n));
    }
}

#[test]
fn a_broken_link_is_no_gap() {
    // An editor says so where it has cut, and what it writes is whole.
    let data = without_repeated_sequence_headers(&clip("mpeg2/ipb_open.m2v").data);
    let mut data = insert(&data, first_slice(&data, 0), &both_matrices_ext(40, 30));
    let plain = all_frames(&data);
    let ix = index_of(&data);
    let shown = ix.units.iter().skip(1).find(|u| u.keyframe).unwrap();
    let shown = shown.display_index as usize;
    let gop = find_codes(&data, 0xB8)[1];
    data[gop + 7] |= 0x20;
    assert_damaged("broken link", &data, &plain, |n| {
        (shown - 2..shown).contains(&n)
    });
}

/// Eight closed GOPs I2 B0 B1 P5 B3 B4 of 64x320 with the given time codes, under one sequence
/// header and one matrix extension. As closed GOPs must, they use no picture of another GOP: all
/// B pictures are predicted from the picture after them, or `leading`, those right behind an
/// I picture, from the one before.
fn closed_gops(time_codes: [u64; 8], leading: &[(u64, u32)]) -> Vec<u8> {
    let start = [(5, 5), (0, 1)];
    let grey = [
        (0b11, 2),
        (0b10010, 5),
        (0b10010, 5),
        (0b10010, 5),
        (0b10010, 5),
        (0b0010, 4),
        (0b0010, 4),
    ];
    let intra = [&start[..], &grey.repeat(4)].concat();
    // Four macroblocks: the first and the last are sent, with a type and a zero vector.
    let moved = |kind: &[(u64, u32)]| {
        [
            &start[..],
            &[(1, 1)],
            kind,
            &[(3, 2), (0b010, 3)],
            kind,
            &[(3, 2)],
        ]
        .concat()
    };
    let forward = moved(&[(0b001, 3)]);
    let backward = moved(&[(0b010, 3)]);
    let leading = moved(leading);
    let mut stream = sequence(64, 320);
    for (n, time) in time_codes.into_iter().enumerate() {
        let time = [(0, 1 + 5 + 6), (1, 1), (time / 25, 6), (time % 25, 6)];
        stream.extend(code(0xB8, &pack(&[&time[..], &[(1, 1), (0, 6)]].concat())));
        for (number, kind, row) in [
            (2, 1, &intra),
            (0, 3, &leading),
            (1, 3, &leading),
            (5, 2, &forward),
            (3, 3, &backward),
            (4, 3, &backward),
        ] {
            stream.extend(picture(number, kind));
            if n == 0 && kind == 1 {
                stream.extend(intra_matrix_ext(40));
            }
            for slice in 1..=20 {
                stream.extend(code(slice, &pack(row)));
            }
        }
    }
    stream
}

const ONLY_BACKWARD: [(u64, u32); 1] = [(0b010, 3)];
const ONLY_FORWARD: [(u64, u32); 1] = [(0b0010, 4)];
const STEADY: [u64; 8] = [0, 6, 12, 18, 24, 30, 36, 42];
const PAUSED: [u64; 8] = [0, 6, 12, 18, 1000, 1006, 1012, 1018];

#[test]
fn a_pause_before_a_closed_gop_is_no_gap() {
    let plain = all_frames(&closed_gops(STEADY, &ONLY_BACKWARD));
    assert_eq!(plain.len(), 48);
    assert!(!plain.iter().any(is_damaged));
    let paused = closed_gops(PAUSED, &ONLY_BACKWARD);
    assert_damaged("paused", &paused, &plain, |_| false);

    // The flag for a closed GOP, behind the 25 bits of the time code. Without it the B pictures
    // may miss something, so the matrix may be lost.
    let gop = find_codes(&paused, 0xB8)[4];
    let opened = flip_bit(&paused, (gop + 4) * 8 + 25);
    assert_damaged("flag lost", &opened, &plain, |n| n >= 24);
}

#[test]
fn a_closed_gop_that_needs_the_one_before_is_not_believed() {
    // So a damaged flag does not hide a loss in front of an open GOP. The first two frames have
    // nothing before them.
    let plain = all_frames(&closed_gops(STEADY, &ONLY_FORWARD));
    let paused = closed_gops(PAUSED, &ONLY_FORWARD);
    assert_damaged("flag set", &paused, &plain, |n| !(2..24).contains(&n));
}

#[test]
fn a_lost_gop_before_an_open_one_may_take_a_matrix_with_it() {
    let data = clip("mpeg2/ipb_open.m2v").data;
    let once = without_repeated_sequence_headers(&data);
    let with_matrix = insert(&once, first_slice(&once, 0), &both_matrices_ext(40, 30));
    for (what, data, all_behind) in [("no matrix", &once, false), ("matrix", &with_matrix, true)] {
        let mut plain = all_frames(data);
        let starts = find_codes(data, 0xB8);
        let whole = index_of(data).units;
        let keys: Vec<usize> = whole
            .iter()
            .filter(|u| u.keyframe)
            .map(|u| u.display_index as usize)
            .collect();
        // Its leading B pictures too.
        plain.drain(keys[1] - 2..keys[2] - 2);
        let first = keys[1] - 2;
        let stream = cut(data, starts[1]..starts[2]);
        assert_damaged(what, &stream, &plain, |n| {
            n >= first && (all_behind || n < first + 2)
        });
    }
}

#[test]
fn slices_that_read_as_a_matrix_extension_are_slices() {
    // Quantiser code 7 starts with that extension's id and a load flag, and 17 grey macroblocks
    // have its length.
    let grey = [
        (0b11, 2),
        (0b10010, 5),
        (0b10010, 5),
        (0b10010, 5),
        (0b10010, 5),
        (0b0010, 4),
        (0b0010, 4),
    ];
    let slice = pack(&[&[(7, 5), (0, 1)][..], &grey.repeat(17)].concat());
    assert_eq!((slice.len(), slice[0] >> 3), (65, 7));
    let mut stream = sequence(17 * 16, 64 * 16);
    for number in 0..4 {
        stream.extend(picture(number, 1));
        for row in 1..=64 {
            stream.extend(code(row, &slice));
        }
    }
    let plain = all_frames(&stream);
    assert_eq!(plain.len(), 4);
    for frame in &plain {
        assert_eq!(frame.status, FrameStatus::Good);
    }
    // Without its first slices a picture starts with such a one. Code 0x35 is one bit from the
    // extension's.
    for first in [2, 0x35] {
        let rows = find_codes(&stream, 1)[1]..find_codes(&stream, first)[1];
        let what = format!("from slice {first}");
        assert_damaged(&what, &cut(&stream, rows), &plain, |n| n == 1);
    }
}

#[test]
fn legal_headers_and_stuffing_are_not_damage() {
    let data = one_sequence_header();
    let plain = all_frames(&data);
    let at = first_slice(&data, 4);
    let user_data = code(0xB2, &[0x55; 300]);
    let looks_like_a_matrix = code(0xB2, &intra_matrix_ext(60)[4..]);
    let copyright = [
        (4, 4),
        (1, 1),
        (7, 8),
        (1, 1),
        (0, 7),
        (1, 1),
        (0xFFFFF, 20),
        (1, 1),
    ];
    let copyright = [&copyright[..], &[(0x3FFFFF, 22), (1, 1), (0x3FFFFF, 22)]].concat();
    let copyright = code(0xB5, &pack(&copyright));
    // Id 11 and 373 bits; any contents will do.
    let camera = code(0xB5, &[&[0xBF][..], &[0x7F; 47]].concat());
    let itu_t = code(0xB5, &[&[0xCF][..], &[0x7F; 200]].concat());
    let loads_nothing = code(0xB5, &[0x30]);
    for (what, headers) in [
        ("user data", user_data.clone()),
        ("user data with a matrix", looks_like_a_matrix),
        ("display, 1 offset", picture_display_ext(1)),
        ("display, 3 offsets", picture_display_ext(3)),
        ("copyright", copyright.clone()),
        ("camera parameters", camera),
        ("ITU-T", itu_t),
        ("no matrices", loads_nothing),
        (
            "several",
            [picture_display_ext(2), copyright, user_data].concat(),
        ),
    ] {
        for zeros in [0, 1, 5000] {
            let headers = [&vec![0; zeros][..], &headers, &vec![0; zeros]].concat();
            let stream = insert(&data, at, &headers);
            let what = format!("{what}, {zeros} zeros");
            assert_damaged(&what, &stream, &plain, |_| false);
        }
    }

    // Extra information in a picture header: after 29 bits, bytes with a 1 in front of each.
    let picture = find_codes(&data, 0)[4];
    let header = u32::from_be_bytes(data[picture + 4..picture + 8].try_into().unwrap());
    let mut fields = vec![(u64::from(header >> 3), 29)];
    fields.extend([(1, 1), (0x99, 8)].repeat(40));
    fields.push((0, 1));
    let stream = [
        &data[..picture],
        &code(0, &pack(&fields)),
        &data[picture + 8..],
    ]
    .concat();
    assert_damaged("extra information", &stream, &plain, |_| false);

    // Zeros in front of every start code, of a stream with matrices in both places.
    let data = with_sequence_matrix(&data, 0, 40);
    let data = insert(&data, first_slice(&data, 4), &both_matrices_ext(50, 20));
    let mut starts: Vec<usize> = (0..=255).flat_map(|c| find_codes(&data, c)).collect();
    starts.sort_unstable();
    let mut stuffed = Vec::new();
    for (n, pair) in starts.windows(2).enumerate() {
        stuffed.extend(vec![0; n % 40]);
        stuffed.extend_from_slice(&data[pair[0]..pair[1]]);
    }
    stuffed.extend_from_slice(&data[starts[starts.len() - 1]..]);
    assert_damaged("stuffing", &stuffed, &all_frames(&data), |_| false);
}

// ---- huge pictures from little data -----------------------------------------------------------

/// The sequence headers of a progressive stream.
fn sequence(width: u64, height: u64) -> Vec<u8> {
    let header = [(width & 0xFFF, 12), (height & 0xFFF, 12), (1, 4), (3, 4)];
    let rest = [(1, 18), (1, 1), (0, 10), (0, 3)];
    let ext = [(1, 4), (0x44, 8), (1, 1), (1, 2), (width >> 12, 2)];
    let ext_rest = [(height >> 12, 2), (0, 12), (1, 1), (0, 8), (0, 8)];
    let header = code(0xB3, &pack(&[header, rest].concat()));
    [header, code(0xB5, &pack(&[ext, ext_rest].concat()))].concat()
}

/// The headers of an I (1), P (2) or B (3) picture, with frame prediction and f_code 1 throughout.
fn picture(number: u64, kind: u64) -> Vec<u8> {
    let mut header = vec![(number % 1024, 10), (kind, 3), (0xFFFF, 16)];
    // Nothing in front of P and B pictures but the fixed bits of MPEG-1 vectors.
    header.extend([(0b0111, 4)].repeat(kind as usize - 1));
    header.push((0, 1));
    let coding = [
        (8, 4),
        (0x1111, 16),
        (0, 2),
        (3, 2),
        (0b0100_0000, 8),
        (0b110, 3),
    ];
    [code(0, &pack(&header)), code(0xB5, &pack(&coding))].concat()
}

#[test]
fn the_smallest_legal_pictures_are_not_damage() {
    // 35 macroblocks by 20, all grey, then pictures that skip all but the ends of each row.
    let mut stream = sequence(35 * 16, 20 * 16);
    let grey = [
        (0b11, 2),
        (0b10010, 5),
        (0b10010, 5),
        (0b10010, 5),
        (0b10010, 5),
        (0b0010, 4),
        (0b0010, 4),
    ];
    let intra = [&[(1, 5), (0, 1)][..], &grey.repeat(35)].concat();
    // Both have the type "motion, not coded" and a zero vector; an escape is 33 macroblocks.
    let skipped = [
        (1, 5),
        (0, 1),
        (1, 1),
        (0b00111, 5),
        (0b1000, 11),
        (1, 1),
        (0b00111, 5),
    ];
    for (number, kind, row) in [(0, 1, &intra[..]), (1, 2, &skipped), (2, 2, &skipped)] {
        stream.extend(picture(number, kind));
        for n in 1..=20 {
            stream.extend(code(n, &pack(row)));
        }
    }
    let frames = all_frames(&stream);
    assert_eq!(frames.len(), 3);
    for (n, frame) in frames.iter().enumerate() {
        assert_eq!(frame.status, FrameStatus::Good, "frame {n}");
        assert_eq!(frame.planes, frames[0].planes);
    }
}

#[test]
fn a_small_file_of_huge_pictures_does_not_take_minutes() {
    // 8191x8191, 100 MB each, and every one is predicted from the one before.
    let mut stream = sequence(8191, 8191);
    stream.extend(picture(0, 1));
    for number in 1.. {
        if stream.len() > 300_000 {
            break;
        }
        stream.extend(picture(number, 2));
        stream.extend(code(1, &[0x0B, 0xFF]));
    }
    let ix = index_of(&stream);
    assert!(ix.frame_count() > 10_000);
    let start = Instant::now();
    assert!(is_damaged(&one(&stream, &ix, ix.frame_count() - 1)));
    assert!(start.elapsed() < LIMIT, "{:?}", start.elapsed());
}

// ---- random damage ---------------------------------------------------------------------------

const SEED: u64 = 0x6463_6D6E_6F72_6D07;
const MUTATIONS: u32 = 5000;
const LIMIT: Duration = Duration::from_secs(2);
const TOTAL: Duration = Duration::from_secs(60);

/// A small generator whose state depends on the seed and the mutation's number alone, so that one
/// mutation can be repeated without those before it.
struct Random(u64);

impl Random {
    fn new(seed: u64, number: u32) -> Self {
        // Not the constant below, or each mutation would repeat the numbers of the one before.
        Random(seed ^ u64::from(number).wrapping_mul(0xD6E8_FEB8_6659_FD93))
    }

    /// The next number below `limit` (SplitMix64).
    fn below(&mut self, limit: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((z ^ (z >> 31)) % limit as u64) as usize
    }
}

/// One to four changes: up to 8 bytes overwritten, a run removed or a run sent twice.
fn mutate(data: &mut Vec<u8>, random: &mut Random) {
    for _ in 0..1 + random.below(4) {
        let at = random.below(data.len());
        // Runs of all lengths from one byte to 16 KB; short ones are as likely as long ones.
        let longest = 1 << random.below(15);
        let end = (at + 1 + random.below(longest)).min(data.len());
        match random.below(3) {
            0 => {
                for _ in 0..1 + random.below(8) {
                    let at = random.below(data.len());
                    data[at] = random.below(256) as u8;
                }
            }
            1 if end - at < data.len() => drop(data.drain(at..end)),
            _ => {
                let run = data[at..end].to_vec();
                data.splice(end..end, run);
            }
        }
    }
}

/// Decodes mutation `number` and checks what must hold for any input. Returns how many frames came
/// out, and how many of them damaged.
fn try_mutation(clips: &[(VideoCodec, Vec<u8>)], number: u32) -> (u32, u32) {
    let mut random = Random::new(SEED, number);
    let (codec, clean) = &clips[number as usize % clips.len()];
    let mut data = clean.clone();
    mutate(&mut data, &mut random);

    let Ok(track) = elementary_stream(&data, *codec) else {
        return (0, 0);
    };
    let Ok(ix) = index(&track.stream, *codec, &Limits::default()) else {
        return (0, 0);
    };
    assert_index_holds(&ix, track.stream.len());
    let (frames, result) = run(&track.stream, &ix, 0..ix.frame_count());
    result.unwrap();
    assert_eq!(frames.len(), ix.units.len());
    for _ in 0..2 {
        let (n, frame) = &frames[random.below(frames.len())];
        assert!(one(&track.stream, &ix, *n) == *frame, "frame {n} alone");
    }
    let damaged = frames.iter().filter(|(_, f)| is_damaged(f)).count();
    (ix.frame_count(), damaged as u32)
}

/// Set MUTATION to a number from a failure message to run that mutation alone.
#[test]
fn mutations_never_panic_or_hang() {
    let clips: Vec<(VideoCodec, Vec<u8>)> = manifest()
        .iter()
        .map(|entry| {
            let codec = match entry["codec"].as_str().unwrap() {
                "mpeg2" => VideoCodec::Mpeg2,
                "h264" => VideoCodec::H264,
                _ => VideoCodec::Hevc,
            };
            (codec, clip(entry["file"].as_str().unwrap()).data)
        })
        .collect();
    let numbers = match std::env::var("MUTATION") {
        Ok(number) => {
            let number = number.parse().unwrap();
            number..number + 1
        }
        Err(_) => 0..MUTATIONS,
    };

    let start = Instant::now();
    let next = AtomicU32::new(numbers.start);
    let (frames, damaged) = (AtomicU32::new(0), AtomicU32::new(0));
    let slowest = Mutex::new((Duration::ZERO, 0));
    let failed = |number: u32, why: &str| {
        format!("{why}: seed {SEED:#x}, mutation {number}; MUTATION={number} repeats it")
    };
    let workers = std::thread::available_parallelism().map_or(4, |n| n.get());
    // What each worker is busy with, so that a hang can be told from a slow machine.
    let busy: Vec<Mutex<Option<(u32, Instant)>>> = (0..workers).map(|_| Mutex::default()).collect();
    let work = |slot: &Mutex<Option<(u32, Instant)>>| {
        // One thread each, or a mutation would be charged for work it helps others with.
        let pool = rayon::ThreadPoolBuilder::new().num_threads(1).build();
        pool.unwrap().install(|| loop {
            let number = next.fetch_add(1, Ordering::Relaxed);
            if !numbers.contains(&number) {
                return;
            }
            let begun = Instant::now();
            *slot.lock().unwrap() = Some((number, begun));
            let outcome = std::panic::catch_unwind(|| try_mutation(&clips, number));
            *slot.lock().unwrap() = None;
            let Ok((all, bad)) = outcome else {
                panic!(
                    "{}",
                    failed(number, "a check failed or the decoder panicked")
                );
            };
            frames.fetch_add(all, Ordering::Relaxed);
            damaged.fetch_add(bad, Ordering::Relaxed);
            // The watchdog below only sees what is still running when it looks.
            let time = begun.elapsed();
            assert!(
                time <= LIMIT,
                "{}",
                failed(number, "it took longer than 2 seconds")
            );
            let mut slowest = slowest.lock().unwrap();
            *slowest = (*slowest).max((time, number));
        })
    };
    std::thread::scope(|scope| {
        let work = &work;
        let running: Vec<_> = busy.iter().map(|b| scope.spawn(move || work(b))).collect();
        while running.iter().any(|w| !w.is_finished()) {
            std::thread::sleep(Duration::from_millis(20));
            for slot in &busy {
                let Some((number, begun)) = *slot.lock().unwrap() else {
                    continue;
                };
                if begun.elapsed() > LIMIT {
                    // A thread that hangs cannot be stopped, so end the whole run.
                    let why = failed(number, "it takes longer than 2 seconds");
                    let _ = writeln!(std::io::stderr(), "{why}");
                    std::process::exit(101);
                }
            }
        }
    });
    let (time, number) = *slowest.lock().unwrap();
    let (frames, damaged) = (frames.into_inner(), damaged.into_inner());
    println!(
        "{} mutations in {:.1?}, slowest {time:.1?} (mutation {number}), {damaged} of {frames} frames damaged",
        numbers.len(),
        start.elapsed()
    );
    if numbers.len() > 1 {
        let total = start.elapsed();
        assert!(cfg!(debug_assertions) || total < TOTAL, "{total:?}");
        // Otherwise most of them never reached the decoder, or did nothing to it.
        assert!(frames > 20 * MUTATIONS, "{frames}");
        assert!(
            damaged > frames / 20 && damaged < frames,
            "{damaged} of {frames}"
        );
    }
}
