//! The index of H.264 streams: on our clips, and on streams written here header by header.
#![cfg(feature = "video-h264")]

mod common;

use std::path::PathBuf;

use common::h264::{
    b, i, idr, p, p_run, pps, pps_with, recovery, stream, Slice, Sps, DELIMITER, SP, SPS,
};
use common::{assert_units_hold, clip, hash, manifest, read_marker, run};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{
    h264, index, ChromaFormat, Limits, Matrix, Rational, VideoCodec, VideoError, VideoIndex,
};

fn try_index(stream: &[u8]) -> Result<VideoIndex, VideoError> {
    index(stream, VideoCodec::H264, &Limits::default())
}

/// The index of a stream that must have one, with what holds for every index checked.
#[track_caller]
fn index_of(stream: &[u8]) -> VideoIndex {
    let ix = try_index(stream).unwrap();
    assert_units_hold(&ix, stream.len());
    ix
}

#[track_caller]
fn assert_refused(stream: &[u8], what: &str) {
    match try_index(stream) {
        Err(VideoError::Unsupported(text)) => assert!(text.contains(what), "{text}"),
        other => panic!("{what}: {:?}", other.map(|ix| ix.units.len())),
    }
}

fn order(ix: &VideoIndex) -> Vec<u32> {
    ix.units.iter().map(|u| u.display_index).collect()
}

fn keyframes(ix: &VideoIndex) -> Vec<usize> {
    let keys = ix.units.iter().enumerate().filter(|(_, u)| u.keyframe);
    keys.map(|(n, _)| n).collect()
}

// ---- Clips -------------------------------------------------------------------------------------

#[test]
fn the_index_matches_the_manifest() {
    let mut checked = 0;
    for entry in manifest().iter().filter(|e| e["codec"] == "h264") {
        let name = entry["file"].as_str().unwrap();
        let data = clip(name).data;
        let track = elementary_stream(&data, VideoCodec::H264).unwrap();
        let ix = index_of(&track.stream);
        let number = |key: &str| entry[key].as_u64().unwrap();
        assert_eq!(ix.codec, VideoCodec::H264);
        assert_eq!(u64::from(ix.width), number("width"), "{name}");
        assert_eq!(u64::from(ix.height), number("height"), "{name}");
        assert_eq!(u64::from(ix.frame_count()), number("frames"), "{name}");
        assert_eq!(u64::from(ix.bit_depth), number("bit_depth"), "{name}");
        assert_eq!(ix.interlaced, entry["interlaced"] == true, "{name}");
        let chroma = match entry["chroma"].as_str().unwrap() {
            "400" => ChromaFormat::Grey,
            "420" => ChromaFormat::Yuv420,
            _ => ChromaFormat::Yuv422,
        };
        assert_eq!(ix.chroma, chroma, "{name}");
        let rate = entry["fps"].as_array().unwrap();
        let rate = Rational {
            num: rate[0].as_u64().unwrap() as u32,
            den: rate[1].as_u64().unwrap() as u32,
        };
        assert_eq!(ix.frame_rate, Some(rate), "{name}");
        let wide = name.contains("full_range_709");
        // FFmpeg flags grey samples as full range.
        let full_range = wide || name.contains("grey");
        assert_eq!(ix.color.full_range, full_range, "{name}");
        assert_eq!(ix.color.matrix == Matrix::Bt709, wide, "{name}");
        checked += 1;
    }
    assert_eq!(checked, 19);
}

#[test]
fn the_display_order_is_that_of_the_manifest() {
    let mut markers = 0;
    for entry in manifest().iter().filter(|e| e["codec"] == "h264") {
        let name = entry["file"].as_str().unwrap();
        let data = clip(name).data;
        let track = elementary_stream(&data, VideoCodec::H264).unwrap();
        let ix = index_of(&track.stream);
        let (frames, result) = run(&track.stream, &ix, 0..ix.frame_count());
        assert_eq!(result, Ok(()), "{name}");
        let hashes = entry["decoded_sha256"].as_array().unwrap();
        assert_eq!(frames.len(), hashes.len(), "{name}");
        for ((n, frame), expected) in frames.iter().zip(hashes) {
            // A damaged frame has none.
            let Some(expected) = expected.as_str() else {
                continue;
            };
            assert_eq!(hash(frame), expected, "{name}, frame {n}");
            if ix.bit_depth == 8 {
                let (n, name) = (*n as usize, name);
                // The clip that lost a picture counts on without it.
                let lost = usize::from(name.contains("lost_reference") && n >= 18);
                assert_eq!(usize::from(read_marker(frame)), n + lost, "{name}");
                markers += 1;
            }
        }
    }
    assert!(markers > 500);
}

/// Index and decoder hold the same references before every unit, not only before keyframes.
#[test]
fn the_index_holds_what_the_decoder_holds() {
    for entry in manifest().iter().filter(|e| e["codec"] == "h264") {
        let data = clip(entry["file"].as_str().unwrap()).data;
        let track = elementary_stream(&data, VideoCodec::H264).unwrap();
        let stream = &track.stream;
        let ix = h264::index_with_all_states(stream, &Limits::default()).unwrap();
        let (_, result) = run(stream, &ix, 0..ix.frame_count());
        assert_eq!(result, Ok(()), "{}", entry["file"]);
    }
}

#[test]
fn recovery_points_start_segments() {
    let open = index_of(&clip("h264/h264_open_gop.h264").data);
    assert_eq!(open.segments.len(), 3);
    // Its leading pictures are in the segment before, which runs on through the keyframe.
    let overlaps = |w: &[dcmnorm_video::Segment]| w[0].units.end > w[1].units.start;
    assert!(open.segments.windows(2).any(overlaps));

    let one = index_of(&clip("h264/h264_one_keyframe.h264").data);
    assert_eq!(one.segments.len(), 1);
    let intra = index_of(&clip("h264/h264_intra.h264").data);
    assert_eq!(intra.segments.len(), 36);
}

#[test]
fn a_lost_reference_is_noticed() {
    let sound = index_of(&clip("h264/h264_cabac.h264").data);
    assert!(sound.units.iter().all(|u| !u.lost_references()));
    let lost = index_of(&clip("h264/h264_lost_reference.h264").data);
    let after = lost.units.iter().filter(|u| u.lost_references());
    assert_eq!(after.count(), 1);
}

// ---- Display order -----------------------------------------------------------------------------

#[test]
fn order_counts_of_type_0() {
    let pictures = [
        idr(0),
        p(1, 6),
        b(2, 2),
        b(2, 4),
        p(2, 12),
        b(3, 8),
        b(3, 10),
    ];
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), [0, 3, 1, 2, 6, 4, 5]);
    let references: Vec<bool> = ix.units.iter().map(|u| u.reference).collect();
    assert_eq!(references, [true, true, false, false, true, false, false]);
    assert_eq!(keyframes(&ix), [0]);

    // The 6 bits of the count wrap, and so do the 4 of frame_num.
    let mut pictures = vec![idr(0)];
    pictures.extend(p_run(1, 99));
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), (0..100).collect::<Vec<_>>());
    assert!(ix.units.iter().all(|u| !u.lost_references()));

    // A picture before the IDR that it was decoded after.
    let ix = index_of(&stream(&SPS, &[idr(0), b(1, 62), p(1, 2)]));
    assert_eq!(order(&ix), [1, 0, 2]);
}

#[test]
fn order_counts_of_type_1() {
    let sps = Sps {
        poc_type: 1,
        offsets: (-4, 0, vec![6, 6]),
        ..SPS
    };
    // Each reference is 6 after the one before. The other pictures say how far they are from 4
    // before the last one.
    let (first, second) = (b(2, 0), b(2, 2));
    let ix = index_of(&stream(
        &sps,
        &[
            idr(0),
            p(1, 0),
            first,
            second,
            p(2, 0),
            b(3, 0),
            b(3, 2),
            p(3, 0),
        ],
    ));
    assert_eq!(order(&ix), [0, 3, 1, 2, 6, 4, 5, 7]);
}

#[test]
fn order_counts_of_type_2() {
    let sps = Sps { poc_type: 2, ..SPS };
    let mut pictures = vec![idr(0)];
    for n in 1..40 {
        pictures.push(p(n % 16, 0));
        pictures.push(Slice {
            ref_idc: 0,
            ..p((n + 1) % 16, 0)
        });
    }
    let ix = index_of(&stream(&sps, &pictures));
    assert_eq!(order(&ix), (0..79).collect::<Vec<_>>());
}

#[test]
fn an_idr_and_operation_5_start_the_count_over() {
    let forget = Slice {
        mmco5: true,
        ..p(3, 8)
    };
    let pictures = [
        idr(0),
        p(1, 6),
        b(2, 2),
        p(2, 10),
        // Counts as 0, and as frame_num 0.
        forget,
        p(1, 6),
        b(2, 2),
        b(2, 4),
        idr(1),
        p(1, 4),
        b(2, 2),
    ];
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), [0, 2, 1, 3, 4, 7, 5, 6, 8, 10, 9]);
    assert_eq!(keyframes(&ix), [0, 8]);
    assert!(ix.units.iter().all(|u| !u.lost_references()));
}

// ---- Units -------------------------------------------------------------------------------------

#[test]
fn two_fields_are_one_unit() {
    let sps = Sps {
        interlaced: true,
        ..SPS
    };
    let field = |slice: Slice, bottom, poc| Slice {
        field: Some(bottom),
        poc,
        ..slice
    };
    let pictures = [
        field(idr(0), false, 0),
        // The second field of an IDR picture is none itself.
        field(p(0, 0), true, 1),
        field(p(1, 0), false, 8),
        field(p(1, 0), true, 9),
        field(b(2, 0), true, 4),
        field(b(2, 0), false, 5),
        // A frame among them.
        b(2, 2),
        // A field on its own: the next has the same parity.
        field(p(2, 0), false, 12),
        field(p(3, 0), false, 14),
        field(p(3, 0), true, 15),
    ];
    let ix = index_of(&stream(&sps, &pictures));
    assert!(ix.interlaced);
    assert_eq!((ix.width, ix.height), (64, 96));
    assert_eq!(order(&ix), [0, 3, 2, 1, 4, 5]);
    assert_eq!(keyframes(&ix), [0]);
    assert!(ix.units.iter().all(|u| !u.lost_references()));
}

/// Pictures are told apart by 7.4.1.2.4, not by their first macroblock.
#[test]
fn slices_are_put_together_by_their_headers() {
    let at = |slice: Slice, first_mb| Slice { first_mb, ..slice };
    let parts = |slice: Slice| [slice, at(slice, 4), at(slice, 8)];
    let whole = [parts(idr(0)), parts(p(1, 2)), parts(p(2, 4))].concat();
    let ix = index_of(&stream(&SPS, &whole));
    assert_eq!(ix.frame_count(), 3);

    // The second picture has lost its first slice, the third its first two.
    let mut lost = whole;
    lost.drain(6..8);
    lost.remove(3);
    let ix = index_of(&stream(&SPS, &lost));
    assert_eq!(order(&ix), [0, 1, 2]);

    // Two IDR pictures in a row differ in nothing but idr_pic_id.
    assert_eq!(
        index_of(&stream(&SPS, &[idr(0), idr(1), idr(0)])).frame_count(),
        3
    );
    // The same picture again can only be another one, 16 frames later.
    assert_eq!(
        index_of(&stream(&SPS, &[idr(0), b(1, 2), b(1, 2)])).frame_count(),
        3
    );
}

#[test]
fn a_redundant_slice_belongs_to_its_primary_picture() {
    let with = |slice: Slice, count| Slice {
        redundant: Some(count),
        ..slice
    };
    let mut data = [SPS.nal(), pps_with(0, 0, 0, true)].concat();
    for slice in [
        with(idr(0), 0),
        with(idr(0), 1),
        with(p(1, 2), 0),
        with(p(1, 2), 1),
        with(p(2, 4), 0),
    ] {
        data.extend(slice.nal(&SPS));
    }
    assert_eq!(order(&index_of(&data)), [0, 1, 2]);
}

#[test]
fn headers_belong_to_the_unit_behind_them() {
    let head = [&DELIMITER[..], &SPS.nal(), &pps(0, 0)].concat();
    let first = [&head[..], &idr(0).nal(&SPS)].concat();
    let second = [&DELIMITER[..], &p(1, 2).nal(&SPS)].concat();
    // Filler data and the end of the sequence belong to what comes before them.
    let tail = [0, 0, 1, 12, 0xFF, 0x80, 0, 0, 1, 10];
    let third = [&head[..], &idr(1).nal(&SPS)].concat();
    let data = [&first[..], &second, &tail, &third].concat();
    let ix = index_of(&data);
    let offsets: Vec<usize> = ix.units.iter().map(|u| u.offset).collect();
    let second_at = first.len();
    let third_at = second_at + second.len() + tail.len();
    assert_eq!(offsets, [0, second_at, third_at]);
    assert_eq!(third_at + ix.units[2].len, data.len());
}

#[test]
fn the_second_view_of_mvc_is_skipped() {
    let mut data = [SPS.nal(), pps(0, 0)].concat();
    // A subset SPS.
    let mut subset = SPS.nal();
    subset[4] = 0x6F;
    data.extend(subset);
    for slice in [idr(0), p(1, 2), p(2, 4)] {
        // A prefix, the base view's slice and the other view's.
        data.extend([0, 0, 1, 0x6E, 0x40, 0x00, 0x07]);
        data.extend(slice.nal(&SPS));
        data.extend([0, 0, 1, 0x74, 0x40, 0x00, 0x07, 0x88, 0x84, 0x21]);
    }
    assert_eq!(order(&index_of(&data)), [0, 1, 2]);
}

#[test]
fn only_an_exact_recovery_point_is_a_keyframe() {
    let with = |message: &[u8], slice: Slice| {
        let head = [SPS.nal(), pps(0, 0), idr(0).nal(&SPS), p(1, 2).nal(&SPS)].concat();
        let rest = [slice.nal(&SPS), b(3, 4).nal(&SPS), p(3, 10).nal(&SPS)].concat();
        keyframes(&index_of(&[&head[..], message, &rest].concat()))
    };
    let key = i(2, 8);
    assert_eq!(with(&recovery(0, true, false), key), [0, 2]);
    assert_eq!(with(&[], key), [0]);
    assert_eq!(with(&recovery(1, true, false), key), [0]);
    assert_eq!(with(&recovery(0, false, false), key), [0]);
    assert_eq!(with(&recovery(0, true, false), p(2, 8)), [0]);
    // A later slice of the picture that isn't an I slice.
    let mut both = key.nal(&SPS);
    both.extend(
        Slice {
            first_mb: 4,
            ..p(2, 8)
        }
        .nal(&SPS),
    );
    let data = [
        SPS.nal(),
        pps(0, 0),
        idr(0).nal(&SPS),
        p(1, 2).nal(&SPS),
        recovery(0, true, false),
        both,
    ]
    .concat();
    assert_eq!(keyframes(&index_of(&data)), [0]);
    // Between two slices of the picture before: it is for no picture that is there.
    let later = Slice {
        first_mb: 4,
        ..p(1, 2)
    };
    let message = [&recovery(0, true, false)[..], &later.nal(&SPS)].concat();
    assert_eq!(with(&message, key), [0]);
    // The message belongs to another picture, which is gone.
    let message = [&recovery(0, true, false)[..], &DELIMITER].concat();
    assert_eq!(with(&message, key), [0]);

    // The link to what came before is broken: the B picture shown before the keyframe has lost
    // references.
    let head = [SPS.nal(), pps(0, 0), idr(0).nal(&SPS), p(1, 2).nal(&SPS)].concat();
    let rest = [key.nal(&SPS), b(3, 4).nal(&SPS)].concat();
    let ix = index_of(&[&head[..], &recovery(0, true, true), &rest].concat());
    let lost: Vec<bool> = ix.units.iter().map(|u| u.lost_references()).collect();
    assert_eq!(lost, [false, false, true, false]);
}

/// What is held before a keyframe that is no IDR picture takes many times the bytes of a tiny
/// picture, so a stream made of such can't have them all as keyframes.
#[test]
fn keyframes_do_not_take_memory_without_end() {
    let mut data = [SPS.nal(), pps(0, 0), idr(0).nal(&SPS)].concat();
    for n in 1..5000 {
        data.extend(recovery(0, true, false));
        data.extend(i(n % 16, (2 * n % 64) as i32).nal(&SPS));
    }
    let ix = index_of(&data);
    let found = keyframes(&ix).len();
    assert!((250..4000).contains(&found), "{found}");
    assert_eq!(order(&ix), (0..5000).collect::<Vec<_>>());
}

// ---- Parameter sets ----------------------------------------------------------------------------

#[test]
fn a_parameter_set_holds_from_where_it_stands() {
    // The second SPS has the same id, but longer numbers. Read with the first, its pictures would
    // have other numbers.
    let long = Sps {
        frame_num_bits: 9,
        lsb_bits: 10,
        ..SPS
    };
    let mut data = stream(&SPS, &[idr(0), p(1, 6), b(2, 2), b(2, 4)]);
    data.extend(stream(&long, &[idr(1), p(1, 6), b(2, 2), b(2, 4)]));
    let ix = index_of(&data);
    assert_eq!(order(&ix), [0, 3, 1, 2, 4, 7, 5, 6]);
    assert!(ix.units.iter().all(|u| !u.lost_references()));
}

#[test]
fn a_change_of_format_is_refused() {
    let high = |chroma, depth| Sps {
        profile: 122,
        high: Some((chroma, depth, false)),
        ..SPS
    };
    let small = Sps {
        size: (3, 3),
        ..SPS
    };
    let cropped = Sps { crop: 1, ..SPS };
    for (other, what) in [
        (small, "frame size"),
        (cropped, "frame size"),
        (high(1, 10), "bit depth"),
        (high(2, 8), "chroma format"),
        (high(0, 8), "chroma format"),
    ] {
        let mut data = stream(&SPS, &[idr(0)]);
        // It may be there. Only using it is a change.
        let unused = [
            &data[..],
            &Sps {
                id: 3,
                ..other.clone()
            }
            .nal(),
            &p(1, 2).nal(&SPS),
        ]
        .concat();
        assert_eq!(index_of(&unused).frame_count(), 2);
        data.extend(stream(&other, &[idr(1)]));
        assert_refused(&data, &format!("a change of {what} within a stream"));
    }
}

#[test]
fn every_sps_in_use_is_checked_against_the_limits() {
    let big = Sps {
        size: (200, 100),
        ..SPS
    };
    let limits = Limits::with_max_size(1920, 1080);
    let too_large = Err(VideoError::TooLarge {
        width: 3200,
        height: 1600,
    });
    let run = |data: &[u8]| index(data, VideoCodec::H264, &limits).map(|ix| ix.frame_count());
    assert_eq!(run(&stream(&big, &[idr(0)])), too_large);
    let first = stream(&SPS, &[idr(0)]);
    let later = [&first[..], &stream(&big, &[idr(1)])].concat();
    assert_eq!(run(&later), too_large);
    // Cropped to something small it is still large to decode.
    let cropped = Sps { crop: 1500, ..big };
    assert!(matches!(
        run(&stream(&cropped, &[idr(0)])),
        Err(VideoError::TooLarge { .. })
    ));
    // 1080 lines are coded as 1088.
    let hd = clip("h264/h264_hd.h264").data;
    assert_eq!(run(&hd), Ok(10));
    let narrow = Limits::with_max_size(1919, 1080);
    assert!(index(&hd, VideoCodec::H264, &narrow).is_err());
}

#[test]
fn what_is_not_supported_is_refused_by_name() {
    let upstream = |name: &str| {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        std::fs::read(dir.join("../../test/files/video/h264/upstream").join(name)).unwrap()
    };
    assert_refused(&upstream("unsupported_444.h264"), "4:4:4");
    assert_refused(&upstream("unsupported_420_9bit.h264"), "bit depth");
    assert_refused(&upstream("unsupported_lossless.h264"), "lossless");

    let high = |chroma, depth, lossless| Sps {
        profile: 244,
        high: Some((chroma, depth, lossless)),
        ..SPS
    };
    assert_refused(&stream(&high(3, 8, false), &[idr(0)]), "4:4:4");
    assert_refused(&stream(&high(1, 12, false), &[idr(0)]), "bit depth");
    assert_refused(&stream(&high(1, 8, true), &[idr(0)]), "lossless");

    let extended = Sps { profile: 88, ..SPS };
    let switching = Slice {
        kind: SP,
        ..p(1, 2)
    };
    assert_refused(&stream(&extended, &[idr(0), switching]), "SP");
    let part = Slice {
        nal_type: 2,
        ..p(1, 2)
    };
    assert_refused(&stream(&extended, &[idr(0), part]), "data partitioning");

    let baseline = Sps { profile: 66, ..SPS };
    let groups = [baseline.nal(), pps_with(0, 0, 2, false), idr(0).nal(&SPS)].concat();
    assert_refused(&groups, "slice groups");
    let at = |first_mb| Slice {
        first_mb,
        ..p(1, 2)
    };
    let jumbled = [idr(0), at(4), at(0), at(8)];
    assert_refused(&stream(&baseline, &jumbled), "arbitrary slice order");
}

/// The Main and High profiles have none of these tools, so there it is damage.
#[test]
fn damage_is_not_taken_for_an_unsupported_tool() {
    let switching = Slice {
        kind: SP,
        ..p(2, 4)
    };
    let ix = index_of(&stream(&SPS, &[idr(0), p(1, 2), switching, p(3, 6)]));
    assert_eq!(order(&ix), [0, 1, 2, 3]);
    assert!(ix.units[2].is_headless());

    let partition = Slice {
        nal_type: 2,
        ..p(2, 4)
    };
    let ix = index_of(&stream(&SPS, &[idr(0), p(1, 2), partition, p(3, 6)]));
    assert_eq!(order(&ix), [0, 1, 2, 3]);
    assert!(ix.units[2].is_headless());

    let at = |first_mb| Slice {
        first_mb,
        ..p(1, 2)
    };
    let ix = index_of(&stream(&SPS, &[idr(0), at(4), at(0), at(8), p(2, 4)]));
    assert_eq!(order(&ix), [0, 1, 2]);
}

// ---- Damage ------------------------------------------------------------------------------------

#[test]
fn a_stream_cut_inside_a_header_keeps_its_last_picture() {
    let data = stream(&SPS, &[idr(0), p(1, 2), p(2, 4)]);
    let last = data.len() - p(2, 4).nal(&SPS).len();
    for end in last + 5..data.len() {
        let ix = index_of(&data[..end]);
        assert_eq!(order(&ix), [0, 1, 2], "cut at {end}");
        assert!(!ix.units[2].keyframe);
    }
    assert!(index_of(&data[..last + 6]).units[2].is_headless());
    // Nothing is left of it but the start code.
    assert_eq!(index_of(&data[..last + 4]).frame_count(), 2);
}

#[test]
fn a_picture_with_an_unreadable_header_stays_in_its_place() {
    // Display order: I0 B1 B2 P3 B4 B5 P6, and so on.
    let mut pictures = vec![idr(0)];
    for n in 0..4 {
        pictures.push(p(n + 1, 6 * n as i32 + 6));
        pictures.push(b(n + 2, 6 * n as i32 + 2));
        pictures.push(b(n + 2, 6 * n as i32 + 4));
    }
    let sound = index_of(&stream(&SPS, &pictures));
    for hurt in 0..pictures.len() {
        let mut data = [SPS.nal(), pps(0, 0)].concat();
        for (n, slice) in pictures.iter().enumerate() {
            data.extend(if n == hurt {
                slice.unreadable(&SPS)
            } else {
                slice.nal(&SPS)
            });
        }
        let ix = index_of(&data);
        assert_eq!(order(&ix), order(&sound), "{hurt}");
        assert!(ix.units[hurt].is_headless());
        assert!(!ix.units[hurt].keyframe);
        assert!(ix.units[hurt].reference, "it may be one");
        // A lost reference picture leaves a gap in frame_num, a lost B picture none.
        let lost = ix.units.iter().filter(|u| u.lost_references()).count();
        assert_eq!(lost, usize::from(pictures[hurt].ref_idc > 0), "{hurt}");
    }
}

/// However many there are in a row. Otherwise the good frames get other numbers, and all that are
/// shown too early hold back those before them.
#[test]
fn many_pictures_with_unreadable_headers_stay_in_their_place() {
    // The last one before them is a B picture, and shown before the one in front of it.
    let start = [idr(0), p(1, 2), idr(1), p(1, 6), b(2, 2), b(2, 4)];
    for count in [1, 31, 32, 33, 40, 1000] {
        let mut data = stream(&SPS, &start);
        data.extend((0..count).flat_map(|_| p(2, 8).unreadable(&SPS)));
        // Two more of the same sequence, and another sequence.
        let rest = [p(3, 10), p(4, 12), idr(0), p(1, 2)];
        data.extend(rest.iter().flat_map(|slice| slice.nal(&SPS)));
        let ix = index_of(&data);
        let all = start.len() as u32 + count + rest.len() as u32;
        let expected: Vec<u32> = [0, 1, 2, 5, 3, 4].into_iter().chain(6..all).collect();
        assert_eq!(order(&ix), expected, "{count}");

        // As many as are decoded and wait for one that is shown before them.
        let mut waiting = std::collections::BTreeSet::new();
        let (mut next, mut held) = (0, 0);
        for unit in &ix.units {
            waiting.insert(unit.display_index);
            while waiting.remove(&next) {
                next += 1;
            }
            held = held.max(waiting.len());
        }
        assert_eq!(held, 1, "{count}");
    }
}

/// Those at the end come behind all others, however few they are, if no order count is left out.
#[test]
fn unreadable_pictures_at_the_end_come_last() {
    let mut start = vec![idr(0)];
    for n in 0..8 {
        let poc = 8 * n as i32;
        start.push(p(2 * n + 1, poc + 8));
        let middle = Slice {
            ref_idc: 1,
            ..b(2 * n + 2, poc + 4)
        };
        start.extend([middle, b(2 * n + 3, poc + 2), b(2 * n + 3, poc + 6)]);
    }
    // Both have few bits.
    for slice in &mut start {
        slice.frame_num %= 16;
        slice.poc %= 64;
    }
    let sound = stream(&SPS, &start);
    let mut expected = order(&index_of(&sound));
    let mut data = sound;
    for count in 0..40 {
        expected.push(start.len() as u32 + count);
        data.extend(p(0, 8).unreadable(&SPS));
        assert_eq!(order(&index_of(&data)), expected, "{count}");
    }
}

#[test]
fn an_unreadable_slice_belongs_to_its_picture() {
    let at = |slice: Slice, first_mb| Slice { first_mb, ..slice };
    let parts = |slice: Slice| [slice, at(slice, 4), at(slice, 8)];
    let slices = [parts(idr(0)), parts(p(1, 2)), parts(p(2, 4))].concat();
    for hurt in 0..9 {
        let mut data = [SPS.nal(), pps(0, 0)].concat();
        for (n, slice) in slices.iter().enumerate() {
            data.extend(if n == hurt {
                slice.unreadable(&SPS)
            } else {
                slice.nal(&SPS)
            });
        }
        let ix = index_of(&data);
        assert_eq!(order(&ix), [0, 1, 2], "{hurt}");
        assert!(ix.units.iter().all(|u| !u.is_headless()), "{hurt}");
        assert_eq!(keyframes(&ix), [0], "{hurt}");
    }
    // Even if the second one now says that it is the first.
    let start = Slice {
        first_mb: 0,
        ..slices[4]
    };
    let mut data = stream(&SPS, &slices[..4]);
    data.extend(start.unreadable(&SPS));
    data.extend(slices[5..].iter().flat_map(|s| s.nal(&SPS)));
    assert_eq!(order(&index_of(&data)), [0, 1, 2]);
}

#[test]
fn a_missing_parameter_set_costs_only_its_pictures() {
    let other = |slice: Slice| Slice { pps: 1, ..slice };
    let pictures = [idr(0), other(p(1, 2)), p(2, 4), other(p(3, 6)), p(4, 8)];
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), [0, 1, 2, 3, 4]);
    let headless: Vec<bool> = ix.units.iter().map(|u| u.is_headless()).collect();
    assert_eq!(headless, [false, true, false, true, false]);

    // Of a stream that begins in the middle: its sets come later.
    let mut data = [p(5, 10).nal(&SPS), p(6, 12).nal(&SPS)].concat();
    data.extend(stream(&SPS, &[idr(0), p(1, 2)]));
    let ix = index_of(&data);
    assert_eq!(order(&ix), [0, 1, 2, 3]);
    assert!(ix.units[0].is_headless() && ix.units[1].is_headless());
    assert_eq!(keyframes(&ix), [2]);

    // Without any there is nothing to go by.
    let none = [idr(0).nal(&SPS), p(1, 2).nal(&SPS)].concat();
    assert!(matches!(try_index(&none), Err(VideoError::NotVideo(_))));
    let no_pps = [SPS.nal(), none].concat();
    assert!(matches!(
        try_index(&no_pps),
        Err(VideoError::Damaged { .. })
    ));
    assert!(matches!(
        try_index(&SPS.nal()),
        Err(VideoError::NotVideo(_))
    ));
    assert!(matches!(try_index(&[]), Err(VideoError::NotVideo(_))));
}

#[test]
fn a_stream_that_does_not_begin_with_a_keyframe_is_covered() {
    let ix = index_of(&stream(
        &SPS,
        &[p(5, 20), b(6, 16), p(6, 24), idr(0), p(1, 2)],
    ));
    assert_eq!(order(&ix), [1, 0, 2, 3, 4]);
    assert_eq!(keyframes(&ix), [3]);
    assert_eq!(ix.segments.len(), 2);
    // Its references are missing.
    let lost: Vec<bool> = ix.units.iter().map(|u| u.lost_references()).collect();
    assert_eq!(lost, [true, false, false, false, false]);
}

#[test]
fn a_gap_in_frame_num_is_a_lost_picture_unless_it_is_allowed() {
    let pictures = [idr(0), p(1, 2), p(3, 6), p(4, 8), b(6, 10), idr(1)];
    let lost = |ix: &VideoIndex| -> Vec<bool> {
        let units = ix.units.iter();
        units.map(|u| u.lost_references()).collect()
    };
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), [0, 1, 2, 3, 4, 5]);
    assert_eq!(lost(&ix), [false, false, true, false, true, false]);

    let allowed = Sps {
        gaps_allowed: true,
        ..SPS
    };
    let ix = index_of(&stream(&allowed, &pictures));
    assert_eq!(lost(&ix), [false; 6]);
}

/// An IDR picture is gone, so the order counts start over with no sign of it but the gap.
#[test]
fn a_lost_idr_does_not_mix_two_periods() {
    let sps = Sps {
        frame_num_bits: 8,
        lsb_bits: 10,
        reorder: Some(2),
        ..SPS
    };
    let period = |id| {
        let mut pictures = vec![idr(id)];
        for n in 0..4 {
            pictures.push(p(n + 1, 6 * n as i32 + 6));
            pictures.push(b(n + 2, 6 * n as i32 + 2));
            pictures.push(b(n + 2, 6 * n as i32 + 4));
        }
        pictures
    };
    let both = [period(0), period(1)].concat();
    let sound = order(&index_of(&stream(&sps, &both)));

    let mut cut = both.clone();
    cut.remove(13);
    let ix = index_of(&stream(&sps, &cut));
    let mut expected = sound.clone();
    expected.remove(13);
    for d in &mut expected[13..] {
        *d -= 1;
    }
    assert_eq!(order(&ix), expected);
    assert!(ix.units[13].lost_references());

    // Its header alone is unreadable.
    let mut data = [sps.nal(), pps(0, 0)].concat();
    for (n, slice) in both.iter().enumerate() {
        data.extend(if n == 13 {
            slice.unreadable(&sps)
        } else {
            slice.nal(&sps)
        });
    }
    assert_eq!(order(&index_of(&data)), sound);
}

/// Cheap pseudo-random numbers (splitmix64), the same in every run.
struct Random(u64);

impl Random {
    fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ z >> 30).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ z >> 27).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((z ^ z >> 31) % n as u64) as usize
    }
}

/// An index or an error, without a panic, and a sound index if there is one.
fn check_any(stream: &[u8]) {
    if let Ok(ix) = try_index(stream) {
        assert_units_hold(&ix, stream.len());
    }
}

#[test]
fn damaged_streams_give_a_sound_index_or_an_error() {
    let dir =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test/files/video/h264/upstream");
    let mut seeds = Vec::new();
    for dir in [dir.join("fuzz"), dir] {
        for file in std::fs::read_dir(dir).unwrap() {
            let path = file.unwrap().path();
            if path.is_file() {
                seeds.push(std::fs::read(path).unwrap());
            }
        }
    }
    assert!(seeds.len() > 50);
    for name in ["h264_open_gop", "h264_mbaff", "h264_slices", "h264_grey"] {
        // What isn't headers is left out, so that the damage hits them.
        let data = clip(&format!("h264/{name}.h264")).data;
        let starts = data.windows(3).enumerate();
        let starts = starts.filter(|(_, w)| *w == [0, 0, 1]).map(|(at, _)| at);
        let short = starts.flat_map(|at| &data[at..data.len().min(at + 40)]);
        seeds.push(short.copied().collect());
    }
    let mut random = Random(3);
    for seed in &seeds {
        check_any(seed);
        for _ in 0..200 {
            let mut data = seed.clone();
            for _ in 0..=random.below(8) {
                let at = random.below(data.len());
                match random.below(4) {
                    0 => data[at] = random.below(256) as u8,
                    1 => data[at] ^= 1 << random.below(8),
                    2 => {
                        let end = data.len().min(at + random.below(100));
                        if end - at < data.len() {
                            data.drain(at..end);
                        }
                    }
                    _ => {
                        let end = data.len().min(at + random.below(100));
                        let copy = data[at..end].to_vec();
                        let to = random.below(data.len());
                        data.splice(to..to, copy);
                    }
                }
            }
            check_any(&data);
        }
    }
}
