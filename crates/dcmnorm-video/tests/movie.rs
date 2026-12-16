//! MP4 and QuickTime files and the writer that makes them from RGB frames.
//! scripts/video-h264-encode.py has ffprobe and FFmpeg read such files too.
#![cfg(feature = "video-h264")]

use dcmnorm_video::container::{detect, elementary_stream, Container};
use dcmnorm_video::movie::{MovieFormat, MovieWriter};
use dcmnorm_video::{
    decode_frames, from_rgb8, index, FrameStatus, Limits, Rational, Samples, VideoCodec, VideoError,
};

const FORMATS: [MovieFormat; 2] = [MovieFormat::Mp4, MovieFormat::Mov];

/// A frame of one colour with a bar that moves.
fn rgb(width: u32, height: u32, n: u32) -> Vec<u8> {
    let pixel = |i: u32| {
        let bar = i % width / 8 == n % (width / 8).max(1);
        if bar {
            [230, 220, 40]
        } else {
            [40, 90, (i / width) as u8]
        }
    };
    (0..width * height).flat_map(pixel).collect()
}

fn movie(width: u32, height: u32, rate: Rational, format: MovieFormat, frames: u32) -> Vec<u8> {
    let mut writer = MovieWriter::new(width, height, rate, format).unwrap();
    for n in 0..frames {
        writer.add_rgb(&rgb(width, height, n)).unwrap();
    }
    writer.finish().unwrap()
}

/// What is in the first box named `path[0]`, and so on inside it. `skip` is for the few boxes that
/// have fields before their children.
fn find<'a>(mut data: &'a [u8], path: &[(&[u8; 4], usize)]) -> &'a [u8] {
    for (kind, skip) in path {
        loop {
            let size = u32::from_be_bytes(data[..4].try_into().unwrap()) as usize;
            if &data[4..8] == *kind {
                data = &data[8 + skip..size];
                break;
            }
            data = &data[size..];
        }
    }
    data
}

fn word(data: &[u8], at: usize) -> u32 {
    u32::from_be_bytes(data[4 * at..4 * at + 4].try_into().unwrap())
}

const MDIA: [(&[u8; 4], usize); 3] = [(b"moov", 0), (b"trak", 0), (b"mdia", 0)];

fn table<'a>(data: &'a [u8], name: &'static [u8; 4]) -> &'a [u8] {
    let path = [&MDIA[..], &[(b"minf", 0), (b"stbl", 0), (name, 0)]].concat();
    find(data, &path)
}

/// The planes of every frame, in display order.
fn for_each_frame(stream: &[u8], sink: &mut dyn FnMut([&[u8]; 3])) {
    let index = index(stream, VideoCodec::H264, &Limits::default()).unwrap();
    decode_frames(stream, &index, 0..index.frame_count(), &mut |_, frame| {
        assert_eq!(frame.status, FrameStatus::Good);
        sink([0, 1, 2].map(|n| match &frame.planes[n].samples {
            Samples::U8(samples) => &samples[..],
            Samples::U16(_) => unreachable!("the encoder is for 8 bits"),
        }));
        Ok(())
    })
    .unwrap();
}

#[test]
fn our_reader_finds_every_frame_in_order() {
    let rate = Rational { num: 10, den: 1 };
    for format in FORMATS {
        // Two keyframes, and a third one that is the last frame.
        for frames in [1, 10, 21] {
            let file = movie(80, 48, rate, format, frames);
            assert_eq!(detect(&file), Container::Mp4);
            let track = elementary_stream(&file, VideoCodec::H264).unwrap();
            assert_eq!(track.incomplete, None);
            let mut n = 0;
            for_each_frame(&track.stream, &mut |[luma, ..]| {
                let source = from_rgb8(&rgb(80, 48, n), 80, 48).unwrap();
                let Samples::U8(source) = &source.planes[0].samples else {
                    unreachable!();
                };
                let pairs = source.iter().zip(luma);
                let error: u32 = pairs.map(|(a, b)| u32::from(a.abs_diff(*b))).sum();
                assert!(error < 4 * 80 * 48, "frame {n} of {frames}: {error}");
                n += 1;
            });
            assert_eq!(n, frames);
        }
    }
}

#[test]
fn the_index_comes_first_and_points_at_the_frames() {
    for format in FORMATS {
        let file = movie(80, 48, Rational { num: 10, den: 1 }, format, 25);
        let at = |kind: &[u8; 4]| file.windows(4).position(|w| w == kind).unwrap();
        assert!(at(b"ftyp") < at(b"moov") && at(b"moov") < at(b"mdat"));

        let chunks = table(&file, b"stco");
        let keys = table(&file, b"stss");
        let sizes = table(&file, b"stsz");
        assert_eq!((word(chunks, 1), word(keys, 1), word(sizes, 2)), (3, 3, 25));
        for (n, key) in [1, 11, 21].into_iter().enumerate() {
            assert_eq!(word(keys, 2 + n), key);
            let place = word(chunks, 2 + n) as usize;
            // A keyframe, behind its length.
            let length = u32::from_be_bytes(file[place..place + 4].try_into().unwrap());
            assert_eq!(length + 4, word(sizes, 3 + key as usize - 1));
            assert_eq!(file[place + 4] & 31, 5);
        }
        // The last frame ends with the file.
        let data: u32 = (0..25).map(|n| word(sizes, 3 + n)).sum();
        assert_eq!(word(chunks, 2) + data, file.len() as u32);
    }
}

#[test]
fn durations_are_exact() {
    for (num, den, scale, frame) in [
        (30000, 1001, 30000, 1001),
        (24000, 1001, 24000, 1001),
        (10, 1, 1000, 100),
        (25, 1, 1000, 40),
        (15, 2, 1005, 134),
        (1, 3, 1000, 3000),
    ] {
        let file = movie(16, 16, Rational { num, den }, MovieFormat::Mp4, 7);
        for header in [
            find(&file, &[(b"moov", 0), (b"mvhd", 0)]),
            find(&file, &[&MDIA[..], &[(b"mdhd", 0)]].concat()),
        ] {
            assert_eq!((word(header, 3), word(header, 4)), (scale, 7 * frame));
        }
        let stts = table(&file, b"stts");
        assert_eq!([1, 2, 3].map(|n| word(stts, n)), [1, 7, frame]);
        assert_eq!(
            u64::from(scale) * u64::from(den),
            u64::from(frame) * u64::from(num)
        );
    }
}

#[test]
fn colour_is_labelled() {
    for (format, expected) in [
        (MovieFormat::Mp4, &b"nclx\0\x06\0\x06\0\x06\0"[..]),
        (MovieFormat::Mov, &b"nclc\0\x06\0\x06\0\x06"[..]),
    ] {
        let file = movie(16, 16, Rational { num: 10, den: 1 }, format, 1);
        let stsd = table(&file, b"stsd");
        // Version and count; 78 bytes of the entry come before its boxes.
        assert_eq!(find(&stsd[8..], &[(b"avc1", 78), (b"colr", 0)]), expected);
    }
}

#[test]
fn odd_sizes_are_padded() {
    let file = movie(33, 17, Rational { num: 10, den: 1 }, MovieFormat::Mp4, 2);
    let entry = &table(&file, b"stsd")[16..];
    assert_eq!(entry[24..28], [0, 34, 0, 18]);
    let track = elementary_stream(&file, VideoCodec::H264).unwrap();
    for_each_frame(&track.stream, &mut |[luma, cb, _]| {
        assert_eq!((luma.len(), cb.len()), (34 * 18, 17 * 9));
    });
}

#[test]
fn frames_of_another_size_are_refused() {
    let rate = Rational { num: 10, den: 1 };
    let mut writer = MovieWriter::new(16, 16, rate, MovieFormat::Mp4).unwrap();
    let error = writer.add_rgb(&[0; 16 * 15 * 3]).unwrap_err();
    assert!(matches!(error, VideoError::InvalidInput(_)), "{error}");
    let error = writer.finish().unwrap_err();
    assert!(error.to_string().contains("at least one frame"), "{error}");
}

#[test]
fn rounded_frame_rates_are_recognised() {
    for (fps, num, den) in [
        (29.97, 30000, 1001),
        (30000.0 / 1001.0, 30000, 1001),
        (23.976, 24000, 1001),
        (23.98, 24000, 1001),
        (59.94, 60000, 1001),
        (30.0, 30, 1),
        (10.0, 10, 1),
        (12.5, 25, 2),
        (29.5, 59, 2),
        (0.001, 1, 1000),
        (1000.0, 1000, 1),
    ] {
        assert_eq!(
            Rational::frame_rate(fps),
            Some(Rational { num, den }),
            "{fps}"
        );
    }
    for fps in [0.0, -25.0, 0.0009, 1001.0, f64::NAN, f64::INFINITY] {
        assert_eq!(Rational::frame_rate(fps), None, "{fps}");
    }
}
