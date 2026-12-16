//! Real files have bytes behind their last picture that are no video. They must not damage it, and
//! bytes left over anywhere else must.
#![cfg(feature = "video-h264")]

mod common;

use common::h264::{idr, p, pps, Sps, SPS};
use common::{clip, is_damaged, run, Random};
use dcmnorm_video::container::elementary_stream;
use dcmnorm_video::{index, Frame, Limits, VideoCodec, VideoError};
use VideoCodec::{Mpeg2, H264};

const SEED: u64 = 0x7472_6169_6C65_7273;

struct Stream {
    name: String,
    codec: VideoCodec,
    data: Vec<u8>,
    plain: Vec<Frame>,
}

/// Both entropy coders of H.264, for frames, fields and pairs of macroblocks, with coded, skipped
/// and raw macroblocks last; MPEG-2 in frames and in fields.
fn streams() -> Vec<Stream> {
    let upstream = [
        "ltr_cabac",
        "ltr_cavlc",
        "field_cabac",
        "field_p",
        "ipcm_cabac",
        "ipcm_cavlc",
    ];
    let upstream = upstream.map(|name| {
        let file = format!("../../test/files/video/h264/upstream/jm_{name}.h264");
        let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(file);
        (name.to_string(), H264, std::fs::read(file).unwrap())
    });
    let ours = [
        ("h264/h264_small.mp4", H264),
        ("h264/h264_mbaff.h264", H264),
        ("mpeg2/interlaced_field_modes.m2v", Mpeg2),
        ("mpeg2/long_gop.m2v", Mpeg2),
    ];
    let ours = ours.map(|(name, codec)| {
        let data = clip(name).data;
        let track = elementary_stream(&data, codec).unwrap();
        (name.to_string(), codec, track.stream.into_owned())
    });
    let sps = Sps {
        size: (1, 1),
        ..SPS
    };
    let pictures = [
        sps.nal(),
        pps(0, 0),
        idr(0).flat(&sps, 90),
        p(1, 2).with(&sps, |w| _ = w.ue(1)),
    ];
    let skipped = ("skipped".to_string(), H264, pictures.concat());
    let all = upstream.into_iter().chain(ours).chain([skipped]);
    all.map(|(name, codec, mut data)| {
        // The end of the last picture is the end of the data.
        while data.last() == Some(&0) {
            data.pop();
        }
        if codec == Mpeg2 && data.ends_with(&[0, 0, 1, 0xB7]) {
            data.truncate(data.len() - 4);
        }
        // A few pictures do, or this takes minutes.
        let ix = index(&data, codec, &Limits::default()).unwrap();
        let last = ix.segments.last().unwrap().units.clone();
        let (from, to) = (
            last.start as usize,
            (last.start as usize + 8).min(ix.units.len()),
        );
        let end = ix.units[to - 1].offset + ix.units[to - 1].len;
        let head = &data[..ix.units[0].offset];
        let first = ix.units[from].offset;
        let data = [head, &data[first..end]].concat();
        let plain = frames(&data, codec).unwrap();
        assert!(!plain.iter().any(is_damaged), "{name}");
        Stream {
            name,
            codec,
            data,
            plain,
        }
    })
    .collect()
}

fn frames(stream: &[u8], codec: VideoCodec) -> Result<Vec<Frame>, VideoError> {
    let ix = index(stream, codec, &Limits::with_max_size(4096, 4096))?;
    let (frames, result) = run(stream, &ix, 0..ix.frame_count());
    result?;
    Ok(frames.into_iter().map(|(_, frame)| frame).collect())
}

impl Stream {
    fn with(&self, trailer: &[u8]) -> Vec<Frame> {
        let data = [&self.data[..], trailer].concat();
        frames(&data, self.codec).unwrap_or_else(|e| panic!("{}, {trailer:02x?}: {e}", self.name))
    }

    #[track_caller]
    fn assert_same(&self, trailer: &[u8]) {
        let found = self.with(trailer);
        let same = found == self.plain;
        assert!(same, "{}, {trailer:02x?}: {:?}", self.name, status(&found));
    }
}

fn status(frames: &[Frame]) -> Vec<String> {
    frames.iter().map(|f| format!("{:?}", f.status)).collect()
}

#[test]
fn any_byte_may_follow_the_last_picture() {
    for stream in streams() {
        for byte in 0..=255 {
            stream.assert_same(&[byte]);
        }
    }
}

#[test]
fn random_bytes_may_follow_the_last_picture() {
    for stream in streams() {
        for number in 0..100 {
            let mut random = Random::new(SEED, number);
            let len = 1 + random.below(200);
            let mut trailer: Vec<u8> = (0..len).map(|_| random.below(256) as u8).collect();
            // Zeros in front are stuffing, and belong to the picture.
            if number % 4 == 0 {
                trailer.splice(0..0, vec![0; random.below(5)]);
            }
            // Start codes have a test of their own.
            let code = trailer.windows(3).position(|w| w == [0, 0, 1]);
            trailer.truncate(code.unwrap_or(trailer.len()));
            stream.assert_same(&trailer);
        }
    }
}

/// What follows may even look like a unit of the stream: then nobody can tell it from one that was
/// damaged. A picture is one more, and marked. Bytes in front of it, or of an MPEG-2 slice, are left
/// over in the middle of the stream, so that the last picture may be marked as well.
#[test]
fn a_start_code_behind_the_last_picture_damages_no_more_than_that() {
    for stream in streams() {
        let mut counts = [0; 2];
        for number in 0..1024 {
            let mut random = Random::new(SEED, number);
            let mut trailer = vec![0; random.below(40)];
            trailer.fill_with(|| random.below(256) as u8);
            let code = number as u8;
            trailer.extend([0, 0, 1, code]);
            trailer.extend((0..random.below(100)).map(|_| random.below(256) as u8));
            let found = stream.with(&trailer);
            if found == stream.plain {
                continue;
            }
            let what = format!("{}, {trailer:02x?}: {:?}", stream.name, status(&found));
            let is_picture = match stream.codec {
                // Types 13 and 21 are those of a slice with one bit changed, where they don't belong.
                H264 => matches!(code & 31, 1..=5 | 13 | 21),
                _ => code <= 0xAF,
            };
            assert!(is_picture, "{what}");
            let more = found.len() - stream.plain.len();
            counts[more] += 1;
            let mut left = stream.plain.iter();
            let good = found.iter().filter(|f| !is_damaged(f));
            let good = good.inspect(|f| assert!(left.any(|p| p == *f), "{what}"));
            assert!(good.count() + 1 >= stream.plain.len(), "{what}");
        }
        println!("{}: the last one marked, one more: {counts:?}", stream.name);
    }
}

/// Bytes between two pictures may be what is left of a third.
#[test]
fn bytes_left_over_in_the_middle_are_damage() {
    for stream in streams() {
        let ix = index(&stream.data, stream.codec, &Limits::default()).unwrap();
        if ix.units.len() < 3 {
            continue;
        }
        let end = ix.units[1].offset + ix.units[1].len;
        // The zeros in front of the next start code are no part of the picture.
        let end = stream.data[..end].iter().rposition(|b| *b != 0).unwrap() + 1;
        let at = stream.data[end..].iter().position(|b| *b != 0).unwrap();
        assert!(at >= 2);
        let data = [&stream.data[..end], &[0x80], &stream.data[end..]].concat();
        let found = frames(&data, stream.codec).unwrap();
        let shown = ix.units[1].display_index as usize;
        assert!(
            is_damaged(&found[shown]),
            "{}: {:?}",
            stream.name,
            status(&found)
        );
    }
}

/// A last picture that isn't complete, or a last slice that doesn't end as it must, stays damaged.
#[test]
fn a_last_picture_that_was_cut_is_damaged() {
    for stream in streams() {
        let ix = index(&stream.data, stream.codec, &Limits::default()).unwrap();
        let last = ix.units.last().unwrap().display_index as usize;
        for cut in 1..20 {
            let data = &stream.data[..stream.data.len() - cut];
            let found = frames(data, stream.codec).unwrap();
            let Some(found) = found.get(last) else {
                // Nothing is left of it.
                break;
            };
            // What is cut off may be the stop bit or the padding behind it.
            let right = is_damaged(found) || *found == stream.plain[last];
            assert!(right, "{} without {cut} bytes", stream.name);
        }
    }
}
