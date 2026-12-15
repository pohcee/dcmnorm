mod common;

use std::ops::Range;

use sha2::{Digest, Sha256};

use common::{clip, manifest, read_marker};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{
    decode_frames, decode_segment, index, AccessUnit, Frame, FrameStatus, Limits, Rational,
    Samples, VideoCodec, VideoError, VideoIndex,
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

/// The bare MPEG-2 stream of every clip that is not damaged, with its manifest entry.
fn good_clips() -> Vec<(serde_json::Value, Vec<u8>)> {
    let all = manifest().into_iter();
    let good =
        all.filter(|e| e["codec"] == "mpeg2" && e["damaged_frames"] == serde_json::json!([]));
    good.map(|entry| {
        let data = clip(entry["file"].as_str().unwrap()).data;
        let track = elementary_stream(&data, VideoCodec::Mpeg2).unwrap();
        (entry, track.stream.into_owned())
    })
    .collect()
}

#[test]
fn every_frame_once_in_order() {
    let mut marked = 0;
    for (entry, stream) in good_clips() {
        let frames = all_frames(&stream);
        let name = &entry["file"];
        assert_eq!(frames.len() as u64, entry["frames"].as_u64().unwrap());
        for (n, f) in frames.iter().enumerate() {
            assert_eq!(f.status, FrameStatus::Good, "{name} frame {n}");
            if entry["markers"] == true {
                assert_eq!(usize::from(read_marker(f)), n, "{name}");
                marked += 1;
            }
        }
    }
    assert!(marked > 300, "{marked}");
}

#[test]
fn single_frames_match_full_decode() {
    for (entry, stream) in good_clips() {
        let ix = index_of(&stream);
        for (n, f) in all_frames(&stream).iter().enumerate() {
            let alone = one(&stream, &ix, n as u32);
            assert!(alone == *f, "{} frame {n}", entry["file"]);
        }
    }
}

#[test]
fn thread_count_does_not_change_output() {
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

/// SHA-256 over a frame's planes, one after another, as scripts/video-reference.py takes it.
fn hash(frame: &Frame) -> String {
    let mut sha = Sha256::new();
    for plane in 0..frame.planes.len() {
        sha.update(bytes(frame, plane));
    }
    let digest = sha.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn frames_match_golden_hashes() {
    // scripts/video-reference.py writes the hashes once a clip agrees with FFmpeg's output.
    for (entry, stream) in good_clips() {
        let name = &entry["file"];
        let Some(expected) = entry["decoded_sha256"].as_array() else {
            panic!("{name} has no hashes: run scripts/video-reference.py --update");
        };
        let frames = all_frames(&stream);
        assert_eq!(frames.len(), expected.len(), "{name}");
        for (n, (frame, expected)) in frames.iter().zip(expected).enumerate() {
            assert!(hash(frame) == *expected, "{name} frame {n}");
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
    let frames = all_frames(&c.data);
    assert_eq!(frames.len(), 36);
    for f in &frames {
        assert!(bytes(f, 1).iter().chain(bytes(f, 2)).all(|&v| v == 128));
        assert!(bytes(f, 0).iter().any(|&v| v != bytes(f, 0)[0]));
    }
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
fn a_field_picture_in_a_progressive_sequence_is_damage() {
    let mut data = clip("mpeg2/intra.m2v").data;
    let plain = all_frames(&data);
    // Make picture 3 a top field: the low two bits of the extension's third byte.
    let ext = find_codes(&data, 0)[3] + 8;
    assert_eq!(data[ext..ext + 4], [0, 0, 1, 0xB5]);
    data[ext + 6] = data[ext + 6] & !3 | 1;
    assert_damaged("top field", &data, &plain, |n| n == 3);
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

/// Gives sequence header `n` an intra matrix: 8, then `value` everywhere else.
fn with_sequence_matrix(data: &[u8], n: usize, value: u8) -> Vec<u8> {
    // The flag is the second lowest bit of byte 11. The matrix starts with that byte's last bit.
    let at = find_codes(data, 0xB3)[n];
    let matrix: Vec<u8> = [8].into_iter().chain([value; 63]).collect();
    let mut header = data[at..at + 12].to_vec();
    assert_eq!(header[11] & 3, 0);
    header[11] |= 2 | matrix[0] >> 7;
    for i in 0..64 {
        let next = matrix.get(i + 1).map_or(0, |m| m >> 7);
        header.push(matrix[i] << 1 | next);
    }
    [&data[..at], &header, &data[at + 12..]].concat()
}

#[test]
fn the_latest_sequence_header_is_in_force() {
    let data = clip("mpeg2/intra.m2v").data;
    let plain = all_frames(&data);
    let changed = with_sequence_matrix(&data, 3, 60);
    let ix = index_of(&changed);
    for n in 0..24 {
        let frame = one(&changed, &ix, n);
        assert_eq!(frame.status, FrameStatus::Good);
        assert_eq!(frame == plain[n as usize], n != 3, "frame {n}");
    }
}

fn is_damaged(frame: &Frame) -> bool {
    matches!(frame.status, FrameStatus::Damaged(_))
}

/// Checks that the frames for which `damaged` holds say so, and that all others are right.
fn assert_damaged(what: &str, stream: &[u8], plain: &[Frame], damaged: impl Fn(usize) -> bool) {
    let ix = index_of(stream);
    let frames = all_frames(stream);
    assert_eq!(frames.len(), plain.len(), "{what}");
    for (n, frame) in frames.iter().enumerate() {
        assert_eq!(is_damaged(frame), damaged(n), "{what}: {n}");
        assert!(damaged(n) || *frame == plain[n], "{what}: frame {n}");
        assert!(one(stream, &ix, n as u32) == *frame, "{what}: {n} alone");
    }
}

#[test]
fn an_unreadable_sequence_header_leaves_the_matrix_unknown() {
    let data = clip("mpeg2/intra.m2v").data;
    let plain = all_frames(&data);
    let good = with_sequence_matrix(&data, 3, 60);
    let at = find_codes(&good, 0xB3)[3];
    let ext = at + 12 + 64;
    assert_eq!(good[ext..ext + 4], [0, 0, 1, 0xB5]);

    let mut marker_lost = good.clone();
    marker_lost[at + 10] &= !0x20;
    let mut extension_unreadable = good.clone();
    extension_unreadable[ext + 5] &= !0x06;
    let mut start_code_lost = good.clone();
    start_code_lost[at + 2] = 0x41;
    let zero_entry = with_sequence_matrix(&data, 3, 0);
    for (what, stream) in [
        ("marker bit lost", marker_lost),
        ("extension unreadable", extension_unreadable),
        ("zero entry", zero_entry),
    ] {
        // The next picture has a readable sequence header again.
        assert_damaged(what, &stream, &plain, |n| n == 3);
    }
    // Without its start code the header is also junk at the end of the slice before it.
    assert_damaged("start code lost", &start_code_lost, &plain, |n| {
        n == 2 || n == 3
    });
}

#[test]
fn an_unreadable_matrix_extension_leaves_the_matrix_unknown() {
    let original = clip("mpeg2/intra.m2v").data;
    let once = one_sequence_header();
    let plain = all_frames(&original);
    let whole = intra_matrix_ext(60);
    for (what, ext) in [
        ("cut short", &whole[..50]),
        ("zero entry", &intra_matrix_ext(0)[..]),
    ] {
        let stream = insert(&original, first_slice(&original, 4), ext);
        assert_damaged(what, &stream, &plain, |n| n == 4);
        // No later sequence header: the matrix stays unknown to the end,
        let stream = insert(&once, first_slice(&once, 4), ext);
        assert_damaged(what, &stream, &plain, |n| n >= 4);
        // or until another extension loads one.
        let again = insert(&stream, first_slice(&stream, 9), &whole);
        for (n, frame) in all_frames(&again).iter().enumerate() {
            assert_eq!(is_damaged(frame), (4..9).contains(&n), "{what}: {n}");
        }
    }
}

#[test]
fn the_decoder_does_not_search_for_the_end_of_a_sequence_header() {
    // A search for every matrix extension would be quadratic with much padding after the header.
    let once = one_sequence_header();
    let ext = find_codes(&once, 0xB5)[0];
    let mut stream = insert(&once, ext, &[0; 100]);
    let ix = index_of(&stream);
    // Only a search would run into this extension, which changes the chroma format.
    let mut other = once[ext..ext + 10].to_vec();
    other[5] ^= 0x06;
    stream[ext + 20..ext + 30].copy_from_slice(&other);
    let (frames, result) = run(&stream, &ix, 0..24);
    result.unwrap();
    assert!(frames.into_iter().map(|(_, f)| f).eq(all_frames(&once)));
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
fn a_lost_picture_header_costs_only_its_frame() {
    let data = clip("mpeg2/intra.m2v").data;
    let plain = all_frames(&data);
    let picture = find_codes(&data, 0)[5];
    let mut start_code_lost = data.clone();
    start_code_lost[picture + 2] = 0x41;
    let mut taken_for_a_slice = data.clone();
    taken_for_a_slice[picture + 3] = 0x20;
    let mut type_unreadable = data.clone();
    type_unreadable[picture + 5] &= !0x38;
    for (what, stream) in [
        ("start code lost", start_code_lost),
        ("taken for a slice", taken_for_a_slice),
        ("type unreadable", type_unreadable),
    ] {
        assert_damaged(what, &stream, &plain, |n| n == 5);
    }
}

/// `intra` cut down to its first row of macroblocks: 352x16, one slice per picture.
fn one_slice_pictures() -> Vec<u8> {
    let data = clip("mpeg2/intra.m2v").data;
    let mut out = Vec::new();
    for n in 0..24 {
        let start = out.len();
        out.extend_from_slice(&data[find_codes(&data, 0xB3)[n]..find_codes(&data, 2)[n]]);
        assert_eq!(out[start + 4..start + 7], [0x16, 0x01, 0x20]);
        out[start + 5..start + 7].copy_from_slice(&[0x00, 0x10]);
    }
    out
}

#[test]
fn a_slice_behind_the_next_header_does_not_fill_a_hole_in_the_picture_before() {
    let whole = clip("mpeg2/intra.m2v").data;
    for (data, last_slice) in [(whole, 18), (one_slice_pictures(), 1)] {
        let plain = all_frames(&data);
        assert!(plain.iter().all(|f| !is_damaged(f)));
        // Picture 22 without its last slice, then of picture 23 only the headers in front of it
        // and its last slice.
        let slices = find_codes(&data, last_slice);
        let next_headers = find_codes(&data, 0xB3)[23];
        let next_picture = find_codes(&data, 0)[23];
        let spliced = [
            &data[..slices[22]],
            &data[next_headers..next_picture],
            &data[slices[23]..],
        ]
        .concat();
        let frames = all_frames(&spliced);
        assert_eq!(frames.len(), 23);
        assert!(frames[..22] == plain[..22]);
        let FrameStatus::Damaged(reason) = &frames[22].status else {
            panic!("slice {last_slice}: two pictures spliced into a good one");
        };
        assert!(reason.contains("without a picture header"), "{reason}");
    }
}

#[test]
fn bit_flips_up_to_a_picture_header_are_reported_or_harmless() {
    let data = clip("mpeg2/intra.m2v").data;
    let plain = all_frames(&data);
    // Picture 5's sequence header, its extension, the GOP header and the picture header.
    let start = find_codes(&data, 0xB3)[5];
    let picture = find_codes(&data, 0)[5];
    let extension = picture + 8;
    assert_eq!(data[extension..extension + 4], [0, 0, 1, 0xB5]);
    let mut unnoticed = 0;
    for bit in start * 8..extension * 8 {
        let mut flipped = data.clone();
        flipped[bit / 8] ^= 0x80 >> (bit % 8);
        let in_picture = bit >= picture * 8;
        let what = format!("byte {}, bit {}", bit / 8 - start, bit % 8);
        let ix = match index(&flipped, VideoCodec::Mpeg2, &Limits::default()) {
            Ok(ix) => ix,
            Err(e) => {
                // Another size or format in the sequence header.
                assert!(!in_picture && matches!(e, VideoError::Unsupported(_)));
                continue;
            }
        };
        assert_eq!(ix.frame_count(), 24, "{what}");
        let frames = all_frames(&flipped);
        for (n, (frame, plain)) in frames.iter().zip(&plain).enumerate() {
            let reported = n == 5 && is_damaged(frame);
            assert!(reported || frame.planes == plain.planes, "{what}: {n}");
        }
        let silent = frames.iter().all(|f| !is_damaged(f));
        unnoticed += usize::from(in_picture && silent);
    }
    // temporal_reference (10 bits), vbv_delay (16), and the 3 after them that say nothing here.
    assert_eq!(unnoticed, 29);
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
    for name in [
        "mpeg2/intra.m2v",
        "mpeg2/interlaced_frame.m2v",
        "mpeg2/interlaced_field.m2v",
    ] {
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
            let (frames, _) = run(&data, &ix, 0..ix.frame_count());
            damaged += frames.iter().filter(|(_, f)| is_damaged(f)).count();
        }
    }
    assert!(damaged > 100, "{damaged}");
}

// ---- lost and damaged references -------------------------------------------------------------

fn cut(stream: &[u8], range: Range<usize>) -> Vec<u8> {
    [&stream[..range.start], &stream[range.end..]].concat()
}

/// Where the bytes of unit `n` (in decode order) are.
fn unit_bytes(ix: &VideoIndex, n: usize) -> Range<usize> {
    ix.units[n].offset..ix.units[n].offset + ix.units[n].len
}

/// Checks that every frame that claims to be good has the pixels of a frame of `plain`, in order,
/// and that frames come out the same when decoded alone (some of them, or this takes minutes).
/// Returns which are damaged.
fn assert_good_means_good(what: &str, stream: &[u8], plain: &[Frame]) -> Vec<bool> {
    let ix = index_of(stream);
    let frames = all_frames(stream);
    let mut from = 0;
    for (n, frame) in frames.iter().enumerate() {
        if !is_damaged(frame) {
            let found = plain[from..].iter().position(|p| p.planes == frame.planes);
            from += 1 + found.unwrap_or_else(|| panic!("{what}: frame {n} is wrong but good"));
        }
        if n % 8 == stream.len() % 8 {
            assert!(one(stream, &ix, n as u32) == *frame, "{what}: {n} alone");
        }
    }
    frames.iter().map(is_damaged).collect()
}

#[test]
fn damage_spreads_through_the_frames_predicted_from_it() {
    // Closed GOPs of 10 frames: I0 P3 B1 B2 P6 B4 B5 P9 B7 B8.
    let data = clip("mpeg2/ipb_closed.m2v").data;
    let plain = all_frames(&data);
    let ix = index_of(&data);
    let order: Vec<u32> = ix.units[..11].iter().map(|u| u.display_index).collect();
    assert_eq!(order, [0, 3, 1, 2, 6, 4, 5, 9, 7, 8, 10]);
    for (unit, damaged) in [(0, 0..10), (1, 1..10), (2, 1..2), (4, 4..10), (7, 7..10)] {
        // Without the sixth slice.
        let at = unit_bytes(&ix, unit);
        let codes = |code| {
            let found = find_codes(&data[at.clone()], code);
            at.start + found[0]
        };
        let stream = cut(&data, codes(6)..codes(7));
        assert_damaged(&format!("unit {unit}"), &stream, &plain, |n| {
            damaged.contains(&n)
        });
    }
}

#[test]
fn an_open_gop_without_the_one_before_it_has_no_earlier_reference() {
    let data = clip("mpeg2/ipb_open.m2v").data;
    let plain = all_frames(&data);
    let ix = index_of(&data);
    let second = ix.units.iter().skip(1).position(|u| u.keyframe).unwrap() + 1;
    let key = ix.units[second];
    let stream = &data[key.offset..];
    assert!(stream.starts_with(&[0, 0, 1, 0xB3]));
    let frames = all_frames(stream);
    // The leading B pictures show before the keyframe.
    let first = plain.len() - frames.len();
    let leading = key.display_index as usize - first;
    assert_eq!(leading, 2);
    for (n, frame) in frames.iter().enumerate() {
        if n < leading {
            let FrameStatus::Damaged(reason) = &frame.status else {
                panic!("frame {n} has no earlier reference");
            };
            assert!(reason.contains("earlier reference picture"), "{reason}");
        } else {
            assert!(*frame == plain[first + n], "frame {n}");
        }
    }
}

#[test]
fn a_broken_link_damages_the_leading_b_pictures() {
    let mut data = clip("mpeg2/ipb_open.m2v").data;
    let plain = all_frames(&data);
    let ix = index_of(&data);
    let key = ix.units.iter().skip(1).find(|u| u.keyframe).unwrap();
    let shown = key.display_index as usize;
    // The flag after closed_gop: bit 26 after the start code.
    let gop = find_codes(&data, 0xB8)[1];
    assert_eq!(data[gop + 7] & 0x60, 0);
    data[gop + 7] |= 0x20;
    assert_damaged("broken link", &data, &plain, |n| {
        (shown - 2..shown).contains(&n)
    });
}

#[test]
fn a_lost_picture_never_leaves_a_wrong_frame_good() {
    for name in [
        "mpeg2/ipb_closed.m2v",
        "mpeg2/ipb_open.m2v",
        "mpeg2/interlaced_field.m2v",
    ] {
        let data = clip(name).data;
        let plain = all_frames(&data);
        let ix = index_of(&data);
        for unit in 1..ix.units.len() {
            let at = unit_bytes(&ix, unit);
            let what = format!("{name} without unit {unit}");
            assert_good_means_good(&what, &cut(&data, at), &plain);
        }
    }
}

#[test]
fn a_picture_that_loses_its_start_code_joins_the_one_before_and_is_damage() {
    for name in ["mpeg2/ipb_closed.m2v", "mpeg2/ipb_open.m2v"] {
        let data = clip(name).data;
        let plain = all_frames(&data);
        let ix = index_of(&data);
        for (unit, pair) in ix.units.windows(2).enumerate() {
            // Inside a GOP: a P or B picture with no header in front of it.
            let at = pair[1].offset;
            if data[at + 3] != 0 {
                continue;
            }
            for (byte, value) in [(2, 0x41), (3, 0x20)] {
                let mut stream = data.clone();
                stream[at + byte] = value;
                let what = format!("{name}: start code of unit {} lost", unit + 1);
                let damaged = assert_good_means_good(&what, &stream, &plain);
                assert_eq!(damaged.len(), plain.len() - 1, "{what}");
                assert!(damaged.contains(&true), "{what}");
                // The next GOP is clean again, but for what leans on this one.
                let next = ix.units[unit + 2..].iter().position(|u| u.keyframe);
                if let Some(next) = next {
                    let shown = ix.units[unit + 2 + next].display_index as usize - 1;
                    assert!(!damaged[shown..].contains(&true), "{what}");
                }
            }
        }
    }
}

#[test]
fn a_picture_of_unknown_type_may_have_been_a_reference() {
    let data = clip("mpeg2/ipb_closed.m2v").data;
    let plain = all_frames(&data);
    let ix = index_of(&data);
    for unit in 1..10 {
        let mut stream = data.clone();
        stream[ix.units[unit].offset + 5] &= !0x38;
        // Itself, and what is decoded after it up to the next keyframe.
        let lost: Vec<u32> = ix.units[unit..10].iter().map(|u| u.display_index).collect();
        assert_damaged(&format!("unit {unit}"), &stream, &plain, |n| {
            lost.contains(&(n as u32))
        });
    }
}

#[test]
fn each_matrix_is_known_or_unknown_by_itself() {
    let data = clip("mpeg2/ipb_closed.m2v").data;
    let plain = all_frames(&data);
    let ix = index_of(&data);
    let slices = |unit: usize| {
        let at = ix.units[unit].offset;
        at + find_codes(&data[at..], 1)[0]
    };
    // An extension that cannot be read in P3, then one in P6 that loads the default intra matrix.
    let p6 = slices(4);
    let intra_only = intra_matrix_ext(16);
    let unreadable = intra_matrix_ext(0);
    let stream = insert(&insert(&data, p6, &intra_only), slices(1), &unreadable);
    let frames = all_frames(&stream);
    for (n, frame) in frames.iter().enumerate() {
        // From P3 to the next sequence header the non-intra matrix is anyone's guess.
        assert_eq!(is_damaged(frame), (1..10).contains(&n), "frame {n}");
        assert!((1..10).contains(&n) || *frame == plain[n]);
    }
    // The intra extension alone leaves the non-intra matrix known.
    let stream = insert(&data, slices(2), &intra_only);
    assert!(all_frames(&stream).iter().all(|f| !is_damaged(f)));
}

// ---- trims, joins and bare numbering ---------------------------------------------------------

/// Checks that `stream` decodes to the frames `expected` of `plain`, but that those at `damaged`
/// say so.
fn assert_frames(
    what: &str,
    stream: &[u8],
    plain: &[Frame],
    expected: impl IntoIterator<Item = usize>,
    damaged: &[usize],
) {
    let expected: Vec<Frame> = expected.into_iter().map(|n| plain[n].clone()).collect();
    assert_damaged(what, stream, &expected, |n| damaged.contains(&n));
}

/// Where each GOP starts (its sequence header, if it has one) and the end of the last one.
fn gop_starts(ix: &VideoIndex) -> Vec<usize> {
    let keys = ix.units.iter().filter(|u| u.keyframe).map(|u| u.offset);
    let last = ix.units.last().unwrap();
    keys.chain([last.offset + last.len]).collect()
}

#[test]
fn a_trim_may_end_on_a_p_picture_without_its_b_pictures() {
    // I0 P3 B1 B2 P6 B4 B5 P9 B7 B8 in both clips.
    let closed = clip("mpeg2/ipb_closed.m2v").data;
    let plain = all_frames(&closed);
    let ix = index_of(&closed);
    let trimmed = &closed[..ix.units[5].offset];
    let kept = [0, 1, 2, 3, 6];
    assert_frames("trimmed", trimmed, &plain, kept, &[]);
    let joined = [trimmed, &closed].concat();
    let frames = kept.into_iter().chain(0..36);
    assert_frames("joined", &joined, &plain, frames, &[]);

    // The same ending with P6, B4 and B5 lost in front of P9.
    let lost = cut(
        &closed[..ix.units[8].offset],
        ix.units[4].offset..ix.units[7].offset,
    );
    assert_frames("lost", &lost, &plain, [0, 1, 2, 3, 9], &[4]);

    // Joined to an open GOP, whose first B pictures want a picture of the other recording.
    let open = clip("mpeg2/ipb_open.m2v").data;
    let plain = all_frames(&open);
    let ix = index_of(&open);
    let joined = [&open[..ix.units[5].offset], &open[gop_starts(&ix)[1]..]].concat();
    let frames = kept.into_iter().chain(10..36);
    assert_frames("open", &joined, &plain, frames, &[5, 6]);
}

/// Writes other time codes into the GOP headers: the 25 bits after the start code.
fn with_time_codes(data: &[u8], code: impl Fn(u32) -> u32) -> Vec<u8> {
    let mut data = data.to_vec();
    for (n, at) in (0..).zip(find_codes(&data, 0xB8)) {
        let old = u32::from_be_bytes(data[at + 4..at + 8].try_into().unwrap());
        let new = code(n) << 7 | old & 0x7F;
        data[at + 4..at + 8].copy_from_slice(&new.to_be_bytes());
    }
    data
}

#[test]
fn a_jump_of_the_time_code_damages_the_leading_b_pictures() {
    let data = clip("mpeg2/ipb_open.m2v").data;
    let plain = all_frames(&data);
    let ix = index_of(&data);
    let starts = gop_starts(&ix);
    assert_eq!(starts.len(), 5);
    // The frames of a GOP, and how many of them show before its keyframe.
    let gop = |n: usize| {
        let inside = |u: &&AccessUnit| (starts[n]..starts[n + 1]).contains(&u.offset);
        let units: Vec<usize> = ix
            .units
            .iter()
            .filter(inside)
            .map(|u| u.display_index as usize)
            .collect();
        let first = *units.iter().min().unwrap();
        (first..first + units.len(), units[0] - first)
    };
    for n in [1, 2] {
        let (gap, _) = gop(n);
        let leading = gop(n + 1).1;
        assert!(leading > 0);
        let damaged: Vec<usize> = (gap.start..gap.start + leading).collect();
        let stream = cut(&data, starts[n]..starts[n + 1]);
        let frames = (0..36).filter(|f| !gap.contains(f));
        assert_frames(&format!("GOP {n}"), &stream, &plain, frames, &damaged);
    }
    // Joined to another recording that starts with an open GOP: the time codes step back.
    let joined = [&data[..], &data[starts[1]..]].concat();
    let frames = (0..36).chain(gop(1).0.start..36);
    assert_frames("joined", &joined, &plain, frames, &[36, 37]);
}

#[test]
fn time_codes_may_count_in_the_base_frame_rate_or_the_real_one() {
    let data = clip("mpeg2/ipb_open.m2v").data;
    let starts = gop_starts(&index_of(&data));
    let gop = &data[starts[1]..starts[2]];
    // A GOP of 10 frames, then open ones of 12. Read at 15, codes in 25 look like jumps in the
    // long stream, and in the short one they hide a real jump.
    for (gops, (n, d, fps)) in [10, 20]
        .into_iter()
        .flat_map(|gops| [(gops, (2, 4, 15)), (gops, (3, 4, 20))])
    {
        let mut long = [&data[..starts[1]], &gop.repeat(gops)].concat();
        // 25 frames a second times (n + 1) / (d + 1): the last byte of the sequence extension.
        for at in find_codes(&long, 0xB5) {
            if long[at + 4] >> 4 == 1 {
                long[at + 9] = long[at + 9] & 0x80 | n << 5 | d;
            }
        }
        assert_eq!(
            index_of(&long).frame_rate,
            Some(Rational { num: fps, den: 1 })
        );
        for rate in [25, fps] {
            let stream = with_time_codes(&long, |gop| {
                let frame = if gop == 0 { 0 } else { 12 * gop - 2 };
                ((frame / rate) << 6) | (1 << 12) | (frame % rate)
            });
            let what = format!("{gops} GOPs, {fps} frames a second, time codes in {rate}");
            let good = all_frames(&stream).iter().all(|f| !is_damaged(f));
            assert!(good, "{what}: no loss");
            // Without one of the GOPs.
            let starts = gop_starts(&index_of(&stream));
            for n in 1..gops {
                let frames = all_frames(&cut(&stream, starts[n]..starts[n + 1]));
                let damaged = (0..frames.len()).filter(|&f| is_damaged(&frames[f]));
                let first = 12 * n - 2;
                assert!(damaged.eq([first, first + 1]), "{what}: GOP {n}");
            }
        }
    }
}

#[test]
fn time_codes_that_do_not_count_frames_are_ignored() {
    let data = clip("mpeg2/ipb_open.m2v").data;
    let plain = all_frames(&data);
    let marker = 1 << 12;
    let codes: [(&str, &dyn Fn(u32) -> u32); 4] = [
        ("all zero", &|_| marker),
        ("no marker bit", &|_| 0),
        ("one second per GOP", &|n| marker | n << 6),
        ("picture 63", &|n| marker | n << 6 | 63),
    ];
    for (what, code) in codes {
        let stream = with_time_codes(&data, code);
        assert_frames(what, &stream, &plain, 0..36, &[]);
    }
}

#[test]
fn temporal_references_that_say_nothing_are_no_evidence_of_loss() {
    for name in ["mpeg2/ipb_open.m2v", "mpeg2/ipb_closed.m2v"] {
        let data = clip(name).data;
        let plain = all_frames(&data);
        // Without GOP headers, so that numbers start again at I pictures for no visible reason.
        let mut bare = data.clone();
        for at in find_codes(&data, 0xB8).into_iter().rev() {
            bare.drain(at..at + 8);
        }
        assert_frames(&format!("{name} bare"), &bare, &plain, 0..36, &[]);

        let mut zero = data.clone();
        for at in find_codes(&data, 0) {
            zero[at + 4] = 0;
            zero[at + 5] &= 0x3F;
        }
        assert_frames(&format!("{name} zero"), &zero, &plain, 0..36, &[]);
    }
}
