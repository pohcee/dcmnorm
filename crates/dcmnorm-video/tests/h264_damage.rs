//! What damaged H.264 streams decode to: which frames are marked, why, and that the others are
//! right.
#![cfg(feature = "video-h264")]

mod common;

use std::ops::Range;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use common::h264::{b, i, idr, p, pps, pps_with, recovery, Slice, Sps, SPS};
use common::{clip, cut, hash, is_damaged, manifest, one, run, Random};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{
    decode_segment, index, Frame, FrameStatus, Limits, Samples, VideoCodec, VideoError,
};

/// Damage must not make the pictures of a small stream large.
fn limits() -> Limits {
    Limits::with_max_size(512, 512)
}

fn decode(stream: &[u8]) -> Result<Vec<Frame>, VideoError> {
    let ix = index(stream, VideoCodec::H264, &limits())?;
    let (frames, result) = run(stream, &ix, 0..ix.frame_count());
    result?;
    assert_eq!(frames.len(), ix.units.len());
    Ok(frames.into_iter().map(|(_, frame)| frame).collect())
}

/// The frames, which must also come out so when each is decoded alone.
fn all_frames(stream: &[u8]) -> Vec<Frame> {
    let frames = decode(stream).unwrap();
    let ix = index(stream, VideoCodec::H264, &limits()).unwrap();
    for (n, frame) in frames.iter().enumerate() {
        assert!(one(stream, &ix, n as u32) == *frame, "frame {n} alone");
    }
    frames
}

/// The bare stream of a clip.
fn bare(name: &str) -> Vec<u8> {
    let track = clip(name).data;
    let track = elementary_stream(&track, VideoCodec::H264).unwrap();
    track.stream.into_owned()
}

/// Why each frame is damaged, "" for a good one.
fn reasons(frames: &[Frame]) -> Vec<&str> {
    frames
        .iter()
        .map(|f| match &f.status {
            FrameStatus::Good => "",
            FrameStatus::Damaged(reason) => reason.as_str(),
        })
        .collect()
}

/// Checks which frames are damaged, and for a part of the reason that each gives.
#[track_caller]
fn assert_reasons(stream: &[u8], expected: &[&str]) -> Vec<Frame> {
    let frames = all_frames(stream);
    let found = reasons(&frames);
    assert_eq!(found.len(), expected.len(), "{found:?}");
    for (n, (found, expected)) in found.iter().zip(expected).enumerate() {
        let fits = found.contains(expected) && found.is_empty() == expected.is_empty();
        assert!(fits, "frame {n}: {found:?}, not {expected:?}");
    }
    frames
}

/// NAL units with their start codes.
fn nals(stream: &[u8]) -> Vec<Range<usize>> {
    let codes = (0..stream.len()).filter(|&at| stream[at..].starts_with(&[0, 0, 1]));
    let starts: Vec<usize> = codes
        .map(|at| at - usize::from(at > 0 && stream[at - 1] == 0))
        .chain([stream.len()])
        .collect();
    starts.windows(2).map(|w| w[0]..w[1]).collect()
}

/// The header byte of a NAL unit.
fn header(nal: &[u8]) -> u8 {
    nal[nal.iter().position(|&b| b == 1).unwrap() + 1]
}

fn is_slice(nal: &[u8]) -> bool {
    matches!(header(nal) & 0x1F, 1 | 5)
}

// ---- Clips -------------------------------------------------------------------------------------

#[test]
fn the_damaged_clips_mark_the_frames_of_the_manifest() {
    let all = manifest().into_iter().filter(|e| e["codec"] == "h264");
    let damaged = all.filter(|e| !e["damaged_frames"].as_array().unwrap().is_empty());
    let damaged: Vec<_> = damaged.collect();
    assert_eq!(damaged.len(), 4);
    for entry in damaged {
        let name = entry["file"].as_str().unwrap();
        let frames = all_frames(&bare(name));
        let hashes = entry["decoded_sha256"].as_array().unwrap();
        assert_eq!(frames.len(), hashes.len(), "{name}");
        let marked = frames.iter().enumerate().filter(|(_, f)| is_damaged(f));
        let marked: Vec<usize> = marked.map(|(n, _)| n).collect();
        assert_eq!(
            serde_json::json!(marked),
            entry["damaged_frames"],
            "{name}: {:?}",
            reasons(&frames)
        );
        for (n, (frame, expected)) in frames.iter().zip(hashes).enumerate() {
            if !is_damaged(frame) {
                assert!(hash(frame) == *expected, "{name} frame {n}");
            }
        }
    }
}

/// Every unit of a clip once removed, references and others.
#[test]
fn a_lost_picture_damages_only_what_is_predicted_from_it() {
    for name in ["h264/h264_one_keyframe.h264", "h264/h264_mbaff.h264"] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let ix = index(&stream, VideoCodec::H264, &limits()).unwrap();
        let (mut references, mut others) = (0, 0);
        for (n, unit) in ix.units.iter().enumerate().skip(1) {
            let shown = unit.display_index as usize;
            let lost = cut(&stream, unit.offset..unit.offset + unit.len);
            let frames = decode(&lost).unwrap();
            assert_eq!(frames.len() + 1, plain.len());
            let left = plain.iter().enumerate().filter(|(n, _)| *n != shown);
            for (frame, (_, plain)) in frames.iter().zip(left) {
                let right = frame.planes == plain.planes;
                assert!(right || is_damaged(frame), "{name}: unit {n} lost");
            }
            let damaged = frames.iter().filter(|f| is_damaged(f)).count();
            if !unit.reference {
                assert_eq!(damaged, 0, "{name}: unit {n} lost");
                others += 1;
            } else if !unit.keyframe && ix.units.get(n + 1).is_some_and(|u| !u.keyframe) {
                assert!(damaged > 0, "{name}: unit {n} lost");
                references += 1;
            }
        }
        assert!(references > 5 && others > 5, "{references} {others}");
    }
}

#[test]
fn a_lost_slice_damages_its_picture() {
    for (name, per_picture) in [("h264/h264_slices.h264", 4), ("h264/h264_small.mp4", 1)] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let slices: Vec<_> = nals(&stream)
            .into_iter()
            .filter(|nal| is_slice(&stream[nal.clone()]))
            .collect();
        assert_eq!(slices.len(), per_picture * plain.len(), "{name}");
        for (n, slice) in slices.into_iter().enumerate() {
            let Ok(frames) = decode(&cut(&stream, slice)) else {
                assert_eq!(per_picture, 1);
                continue;
            };
            assert_good_is_right(&frames, &plain, &format!("{name}: slice {n} lost"));
            if per_picture > 1 {
                let found = reasons(&frames);
                let own = found
                    .iter()
                    .filter(|r| r.contains("macroblocks are missing"));
                assert_eq!(own.count(), 1, "{name}: slice {n} lost: {found:?}");
            }
        }
    }
}

/// How many good frames are none of `plain`, in the order of those.
fn wrong_but_good(frames: &[Frame], plain: &[Frame]) -> usize {
    let mut from = 0;
    let good = frames.iter().filter(|f| !is_damaged(f));
    good.filter(|frame| {
        let found = plain[from..].iter().position(|p| p.planes == frame.planes);
        from += found.map_or(0, |found| found + 1);
        found.is_none()
    })
    .count()
}

#[track_caller]
fn assert_good_is_right(frames: &[Frame], plain: &[Frame], what: &str) {
    assert_eq!(
        wrong_but_good(frames, plain),
        0,
        "{what}: {:?}",
        reasons(frames)
    );
}

/// The first group of pictures cut short, and then the keyframe of the next one lost in every way:
/// what follows must not be predicted from the pictures in front of it unnoticed. The frames are
/// compared with those of the whole stream, as decoding by segment can agree on a wrong picture.
#[test]
fn what_follows_a_lost_keyframe_is_not_taken_for_good() {
    for name in [
        "h264/h264_open_gop.h264",
        "h264/h264_cabac.h264",
        "h264/h264_mbaff.h264",
        "h264/h264_slices.h264",
    ] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let ix = index(&stream, VideoCodec::H264, &limits()).unwrap();
        let keys = ix.units.iter().enumerate().filter(|(_, u)| u.keyframe);
        let keys: Vec<usize> = keys.map(|(n, _)| n).collect();
        assert!(keys.len() > 1, "{name}");
        let key = &ix.units[keys[1]];
        for kept in 1..=keys[1] {
            let before = &stream[..ix.units[kept].offset];
            let after = &stream[key.offset + key.len..];
            let unit = &stream[key.offset..key.offset + key.len];
            let changed = |change: &dyn Fn(&mut [u8])| {
                let mut unit = unit.to_vec();
                for nal in nals(&unit) {
                    if is_slice(&unit[nal.clone()]) {
                        let at = nal.start + unit[nal].iter().position(|&b| b == 1).unwrap() + 1;
                        change(&mut unit[at..]);
                    }
                }
                unit
            };
            for (what, unit) in [
                ("gone", Vec::new()),
                ("no header", changed(&|nal| nal[1..9].fill(0))),
                ("another type", changed(&|nal| nal[0] = 0x75)),
                ("no IDR picture", changed(&|nal| nal[0] = 0x61)),
            ] {
                if (kept, what) == (1, "gone") {
                    // The next group goes on behind the first keyframe just as its own does, so
                    // nothing in the stream shows that there was another one.
                    continue;
                }
                let damaged = [before, &unit, after].concat();
                let what = format!("{name}, {kept} units and then the keyframe {what}");
                assert_good_is_right(&all_frames(&damaged), &plain, &what);
            }
        }
    }
}

/// A recording that was cut anywhere, and goes on somewhere else.
#[test]
fn joined_recordings_do_not_mix() {
    for name in ["h264/h264_small.mp4", "h264/h264_open_gop.h264"] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let ix = index(&stream, VideoCodec::H264, &limits()).unwrap();
        let sets = &stream[..nals(&stream)
            .into_iter()
            .find(|nal| is_slice(&stream[nal.clone()]))
            .unwrap()
            .start];
        for to in 1..ix.units.len() {
            for from in 0..ix.units.len() {
                if to.abs_diff(from) >= 30 {
                    // The order counts start over after 32 pictures, and may fit again.
                    continue;
                }
                let parts = [
                    &stream[..ix.units[to].offset],
                    sets,
                    &stream[ix.units[from].offset..],
                ];
                let frames = decode(&parts.concat()).unwrap();
                let right = |f: &&Frame| plain.iter().any(|p| p.planes == f.planes);
                let mut good = frames.iter().filter(|f| !is_damaged(f));
                assert!(
                    good.all(|f| right(&f)),
                    "{name}: {to} units, then from {from} on"
                );
            }
        }
    }
}

#[test]
fn what_may_follow_the_last_picture_is_no_damage() {
    let filler = [0, 0, 0, 1, 0x0C, 0xFF, 0xFF, 0x80];
    let (end_of_sequence, end_of_stream) = ([0, 0, 1, 0x0A], [0, 0, 1, 0x0B]);
    for name in ["h264/h264_small.mp4", "h264/h264_cavlc.h264"] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        for end in [
            &[0][..],
            &[0; 4096],
            &filler,
            &end_of_sequence,
            &end_of_stream,
            &[
                &filler[..],
                &[0; 100],
                &end_of_sequence,
                &end_of_stream,
                &[0; 9],
            ]
            .concat(),
            // cabac_zero_words, which make a slice longer.
            &[0, 0, 3, 0, 0, 3],
        ] {
            let frames = decode(&[&stream[..], end].concat()).unwrap();
            assert!(frames == plain, "{name}, then {end:?}");
        }
    }
}

// ---- Pictures of few macroblocks ---------------------------------------------------------------

/// A row of `width` macroblocks.
fn row(width: u32) -> Sps {
    Sps {
        size: (width, 1),
        ..SPS
    }
}

/// With DC prediction and without coefficients: 128 throughout.
const GREY: &[u32] = &[3, 0];

/// A slice of `count` grey macroblocks.
fn grey(slice: Slice, sps: &Sps, count: u32) -> Vec<u8> {
    slice.with(sps, |w| {
        for _ in 0..count {
            if slice.kind != common::h264::I {
                w.ue(0);
            }
            let offset = match slice.kind {
                common::h264::I => 0,
                common::h264::P => 5,
                _ => 23,
            };
            w.ue(GREY[0] + offset).ue(GREY[1]).se(0).ue(0);
        }
    })
}

fn at(slice: Slice, first_mb: u32) -> Slice {
    Slice { first_mb, ..slice }
}

#[test]
fn each_macroblock_belongs_to_one_slice() {
    let sps = row(4);
    let head = [sps.nal(), pps(0, 0)].concat();
    let key = grey(idr(0), &sps, 4);
    let missing = "macroblocks are missing";
    let half = |first_mb| grey(at(i(1, 2), first_mb), &sps, 2);
    for (what, slices, reason) in [
        ("two halves", [half(0), half(2)].concat(), ""),
        ("no end", half(0), "2 of 4 macroblocks are missing"),
        ("no start", half(2), missing),
        (
            "a hole",
            [half(0), grey(at(i(1, 2), 3), &sps, 1)].concat(),
            "1 of 4 macroblocks are missing",
        ),
        (
            "an overlap",
            [half(0), grey(at(i(1, 2), 1), &sps, 3)].concat(),
            "another slice",
        ),
        (
            "more than the picture holds",
            [half(0), grey(at(i(1, 2), 2), &sps, 3)].concat(),
            "goes on behind the last macroblock",
        ),
        (
            "a first macroblock outside",
            [half(0), half(2), grey(at(i(1, 2), 4), &sps, 1)].concat(),
            "",
        ),
    ] {
        println!("{what}");
        let after = grey(i(2, 4), &sps, 4);
        let stream = [&head[..], &key, &slices, &after].concat();
        if what == "a first macroblock outside" {
            assert!(is_damaged(&all_frames(&stream)[1]));
            continue;
        }
        assert_reasons(&stream, &["", reason, ""]);
    }
}

/// A run of skipped macroblocks can end the picture but not go past it.
#[test]
fn skipped_macroblocks_end_with_the_picture() {
    let sps = row(4);
    let start = [sps.nal(), pps(0, 0), grey(idr(0), &sps, 4)].concat();
    let skip = |count| p(1, 2).with(&sps, |w| _ = w.ue(count));
    for (count, reason) in [
        (4, ""),
        (3, "1 of 4 macroblocks are missing"),
        (5, "goes on behind the last macroblock"),
        (4000, "goes on behind the last macroblock"),
    ] {
        assert_reasons(&[&start[..], &skip(count)].concat(), &["", reason]);
    }
}

#[test]
fn a_missing_field_is_noticed() {
    let sps = Sps {
        interlaced: true,
        size: (2, 1),
        ..SPS
    };
    let head = [sps.nal(), pps(0, 0)].concat();
    let field = |slice: Slice, bottom| {
        let slice = Slice {
            field: Some(bottom),
            ..slice
        };
        grey(slice, &sps, 2)
    };
    let other = Slice {
        nal_type: 1,
        ..i(0, 1)
    };
    let first = [field(idr(0), false), field(other, true)].concat();
    let missing = "one of its fields is missing";
    for (what, second, expected) in [
        (
            "whole",
            [field(i(1, 4), false), field(i(1, 5), true)].concat(),
            ["", "", ""],
        ),
        ("no bottom", field(i(1, 4), false), ["", missing, ""]),
        ("no top", field(i(1, 5), true), ["", missing, ""]),
    ] {
        println!("{what}");
        let last = [field(i(2, 8), false), field(i(2, 9), true)].concat();
        assert_reasons(&[&head[..], &first, &second, &last].concat(), &expected);
    }
    // Also at the end, where nothing comes that could be the second one.
    let stream = [&head[..], &first, &field(i(1, 4), false)].concat();
    assert_reasons(&stream, &["", missing]);
}

const ONE: (u32, u32) = (1, 1);

fn colour(frame: &Frame) -> u8 {
    match &frame.planes[0].samples {
        Samples::U8(samples) => samples[0],
        _ => panic!("8 bits"),
    }
}

/// Pictures 10, 20 and 30, of which the second gets lost; then one that copies `reference`.
#[test]
fn a_jump_of_frame_num_damages_what_uses_the_missing_picture() {
    for gaps_allowed in [false, true] {
        let sps = Sps {
            size: ONE,
            gaps_allowed,
            ..SPS
        };
        let start = [sps.nal(), pps(0, 0), idr(0).flat(&sps, 10)].concat();
        let copy = |reference| {
            let slice = Slice {
                active: [3, 1],
                ..p(3, 6)
            };
            slice.copy(&sps, reference)
        };
        for (reference, reason) in [
            (0, ""),
            (1, "missing from the stream"),
            // If no gaps are allowed, nobody knows what the lost picture did to the older ones.
            (
                2,
                if gaps_allowed {
                    ""
                } else {
                    "missing from the stream"
                },
            ),
        ] {
            let lost = [start.clone(), i(2, 4).flat(&sps, 30), copy(reference)].concat();
            // Picture 30 doesn't depend on what is lost.
            let frames = assert_reasons(&lost, &["", "", reason]);
            if reason.is_empty() {
                assert_eq!(colour(&frames[2]), [30, 20, 10][reference as usize]);
            }
            let whole = [
                start.clone(),
                i(1, 2).flat(&sps, 20),
                i(2, 4).flat(&sps, 30),
            ];
            let whole = [&whole.concat()[..], &copy(reference)].concat();
            let frames = assert_reasons(&whole, &["", "", "", ""]);
            assert_eq!(colour(&frames[3]), [30, 20, 10][reference as usize]);
        }
    }
}

/// Damage spreads along what is predicted, and ends at the next picture that isn't.
#[test]
fn damage_is_inherited_by_what_uses_it() {
    let sps = Sps { size: ONE, ..SPS };
    let cut_short = |slice: Slice| slice.with(&sps, |w| _ = w.ue(25));
    let stream = [
        sps.nal(),
        pps(0, 0),
        idr(0).flat(&sps, 10),
        cut_short(i(1, 2)),
        Slice {
            active: [2, 1],
            ..p(2, 8)
        }
        .copy(&sps, 0),
        // Between them, and of the first picture.
        Slice {
            active: [2, 2],
            ..b(3, 4)
        }
        .copy(&sps, 0),
        Slice {
            active: [3, 1],
            ..p(3, 10)
        }
        .copy(&sps, 2),
        Slice {
            active: [3, 1],
            ..p(4, 12)
        }
        .copy(&sps, 1),
        i(5, 14).flat(&sps, 60),
        p(6, 16).copy(&sps, 0),
    ]
    .concat();
    let frames = assert_reasons(
        &stream,
        &[
            "",
            "the slice at macroblock 0",
            "it is predicted from frame 3, which is damaged",
            "it is predicted from frame 1, which is damaged",
            "",
            "it is predicted from frame 3, which is damaged",
            "",
            "",
        ],
    );
    assert_eq!(colour(&frames[4]), 10);
}

/// A keyframe needs nothing, whatever was lost in front of it.
#[test]
fn a_keyframe_behind_a_loss_is_good() {
    let sps = Sps { size: ONE, ..SPS };
    let stream = [
        sps.nal(),
        pps(0, 0),
        idr(0).flat(&sps, 10),
        common::h264::recovery(0, true, false),
        i(5, 10).flat(&sps, 20),
        p(6, 12).copy(&sps, 0),
    ]
    .concat();
    let ix = index(&stream, VideoCodec::H264, &limits()).unwrap();
    assert!(ix.units[1].keyframe && ix.units[1].lost_references());
    let frames = assert_reasons(&stream, &["", "", ""]);
    assert_eq!(colour(&frames[2]), 20);
}

/// Intra prediction from samples that aren't there is no valid coding, and neither are numbers
/// without a meaning.
#[test]
fn what_the_standard_forbids_is_damage() {
    let sps = row(2);
    let head = [sps.nal(), pps(0, 0)].concat();
    // Intra_16x16 with a prediction mode, the chroma's mode and a change of QP.
    let coded = |mode: u32, chroma: u32, qp: i32| {
        idr(0).with(&sps, |w| {
            _ = w.ue(1 + mode).ue(chroma).se(qp).ue(0);
            _ = w.ue(3).ue(0).se(0).ue(0);
        })
    };
    for (what, slice, reason) in [
        ("DC", coded(2, 0, 0), ""),
        ("vertical", coded(0, 0, 0), "intra prediction"),
        ("horizontal", coded(1, 0, 0), "intra prediction"),
        ("plane", coded(3, 0, 0), "intra prediction"),
        ("horizontal chroma", coded(2, 1, 0), "intra prediction"),
        ("vertical chroma", coded(2, 2, 0), "intra prediction"),
        ("plane chroma", coded(2, 3, 0), "intra prediction"),
        ("no such chroma mode", coded(2, 4, 0), "intra"),
        ("a QP far off", coded(2, 0, 100), "mb_qp_delta"),
    ] {
        println!("{what}");
        assert_reasons(&[&head[..], &slice].concat(), &[reason]);
    }
}

/// The parameter sets are in force from the first slice behind them, not from the first one whose
/// header can be read.
#[test]
fn a_picture_may_start_with_a_slice_that_is_not_decoded() {
    let sps = row(2);
    let half = grey(at(idr(0), 1), &sps, 1);
    let after = grey(idr(1), &sps, 2);
    let sets = [sps.nal(), pps(0, 0)].concat();
    let unread = [&sets[..], &idr(0).unreadable(&sps), &half, &after].concat();
    assert_reasons(&unread, &["cannot be read", ""]);

    // One of a redundant picture is out of place in front, but does no harm.
    let numbered = |n, count| {
        let slice = Slice {
            redundant: Some(count),
            ..idr(n)
        };
        grey(slice, &sps, 2)
    };
    let sets = [sps.nal(), pps_with(0, 0, 0, true)].concat();
    let redundant = [&sets[..], &numbered(0, 1), &numbered(0, 0), &numbered(1, 0)].concat();
    assert_reasons(&redundant, &["", ""]);
}

/// Behind the end of a sequence or of the stream comes an IDR picture. Any other shows that it was
/// lost, also when the numbers fit.
#[test]
fn only_an_idr_picture_follows_the_end_of_a_sequence() {
    let sps = Sps { size: ONE, ..SPS };
    let start = [sps.nal(), pps(0, 0), idr(0).flat(&sps, 10)].concat();
    let rest = [p(1, 2).copy(&sps, 0), p(2, 4).copy(&sps, 0)].concat();
    let next = idr(1).flat(&sps, 20);
    assert_reasons(&[&start[..], &rest].concat(), &["", "", ""]);
    for end in [[0, 0, 1, 0x0A], [0, 0, 1, 0x0B]] {
        let sound = [&start[..], &end, &next, &rest].concat();
        assert_reasons(&sound, &["", "", "", ""]);
        let lost = [&start[..], &end, &rest].concat();
        let missing = "missing from the stream";
        assert_reasons(&lost, &["", missing, "predicted from frame 1"]);
        // Only its header is lost.
        let unread = [&start[..], &end, &idr(1).unreadable(&sps), &rest].concat();
        assert_reasons(
            &unread,
            &[
                "",
                "lost or cannot be read",
                missing,
                "predicted from frame 2",
            ],
        );
    }
}

/// No two frames between two IDR pictures have the same order count. So one was lost between them.
#[test]
fn an_order_count_that_comes_again_shows_a_lost_keyframe() {
    let sps = Sps { size: ONE, ..SPS };
    let between = Slice {
        kind: common::h264::I,
        ..b(1, 2)
    };
    let stream = [
        sps.nal(),
        pps(0, 0),
        idr(0).flat(&sps, 10),
        between.flat(&sps, 20),
        // The first one behind another IDR picture.
        p(1, 2).copy(&sps, 0),
        i(2, 4).flat(&sps, 30),
        p(3, 6).copy(&sps, 0),
    ];
    let missing = "missing from the stream";
    let frames = decode(&stream.concat()).unwrap();
    let damaged: Vec<&str> = reasons(&frames)
        .into_iter()
        .filter(|r| !r.is_empty())
        .collect();
    assert_eq!(frames.len(), 5);
    assert!(
        damaged.len() == 1 && damaged[0].contains(missing),
        "{damaged:?}"
    );
}

/// The work for a slice must not grow with those before it, nor must one be prepared in vain.
#[test]
fn very_many_repeated_slices_take_no_time() {
    let sps = Sps {
        refs: 16,
        interlaced: true,
        ..row(4)
    };
    let mut head = [sps.nal(), pps(0, 0)].concat();
    let field = |slice: Slice, bottom| Slice {
        field: Some(bottom),
        ..slice
    };
    // All the fields that can be held, so that the lists are long.
    head.extend(grey(field(idr(0), false), &sps, 4));
    head.extend(grey(field(p(0, 1), true), &sps, 4));
    for n in 1..16 {
        head.extend(grey(field(i(n, 4 * n as i32), false), &sps, 4));
        head.extend(grey(field(i(n, 4 * n as i32 + 1), true), &sps, 4));
    }
    let slice = |first_mb, active| {
        let slice = Slice {
            active: [active; 2],
            ..at(field(b(0, 62), false), first_mb)
        };
        slice.with(&sps, |w| _ = w.ue(1))
    };
    // There is no macroblock type of this number.
    let bad = at(field(b(0, 62), false), 3);
    let bad = Slice {
        active: [32; 2],
        ..bad
    }
    .with(&sps, |w| _ = w.ue(0).ue(60));
    for (what, repeated) in [
        ("of macroblocks that are there", slice(1, 32)),
        ("that fail", bad),
    ] {
        let mut stream = head.clone();
        stream.extend(slice(0, 32));
        stream.extend(slice(1, 32));
        (0..100_000).for_each(|_| stream.extend(&repeated));
        let start = Instant::now();
        let frames = decode(&stream).unwrap();
        println!("{what}: {:?}", start.elapsed());
        assert_eq!(frames.len(), 17, "{what}");
        assert!(frames.iter().any(is_damaged));
        assert!(start.elapsed() < Duration::from_secs(20), "{what}");
    }
}

/// What stands in for a lost picture shows the latest reference. If that one is from before the
/// keyframe, it has to be decoded: the frame is damaged, but the same wherever decoding starts.
#[test]
fn a_gap_behind_a_recovery_point_shows_the_same_from_everywhere() {
    let sps = Sps { size: ONE, ..SPS };
    let key = Slice {
        ref_idc: 0,
        ..i(2, 4)
    };
    let stream = [
        sps.nal(),
        pps(0, 0),
        idr(0).flat(&sps, 10),
        i(1, 2).flat(&sps, 20),
        recovery(0, true, false),
        key.flat(&sps, 30),
        p(4, 8).copy(&sps, 0),
    ];
    let frames = assert_reasons(&stream.concat(), &["", "", "", "missing from the stream"]);
    assert_eq!(colour(&frames[3]), 20);
}

/// A parameter set with another number starts another picture, whether it is there or not.
#[test]
fn a_slice_whose_parameter_set_is_missing_is_noticed() {
    let sps = row(2);
    let half = |pps, first_mb| {
        let slice = Slice {
            pps,
            ..at(idr(0), first_mb)
        };
        grey(slice, &sps, 1)
    };
    let sets = [sps.nal(), pps(0, 0)].concat();
    let halves = [half(0, 0), half(1, 1)].concat();
    let missing = "1 of 2 macroblocks are missing";
    let with_it = [&sets[..], &pps(1, 0), &halves].concat();
    assert_reasons(&with_it, &[missing, missing]);
    let frames = all_frames(&[&sets[..], &halves].concat());
    assert!(frames.iter().all(is_damaged));
}

// ---- Every length ------------------------------------------------------------------------------

/// Cut anywhere, the frames before the cut are right and good, and the cut one is marked.
/// With several slices per picture and nothing between the pictures, what is left of the last one
/// goes to the picture before it.
#[test]
fn a_last_picture_without_a_readable_slice_is_noticed() {
    let stream = bare("h264/h264_slices.h264");
    let ix = index(&stream, VideoCodec::H264, &limits()).unwrap();
    let last = ix.units.last().unwrap().offset;
    let slices = nals(&stream[last..]).into_iter();
    let slices: Vec<_> = slices
        .filter(|n| is_slice(&stream[last..][n.clone()]))
        .collect();
    assert!(slices.len() > 1);
    let mut data = stream[..last].to_vec();
    for slice in &slices[1..] {
        let mut slice = stream[last..][slice.clone()].to_vec();
        let code = slice.iter().position(|&b| b == 1).unwrap() + 1;
        slice[code] |= 0x80;
        data.extend(slice);
    }
    assert!(all_frames(&data).iter().any(is_damaged));
}

#[test]
fn every_truncation_is_noticed() {
    for name in ["h264/h264_small.mp4"] {
        let stream = bare(name);
        let plain = decode(&stream).unwrap();
        let whole = index(&stream, VideoCodec::H264, &limits()).unwrap();
        // In these clips the last bytes of a picture are those of its last slice.
        let ends: Vec<usize> = whole.units.iter().map(|u| u.offset + u.len).collect();
        let slices = nals(&stream).into_iter();
        let first = slices
            .map(|nal| nal.start)
            .find(|&at| is_slice(&stream[at..]));
        for len in 0..stream.len() {
            let Ok(frames) = decode(&stream[..len]) else {
                // Not even a slice header.
                assert!(len < first.unwrap() + 16, "{name} cut to {len} bytes");
                continue;
            };
            let what = format!("{name} cut to {len} bytes");
            assert_good_is_right(&frames, &plain, &what);
            let damaged = frames.iter().filter(|f| is_damaged(f)).count();
            let complete = ends.iter().filter(|&&end| end <= len).count();
            assert_eq!(frames.len() - damaged, complete, "{what}");
        }
    }
}

// ---- Random damage -----------------------------------------------------------------------------

const SEED: u64 = 0x6832_3634_6463_6D07;
const MUTATIONS: u32 = 20_000;
const LIMIT: Duration = Duration::from_secs(2);

/// What each mutation does, in turn.
const KINDS: [&str; 12] = [
    "flip a bit",
    "change bytes",
    "cut bytes out",
    "repeat bytes",
    "cut the end off",
    "remove a slice",
    "remove a reference picture",
    "several changes",
    "start at a picture",
    "flip a bit of a PPS",
    "damage the last slice",
    "flip a bit of a slice header",
];

/// Streams of up to 17 KB: our own, and the reference encoder's with fields, long-term references,
/// weights, raw macroblocks and every way to count the order.
fn small_streams() -> Vec<(String, Vec<u8>)> {
    let folder = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../test/files/video/h264/upstream"
    );
    let files = std::fs::read_dir(folder).unwrap();
    let files = files.map(|file| file.unwrap().path());
    let mut streams: Vec<(String, Vec<u8>)> = files
        .filter(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("jm_")
        })
        .map(|path| (path.display().to_string(), std::fs::read(path).unwrap()))
        .collect();
    streams.sort();
    assert_eq!(streams.len(), 14);
    let ours = "h264/h264_small.mp4".to_string();
    streams.push((ours.clone(), bare(&ours)));
    streams.extend(
        crafted_streams()
            .into_iter()
            .map(|(name, s)| (name.into(), s)),
    );
    streams
}

/// What the streams above don't have, each picture of one colour: B fields, a PPS in front of each
/// picture, gaps that the stream allows between B pictures, and keyframes that are no IDR pictures.
fn crafted_streams() -> Vec<(&'static str, Vec<u8>)> {
    let sps = Sps {
        size: (1, 1),
        refs: 2,
        ..SPS
    };
    let allowed = Sps {
        gaps_allowed: true,
        ..sps.clone()
    };
    let interlaced = Sps {
        interlaced: true,
        ..sps.clone()
    };
    let set = pps(0, 0);

    // Groups of a reference and the two B pictures shown before it, which copy the one behind them
    // and the one in front.
    let groups = |set: &[u8], points: bool| {
        let mut out = [sps.nal(), pps(0, 0), idr(0).flat(&sps, 10)].concat();
        for n in 1..9u32 {
            let (number, poc) = (n % 16, (6 * n % 64) as i32);
            let colour = 10 + 25 * n as u8;
            let between = [
                b((number + 1) % 16, (poc + 62) % 64).copy(&sps, 0),
                b((number + 1) % 16, (poc + 60) % 64).flat(&sps, colour - 12),
            ];
            let reference = match n % 3 {
                0 => [
                    if points {
                        recovery(0, true, false)
                    } else {
                        vec![]
                    },
                    i(number, poc).flat(&sps, colour),
                ]
                .concat(),
                _ => p(number, poc).flat(&sps, colour),
            };
            out.extend([set, &reference, set, &between[0], set, &between[1]].concat());
        }
        out
    };
    let fields = {
        let sps = &interlaced;
        let pair = |slice: Slice, colour: Option<u8>| {
            let fields = [false, true].map(|bottom| {
                let field = Slice {
                    field: Some(bottom),
                    poc: slice.poc + i32::from(bottom),
                    ..slice
                };
                let first = Slice {
                    nal_type: if bottom { 1 } else { field.nal_type },
                    ..field
                };
                let second = first.kind == common::h264::I && slice.nal_type == 5 && bottom;
                let field = if second {
                    Slice {
                        kind: common::h264::P,
                        ..first
                    }
                } else {
                    first
                };
                match colour {
                    Some(colour) => field.flat(sps, colour + u8::from(bottom)),
                    None => field.copy(sps, 0),
                }
            });
            fields.concat()
        };
        let mut out = [sps.nal(), set.clone(), pair(idr(0), Some(10))].concat();
        for n in 1..9u32 {
            let poc = (8 * n % 64) as i32;
            out.extend(pair(p(n, poc), Some(10 + 25 * n as u8)));
            out.extend(pair(b(n + 1, (poc + 58) % 64), None));
            out.extend(pair(b(n + 1, (poc + 60) % 64), Some(20 * n as u8)));
            out.extend(pair(b(n + 1, (poc + 62) % 64), None));
        }
        out
    };
    // Each time a reference is left out, two more follow before the next B picture. Its default lists
    // wouldn't be known otherwise.
    let gaps = {
        let sps = &allowed;
        let mut out = [sps.nal(), set.clone(), idr(0).flat(sps, 10)].concat();
        let mut number = 0;
        for n in 1..13u32 {
            number += if n % 3 == 1 { 2 } else { 1 };
            let poc = (4 * n % 64) as i32;
            out.extend(p(number % 16, poc).flat(sps, 10 + 18 * n as u8));
            if n % 3 == 0 {
                out.extend(b((number + 1) % 16, (poc + 62) % 64).copy(sps, 0));
            }
        }
        out
    };
    vec![
        ("B fields", fields),
        ("a PPS for each picture", groups(&set, false)),
        ("allowed gaps", gaps),
        ("open GOPs", groups(&[], true)),
    ]
}

struct Small {
    name: String,
    stream: Vec<u8>,
    frames: Vec<Frame>,
    slices: Vec<Range<usize>>,
    /// Units that are references and no keyframes.
    references: Vec<Range<usize>>,
    sets: Vec<Range<usize>>,
}

fn mutate(small: &Small, kind: usize, random: &mut Random) -> Vec<u8> {
    let mut data = small.stream.clone();
    let at = random.below(data.len());
    let longest = 1 << random.below(12);
    let end = (at + 1 + random.below(longest)).min(data.len());
    match kind {
        0 => data[at] ^= 1 << random.below(8),
        1 => {
            for _ in 0..1 + random.below(8) {
                let at = random.below(data.len());
                data[at] = random.below(256) as u8;
            }
        }
        2 => drop(data.drain(at..end)),
        3 => {
            let run = data[at..end].to_vec();
            data.splice(end..end, run);
        }
        4 => data.truncate(at),
        5 => {
            data = cut(
                &data,
                small.slices[random.below(small.slices.len())].clone(),
            )
        }
        6 if small.references.is_empty() => {}
        6 => {
            let lost = small.references[random.below(small.references.len())].clone();
            data = cut(&data, lost);
        }
        8 => {
            let at = random.below(small.slices.len());
            let first = small.slices[0].start;
            data = cut(&data, first..small.slices[at].start);
        }
        9 => {
            let set = small.sets[random.below(small.sets.len())].clone();
            let at = set.start + 3 + random.below(set.len() - 3);
            data[at] ^= 1 << random.below(8);
        }
        10 => {
            let last = small.slices.last().unwrap().clone();
            let at = last.start + 4 + random.below(last.len() - 4);
            match random.below(3) {
                0 => data[at] ^= 1 << random.below(8),
                1 => data[at] = random.below(256) as u8,
                _ => drop(data.drain(at..(at + 1 + random.below(8)).min(last.end))),
            }
        }
        11 => {
            let slice = small.slices[random.below(small.slices.len())].clone();
            let code = data[slice.clone()].iter().position(|&b| b == 1).unwrap() + 1;
            let at = slice.start + code + random.below(5).min(slice.len() - code - 1);
            data[at] ^= 1 << random.below(8);
        }
        _ => {
            for _ in 0..2 + random.below(3) {
                if data.is_empty() {
                    break;
                }
                let changed = Small {
                    stream: data,
                    name: String::new(),
                    frames: Vec::new(),
                    slices: Vec::new(),
                    references: Vec::new(),
                    sets: Vec::new(),
                };
                data = mutate(&changed, random.below(5), random);
            }
        }
    }
    data
}

/// How many frames come out, how many of them damaged, and how many wrong but good.
fn try_mutation(small: &[Small], number: u32) -> [u32; 3] {
    let mut random = Random::new(SEED, number);
    let kind = number as usize % KINDS.len();
    let small = &small[number as usize / KINDS.len() % small.len()];
    let data = mutate(small, kind, &mut random);
    let Ok(ix) = index(&data, VideoCodec::H264, &limits()) else {
        return [0; 3];
    };
    // Whatever the index takes can be decoded.
    let frames = decode(&data).unwrap();
    // Alone and by segment each frame must be the same.
    for (n, frame) in frames.iter().enumerate() {
        assert!(one(&data, &ix, n as u32) == *frame, "frame {n} alone");
    }
    for (n, segment) in ix.segments.iter().enumerate() {
        let wanted = segment.frames.clone();
        let found = decode_segment(&data, &ix, n, wanted.clone()).unwrap();
        let same = found == frames[wanted.start as usize..wanted.end as usize];
        assert!(same, "segment {n}");
    }
    let wrong = match KINDS[kind] {
        // A whole picture may come twice, and is right each time.
        // Pictures in front of the first reference have nothing to count their order from.
        "repeat bytes" | "several changes" | "start at a picture" => {
            let right = |f: &&Frame| small.frames.iter().any(|p| p.planes == f.planes);
            let good = frames.iter().filter(|f| !is_damaged(f));
            good.filter(|f| !right(f)).count()
        }
        _ => wrong_but_good(&frames, &small.frames),
    };
    if matches!(kind, 5 | 6 | 8) {
        assert_eq!(
            wrong,
            0,
            "{}, {}: {:?}",
            small.name,
            KINDS[kind],
            reasons(&frames)
        );
    }
    let damaged = frames.iter().filter(|f| is_damaged(f)).count();
    [frames.len() as u32, damaged as u32, wrong as u32]
}

/// Set MUTATION to a number from a failure message to run that mutation alone.
#[test]
fn mutations_give_frames_or_errors() {
    let small = small_streams().into_iter().map(|(name, stream)| {
        let ix = index(&stream, VideoCodec::H264, &limits()).unwrap();
        let frames = decode(&stream).unwrap();
        assert!(!frames.iter().any(is_damaged), "{name}");
        let slices = nals(&stream).into_iter();
        let slices = slices
            .filter(|nal| is_slice(&stream[nal.clone()]))
            .collect();
        let sets = nals(&stream).into_iter();
        let sets = sets.filter(|nal| header(&stream[nal.clone()]) & 31 == 8);
        let sets = sets.collect();
        let references = ix.units.iter().filter(|u| u.reference && !u.keyframe);
        let references = references.map(|u| u.offset..u.offset + u.len).collect();
        Small {
            name,
            stream,
            frames,
            slices,
            references,
            sets,
        }
    });
    let small: Vec<Small> = small.collect();
    let only = std::env::var("MUTATION").ok().map(|n| n.parse().unwrap());
    let numbers: Range<u32> = only.map_or(0..MUTATIONS, |n: u32| n..n + 1);

    let next = AtomicU32::new(numbers.start);
    let totals = Mutex::new([[0u32; 3]; KINDS.len()]);
    let slowest = Mutex::new((Duration::ZERO, 0));
    let work = || loop {
        let number = next.fetch_add(1, Ordering::Relaxed);
        if !numbers.contains(&number) {
            return;
        }
        let begun = Instant::now();
        let outcome = std::panic::catch_unwind(|| try_mutation(&small, number));
        let counts = outcome.unwrap_or_else(|_| {
            panic!("mutation {number} fails; MUTATION={number} repeats it");
        });
        let total = &mut totals.lock().unwrap()[number as usize % KINDS.len()];
        (0..3).for_each(|i| total[i] += counts[i]);
        let mut slowest = slowest.lock().unwrap();
        *slowest = (*slowest).max((begun.elapsed(), number));
    };
    let workers = std::thread::available_parallelism().map_or(4, |n| n.get());
    std::thread::scope(|scope| {
        (0..workers).for_each(|_| _ = scope.spawn(work));
    });

    let (time, number) = *slowest.lock().unwrap();
    println!("slowest: {time:.1?}, mutation {number}");
    assert!(time < LIMIT, "mutation {number} takes {time:?}");
    println!(
        "{:28}{:>8}{:>9}{:>17}",
        "", "frames", "damaged", "wrong but good"
    );
    let totals = totals.into_inner().unwrap();
    for (kind, [frames, damaged, wrong]) in KINDS.iter().zip(totals) {
        println!("{kind:28}{frames:8}{damaged:9}{wrong:17}");
    }
    if numbers.len() > 1 {
        for [frames, damaged, _] in totals {
            // Otherwise most of them never reached the decoder, or did nothing to it.
            assert!(frames > MUTATIONS / 8 && damaged > frames / 20 && damaged < frames);
        }
    }
}

/// Fields, of which some are short-term and some long-term references, and some may be gone: the
/// count of those that are sure went below 0, and then there was no doubt about any. Found by random
/// streams; each of these slices is a header and one macroblock of a single value, or a copy.
#[test]
fn doubts_about_fields_of_both_kinds_of_reference_stay() {
    let flat = |head: &[u8], value: u8| [head, &[value; 384], &[0x80]].concat();
    let units: [Vec<u8>; 15] = [
        vec![0x67, 0x4D, 0, 0x28, 0xED, 0x32, 0x40],
        vec![0x68, 0xCE, 0x38, 0x80],
        vec![0x68, 0x53, 0x8E, 0x20],
        flat(&[0x45, 0x88, 0x84, 0x80, 0x21, 0xA0], 33),
        flat(&[0x41, 0x88, 0x86, 0x0A, 0x1A], 36),
        vec![0x41, 0x9A, 0x38, 0x43, 0xF8],
        vec![0x41, 0x9A, 0x30, 0x76, 0x7F, 0x80],
        flat(&[0x41, 0x9E, 0x50, 0x9A, 0x64, 0xAC, 0xEB, 0x83, 0x10], 79),
        vec![0x41, 0x9E, 0x58, 0xBA, 0x8D, 0xF8],
        flat(&[0x01, 0x9A, 0x70, 0x1B, 0x0F, 0x80], 102),
        flat(&[0x01, 0x9A, 0x78, 0x26, 0x1F], 105),
        flat(&[0x41, 0x9A, 0x71, 0x59, 0x87, 0xC0], 125),
        flat(&[0x41, 0x9A, 0x79, 0x76, 0x61, 0xF0], 128),
        flat(&[0x01, 0x9A, 0x90, 0xDF, 0x26, 0x1F], 148),
        vec![0x01, 0x9A, 0x98, 0xFB, 0xF8],
    ];
    let stream: Vec<u8> = units
        .iter()
        .flat_map(|unit| [&[0, 0, 0, 1], &unit[..]].concat())
        .collect();
    let found = decode(&stream).unwrap();
    let missing = "a picture it is predicted from is missing from the stream";
    assert_eq!(found[4].status, FrameStatus::Damaged(missing.into()));
}

/// The index took the first field for the other one of the picture that can't be read, and the
/// second one once more. The decoder didn't, and they disagreed at the next keyframe.
#[test]
fn an_unreadable_slice_between_two_fields_costs_no_other_frame() {
    let sps = Sps {
        size: (1, 1),
        interlaced: true,
        ..SPS
    };
    for ref_idc in [0, 2] {
        let field = |slice: Slice, bottom: bool| Slice {
            field: Some(bottom),
            ..slice
        };
        let pair = |slice: Slice, value| {
            let second = Slice {
                poc: slice.poc + 1,
                ..slice
            };
            [
                field(slice, false).flat(&sps, value),
                field(second, true).flat(&sps, value),
            ]
        };
        let between = |poc| Slice {
            ref_idc,
            ..p(1, poc)
        };
        let after = 1 + u32::from(ref_idc > 0);
        let stream = [
            [sps.nal(), pps(0, 0)].concat(),
            field(idr(0), false).flat(&sps, 10),
            field(i(0, 1), true).flat(&sps, 10),
            field(between(4), false).flat(&sps, 20),
            field(between(5), true).unreadable(&sps),
            field(between(5), true).flat(&sps, 20),
            recovery(0, true, false),
            pair(i(after, 8), 30).concat(),
            pair(b(after + 1, 6), 40).concat(),
        ]
        .concat();
        let frames = decode(&stream).unwrap();
        let good: Vec<bool> = frames.iter().map(|f| !is_damaged(f)).collect();
        // The second field stands alone, and may belong to a picture of its own.
        assert_eq!(good.len(), 5, "nal_ref_idc {ref_idc}");
        assert_eq!(good[..3], [true, false, false], "nal_ref_idc {ref_idc}");
    }
}
