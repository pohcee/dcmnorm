//! A segment of HEVC decodes the same from its cut, sent as text, as from the whole stream.
#![cfg(feature = "video-hevc")]

mod common;

use std::time::{Duration, Instant};

use common::hevc::{
    b, idr, p, pps, slice, Block, Slice, Sps, BLA, CRA, END_OF_SEQUENCE, IDR, RADL_N, RASL_N, SPS,
    TRAIL_N, TRAIL_R,
};
use common::{clip, insert, is_damaged, manifest, run, Random};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{index, Frame, Limits, SegmentCut, VideoCodec, VideoError, VideoIndex};

fn index_of(stream: &[u8]) -> VideoIndex {
    index(stream, VideoCodec::Hevc, &Limits::with_max_size(1920, 1088)).unwrap()
}

/// The cut as another worker gets it, and its bytes.
fn sent(stream: &[u8], ix: &VideoIndex, segment: usize) -> (SegmentCut, Vec<u8>) {
    let cut = ix.cut(stream, segment).unwrap();
    let bytes = cut.parts.iter().flat_map(|p| &stream[p.clone()]).copied();
    let bytes = bytes.collect();
    let text = serde_json::to_string(&cut).unwrap();
    (serde_json::from_str(&text).unwrap(), bytes)
}

/// Every segment from its cut against the decode of the whole stream, whose frames it returns. No
/// cut takes others in front of it.
fn check_cuts(name: &str, stream: &[u8]) -> Vec<Frame> {
    let ix = index_of(stream);
    let (whole, end) = run(stream, &ix, 0..ix.frame_count());
    end.unwrap_or_else(|error| panic!("{name}: {error}"));
    let whole: Vec<Frame> = whole.into_iter().map(|(_, frame)| frame).collect();
    for (n, segment) in ix.segments.iter().enumerate() {
        assert!(ix.stands_alone(n));
        let (cut, bytes) = sent(stream, &ix, n);
        assert_eq!(cut.range(), segment.frames);
        // All, and one from the middle.
        let middle = (segment.frames.start + segment.frames.end) / 2;
        for wanted in [segment.frames.clone(), middle..middle + 1] {
            let mut next = wanted.start;
            for frame in cut.frames(&bytes, wanted.clone()).unwrap() {
                let (number, frame) =
                    frame.unwrap_or_else(|error| panic!("{name} segment {n}: {error}"));
                assert_eq!(number, next);
                let expected = &whole[number as usize];
                assert_eq!(frame.status, expected.status, "{name} frame {number}");
                assert!(frame == *expected, "{name} frame {number}");
                next += 1;
            }
            assert_eq!(next, wanted.end, "{name} segment {n}");
        }
    }
    whole
}

fn bare(name: &str) -> Vec<u8> {
    let data = clip(name).data;
    let track = elementary_stream(&data, VideoCodec::Hevc).unwrap();
    track.stream.into_owned()
}

#[test]
fn every_segment_of_hevc_decodes_the_same_from_its_cut() {
    let mut several = 0;
    for entry in manifest().iter().filter(|e| e["codec"] == "hevc") {
        let file = entry["file"].as_str().unwrap();
        let stream = bare(file);
        check_cuts(file, &stream);
        several += u32::from(index_of(&stream).segments.len() > 1);
    }
    assert!(several > 5, "{several}");
}

/// The frames that are shown before a CRA picture are the segment's before, which goes on through
/// that keyframe. The cut that starts with it leaves them out, and what else lies between.
#[test]
fn an_open_gop_of_hevc_is_cut_behind_its_first_pictures() {
    let stream = bare("hevc/hevc_open_gop.hevc");
    let ix = index_of(&stream);
    assert!(ix.segments.len() > 2);
    for n in 1..ix.segments.len() {
        assert!(ix.segments[n - 1].units.end > ix.segments[n].units.start);
        let cut = ix.cut(&stream, n).unwrap();
        let units = ix.segments[n].units.start as usize..ix.segments[n].units.end as usize;
        let own: usize = ix.units[units].iter().map(|u| u.len).sum();
        let taken: usize = cut.parts.iter().map(|p| p.len()).sum();
        assert!(taken >= own && taken < own + 300, "{taken} for {own}");
    }
}

const TINY: Sps = Sps {
    size: (16, 16),
    raw: true,
    ..SPS
};

fn flat(slice: Slice, value: u8) -> Vec<u8> {
    slice.with(&[Block::Flat(value)])
}

fn copy(slice: Slice, place: u32) -> Vec<u8> {
    let active = slice.references.len() as u32;
    Slice { active, ..slice }.with(&[Block::Copy(place)])
}

/// Sets from far before come along, those that change within the segment too, and no others.
#[test]
fn parameter_sets_from_far_before_come_along() {
    let with = |slice: Slice, pps| Slice { pps, ..slice };
    let stream = [
        TINY.nal(),
        pps(0, 0),
        pps(1, 0),
        pps(2, 0),
        flat(idr(), 10),
        flat(idr(), 20),
        copy(with(p(1, &[-1]), 1), 0),
        copy(p(2, &[-1]), 0),
        pps(1, 0),
        copy(with(p(3, &[-1]), 1), 0),
    ]
    .concat();
    let frames = check_cuts("sets", &stream);
    assert!(!frames.iter().any(is_damaged));
    let ix = index_of(&stream);
    let cut = ix.cut(&stream, 1).unwrap();
    let before: usize = cut.parts[..cut.parts.len() - 1]
        .iter()
        .map(|p| p.len())
        .sum();
    assert_eq!(before, TINY.nal().len() + pps(0, 0).len() + pps(1, 0).len());
}

/// What is never shown keeps its role in a cut: RASL pictures of a keyframe behind the end of a
/// sequence, pictures that say so, and those that the next keyframe discards.
#[test]
fn hidden_pictures_stay_hidden_in_a_cut() {
    let hidden = |slice: Slice| Slice {
        shown: false,
        ..slice
    };
    let stream = [
        TINY.nal(),
        pps(0, 0),
        flat(hidden(idr()), 5),
        copy(p(1, &[-1]), 0),
        flat(idr(), 10),
        flat(hidden(p(1, &[-1])), 20),
        copy(p(2, &[-1, -2]), 0),
        END_OF_SEQUENCE.to_vec(),
        flat(slice(CRA, 8, &[]), 30),
        copy(slice(RASL_N, 7, &[-5, 1]), 0),
        flat(slice(RADL_N, 6, &[2]), 40),
        copy(p(9, &[-1]), 0),
        // The next one throws away what still waits.
        flat(slice(TRAIL_R, 12, &[-3, -4]), 50),
        flat(
            Slice {
                discards: true,
                ..slice(IDR, 0, &[])
            },
            60,
        ),
        copy(p(1, &[-1]), 0),
    ]
    .concat();
    let frames = check_cuts("hidden", &stream);
    assert!(!frames.iter().any(is_damaged));
    let ix = index_of(&stream);
    assert!(ix.segments.len() >= 3);
    assert!(frames.len() < 11, "{}", frames.len());
}

/// What follows the last slice of the stream is passed over, and what is left over behind the last
/// one of any other segment is damage. A cut knows which of them it ends with.
#[test]
fn a_trailer_of_hevc_counts_only_at_the_end_of_the_stream() {
    let gop = [flat(idr(), 10), copy(p(1, &[-1]), 0)].concat();
    let rest = [0x47, 0x80, 0xFF];
    let head = [TINY.nal(), pps(0, 0)].concat();
    for (stream, damaged) in [
        ([&head[..], &gop, &gop, &rest].concat(), [false; 4]),
        (
            [&head[..], &gop, &rest, &gop].concat(),
            [false, true, false, false],
        ),
        // It looks like a slice with a damaged header.
        (
            [&head[..], &gop, &gop, &[0, 0, 1, 0x82, 1, 0x55, 0x55]].concat(),
            [false; 4],
        ),
    ] {
        let frames = check_cuts("trailer", &stream);
        let found: Vec<bool> = frames.iter().map(is_damaged).collect();
        assert_eq!(found, damaged);
    }
}

/// Small streams of every kind of picture, in an order that mostly makes sense, with lost, doubled
/// and unreadable pieces. Whatever becomes of a frame becomes of it in the cut as well, and the
/// decoder never finds another picture than the index.
#[test]
fn random_hevc_is_the_same_in_a_cut() {
    const SEED: u64 = 0x6865_7663_5F63_7574;
    const REFERENCES: [&[i32]; 7] = [
        &[-1],
        &[-2],
        &[-1, -2],
        &[-1, 1],
        &[-2, 1],
        &[1],
        &[-4, -1, 2],
    ];
    let streams = if cfg!(debug_assertions) {
        4_000
    } else {
        300_000
    };
    let (mut marked, mut good, mut segments) = (0, 0, 0);
    for number in 0..streams {
        let mut random = Random::new(SEED, number);
        let long_term = random.below(4) == 0;
        let sps = Sps { long_term, ..TINY };
        let mut nals = vec![sps.nal(), pps(0, 0), pps(1, 0)];
        let mut poc = 0;
        for n in 0..4 + random.below(16) {
            let value = 10 + 10 * n as u8;
            let mut next = match random.below(12) {
                0 => {
                    poc = 0;
                    idr()
                }
                1 | 2 => {
                    poc += 1 + random.below(4) as i32;
                    let kind = if random.below(4) == 0 { BLA } else { CRA };
                    slice(kind, poc, REFERENCES[random.below(4)])
                }
                3 | 4 => {
                    let kind = [RASL_N, RASL_N + 1, RADL_N, RADL_N + 1][random.below(4)];
                    let poc = poc - 1 - random.below(3) as i32;
                    slice(kind, poc, REFERENCES[random.below(7)])
                }
                5 | 6 => {
                    let poc = poc - random.below(2) as i32;
                    b(poc, REFERENCES[random.below(7)])
                }
                _ => {
                    poc += 1 + random.below(3) as i32;
                    let kind = [TRAIL_R, TRAIL_R, TRAIL_N][random.below(3)];
                    slice(kind, poc, REFERENCES[random.below(7)])
                }
            };
            next.pps = random.below(2) as u32;
            next.shown = random.below(8) > 0;
            next.discards = random.below(4) == 0;
            if long_term && next.kind != IDR && random.below(4) == 0 {
                next.long_term = Some(random.below(2) as u32);
            }
            nals.push(if random.below(2) == 0 && next.kind < 16 {
                copy(next, random.below(next.references.len()) as u32)
            } else {
                flat(next, value)
            });
            match random.below(30) {
                0 => nals.push(END_OF_SEQUENCE.to_vec()),
                1 => nals.push(pps(random.below(2) as u32, 0)),
                2 => nals.push(next.unreadable()),
                3 => nals.push(next.at(1).nal()),
                4 => nals.push(vec![0, 0, 1]),
                5 => nals.push(nals[random.below(nals.len())].clone()),
                6 => nals.push(sps.nal()),
                _ => {}
            }
        }
        for _ in 0..random.below(3) {
            let n = random.below(nals.len());
            match random.below(4) {
                0 => drop(nals.remove(n)),
                1 => {
                    let bit = random.below(8);
                    let at = 3 + random.below(nals[n].len().saturating_sub(3).clamp(1, 6));
                    if let Some(byte) = nals[n].get_mut(at) {
                        *byte ^= 1 << bit;
                    }
                }
                2 => {
                    let length = nals[n].len();
                    nals[n].truncate(length - random.below(length.min(300)));
                }
                _ => {
                    let other = random.below(nals.len());
                    nals.swap(n, other);
                }
            }
        }
        let stream = nals.concat();
        let limits = Limits::with_max_size(64, 64);
        let Ok(ix) = index(&stream, VideoCodec::Hevc, &limits) else {
            continue;
        };
        segments += ix.segments.len();
        let frames = check_cuts(&format!("number {number}"), &stream);
        marked += frames.iter().filter(|f| is_damaged(f)).count();
        good += frames.iter().filter(|f| !is_damaged(f)).count();
    }
    println!("{good} good, {marked} damaged, {segments} segments of {streams} streams");
    assert!(good > 5_000 && marked > 5_000 && segments > 5_000);
}

/// The clips, with slices and pieces gone, bits changed and bytes left over.
#[test]
fn damage_of_hevc_is_the_same_in_a_cut() {
    const SEED: u64 = 0x6865_7663_5F64_616D;
    for name in ["hevc_main", "hevc_open_gop", "hevc_slices", "hevc_main10"] {
        let plain = bare(&format!("hevc/{name}.hevc"));
        let (mut marked, mut good) = (0, 0);
        for number in 0..12 {
            let mut random = Random::new(SEED, number);
            let mut stream = plain.clone();
            for _ in 0..1 + random.below(4) {
                let codes =
                    (0..stream.len() - 4).filter(|&at| stream[at..].starts_with(&[0, 0, 1]));
                let codes: Vec<usize> = codes.collect();
                let n = random.below(codes.len() - 1);
                let at = random.below(stream.len() - 8);
                match random.below(5) {
                    0 => drop(stream.drain(codes[n]..codes[n + 1])),
                    1 => stream[at] ^= 1 << random.below(8),
                    // In a header, where it does more.
                    2 => stream[codes[n] + 3 + random.below(5)] ^= 1 << random.below(8),
                    3 => stream = insert(&stream, codes[n + 1], &[0x80, 0x35]),
                    _ => stream.extend([0x55, 0x80, number as u8]),
                }
            }
            if index(
                &stream,
                VideoCodec::Hevc,
                &Limits::with_max_size(1920, 1088),
            )
            .is_err()
            {
                continue;
            }
            let frames = check_cuts(&format!("{name}, number {number}"), &stream);
            marked += frames.iter().filter(|f| is_damaged(f)).count();
            good += frames.iter().filter(|f| !is_damaged(f)).count();
        }
        println!("{name}: {good} good, {marked} damaged");
        assert!(good > 100 && marked > 20, "{name}: {good} {marked}");
    }
}

/// A parameter set with a megabyte behind it is read once, or only its start: not again for every
/// segment, or every picture that changes to another one.
#[test]
fn large_parameter_sets_take_no_time() {
    let huge = [TINY.nal(), vec![0x55; 1 << 20]].concat();
    let turns: Vec<u8> = (1..20_000)
        .flat_map(|n| {
            Slice {
                pps: n as u32 % 2,
                ..p(n, &[-1])
            }
            .nal()
        })
        .collect();
    let keyframes: Vec<u8> = (0..20_000).flat_map(|_| idr().nal()).collect();
    for pictures in [turns, keyframes] {
        let stream = [&huge[..], &pps(0, 0), &pps(1, 0), &idr().nal(), &pictures].concat();
        let start = Instant::now();
        let ix = index_of(&stream);
        let mut frames = 0;
        let end = dcmnorm_video::decode_frames(&stream, &ix, 0..ix.frame_count(), &mut |_, _| {
            frames += 1;
            Ok(())
        });
        end.unwrap();
        assert_eq!(frames, 20_000 + usize::from(ix.segments.len() > 1));
        // The first segment has the whole start of the stream.
        for n in 1..ix.segments.len() {
            let cut = ix.cut(&stream, n).unwrap();
            assert!(cut.parts[0].len() < 40_000, "{:?}", cut.parts);
        }
        println!("{} segments: {:?}", ix.segments.len(), start.elapsed());
        assert!(start.elapsed() < Duration::from_secs(60));
    }
}

/// A cut may come from anywhere, and with other bytes.
#[test]
fn wrong_bytes_for_a_cut_of_hevc_are_an_error() {
    let of = |sps: Sps| [sps.nal(), pps(0, 0), idr().nal(), p(1, &[-1]).nal()].concat();
    let stream = of(SPS);
    let ix = index_of(&stream);
    let (cut, bytes) = sent(&stream, &ix, 0);
    // Coded far larger, and cut off to the same size.
    let large = of(Sps {
        size: (128_000, 128_000),
        crop: ((128_000 - 64) / 2, (128_000 - 96) / 2),
        ..SPS
    });
    for wrong in [&large[..], &bytes[..40], &[0; 400], &[]] {
        let first = cut.frames(wrong, 0..1).map(|mut frames| frames.next());
        assert!(matches!(first, Err(_) | Ok(Some(Err(_)))));
    }
    assert!(cut.frames(&bytes, 0..3).is_err());
    assert!(ix.cut(&stream, 1).is_err());
    let _ = ix.cut(&large, 0);
    let _ = ix.cut(&[], 0);
    // Nothing of HEVC needs what comes before, so nothing is joined.
    let joined = SegmentCut::behind(vec![cut.clone(), cut]);
    assert!(matches!(joined, Err(VideoError::InvalidInput(_))));
}

/// Nor may a changed cut do worse than give wrong frames or errors.
#[test]
fn a_changed_cut_of_hevc_is_no_danger() {
    const SEED: u64 = 0x6A73_6F6E;
    let stream = [
        TINY.nal(),
        pps(0, 0),
        flat(idr(), 10),
        flat(
            Slice {
                shown: false,
                ..p(1, &[-1])
            },
            20,
        ),
        copy(p(2, &[-1, -2]), 0),
        p(3, &[-1]).unreadable(),
        copy(p(4, &[-2]), 0),
    ]
    .concat();
    let ix = index_of(&stream);
    let (cut, bytes) = sent(&stream, &ix, 0);
    let text = serde_json::to_string(&cut).unwrap();
    for number in 0..4_000 {
        let mut random = Random::new(SEED, number);
        let mut text = text.clone();
        for _ in 0..1 + random.below(3) {
            let digits: Vec<usize> = (1..text.len())
                .filter(|&at| {
                    let is = |at: usize| text.as_bytes()[at].is_ascii_digit();
                    is(at) && !is(at - 1)
                })
                .collect();
            let at = digits[random.below(digits.len())];
            let end = at + text[at..].find(|c: char| !c.is_ascii_digit()).unwrap();
            let value = match random.below(6) {
                0 => u64::MAX,
                1 => u64::from(u32::MAX),
                2 => 0,
                3 => 255,
                _ => random.below(300) as u64,
            };
            text.replace_range(at..end, &value.to_string());
        }
        let Ok(changed) = serde_json::from_str::<SegmentCut>(&text) else {
            continue;
        };
        let range = changed.range();
        if range.len() > 100 {
            continue;
        }
        let frames = changed.frames(&bytes, range);
        frames.into_iter().flatten().take(100).for_each(drop);
    }
}

/// The decoder takes every size that the index took, whatever the limits were. A cut may come from
/// anywhere, and is held to the usual ones.
#[test]
fn the_index_and_the_decoder_judge_the_same_size() {
    let wide = Sps {
        size: (16_384, 32),
        crop: ((16_384 - 8000) / 2, 0),
        ..SPS
    };
    let stream = [wide.nal(), pps(0, 0), idr().nal()].concat();
    let limits = Limits::with_max_size(16_384, 16_384);
    let ix = index(&stream, VideoCodec::Hevc, &limits).unwrap();
    assert_eq!(ix.width, 8000);
    let (frames, end) = run(&stream, &ix, 0..1);
    end.unwrap();
    assert_eq!(frames.len(), 1);
    let (cut, bytes) = sent(&stream, &ix, 0);
    let refused = cut.frames(&bytes, 0..1).map(|_| ());
    assert!(matches!(refused, Err(VideoError::TooLarge { .. })));
}

/// A changed cut may say of any number of pictures that they are shown later.
#[test]
fn a_cut_with_very_many_waiting_pictures_is_refused() {
    let pictures: Vec<u8> = (1..200).flat_map(|n| flat(p(n, &[-1]), 20)).collect();
    let stream = [TINY.nal(), pps(0, 0), flat(idr(), 10), pictures].concat();
    let ix = index_of(&stream);
    let (cut, bytes) = sent(&stream, &ix, 0);
    assert!(cut.frames(&bytes, 0..200).unwrap().all(|f| f.is_ok()));
    let mut value = serde_json::to_value(&cut).unwrap();
    let units = value["index"]["units"].as_array_mut().unwrap();
    // The first frame comes last.
    for (n, unit) in units.iter_mut().enumerate() {
        unit["display_index"] = (199 - n).into();
    }
    let cut: SegmentCut = serde_json::from_value(value).unwrap();
    let error = cut.frames(&bytes, 0..200).unwrap().next().unwrap();
    assert!(
        matches!(error, Err(VideoError::InvalidInput(_))),
        "{error:?}"
    );
}
