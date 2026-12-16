//! Whether the decoder knows which references a picture means: when a recording starts in the
//! middle, when fields or pictures are lost that leave no gap in the numbers, and when the index
//! can't read what the decoder could. Here every picture is one macroblock of one colour.
#![cfg(feature = "video-h264")]

mod common;

use common::h264::{b, i, idr, p, pps, pps_with, recovery, Bits, Slice, Sps, SPS};
use common::{clip, is_damaged, one, run};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::h264::index_with_all_states;
use dcmnorm_video::{index, Frame, FrameStatus, Limits, Samples, VideoCodec};

const MISSING: &str = "missing from the stream";

fn tiny() -> Sps {
    Sps {
        size: (1, 1),
        ..SPS
    }
}

/// The colour of each line pair of each frame with why it is damaged, "" if it is not. Every frame
/// must be the same when it is decoded alone.
fn decode(stream: &[u8]) -> Vec<([u8; 2], String)> {
    frames(stream)
        .iter()
        .map(|frame| {
            let Samples::U8(luma) = &frame.planes[0].samples else {
                panic!("8 bits");
            };
            let reason = match &frame.status {
                FrameStatus::Good => String::new(),
                FrameStatus::Damaged(reason) => reason.clone(),
            };
            ([luma[0], luma[frame.width]], reason)
        })
        .collect()
}

fn frames(stream: &[u8]) -> Vec<Frame> {
    let ix = index(stream, VideoCodec::H264, &Limits::default()).unwrap();
    let (frames, result) = run(stream, &ix, 0..ix.frame_count());
    result.unwrap();
    let frames: Vec<Frame> = frames.into_iter().map(|(_, frame)| frame).collect();
    for (n, frame) in frames.iter().enumerate() {
        assert!(one(stream, &ix, n as u32) == *frame, "frame {n} alone");
    }
    frames
}

/// `expected` has the colour of each good frame, and a part of the reason of each damaged one.
#[track_caller]
fn assert_frames(stream: &[u8], expected: &[Result<u8, &str>]) {
    let found = decode(stream);
    assert_eq!(found.len(), expected.len(), "{found:?}");
    for (n, ((colours, reason), expected)) in found.iter().zip(expected).enumerate() {
        match expected {
            Ok(colour) => {
                let right = reason.is_empty() && *colours == [*colour; 2];
                assert!(right, "frame {n}: {colours:?} {reason:?}, not {colour}");
            }
            Err(part) => {
                let right = !reason.is_empty() && reason.contains(part);
                assert!(right, "frame {n}: {reason:?}, not {part:?}");
            }
        }
    }
}

// ---- A start in the middle ---------------------------------------------------------------------

/// References 10 and 20, of which the second is shown late; the picture of I slices where the
/// recording starts; a B picture that copies 20, the next one behind it. Then the same again, with
/// 40 in the place of 20: by then two references came, and more don't fit in.
#[test]
fn the_lists_of_b_pictures_are_unknown_until_the_references_are_complete() {
    let sps = Sps { refs: 2, ..tiny() };
    let head = [sps.nal(), pps(0, 0)].concat();
    let before = [
        idr(0).flat(&sps, 10),
        Slice {
            kind: common::h264::I,
            ..p(1, 26)
        }
        .flat(&sps, 20),
    ]
    .concat();
    let from = [
        i(2, 20).flat(&sps, 30),
        b(3, 24).copy(&sps, 0),
        i(3, 30).flat(&sps, 40),
        b(4, 28).copy(&sps, 0),
    ]
    .concat();
    let whole = [&head[..], &before, &from].concat();
    assert_frames(&whole, &[Ok(10), Ok(30), Ok(20), Ok(20), Ok(40), Ok(40)]);
    let cut = [&head[..], &from].concat();
    assert_frames(&cut, &[Ok(30), Err(MISSING), Ok(40), Ok(40)]);
}

/// A recovery point says that pictures shown behind it can be decoded from there. So what came
/// before it is shown before it, and the lists are known up to there.
#[test]
fn behind_a_recovery_point_the_lists_are_known_at_once() {
    let sps = tiny();
    let head = [sps.nal(), pps(0, 0)].concat();
    let point = recovery(0, true, false);
    let pictures = |leading: i32| {
        [
            i(5, 20).flat(&sps, 30),
            b(6, leading).copy(&sps, 0),
            i(6, 28).flat(&sps, 40),
            b(7, 24).copy(&sps, 0),
            p(7, 32).copy(&sps, 0),
        ]
        .concat()
    };
    let with = [&head[..], &point, &pictures(18)].concat();
    // The first B picture belongs in front of the point.
    assert_frames(&with, &[Err(MISSING), Ok(30), Ok(40), Ok(40), Ok(40)]);
    // Without it nobody knows. A P picture's list starts with the latest reference all the same.
    let without = [&head[..], &pictures(18)].concat();
    assert_frames(
        &without,
        &[Err(MISSING), Ok(30), Err(MISSING), Ok(40), Ok(40)],
    );
}

/// The unknown ones are the last in the list of a P picture, and a long-term one comes behind.
#[test]
fn long_term_references_behind_unknown_ones_have_no_known_place() {
    let sps = tiny();
    let head = [sps.nal(), pps(0, 0)].concat();
    let copy = |reference| {
        let slice = Slice {
            active: [4, 1],
            ..p(7, 14)
        };
        slice.copy(&sps, reference)
    };
    // It becomes the long-term reference 0.
    let long = Slice {
        marking: &[4, 1, 6, 0],
        ..i(5, 10)
    };
    let pictures = [long.flat(&sps, 30), i(6, 12).flat(&sps, 40)].concat();
    for (reference, last) in [(0, Ok(40)), (1, Err(MISSING)), (2, Err(MISSING))] {
        let cut = [&head[..], &pictures, &copy(reference)].concat();
        assert_frames(&cut, &[Ok(30), Ok(40), last]);
    }
    let whole = [&head[..], &idr(0).flat(&sps, 10), &i(1, 2).flat(&sps, 20)].concat();
    let long = Slice {
        marking: &[4, 1, 6, 0],
        ..i(2, 4)
    };
    let slice = Slice {
        active: [4, 1],
        ..p(3, 6)
    };
    let whole = [&whole[..], &long.flat(&sps, 30), &slice.copy(&sps, 2)].concat();
    assert_frames(&whole, &[Ok(10), Ok(20), Ok(30), Ok(30)]);
}

/// A command that names a picture which isn't there is of no use, and does no harm if nothing was
/// lost. Behind a gap it shows that more was lost than the numbers say.
#[test]
fn a_command_for_an_unknown_reference_shows_a_loss_only_behind_one() {
    let sps = Sps {
        gaps_allowed: true,
        ..tiny()
    };
    let start = [sps.nal(), pps(0, 0), idr(0).flat(&sps, 10)].concat();
    for (marking, reference, behind_gap) in [
        (&[][..], 1, Ok(10)),
        // The one seven pictures before.
        (&[1, 6], 1, Err(MISSING)),
        (&[1, 6], 0, Ok(20)),
        (&[2, 3], 1, Err(MISSING)),
        (&[4, 1, 3, 6, 0], 1, Err(MISSING)),
    ] {
        println!("{marking:?} {reference}");
        let marking: &'static [u32] = marking;
        for gap in [0, 1] {
            let second = Slice {
                marking,
                ..i(1 + gap, 2)
            };
            // Behind the gap the one that was left out comes in between.
            let third = Slice {
                active: [3, 1],
                ..p(2 + gap, 4)
            };
            let reference = reference * (1 + gap);
            let pictures = [second.flat(&sps, 20), third.copy(&sps, reference)].concat();
            let sound = if reference == 0 { Ok(20) } else { Ok(10) };
            let last = if gap == 1 { behind_gap } else { sound };
            assert_frames(&[&start[..], &pictures].concat(), &[Ok(10), Ok(20), last]);
        }
    }
}

/// What is certain behind the first keyframe stays so in front of the next ones, also while more
/// references fit in than have come.
#[test]
fn a_recovery_point_makes_no_list_unknown_that_was_known() {
    let sps = tiny();
    let point = recovery(0, true, false);
    let mut stream = [sps.nal(), pps(0, 0), point.clone(), i(5, 0).flat(&sps, 10)].concat();
    let mut expected = vec![Ok(10)];
    for n in 1..3 {
        let colour = 10 + 20 * n as u8;
        stream.extend(&point);
        stream.extend(i(5 + n, 8 * n as i32).flat(&sps, colour));
        stream.extend(b(6 + n, 8 * n as i32 - 4).copy(&sps, 0));
        expected.extend([Ok(colour); 2]);
    }
    assert_frames(&stream, &expected);
}

/// A B picture that turns into an IDR picture that is no reference: what follows is marked, but the
/// recording can be decoded, and is good again later.
#[test]
fn a_picture_that_turns_into_an_idr_picture_costs_no_more_than_its_group() {
    let stream = clip("h264/h264_open_gop.h264").data;
    let stream = elementary_stream(&stream, VideoCodec::H264).unwrap().stream;
    let plain = frames(&stream);
    let slices = stream.windows(4).enumerate();
    let slices = slices
        .filter(|(_, w)| *w == [0, 0, 1, 1])
        .map(|(at, _)| at + 3);
    let slices: Vec<usize> = slices.collect();
    assert!(slices.len() > 10);
    let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
    let last_key = ix.units.iter().rposition(|u| u.keyframe).unwrap();
    let behind = ix.units[last_key].display_index as usize;
    let mut marked_behind = 0;
    for at in slices {
        let mut changed = stream.to_vec();
        changed[at] = 5;
        let found = frames(&changed);
        assert_eq!(found.len(), plain.len());
        assert!(found.iter().any(is_damaged), "{at}");
        let good = found.iter().filter(|f| !is_damaged(f));
        assert!(good.clone().all(|f| plain.contains(f)), "{at}");
        if at < ix.units[last_key].offset {
            let all = plain[behind..].iter().all(|p| good.clone().any(|f| f == p));
            marked_behind += u32::from(!all);
        }
    }
    // Once the order count of the changed picture comes again, as if a keyframe was lost.
    assert_eq!(marked_behind, 1);
}

/// An ordinary recording, cut at each of its keyframes. The frames that were to be shown before the
/// keyframe can't be decoded, and all others can.
#[test]
fn a_trimmed_recording_loses_only_the_frames_in_front_of_its_keyframe() {
    let stream = clip("h264/h264_open_gop.h264").data;
    let stream = elementary_stream(&stream, VideoCodec::H264).unwrap().stream;
    let plain = frames(&stream);
    let ix = index(&stream, VideoCodec::H264, &Limits::default()).unwrap();
    let keys = ix.units.iter().enumerate().filter(|(_, u)| u.keyframe);
    let keys: Vec<usize> = keys.map(|(n, _)| n).skip(1).collect();
    assert_eq!(keys.len(), 2);
    for key in keys {
        let shown = ix.units[key].display_index as usize;
        let leading = ix.units[key + 1..].iter();
        let leading = leading
            .filter(|u| (u.display_index as usize) < shown)
            .count();
        assert!(leading > 0);
        let cut = frames(&stream[ix.units[key].offset..]);
        let marked = cut.iter().filter(|f| is_damaged(f)).count();
        println!("{marked} of {} frames", cut.len());
        assert!(cut[..leading].iter().all(is_damaged));
        assert!(cut[leading..] == plain[shown..]);
    }
}

// ---- Lost fields -------------------------------------------------------------------------------

#[test]
fn fields_of_two_frames_do_not_make_one_unnoticed() {
    let sps = Sps {
        interlaced: true,
        size: (1, 1),
        ..SPS
    };
    let field = |slice: Slice, bottom: bool| Slice {
        field: Some(bottom),
        poc: slice.poc + i32::from(bottom),
        kind: common::h264::I,
        ..slice
    };
    let pair = |slice: Slice, colour: u8| {
        let of = |bottom| field(slice, bottom).flat(&sps, colour);
        [of(false), of(true)]
    };
    let second = field(p(0, 0), true).flat(&sps, 10);
    let start = [
        sps.nal(),
        pps(0, 0),
        field(idr(0), false).flat(&sps, 10),
        second,
    ]
    .concat();
    let start = [start, pair(p(1, 12), 20).concat()].concat();
    let end = pair(p(2, 20), 90).concat();
    for order in [[2, 4, 6], [6, 4, 2]] {
        let fields = [0, 1, 2]
            .map(|n| pair(b(2, order[n]), 30 + 10 * n as u8))
            .concat();
        let colours = |n: i32| 30 + 10 * order.iter().position(|o| *o == n).unwrap() as u8;
        let clean = [10, colours(2), colours(4), colours(6), 20, 90];
        let whole = [&start[..], &fields.concat(), &end].concat();
        assert_frames(&whole, &clean.map(Ok));
        for lost in 0..6 {
            let mut fields = fields.to_vec();
            fields.remove(lost);
            let found = decode(&[&start[..], &fields.concat(), &end].concat());
            let damaged = found
                .iter()
                .filter(|(_, reason)| !reason.is_empty())
                .count();
            println!("{order:?}, {lost} lost: {found:?}");
            assert!((1..=3).contains(&damaged));
            for (colours, reason) in &found {
                let right = colours[0] == colours[1] && clean.contains(&colours[0]);
                assert!(
                    right || !reason.is_empty(),
                    "{order:?}, {lost} lost: {found:?}"
                );
            }
            // The references in front and behind have nothing to do with it.
            assert!(found[0].1.is_empty() && found.last().unwrap().1.is_empty());
        }
    }
}

/// Before any pair of fields came, the order counts of a frame's two fields tell which is first.
#[test]
fn a_frame_shows_which_field_comes_first() {
    let sps = Sps {
        interlaced: true,
        poc_type: 1,
        offsets: (0, 1, vec![2]),
        ..tiny()
    };
    // Two raw macroblocks.
    let frame = idr(0).with(&sps, |w| {
        for _ in 0..2 {
            w.ue(25);
            while !w.0.len().is_multiple_of(8) {
                w.u(1, 0);
            }
            (0..384).for_each(|_| _ = w.u(8, 10));
        }
    });
    let field = |number: u8, bottom| {
        let slice = Slice {
            kind: common::h264::I,
            field: Some(bottom),
            ..b(1, 4 * i32::from(number))
        };
        slice.flat(&sps, 30 + 10 * number)
    };
    let head = [sps.nal(), pps(0, 0), frame].concat();
    let fields = [0, 1, 2]
        .map(|n| [field(n, false), field(n, true)])
        .concat();
    let whole = [&head[..], &fields.concat()].concat();
    assert_frames(&whole, &[Ok(10), Ok(30), Ok(40), Ok(50)]);
    for lost in 0..6 {
        let mut fields = fields.clone();
        fields.remove(lost);
        let found = decode(&[&head[..], &fields.concat()].concat());
        let woven = found.iter().filter(|(colours, _)| colours[0] != colours[1]);
        let unnoticed = woven.filter(|(_, reason)| reason.is_empty()).count();
        assert_eq!(unnoticed, 0, "{lost} lost: {found:?}");
    }
}

// ---- Gaps that the stream allows ---------------------------------------------------------------

/// The stream may leave out references itself, and B pictures pass over them. So if one was lost,
/// nobody knows the lists of those while its place is held.
#[test]
fn a_lost_reference_may_have_been_in_the_lists_of_b_pictures() {
    let sps = Sps {
        gaps_allowed: true,
        refs: 2,
        ..tiny()
    };
    let pictures = [
        [sps.nal(), pps(0, 0), idr(0).flat(&sps, 10)].concat(),
        i(1, 8).flat(&sps, 20),
        i(2, 16).flat(&sps, 30),
        b(3, 12).copy(&sps, 0),
        i(3, 24).flat(&sps, 40),
        p(4, 32).copy(&sps, 0),
        b(5, 28).copy(&sps, 0),
    ];
    let clean = [Ok(10), Ok(20), Ok(30), Ok(30), Ok(40), Ok(40), Ok(40)];
    assert_frames(&pictures.concat(), &clean);
    let mut lost = pictures.to_vec();
    lost.remove(2);
    let expected = [Ok(10), Ok(20), Err(MISSING), Ok(40), Ok(40), Ok(40)];
    assert_frames(&lost.concat(), &expected);
}

// ---- What the index can't read -----------------------------------------------------------------

/// With a parameter set in front of each picture, one of them changed so that its picture looks like
/// a redundant one of the next: the decoder must not take it for that.
#[test]
fn slices_that_look_redundant_are_not_taken_for_the_next_picture() {
    let sps = tiny();
    let pictures = [
        idr(0).flat(&sps, 10),
        p(1, 2).flat(&sps, 20),
        p(2, 4).flat(&sps, 30),
        p(3, 6).copy(&sps, 0),
        b(4, 10).copy(&sps, 0),
        p(4, 8).copy(&sps, 0),
    ];
    let colours = [10, 20, 30, 30, 30, 30];
    for changed in 0..=pictures.len() {
        let mut stream = sps.nal();
        for (n, picture) in pictures.iter().enumerate() {
            stream.extend(pps_with(0, 0, 0, n == changed));
            stream.extend(picture);
        }
        let found = decode(&stream);
        println!("{changed}: {found:?}");
        assert_eq!(found.len(), pictures.len());
        for ((found, reason), colour) in found.iter().zip(colours) {
            assert!(!reason.is_empty() || found[0] == colour, "{changed}");
        }
    }
}

/// The first bit of a NAL unit is always 0. One that says otherwise is damaged, but it was there.
#[test]
fn a_slice_with_the_forbidden_bit_is_a_damaged_picture() {
    let sps = tiny();
    let head = [sps.nal(), pps(0, 0), idr(0).flat(&sps, 10)].concat();
    let forbid = |mut nal: Vec<u8>| {
        nal[4] |= 0x80;
        nal
    };
    // Of no use for the next picture, so that nothing else shows it.
    let other = forbid(b(1, 2).copy(&sps, 0));
    let next = p(1, 4).copy(&sps, 0);
    let lost = "lost or cannot be read";
    assert_frames(
        &[&head[..], &other, &next].concat(),
        &[Ok(10), Err(lost), Ok(10)],
    );
    let set = forbid(pps(0, 0));
    let stream = [&head[..], &set, &next].concat();
    assert_frames(&stream, &[Ok(10), Err("parameter sets may be lost")]);
}

// ---- Numbers out of all bounds -----------------------------------------------------------------

/// Order counts that are further apart than 32 bits can say.
#[test]
fn extreme_order_counts_do_not_overflow() {
    let sps = Sps {
        poc_type: 1,
        offsets: (0, 0, vec![2]),
        ..tiny()
    };
    // With implicit weights, which come from the distances.
    let mut set = Bits::default();
    set.ue(0).ue(0).u(1, 0).u(1, 0).ue(0).ue(0).ue(0).u(1, 0);
    set.u(2, 2).se(0).se(0).se(0).u(3, 0);
    let far = 2_000_000_000;
    for direct in [false, true] {
        let last = Slice {
            active: [2, 1],
            ..b(3, 0)
        };
        let last = match direct {
            false => last.copy(&sps, 0),
            // Temporal direct prediction, by the flag nine bits before the end of the header. The
            // only macroblock is skipped.
            true => {
                let mut bits = last.bits(&sps);
                let flag = bits.0.len() - 9;
                bits.0[flag] = false;
                bits.ue(1).nal(1)
            }
        };
        let stream = [
            sps.nal(),
            set_nal(&mut set),
            idr(0).flat(&sps, 10),
            p(1, -far).copy(&sps, 0),
            p(2, far).copy(&sps, 0),
            last,
        ];
        let found = frames(&stream.concat());
        assert_eq!(found.len(), 4);
        assert!(!found.iter().any(is_damaged));
    }
}

fn set_nal(set: &mut Bits) -> Vec<u8> {
    Bits(set.0.clone()).nal(0x68)
}

/// A slice header can't hold more commands than there are references. Otherwise a small file could
/// make the decoder keep a list of many times its size.
#[test]
fn lists_of_commands_have_an_end() {
    let sps = tiny();
    let start = [sps.nal(), pps(0, 0), idr(0).flat(&sps, 10)].concat();
    let lost = "lost or cannot be read";
    let reorder = |reorder| Slice { reorder, ..p(1, 2) }.copy(&sps, 0);
    assert_frames(&[&start[..], &reorder(&[0, 0])].concat(), &[Ok(10), Ok(10)]);
    let many = reorder(&[0, 0, 0, 0]);
    assert_frames(&[&start[..], &many].concat(), &[Ok(10), Err(lost)]);
    let marking: &'static [u32] = vec![4; 2 * 68].leak();
    let many = Slice { marking, ..p(1, 2) }.copy(&sps, 0);
    assert_frames(&[&start[..], &many].concat(), &[Ok(10), Err(lost)]);
}

/// What the stream left out behind a loss shows the latest reference. With long-term references only,
/// the decoder took the entry that stands for those nobody knows of, and the index the first that is
/// there, so that they disagreed at the next keyframe.
#[test]
fn a_gap_behind_a_loss_is_filled_alike_with_long_term_references_only() {
    let sps = Sps {
        size: (1, 1),
        gaps_allowed: true,
        ..SPS
    };
    let picture = |n: u32| p(n, 2 * n as i32);
    // It drops the four before it.
    let first = Slice {
        marking: &[1, 0, 1, 1, 1, 2, 1, 3, 6, 0],
        ..picture(7)
    };
    let second = Slice {
        marking: &[6, 1],
        ..picture(8)
    };
    let stream = [
        [sps.nal(), pps(0, 0), idr(0).flat(&sps, 10)].concat(),
        picture(1).flat(&sps, 20),
        picture(2).unreadable(&sps),
        // As many as fit in, so that no unknown short-term one is left.
        (3..7).flat_map(|n| picture(n).flat(&sps, 30)).collect(),
        first.flat(&sps, 40),
        second.flat(&sps, 50),
        // 9 is left out.
        picture(10).flat(&sps, 60),
        recovery(0, true, false),
        i(11, 22).flat(&sps, 70),
        picture(12).flat(&sps, 80),
    ]
    .concat();
    let ix = index_with_all_states(&stream, &Limits::default()).unwrap();
    let (frames, result) = run(&stream, &ix, 0..ix.frame_count());
    result.unwrap();
    assert_eq!(frames.len(), 12);
}
