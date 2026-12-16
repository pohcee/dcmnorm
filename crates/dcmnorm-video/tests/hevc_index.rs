//! The index of HEVC streams: on our clips, and on streams written here header by header.
#![cfg(feature = "video-hevc")]

mod common;

use std::collections::BTreeMap;
use std::path::PathBuf;

use common::hevc::{
    b, idr, p, pps, slice, stream, vps, Slice, Sps, BLA, CRA, END_OF_SEQUENCE, RADL_N, RASL_N, SPS,
};
use common::{assert_units_hold, clip, manifest};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{
    hevc, index, ChromaFormat, Limits, Matrix, Rational, VideoCodec, VideoError, VideoIndex,
};

fn try_index(stream: &[u8]) -> Result<VideoIndex, VideoError> {
    index(stream, VideoCodec::Hevc, &Limits::default())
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

fn numbers(ix: &VideoIndex, which: impl Fn(&dcmnorm_video::AccessUnit) -> bool) -> Vec<usize> {
    let found = ix.units.iter().enumerate().filter(|(_, u)| which(u));
    found.map(|(n, _)| n).collect()
}

fn keyframes(ix: &VideoIndex) -> Vec<usize> {
    numbers(ix, |u| u.keyframe)
}

fn lost(ix: &VideoIndex) -> Vec<usize> {
    numbers(ix, |u| u.lost_references())
}

// ---- Clips -------------------------------------------------------------------------------------

fn clips() -> Vec<(serde_json::Value, Vec<u8>)> {
    let entries = manifest().into_iter().filter(|e| e["codec"] == "hevc");
    let clips: Vec<_> = entries
        .map(|entry| {
            let data = clip(entry["file"].as_str().unwrap()).data;
            let track = elementary_stream(&data, VideoCodec::Hevc).unwrap();
            let stream = track.stream.to_vec();
            (entry, stream)
        })
        .collect();
    assert_eq!(clips.len(), 10);
    clips
}

#[test]
fn the_index_matches_the_manifest() {
    for (entry, stream) in clips() {
        let name = entry["file"].as_str().unwrap();
        let ix = index_of(&stream);
        let number = |key: &str| entry[key].as_u64().unwrap();
        assert_eq!(ix.codec, VideoCodec::Hevc);
        assert_eq!(u64::from(ix.width), number("width"), "{name}");
        assert_eq!(u64::from(ix.height), number("height"), "{name}");
        assert_eq!(u64::from(ix.frame_count()), number("frames"), "{name}");
        assert_eq!(u64::from(ix.bit_depth), number("bit_depth"), "{name}");
        assert!(!ix.interlaced, "{name}");
        assert_eq!(ix.chroma, ChromaFormat::Yuv420, "{name}");
        let rate = entry["fps"].as_array().unwrap();
        let rate = Rational {
            num: rate[0].as_u64().unwrap() as u32,
            den: rate[1].as_u64().unwrap() as u32,
        };
        assert_eq!(ix.frame_rate, Some(rate), "{name}");
        let wide = name.contains("full_range_709");
        assert_eq!(ix.color.full_range, wide, "{name}");
        assert_eq!(ix.color.matrix == Matrix::Bt709, wide, "{name}");
    }
}

#[test]
fn irap_pictures_start_segments() {
    let overlaps = |w: &[dcmnorm_video::Segment]| w[0].units.end > w[1].units.start;
    // Leading pictures are in the segment before, which runs on through the keyframe.
    let open = index_of(&clip("hevc/hevc_open_gop.hevc").data);
    assert!(open.segments.windows(2).all(overlaps));
    let closed = index_of(&clip("hevc/hevc_main.hevc").data);
    assert!(!closed.segments.windows(2).any(overlaps));
    let one = index_of(&clip("hevc/hevc_one_keyframe.hevc").data);
    assert_eq!(one.segments.len(), 1);
}

#[test]
fn a_lost_reference_is_noticed() {
    for (entry, stream) in clips() {
        let name = entry["file"].as_str().unwrap();
        let after = lost(&index_of(&stream));
        assert_eq!(
            after.is_empty(),
            !name.contains("lost_reference"),
            "{after:?}"
        );
    }
}

// ---- Display order -----------------------------------------------------------------------------

#[test]
fn pictures_are_shown_by_their_order_count() {
    let pictures = [
        idr(),
        p(3, &[-3]),
        b(1, &[-1, 2]),
        b(2, &[-2, 1]),
        p(6, &[-3]),
        b(4, &[-1, 2]),
        b(5, &[-2, 1]),
    ];
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), [0, 3, 1, 2, 6, 4, 5]);
    assert_eq!(numbers(&ix, |u| u.reference), [0, 1, 4]);
    assert_eq!(keyframes(&ix), [0]);
    assert!(lost(&ix).is_empty());

    // The 4 bits of the count wrap.
    let mut pictures = vec![idr()];
    pictures.extend((1..100).map(|poc| p(poc, &[-1])));
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), (0..100).collect::<Vec<_>>());
    assert!(lost(&ix).is_empty());
}

#[test]
fn another_sequence_starts_the_count_over() {
    let run = [idr(), p(2, &[-2]), b(1, &[-1, 1])];
    // Shown before the IDR picture, but decoded after it.
    let leading = slice(RADL_N, -1, &[1]);
    let pictures = [&run[..], &[idr(), leading], &run[1..]].concat();
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), [0, 2, 1, 4, 3, 6, 5]);
    assert_eq!(keyframes(&ix), [0, 3]);
    assert!(lost(&ix).is_empty());
    // So it is the last one of the segment before.
    assert_eq!(ix.segments[0].units, 0..5);
    assert_eq!(ix.segments[1].frames, 4..7);

    // After a BLA picture the count starts at its own low bits.
    let pictures = [&run[..], &[slice(BLA, 5, &[]), p(6, &[-1])]].concat();
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), [0, 2, 1, 3, 4]);
    assert_eq!(keyframes(&ix), [0, 3]);
    assert!(lost(&ix).is_empty());
}

#[test]
fn rasl_pictures_are_shown_if_their_references_are_there() {
    let start = [idr(), p(1, &[-1]), p(2, &[-1])];
    let cra = slice(CRA, 5, &[-3]);
    let leading = [slice(RASL_N, 3, &[-1, 2]), slice(RASL_N, 4, &[-2, 1])];
    let end = [p(6, &[-1])];

    // In the middle of a sequence. The count goes on, and they are in the segment before.
    let pictures = [&start[..], &[cra], &leading, &end].concat();
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), [0, 1, 2, 5, 3, 4, 6]);
    assert_eq!(keyframes(&ix), [0, 3]);
    assert!(lost(&ix).is_empty());
    assert_eq!(ix.segments[0].units, 0..6);
    assert_eq!(ix.segments[1].units, 3..7);
    assert_eq!(ix.segments[1].frames, 5..7);

    // At the start of the stream. Their bytes are with the CRA picture.
    let ix = index_of(&stream(&SPS, &[&[cra], &leading[..], &end].concat()));
    assert_eq!(order(&ix), [0, 1]);
    assert!(lost(&ix).is_empty());

    // Behind a BLA picture, and behind the end of a sequence.
    let bla = Slice { kind: BLA, ..cra };
    let ix = index_of(&stream(
        &SPS,
        &[&start[..], &[bla], &leading, &end].concat(),
    ));
    assert_eq!(order(&ix), [0, 1, 2, 3, 4]);
    let rest: Vec<u8> = [&[cra], &leading[..], &end]
        .concat()
        .iter()
        .flat_map(Slice::nal)
        .collect();
    let data = [&stream(&SPS, &start)[..], &END_OF_SEQUENCE, &rest].concat();
    let ix = index_of(&data);
    assert_eq!(ix.frame_count(), 3, "the CRA discards the two that wait");
    assert_eq!(
        ix.units[1].offset + ix.units[1].len + p(6, &[-1]).nal().len(),
        data.len()
    );
}

#[test]
fn pictures_that_are_not_shown_have_no_unit() {
    let hidden = |slice: Slice| Slice {
        shown: false,
        ..slice
    };
    let pictures = [idr(), hidden(p(1, &[-1])), p(2, &[-1]), hidden(p(3, &[-1]))];
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), [0, 1]);
    // They are there to predict from.
    assert!(lost(&ix).is_empty());
    assert_eq!(ix.units[0].len, stream(&SPS, &pictures[..2]).len());

    let ix = index_of(&stream(&SPS, &[hidden(idr()), p(1, &[-1]), p(2, &[-1])]));
    assert_eq!(order(&ix), [0, 1]);
    assert_eq!(ix.units[0].offset, 0);
    assert!(try_index(&stream(&SPS, &[hidden(idr())])).is_err());
}

#[test]
fn a_sequence_may_discard_the_frames_that_wait_before_it() {
    let next = |discards| Slice { discards, ..idr() };
    for (discards, frames) in [(false, 5), (true, 3)] {
        // Two may wait, so one has been shown by then.
        let pictures = [idr(), p(1, &[-1]), p(2, &[-1]), next(discards), p(1, &[-1])];
        let data = stream(&SPS, &pictures);
        assert_eq!(index_of(&data).frame_count(), frames);
    }
}

// ---- Units -------------------------------------------------------------------------------------

#[test]
fn slices_are_put_together_by_their_headers() {
    let dependent = |slice: Slice| Slice {
        dependent: true,
        ..slice
    };
    let parts = |slice: Slice| [slice, dependent(slice.at(4)), slice.at(8)];
    let whole = [parts(idr()), parts(p(1, &[-1])), parts(p(2, &[-1]))].concat();
    let ix = index_of(&stream(&SPS, &whole));
    assert_eq!(order(&ix), [0, 1, 2]);

    // The second picture has lost its first slice, the third its first two.
    let mut lost = whole;
    lost.drain(6..8);
    lost.remove(3);
    let ix = index_of(&stream(&SPS, &lost));
    assert_eq!(order(&ix), [0, 1, 2]);

    // IDR pictures don't differ in anything.
    let two = [idr(), idr().at(4), idr(), idr().at(4)];
    assert_eq!(index_of(&stream(&SPS, &two)).frame_count(), 2);
    let two = [idr(), idr().at(4), idr().at(8), idr().at(4)];
    assert_eq!(index_of(&stream(&SPS, &two)).frame_count(), 2);
}

#[test]
fn headers_belong_to_the_unit_behind_them() {
    let delimiter = [0, 0, 1, 35 << 1, 1, 0x50];
    let head = [&delimiter[..], &SPS.nal(), &pps(0, 0)].concat();
    let first = [&head[..], &idr().nal()].concat();
    let second = [&delimiter[..], &p(1, &[-1]).nal()].concat();
    // A suffix message, filler data and the end of the sequence belong to what comes before them.
    let tail = [
        &[0, 0, 1, 40 << 1, 1, 0x80][..],
        &[0, 0, 1, 38 << 1, 1, 0xFF, 0x80],
        &END_OF_SEQUENCE,
    ]
    .concat();
    let third = [&head[..], &idr().nal()].concat();
    let data = [&first[..], &second, &tail, &third].concat();
    let ix = index_of(&data);
    let offsets: Vec<usize> = ix.units.iter().map(|u| u.offset).collect();
    let second_at = first.len();
    let third_at = second_at + second.len() + tail.len();
    assert_eq!(offsets, [0, second_at, third_at]);
    assert_eq!(third_at + ix.units[2].len, data.len());
}

#[test]
fn other_layers_are_skipped() {
    // nuh_layer_id 1, for a parameter set and a picture.
    let other = |mut nal: Vec<u8>| {
        nal[4] |= 1 << 3;
        nal
    };
    let big = Sps {
        size: (128, 128),
        ..SPS
    };
    let mut data = stream(&SPS, &[]);
    for slice in [idr(), p(1, &[-1]), p(2, &[-1])] {
        data.extend(slice.nal());
        data.extend(other(big.nal()));
        data.extend(other(slice.nal()));
    }
    let ix = index_of(&data);
    assert_eq!(order(&ix), [0, 1, 2]);
    assert_eq!(ix.width, 64);
}

#[test]
fn higher_sub_layers_may_predict_from_the_others() {
    let sps = Sps {
        sub_layers: 2,
        ..SPS
    };
    let upper = |slice: Slice| Slice {
        temporal_id: 1,
        ..slice
    };
    let pictures = [idr(), b(1, &[-1]), upper(b(2, &[-1])), p(3, &[-3])];
    let ix = index_of(&stream(&sps, &pictures));
    assert_eq!(numbers(&ix, |u| u.reference), [0, 1, 3]);
}

// ---- Parameter sets ----------------------------------------------------------------------------

#[test]
fn a_parameter_set_holds_from_where_it_stands() {
    // The PPS changes its SPS, and the size with it, only behind the last picture.
    let big = Sps {
        id: 1,
        size: (128, 128),
        ..SPS
    };
    let mut data = stream(&SPS, &[idr(), p(1, &[-1])]);
    data.extend(big.nal());
    data.extend(pps(0, 1));
    assert_eq!(index_of(&data).width, 64);
    data.extend(idr().nal());
    assert_refused(&data, "a change of frame size within a stream");
}

#[test]
fn the_frame_rate_and_the_colour_are_those_of_the_headers() {
    let with = |vui| Sps { vui, ..SPS };
    let rate = |num, den| Some(Rational { num, den });
    let of = |sps: Sps| index_of(&[vps(1, 50), stream(&sps, &[idr()])].concat());

    let ix = of(with(Some((true, 9, false, Some((1001, 30_000))))));
    assert_eq!(ix.frame_rate, rate(30_000, 1001));
    assert_eq!(ix.color.matrix, Matrix::Bt2020);
    assert!(ix.color.full_range);
    // Some encoders give it only in the video parameter set.
    let ix = of(with(Some((false, 2, false, None))));
    assert_eq!(ix.frame_rate, rate(50, 1));
    assert_eq!(ix.color.matrix, Matrix::Bt601);
    assert_eq!(of(SPS).frame_rate, rate(50, 1));
    assert_eq!(index_of(&stream(&SPS, &[idr()])).frame_rate, None);
    assert_eq!(
        of(with(Some((false, 2, false, Some((0, 25)))))).frame_rate,
        None
    );
}

#[test]
fn a_change_of_format_is_refused() {
    let other = Sps { id: 1, ..SPS };
    let coloured = |matrix, full_range| Sps {
        vui: Some((full_range, matrix, false, None)),
        ..other
    };
    for (other, what) in [
        (
            Sps {
                size: (64, 64),
                ..other
            },
            "frame size",
        ),
        (
            Sps {
                crop: (1, 0),
                ..other
            },
            "frame size",
        ),
        (
            Sps {
                depths: (10, 10),
                ..other
            },
            "bit depth",
        ),
        (Sps { chroma: 3, ..other }, "chroma format"),
        (coloured(1, false), "colour"),
        (coloured(2, true), "colour"),
    ] {
        let mut data = stream(&SPS, &[idr()]);
        // It may be there. Only using it is a change.
        data.extend(other.nal());
        data.extend(pps(1, 1));
        assert_eq!(index_of(&data).frame_count(), 1);
        data.extend(Slice { pps: 1, ..idr() }.nal());
        assert_refused(&data, &format!("a change of {what} within a stream"));
    }
    // What is refused from the start is so later, too.
    let fields = Sps {
        vui: Some((false, 2, true, None)),
        ..other
    };
    for (later, what) in [(fields, "fields"), (coloured(8, false), "colour")] {
        let rest = [pps(1, 1), Slice { pps: 1, ..idr() }.nal()].concat();
        let data = [stream(&SPS, &[idr()]), later.nal(), rest].concat();
        assert_refused(&data, what);
    }
    // BT.601 in other words.
    let same = [coloured(6, false).nal(), pps(1, 1)].concat();
    let data = [
        stream(&SPS, &[idr()]),
        same,
        Slice { pps: 1, ..idr() }.nal(),
    ]
    .concat();
    assert_eq!(index_of(&data).frame_count(), 2);
    // The same frames, coded with another margin.
    let wider = Sps {
        id: 1,
        size: (80, 96),
        crop: (8, 0),
        ..SPS
    };
    let data = [stream(&SPS, &[idr()]), stream(&wider, &[idr()])].concat();
    assert_eq!(index_of(&data).frame_count(), 2);
}

#[test]
fn every_sps_in_use_is_checked_against_the_limits() {
    let big = Sps {
        size: (3200, 1600),
        ..SPS
    };
    let limits = Limits::with_max_size(1920, 1080);
    let too_large = Err(VideoError::TooLarge {
        width: 3200,
        height: 1600,
    });
    let run = |data: &[u8]| index(data, VideoCodec::Hevc, &limits).map(|ix| ix.frame_count());
    assert_eq!(run(&stream(&big, &[idr()])), too_large);
    let later = [stream(&SPS, &[idr()]), stream(&big, &[idr()])].concat();
    assert_eq!(run(&later), too_large);
    // Cropped to something small it is still large to decode.
    let cropped = Sps {
        crop: (1500, 700),
        ..big
    };
    assert_eq!(run(&stream(&cropped, &[idr()])), too_large);
    // 1080 lines are coded as 1088, and decoded within the same limits.
    let hd = clip("hevc/hevc_hd.hevc").data;
    assert_eq!(run(&hd), Ok(10));
    let mut frames = 0;
    hevc::decode_stream(&hd, &limits, &mut |_| {
        frames += 1;
        Ok(())
    })
    .unwrap();
    assert_eq!(frames, 10);
    let narrow = Limits::with_max_size(1919, 1080);
    assert!(index(&hd, VideoCodec::Hevc, &narrow).is_err());
}

#[test]
fn what_is_not_supported_is_refused_by_name() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let file = "../../test/files/video/hevc/upstream/unsupported_422_x265_64x64.h265";
    assert_refused(&std::fs::read(dir.join(file)).unwrap(), "4:2:2");

    let refused = |sps: Sps, what| assert_refused(&stream(&sps, &[idr()]), what);
    refused(Sps { chroma: 0, ..SPS }, "monochrome");
    refused(Sps { chroma: 2, ..SPS }, "4:2:2");
    refused(
        Sps {
            depths: (16, 16),
            ..SPS
        },
        "bit depth above 12",
    );
    refused(
        Sps {
            depths: (8, 10),
            ..SPS
        },
        "differ for luma and chroma",
    );
    let vui = |matrix, fields| Some((false, matrix, fields, None));
    refused(
        Sps {
            vui: vui(1, true),
            ..SPS
        },
        "fields",
    );
    // The samples are no secret, only their colours.
    let full = Sps { chroma: 3, ..SPS };
    for (matrix, what) in [(0, "RGB"), (8, "YCgCo"), (10, "constant luminance")] {
        let vui = vui(matrix, false);
        let ix = index_of(&stream(&Sps { vui, ..full }, &[idr()]));
        assert_eq!(ix.color.matrix, Matrix::Other(matrix));
        let error = ix.color.matrix.supported(ix.chroma).unwrap_err();
        assert!(error.to_string().contains(what), "{error}");
    }
    assert_eq!(
        index_of(&stream(&full, &[idr()])).chroma,
        ChromaFormat::Yuv444
    );
}

/// A set that asks for something we don't have can be a damaged copy of the one before it.
#[test]
fn damage_is_not_taken_for_an_unsupported_tool() {
    let mut data = stream(&SPS, &[idr(), p(1, &[-1])]);
    data.extend(Sps { chroma: 2, ..SPS }.nal());
    data.extend(p(2, &[-1]).nal());
    assert_eq!(order(&index_of(&data)), [0, 1, 2]);
}

// ---- Damage ------------------------------------------------------------------------------------

#[test]
fn a_stream_cut_inside_a_header_keeps_its_last_picture() {
    let data = stream(&SPS, &[idr(), p(1, &[-1]), p(2, &[-1])]);
    let last = data.len() - p(2, &[-1]).nal().len();
    for end in last + 5..data.len() {
        let ix = index_of(&data[..end]);
        assert_eq!(order(&ix), [0, 1, 2], "cut at {end}");
        assert!(!ix.units[2].keyframe);
    }
    assert!(index_of(&data[..last + 6]).units[2].is_headless());
    // Nothing is left of it but the start code.
    assert_eq!(index_of(&data[..last + 4]).frame_count(), 2);
}

/// Display order: I0 B1 B2 P3 B4 B5 P6, and so on.
fn with_b_pictures() -> Vec<Slice> {
    let mut pictures = vec![idr()];
    for n in 0..4 {
        pictures.push(p(3 * n + 3, &[-3]));
        pictures.push(b(3 * n + 1, &[-1, 2]));
        pictures.push(b(3 * n + 2, &[-2, 1]));
    }
    pictures
}

#[test]
fn a_picture_with_an_unreadable_header_stays_in_its_place() {
    let pictures = with_b_pictures();
    let sound = index_of(&stream(&SPS, &pictures));
    for hurt in 0..pictures.len() {
        let mut data = stream(&SPS, &[]);
        for (n, slice) in pictures.iter().enumerate() {
            data.extend(if n == hurt {
                slice.unreadable()
            } else {
                slice.nal()
            });
        }
        let ix = index_of(&data);
        assert_eq!(order(&ix), order(&sound), "{hurt}");
        assert!(ix.units[hurt].is_headless());
        assert!(!ix.units[hurt].keyframe);
        assert!(ix.units[hurt].reference, "it may be one");
        // All that predict from it directly.
        let expected = match (hurt, hurt % 3) {
            // The next P picture and the two B pictures between them.
            (0, _) => 3,
            // The last one has only the two B pictures before it.
            (10, _) => 2,
            (_, 1) => 5,
            _ => 0,
        };
        assert_eq!(lost(&ix).len(), expected, "{hurt}");
    }
}

/// However many there are in a row, they stay behind the pictures in front of them. Then a decoder
/// need not hold those either.
#[test]
fn many_unreadable_pictures_stay_in_their_place() {
    // A keyframe, and then always the later picture first.
    let picture = |n: i32| match n {
        0 => idr(),
        n if n % 2 == 1 => p(n + 1, &[-2]),
        n => b(n - 1, &[-1, 1]),
    };
    for count in [1, 31, 32, 33, 34, 40, 1000] {
        let mut data = stream(&SPS, &[]);
        (0..7).for_each(|n| data.extend(picture(n).nal()));
        (0..count).for_each(|_| data.extend(p(7, &[-1]).unreadable()));
        (7..11).for_each(|n| data.extend(picture(n).nal()));
        let ix = index_of(&data);
        let found = order(&ix);
        assert_eq!(found[..7], [0, 2, 1, 4, 3, 6, 5], "{count}");
        // The last ones may also be right in front of the next reference picture.
        let (unread, last) = found[7..].split_at(count);
        assert!(unread.iter().all(|&n| n >= 7), "{count}: {unread:?}");
        assert!(last[1] < last[0] && last[0] < last[3] && last[3] < last[2]);
        assert_eq!(most_held(&ix), 2, "{count}");
    }
    // Behind every picture.
    let mut data = stream(&SPS, &[idr()]);
    for n in 1..200 {
        (0..33).for_each(|_| data.extend(p(n, &[-1]).unreadable()));
        data.extend(p(n, &[-1]).nal());
    }
    let ix = index_of(&data);
    assert!(order(&ix).into_iter().eq(0..ix.frame_count()));
    assert_eq!(most_held(&ix), 1);
}

/// How many readable pictures a decoder holds at most until their turn to be shown.
fn most_held(ix: &VideoIndex) -> usize {
    let (mut waiting, mut next, mut most) = (BTreeMap::new(), 0, 0);
    for unit in &ix.units {
        waiting.insert(unit.display_index, !unit.is_headless());
        most = most.max(waiting.values().filter(|&&readable| readable).count());
        while waiting.remove(&next).is_some() {
            next += 1;
        }
    }
    most
}

/// They are no frames, but a file may have counted them.
#[test]
fn what_is_left_out_is_told() {
    let cra = || slice(CRA, 5, &[-4]);
    let rasl = |poc| slice(RASL_N, poc, &[-3, 1]);
    let told = |slices: &[Slice]| {
        let ix = index_of(&stream(&SPS, slices));
        (ix.frame_count(), ix.leading_pictures_left_out())
    };
    assert_eq!(told(&[idr(), p(1, &[-1])]), (2, 0));
    assert_eq!(told(&[cra(), rasl(4), rasl(3), p(6, &[-1])]), (2, 2));
    // Those of a later keyframe have what they need.
    let later = [idr(), p(1, &[-1]), cra(), rasl(4), p(6, &[-1])];
    assert_eq!(told(&later), (5, 0));
    // These don't, but the stream doesn't start here.
    let spliced = [idr(), p(1, &[-1]), slice(BLA, 5, &[-4]), rasl(4)];
    assert_eq!(told(&spliced), (3, 0));
    // Damage is no such reason: the third of four pictures with one bit of its type changed,
    let flipped = |poc| slice(RASL_N, poc, &[-1]);
    assert_eq!(told(&[idr(), p(1, &[-1]), flipped(2), p(3, &[-2])]), (3, 0));
    // a lost CRA picture, which takes two others with it,
    let lost = [idr(), p(1, &[-1]), rasl(4), rasl(3), p(6, &[-5])];
    assert_eq!(told(&lost), (3, 0));
    // and pictures that are not shown before the keyframe, or follow one that isn't.
    assert_eq!(told(&[cra(), rasl(4), flipped(6), p(7, &[-2])]), (2, 1));
    assert_eq!(told(&[cra(), rasl(4), p(6, &[-1]), flipped(3)]), (2, 1));
    assert_eq!(told(&[p(1, &[-1]), cra(), rasl(4)]).1, 0);

    let whole = stream(&SPS, &[idr(), p(1, &[-1])]);
    assert!(!index_of(&whole).has_trailer());
    let damaged = p(2, &[-1]).nal();
    let damaged = [&damaged[..3], &[damaged[3] | 0x80], &damaged[4..]].concat();
    let ix = index_of(&[&whole[..], &damaged].concat());
    assert_eq!((ix.frame_count(), ix.has_trailer()), (2, true));
    // Not at the end.
    let ix = index_of(&[&whole[..], &damaged, &p(3, &[-1]).nal()].concat());
    assert_eq!((ix.frame_count(), ix.has_trailer()), (4, false));
    // A last picture whose start code is damaged is lost without it.
    let damaged = [&[0, 1, 1][..], &p(2, &[-1]).nal()[3..]].concat();
    let ix = index_of(&[&whole[..], &damaged].concat());
    assert_eq!((ix.frame_count(), ix.has_trailer()), (2, false));
}

#[test]
fn an_unreadable_slice_belongs_to_its_picture() {
    let parts = |slice: Slice| [slice, slice.at(4), slice.at(8)];
    let slices = [parts(idr()), parts(p(1, &[-1])), parts(p(2, &[-1]))].concat();
    for hurt in 0..9 {
        let mut data = stream(&SPS, &[]);
        for (n, slice) in slices.iter().enumerate() {
            data.extend(if n == hurt {
                slice.unreadable()
            } else {
                slice.nal()
            });
        }
        let ix = index_of(&data);
        assert_eq!(order(&ix), [0, 1, 2], "{hurt}");
        assert!(ix.units.iter().all(|u| !u.is_headless()), "{hurt}");
        assert_eq!(keyframes(&ix), [0], "{hurt}");
    }
}

#[test]
fn a_stream_that_does_not_begin_with_a_keyframe_is_covered() {
    let pictures = [p(5, &[-1]), p(6, &[-1]), idr(), p(1, &[-1])];
    let ix = index_of(&stream(&SPS, &pictures));
    assert_eq!(order(&ix), [0, 1, 2, 3]);
    assert_eq!(keyframes(&ix), [2]);
    assert_eq!(lost(&ix), [0]);
    assert_eq!(ix.segments.len(), 2);
}

#[test]
fn a_lost_idr_does_not_mix_two_sequences() {
    let first = with_b_pictures();
    // The second sequence has lost its IDR picture, without a trace or with one.
    let second = &first[1..];
    for unreadable in [false, true] {
        let mut data = stream(&SPS, &first);
        if unreadable {
            data.extend(idr().unreadable());
        }
        data.extend(second.iter().flat_map(Slice::nal));
        let ix = index_of(&data);
        let order = order(&ix);
        assert_eq!(
            order.len(),
            first.len() + second.len() + usize::from(unreadable)
        );
        let (before, after) = order.split_at(first.len());
        assert!(before.iter().max() < after.iter().min(), "{order:?}");
    }
}

#[test]
fn no_video_is_an_error() {
    for data in [
        &[][..],
        &[0; 100],
        &SPS.nal(),
        &stream(&SPS, &[]),
        &clip("mpeg2/ipb_closed.m2v").data,
    ] {
        assert!(try_index(data).is_err(), "{} bytes", data.len());
    }
}

#[test]
fn damaged_streams_give_a_sound_index_or_an_error() {
    let check = |data: &[u8]| {
        if let Ok(ix) = try_index(data) {
            assert_units_hold(&ix, data.len());
        }
    };
    let dir =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../test/files/video/hevc/upstream");
    let mut seeds = vec![stream(&SPS, &with_b_pictures())];
    for dir in [dir.join("fuzz"), dir] {
        for file in std::fs::read_dir(dir).unwrap() {
            let path = file.unwrap().path();
            if path.is_file() {
                seeds.push(std::fs::read(path).unwrap());
            }
        }
    }
    assert!(seeds.len() > 70);
    let mut state = 0x2545_F491u32;
    let mut random = |below: usize| {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        state as usize % below
    };
    for seed in &seeds {
        check(seed);
        let headers = seed.len().min(400);
        for round in 0..40 {
            let mut data = seed.clone();
            for _ in 0..=random(3) {
                // Mostly in the headers at the start.
                let at = random(if round % 4 == 0 { seed.len() } else { headers });
                match random(3) {
                    0 => data[at] ^= 1 << random(8),
                    1 => data[at] = random(256) as u8,
                    _ => {
                        let end = (at + random(40)).min(data.len());
                        data.drain(at.min(end)..end);
                        data.resize(seed.len(), 0);
                    }
                }
            }
            check(&data);
        }
    }
}
