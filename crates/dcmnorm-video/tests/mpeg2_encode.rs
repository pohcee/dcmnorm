//! What `mpeg2::encode` writes, read back by our decoder and, for what the decoder does not look
//! at, bit by bit. scripts/video-reference.py has FFmpeg read it too.

mod common;

use std::sync::atomic::{AtomicU32, Ordering};

use common::{all_frames, clip, code, find_codes, index_of, manifest};
use dcmnorm_video::mpeg2::{
    encode, encode_with_reconstruction, nearest_frame_rate, Mpeg2Config, DEFAULT_QUANTISER,
};
use dcmnorm_video::{
    from_grey8, from_rgb8, ChromaFormat, ColorInfo, Frame, FrameStatus, Matrix, Plane, Rational,
    Samples, VideoError,
};

const fn rate(num: u32, den: u32) -> Rational {
    Rational { num, den }
}
const PAL: Rational = rate(25, 1);

fn config(width: usize, height: usize, frame_rate: Rational) -> Mpeg2Config {
    Mpeg2Config {
        width: width as u32,
        height: height as u32,
        frame_rate,
        quantiser: DEFAULT_QUANTISER,
    }
}

fn encoded(config: &Mpeg2Config, frames: &[Frame]) -> Result<Vec<u8>, VideoError> {
    encode(config, frames.len() as u32, &|i| {
        Ok(frames[i as usize].clone())
    })
}

fn in_pool<T: Send>(threads: usize, run: impl FnOnce() -> T + Send) -> T {
    let pool = rayon::ThreadPoolBuilder::new().num_threads(threads);
    pool.build().unwrap().install(run)
}

/// The pictures of every undamaged MPEG-2 clip, with its name and frame rate. The clips in other
/// containers hold the same pictures as `ipb_closed`.
fn patterns() -> impl Iterator<Item = (String, Rational, Vec<Frame>)> {
    let wanted = |e: &serde_json::Value| {
        e["codec"] == "mpeg2"
            && e["container"] == "bare"
            && e["damaged_frames"] == serde_json::json!([])
    };
    manifest().into_iter().filter(wanted).map(|e| {
        let name = e["file"].as_str().unwrap().to_string();
        let fps = |i: usize| e["fps"][i].as_u64().unwrap() as u32;
        let frames = all_frames(&clip(&name).data);
        (name, rate(fps(0), fps(1)), frames)
    })
}

fn bytes(plane: &Plane) -> &[u8] {
    match &plane.samples {
        Samples::U8(v) => v,
        Samples::U16(_) => panic!("MPEG-2 is 8-bit"),
    }
}

/// Over one plane of all frames.
fn psnr(a: &[Frame], b: &[Frame], plane: usize) -> f64 {
    assert_eq!(a.len(), b.len());
    let (mut sum, mut count) = (0u64, 0);
    for (a, b) in a.iter().zip(b) {
        let (a, b) = (bytes(&a.planes[plane]), bytes(&b.planes[plane]));
        assert_eq!(a.len(), b.len());
        count += a.len();
        let squares = a
            .iter()
            .zip(b)
            .map(|(a, b)| u64::from(a.abs_diff(*b)).pow(2));
        sum += squares.sum::<u64>();
    }
    10.0 * (255.0 * 255.0 * count as f64 / sum as f64).log10()
}

fn yuv(width: usize, height: usize, planes: [Vec<u8>; 3]) -> Frame {
    let (cw, ch) = (width.div_ceil(2), height.div_ceil(2));
    let sizes = [(width, height), (cw, ch), (cw, ch)];
    let planes = planes.into_iter().zip(sizes).map(|(samples, (w, h))| {
        assert_eq!(samples.len(), w * h);
        Plane {
            width: w,
            height: h,
            samples: Samples::U8(samples),
        }
    });
    Frame {
        width,
        height,
        bit_depth: 8,
        chroma: ChromaFormat::Yuv420,
        color: ColorInfo::default(),
        planes: planes.collect(),
        status: FrameStatus::Good,
    }
}

/// Another white noise for every `n`: every sample is 128 and up to `reach` (a power of two) more
/// or less.
fn noise(width: usize, height: usize, n: u32, reach: u8) -> Frame {
    let mut state = 0x9E37_79B9_7F4A_7C15u64 ^ u64::from(n + 1) << 20;
    let mut samples = |len: usize| -> Vec<u8> {
        let next = |_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            128 - reach + (state >> 32) as u8 % reach * 2
        };
        (0..len).map(next).collect()
    };
    let half = width.div_ceil(2) * height.div_ceil(2);
    let planes = [samples(width * height), samples(half), samples(half)];
    yuv(width, height, planes)
}

/// Smooth shapes that move by (3, 1) samples a frame over a still gradient.
fn moving(width: usize, height: usize, n: u32) -> Frame {
    let n = n as i32;
    let at = |x: usize, y: usize| {
        let (dx, dy) = (x as i32 - 3 * n - 20, y as i32 - n - 20);
        let inside = dx * dx + dy * dy < 400;
        (if inside {
            200 - dx * 2
        } else {
            60 + (x + y) as i32 / 8
        }) as u8
    };
    let luma = (0..width * height).map(|i| at(i % width, i / width));
    let (cw, ch) = (width.div_ceil(2), height.div_ceil(2));
    let chroma = |add: usize| (0..cw * ch).map(move |i| (100 + add + i % cw / 8) as u8);
    let planes = [luma.collect(), chroma(0).collect(), chroma(30).collect()];
    yuv(width, height, planes)
}

/// Reads numbers of a few bits each from behind a start code.
struct Fields<'a>(&'a [u8], usize);

impl Fields<'_> {
    fn next(&mut self, bits: usize) -> u32 {
        let value = (self.1..self.1 + bits).fold(0, |v, i| {
            v << 1 | u32::from(self.0[i / 8] >> (7 - i % 8) & 1)
        });
        self.1 += bits;
        value
    }
}

/// The headers of one GOP and what its pictures look like from outside.
struct Gop {
    level: u32,
    /// In bits a second, and in bits.
    bit_rate: u64,
    buffer: u64,
    /// drop_frame_flag, hours, minutes, seconds, pictures.
    time_code: [u32; 5],
    /// Per picture, in bits, with the headers in front of it.
    sizes: Vec<u64>,
    /// The quantiser of every slice, and its size in bits.
    quantisers: Vec<u32>,
    slices: Vec<u64>,
    /// Forward, per picture: horizontal, vertical.
    f_codes: Vec<[u32; 2]>,
}

/// Checks everything in the headers that is the same for every stream, and returns the rest.
fn gops(stream: &[u8], config: &Mpeg2Config) -> Vec<Gop> {
    assert!(stream.ends_with(&[0, 0, 1, 0xB7]), "no sequence end code");
    let starts = find_codes(stream, 0xB3);
    assert_eq!(starts[0], 0);
    let rates = [
        (24000, 1001),
        (24, 1),
        (25, 1),
        (30000, 1001),
        (30, 1),
        (50, 1),
        (60000, 1001),
        (60, 1),
    ];
    let wanted = (config.frame_rate.num, config.frame_rate.den);
    let rate_code = 1 + rates.iter().position(|r| *r == wanted).unwrap() as u32;
    let ends = starts.iter().skip(1).copied().chain([stream.len()]);
    let gop = |(start, end): (usize, usize)| {
        let data = &stream[start..end];
        let mut f = Fields(data, 32);
        let (width, height) = (f.next(12), f.next(12));
        // 16:9 for the two sizes of DICOM's high definition syntax, otherwise square samples.
        let wide = matches!((config.width, config.height), (1280, 720) | (1920, 1080));
        assert_eq!(f.next(4), if wide { 3 } else { 1 }, "aspect ratio");
        assert_eq!(f.next(4), rate_code);
        let low_rate = f.next(18);
        assert_eq!(f.next(1), 1);
        let low_buffer = f.next(10);
        assert_eq!(f.next(3), 0, "not constrained, default matrices");

        assert_eq!(f.next(32), 0x1B5);
        assert_eq!(f.next(4), 1);
        assert_eq!(f.next(4), 4, "Main Profile");
        let level = f.next(4);
        assert_eq!(f.next(3), 0b1_01, "progressive, 4:2:0");
        assert_eq!(f.next(2) << 12 | width, config.width);
        assert_eq!(f.next(2) << 12 | height, config.height);
        let bit_rate = 400 * u64::from(f.next(12) << 18 | low_rate);
        assert_eq!(f.next(1), 1);
        let buffer = 16 * 1024 * u64::from(f.next(8) << 10 | low_buffer);
        assert_eq!(f.next(8), 0, "low_delay and the frame rate's factors");

        assert_eq!(f.next(32), 0x1B5);
        assert_eq!(f.next(4), 2);
        assert_eq!(f.next(4), 5 << 1 | 1, "unspecified format, with colour");
        assert_eq!([f.next(8), f.next(8), f.next(8)], [6; 3], "BT.601");
        assert_eq!(f.next(14), config.width);
        assert_eq!(f.next(1), 1);
        assert_eq!(f.next(14), config.height);
        assert_eq!(f.next(3), 0);

        assert_eq!(f.next(32), 0x1B8);
        let (drop, hours, minutes) = (f.next(1), f.next(5), f.next(6));
        assert_eq!(f.next(1), 1);
        let time_code = [drop, hours, minutes, f.next(6), f.next(6)];
        assert_eq!(f.next(7), 0b10_00000, "closed, no broken link");

        let pictures = find_codes(data, 0);
        let mut f_codes = Vec::new();
        for (n, &at) in pictures.iter().enumerate() {
            let mut f = Fields(data, at * 8 + 32);
            assert_eq!(f.next(10), n as u32, "temporal_reference");
            assert_eq!(f.next(3), if n == 0 { 1 } else { 2 }, "I, then P");
            assert_eq!(f.next(16), 0xFFFF, "vbv_delay");
            if n > 0 {
                assert_eq!(f.next(4), 0b0111, "the f_code of MPEG-1");
            }
            assert_eq!(f.next(1), 0, "no extra information");
            while f.1 % 8 != 0 {
                assert_eq!(f.next(1), 0);
            }
            assert_eq!(f.next(32), 0x1B5);
            assert_eq!(f.next(4), 8);
            let f_code = [f.next(4), f.next(4)];
            if n == 0 {
                assert_eq!(f_code, [15; 2]);
            } else {
                // What Main Level allows.
                assert!((1..=8).contains(&f_code[0]) && (1..=5).contains(&f_code[1]));
            }
            assert_eq!(f.next(8), 0xFF, "no backward vectors");
            // 8 bits for DC, a frame picture, frame prediction and DCT only, no concealment
            // vectors, linear scale, table B.15, zigzag, progressive.
            assert_eq!(f.next(14), 0b00_1101_0010_0110);
            f_codes.push(f_code);
        }
        // A picture counts from the end of the one before it.
        let from = [0].into_iter().chain(pictures[1..].iter().copied());
        let to = pictures[1..].iter().copied().chain([data.len()]);
        let sizes = from.zip(to).map(|(a, b)| 8 * (b - a) as u64).collect();
        let rows = config.height.div_ceil(16) as usize;
        let codes = data
            .windows(3)
            .enumerate()
            .filter(|(_, w)| **w == [0, 0, 1]);
        let codes: Vec<usize> = codes.map(|(at, _)| at).chain([data.len()]).collect();
        let slices = codes
            .windows(2)
            .filter(|w| (1..=rows as u8).contains(&data[w[0] + 3]));
        let (quantisers, slices): (Vec<u32>, Vec<u64>) = slices
            .map(|w| (u32::from(data[w[0] + 4] >> 3), 8 * (w[1] - w[0]) as u64))
            .unzip();
        assert_eq!(quantisers.len(), rows * pictures.len(), "a slice per row");
        Gop {
            level,
            bit_rate,
            buffer,
            time_code,
            sizes,
            quantisers,
            slices,
            f_codes,
        }
    };
    starts.iter().copied().zip(ends).map(gop).collect()
}

#[test]
fn decoder_reproduces_the_encoder() {
    for (name, frame_rate, frames) in patterns() {
        // Every escape code at 1, hardly any coefficient at 31.
        let quantisers: &[u8] = match name.as_str() {
            "mpeg2/ipb_closed.m2v" | "mpeg2/long_gop.m2v" => &[1, DEFAULT_QUANTISER, 31],
            _ => &[DEFAULT_QUANTISER],
        };
        for &quantiser in quantisers {
            let config = Mpeg2Config {
                quantiser,
                ..config(frames[0].width, frames[0].height, frame_rate)
            };
            let (stream, reconstruction) =
                encode_with_reconstruction(&config, frames.len() as u32, &|i| {
                    Ok(frames[i as usize].clone())
                })
                .unwrap();
            assert!(stream == encoded(&config, &frames).unwrap(), "{name}");
            let decoded = all_frames(&stream);
            assert_eq!(decoded.len(), frames.len());
            for (n, (ours, theirs)) in reconstruction.iter().zip(&decoded).enumerate() {
                assert_eq!(theirs.status, FrameStatus::Good, "{name}: frame {n}");
                assert!(ours == theirs, "{name} at {quantiser}: frame {n}");
            }
        }
    }
}

#[test]
fn quality() {
    for (name, frame_rate, frames) in patterns() {
        let config = config(frames[0].width, frames[0].height, frame_rate);
        let stream = encoded(&config, &frames).unwrap();
        for gop in gops(&stream, &config) {
            let kept = gop
                .quantisers
                .iter()
                .all(|&q| q == u32::from(DEFAULT_QUANTISER));
            assert!(kept, "{name}: the bit rate limit applies");
        }
        let luma = psnr(&frames, &all_frames(&stream), 0);
        println!("{name}: {luma:.2} dB, {} bytes", stream.len());
        assert!(luma >= 38.0, "{name}: {luma:.2} dB");
    }
}

#[test]
fn threads_do_not_change_bytes() {
    let clip = all_frames(&clip("mpeg2/ipb_closed.m2v").data);
    let looped: Vec<Frame> = clip.iter().cycle().take(130).cloned().collect();
    // The second one has GOPs over the bit rate limit between others.
    let mixed: Vec<Frame> = (0..100)
        .map(|n| {
            if n / 25 % 2 == 0 {
                noise(720, 576, n, 32)
            } else {
                moving(720, 576, n)
            }
        })
        .collect();
    for frames in [&looped, &mixed] {
        let config = config(frames[0].width, frames[0].height, PAL);
        let run = |threads| in_pool(threads, || encoded(&config, frames).unwrap());
        let one = run(1);
        assert!(one == run(8));
        assert!(one == run(3));
    }
}

#[test]
fn keyframe_every_second() {
    for (frame_rate, most) in [
        (rate(24000, 1001), 23),
        (PAL, 25),
        (rate(30000, 1001), 29),
        (rate(30, 1), 30),
        (rate(60, 1), 60),
    ] {
        for count in [1, most, most + 1, 2 * most, 3 * most + 7] {
            let config = config(64, 48, frame_rate);
            let stream = encode(&config, count, &|n| Ok(moving(64, 48, n))).unwrap();
            let ix = index_of(&stream);
            assert_eq!(ix.frame_count(), count);
            assert_eq!(ix.frame_rate, Some(frame_rate));
            let keys: Vec<usize> = (0..count as usize)
                .filter(|&n| ix.units[n].keyframe)
                .collect();
            assert_eq!(keys[0], 0);
            let ends = keys.iter().skip(1).copied().chain([count as usize]);
            assert!(keys.iter().zip(ends).all(|(a, b)| b - a <= most as usize));
            // No more of them than it takes.
            assert_eq!(keys.len(), count.div_ceil(most) as usize);

            // Each GOP decodes alone; `gops` checks that it says so.
            assert_eq!(gops(&stream, &config).len(), keys.len());
            let all = all_frames(&stream);
            let last = *keys.last().unwrap();
            let alone = all_frames(&stream[ix.units[last].offset..]);
            assert!(alone == all[last..]);
        }
    }
}

#[test]
fn time_codes_count_the_frames() {
    // 20 minutes of tiny pictures.
    for (frame_rate, count) in [
        (PAL, 30_100),
        (rate(30000, 1001), 36_100),
        (rate(60, 1), 4000),
    ] {
        let config = config(16, 16, frame_rate);
        let grey = from_grey8(&[90; 256], 16, 16).unwrap();
        let stream = encode(&config, count, &|_| Ok(grey.clone())).unwrap();
        let base = frame_rate.num.div_ceil(frame_rate.den);
        let drop = frame_rate.den == 1001;
        // Counts like a clock: all numbers in turn but the ones that drop-frame counting leaves out.
        let mut clock = (0..).flat_map(|t| (0..base).map(move |p| (t / 60, t % 60, p)));
        let mut next = || loop {
            let (minute, second, picture) = clock.next().unwrap();
            if !(drop && second == 0 && picture < 2 && minute % 10 != 0) {
                return [drop.into(), minute / 60, minute % 60, second, picture];
            }
        };
        for (n, gop) in gops(&stream, &config).iter().enumerate() {
            assert_eq!(gop.time_code, next(), "GOP {n} at {frame_rate:?}");
            for _ in 1..gop.sizes.len() {
                next();
            }
        }
    }
}

#[test]
fn small_and_odd_sizes() {
    for (width, height) in [(1, 1), (17, 33), (355, 287), (16, 16), (2, 31)] {
        let frames: Vec<Frame> = (0..5).map(|n| moving(width, height, n)).collect();
        let config = config(width, height, PAL);
        let stream = encoded(&config, &frames).unwrap();
        let decoded = all_frames(&stream);
        assert_eq!(decoded.len(), 5);
        for (a, b) in frames.iter().zip(&decoded) {
            assert_eq!((b.width, b.height), (width, height));
            assert_eq!(b.status, FrameStatus::Good);
            for plane in 0..3 {
                assert_eq!(a.planes[plane].samples.len(), b.planes[plane].samples.len());
            }
        }
        // The padding must not reach into the picture.
        assert!(psnr(&frames, &decoded, 0) > 36.0, "{width}x{height}");
        assert!(psnr(&frames, &decoded, 1) > 36.0, "{width}x{height}");
    }
}

#[test]
fn grey_and_colour_come_back() {
    let grey = from_grey8(&[[40; 480], [200; 480]].concat(), 40, 24).unwrap();
    let config = config(40, 24, PAL);
    let decoded = all_frames(&encoded(&config, &[grey.clone(), grey.clone()]).unwrap());
    for frame in &decoded {
        assert_eq!(frame.chroma, ChromaFormat::Yuv420);
        assert!(psnr(std::slice::from_ref(&grey), std::slice::from_ref(frame), 0) > 38.0);
        assert!(frame.planes[1..]
            .iter()
            .all(|p| bytes(p).iter().all(|&v| v == 128)));
    }
    let red = from_rgb8(&[200, 30, 40].repeat(40 * 24), 40, 24).unwrap();
    let decoded = all_frames(&encoded(&config, std::slice::from_ref(&red)).unwrap());
    assert_eq!(decoded[0].color, ColorInfo::default());
    for plane in 0..3 {
        let expected = bytes(&red.planes[plane])[0];
        let close = |v: &u8| v.abs_diff(expected) <= 2;
        assert!(bytes(&decoded[0].planes[plane]).iter().all(close));
    }
}

#[test]
fn rates() {
    let cases = [
        (10.0, rate(30, 1), rate(24000, 1001)),
        (29.97, rate(30, 1), rate(30000, 1001)),
        (25.0, PAL, PAL),
        (30.0, PAL, PAL),
        (60.0, rate(30, 1), rate(30, 1)),
        (59.94, rate(60, 1), rate(60000, 1001)),
        (24.2, rate(60, 1), rate(24, 1)),
        (41.0, rate(60, 1), rate(50, 1)),
        // `max` need not be one of the eight, nor be reduced.
        (30.0, rate(58, 2), PAL),
        // What no video has.
        (0.0, rate(30, 1), rate(24000, 1001)),
        (-5.0, rate(30, 1), rate(24000, 1001)),
        (f64::NEG_INFINITY, rate(30, 1), rate(24000, 1001)),
        (f64::INFINITY, rate(30, 1), rate(30, 1)),
        (1e300, rate(60, 1), rate(60, 1)),
        (f64::NAN, rate(30, 1), PAL),
        (f64::NAN, rate(24, 1), rate(24, 1)),
        // Nothing is low enough.
        (10.0, rate(5, 1), rate(24000, 1001)),
        (10.0, rate(0, 0), rate(24000, 1001)),
    ];
    for (fps, max, expected) in cases {
        assert_eq!(
            nearest_frame_rate(fps, max),
            expected,
            "{fps} up to {max:?}"
        );
    }
}

#[test]
fn levels_follow_from_size_and_rate() {
    const MAIN: u32 = 8;
    const HIGH: u32 = 4;
    for (width, height, frame_rate, level) in [
        // Never Low Level or High-1440: DICOM names only Main Level and High Level.
        (16, 16, PAL, MAIN),
        (720, 576, PAL, MAIN),
        (720, 480, rate(30, 1), MAIN),
        (720, 480, rate(24, 1), MAIN),
        // More than 480 lines only at 25 frames a second.
        (720, 576, rate(24, 1), HIGH),
        (16, 481, rate(30, 1), HIGH),
        // Too many samples a second, too many lines, too many samples a line, too many frames.
        (720, 576, rate(30000, 1001), HIGH),
        (16, 577, PAL, HIGH),
        (721, 16, PAL, HIGH),
        (16, 16, rate(50, 1), HIGH),
        (1280, 720, rate(50, 1), HIGH),
        (1280, 720, rate(60, 1), HIGH),
        (1441, 16, PAL, HIGH),
        (1920, 1080, rate(30, 1), HIGH),
    ] {
        let config = config(width, height, frame_rate);
        let grey = from_grey8(&vec![90; width * height], width, height).unwrap();
        let stream = encoded(&config, &[grey]).unwrap();
        let gop = &gops(&stream, &config)[0];
        assert_eq!(gop.level, level, "{width}x{height} at {frame_rate:?}");
        let (bit_rate, buffer) = match level {
            MAIN => (15_000_000, 1_835_008),
            _ => (80_000_000, 9_781_248),
        };
        assert_eq!((gop.bit_rate, gop.buffer), (bit_rate, buffer));
    }
}

#[test]
fn only_the_two_hd_sizes_are_16_to_9() {
    for (width, height, aspect) in [
        (1280, 720, 3),
        (1920, 1080, 3),
        (1920, 1088, 1),
        (1280, 721, 1),
        // Also 16:9, but not a size that DICOM asks it for.
        (640, 360, 1),
        (720, 576, 1),
    ] {
        let grey = from_grey8(&vec![90; width * height], width, height).unwrap();
        let stream = encoded(&config(width, height, PAL), &[grey]).unwrap();
        assert_eq!(stream[7] >> 4, aspect, "{width}x{height}");
    }
}

#[test]
fn what_no_level_allows_is_an_error() {
    for (width, height, frame_rate) in [
        (1921, 16, PAL),
        (16, 1089, PAL),
        (1920, 1080, rate(50, 1)),
        (16383, 16, PAL),
    ] {
        let frame = |_| -> Result<Frame, VideoError> { panic!("no frame is needed") };
        let result = encode(&config(width, height, frame_rate), 1, &frame);
        let Err(VideoError::Unsupported(what)) = result else {
            panic!("{width}x{height}: {result:?}");
        };
        assert!(what.contains("High Level"), "{what}");
    }
}

#[test]
fn unusable_input_is_an_error() {
    let good = config(32, 32, PAL);
    let refused = |config: &Mpeg2Config, frames: u32| {
        let frame = |_| -> Result<Frame, VideoError> { panic!("no frame is needed") };
        let result = encode(config, frames, &frame);
        assert!(
            matches!(result, Err(VideoError::InvalidInput(_))),
            "{config:?}: {result:?}"
        );
    };
    refused(&good, 0);
    for quantiser in [0, 32, 255] {
        refused(&Mpeg2Config { quantiser, ..good }, 1);
    }
    for size in [0, 4096, 8192, 16384, u32::MAX] {
        refused(
            &Mpeg2Config {
                width: size,
                ..good
            },
            1,
        );
        refused(
            &Mpeg2Config {
                height: size,
                ..good
            },
            1,
        );
    }
    for frame_rate in [
        rate(10, 1),
        rate(0, 1),
        rate(25, 0),
        rate(0, 0),
        rate(u32::MAX, 1),
    ] {
        refused(&Mpeg2Config { frame_rate, ..good }, 1);
    }

    // The same rate, not reduced, is fine.
    let twice = config(32, 32, rate(50, 2));
    assert!(encode(&twice, 1, &|_| Ok(moving(32, 32, 0))).is_ok());

    let frame = moving(32, 32, 0);
    let mut wrong = vec![moving(32, 31, 0), moving(34, 32, 0)];
    let mut change = |edit: &dyn Fn(&mut Frame)| {
        let mut frame = frame.clone();
        edit(&mut frame);
        wrong.push(frame);
    };
    change(&|f| f.bit_depth = 10);
    change(&|f| f.chroma = ChromaFormat::Yuv422);
    change(&|f| f.chroma = ChromaFormat::Grey);
    change(&|f| f.planes[0].samples = Samples::U16(vec![0; 1024]));
    change(&|f| f.planes[0].samples = Samples::U8(vec![0; 1023]));
    change(&|f| f.planes[2].width = 15);
    change(&|f| drop(f.planes.pop()));
    change(&|f| f.planes.clear());
    // The stream says BT.601, limited range.
    change(&|f| f.color.matrix = Matrix::Bt709);
    change(&|f| f.color.full_range = true);
    for (i, wrong) in wrong.iter().enumerate() {
        let frames = [frame.clone(), wrong.clone()];
        let result = encoded(&good, &frames);
        let Err(VideoError::InvalidInput(what)) = result else {
            panic!("{i}: {result:?}");
        };
        assert!(what.contains("frame 1"), "{what}");
    }
}

#[test]
fn the_first_failing_frame_ends_it() {
    for (fails, expected) in [(&[40, 41, 99][..], 40), (&[99, 260], 99), (&[0], 0)] {
        for threads in [1, 3, 8] {
            let latest = AtomicU32::new(0);
            let result = in_pool(threads, || {
                encode(&config(32, 32, PAL), 100_000, &|n| {
                    latest.fetch_max(n, Ordering::Relaxed);
                    if fails.contains(&n) {
                        return Err(VideoError::NotVideo(format!("no frame {n}")));
                    }
                    Ok(moving(32, 32, n))
                })
            });
            let error = VideoError::NotVideo(format!("no frame {expected}"));
            assert_eq!(result, Err(error), "{threads} threads");
            assert!(latest.into_inner() < 2000, "it goes on after an error");
        }
    }
}

#[test]
fn each_frame_is_asked_for_once() {
    // Also where GOPs are encoded again.
    let calls: Vec<AtomicU32> = (0..50).map(|_| AtomicU32::new(0)).collect();
    encode(&config(720, 576, PAL), 50, &|n| {
        calls[n as usize].fetch_add(1, Ordering::Relaxed);
        Ok(noise(720, 576, n, 32))
    })
    .unwrap();
    assert!(calls.iter().all(|c| c.load(Ordering::Relaxed) == 1));
}

/// Runs the standard's buffer (Annex C) in its variable rate mode: it is full when the first
/// picture is taken out, fills at the bit rate until it is full, and never has too little.
fn assert_buffer_holds(gops: &[Gop], fps: f64) {
    let mut level = gops[0].buffer as f64;
    for size in gops.iter().flat_map(|g| &g.sizes) {
        assert!(
            *size as f64 <= level,
            "a picture of {size} bits comes too late"
        );
        let filled = level - *size as f64 + gops[0].bit_rate as f64 / fps;
        level = filled.min(gops[0].buffer as f64);
    }
}

#[test]
fn noise_stays_within_the_bit_rate() {
    // Noise in the middle second only.
    let frames: Vec<Frame> = (0..75)
        .map(|n| {
            if n / 25 == 1 {
                noise(720, 576, n, 32)
            } else {
                moving(720, 576, n)
            }
        })
        .collect();
    let config = config(720, 576, PAL);
    let stream = encoded(&config, &frames).unwrap();
    let gops = gops(&stream, &config);
    assert_eq!(gops.len(), 3);
    for (n, gop) in gops.iter().enumerate() {
        assert_eq!(gop.level, 8, "Main Level");
        assert!(gop.sizes.iter().sum::<u64>() <= 15_000_000, "GOP {n}");
        // One quantiser for all of it, a coarser one only where it is needed.
        let used = gop.quantisers[0];
        println!(
            "GOP {n}: quantiser {used}, {} bits",
            gop.sizes.iter().sum::<u64>()
        );
        assert!(gop.quantisers.iter().all(|&q| q == used));
        assert_eq!(used > u32::from(DEFAULT_QUANTISER), n == 1);
    }
    assert_buffer_holds(&gops, 25.0);

    // It took the first quantiser that fits.
    let used = gops[1].quantisers[0] as u8;
    let noisy = &frames[25..50];
    let again = |quantiser| {
        let config = Mpeg2Config {
            quantiser,
            ..config
        };
        let stream = encoded(&config, noisy).unwrap();
        self::gops(&stream, &config)[0].quantisers[0] as u8
    };
    assert_eq!(again(used - 1), used);
    assert_eq!(again(used), used);
    assert_eq!(again(used + 1), used + 1);
}

#[test]
fn a_finer_quantiser_can_fit_where_the_coarsest_does_not() {
    // A checkerboard in every plane that inverts with every frame.
    let board = |n: u32| {
        let plane = |width: usize, height: usize| {
            let at = |i: usize| ((i % width + i / width + n as usize) % 2 * 255) as u8;
            (0..width * height).map(at).collect::<Vec<u8>>()
        };
        Ok(yuv(
            720,
            576,
            [plane(720, 576), plane(360, 288), plane(360, 288)],
        ))
    };
    let at = |quantiser| {
        let config = Mpeg2Config {
            quantiser,
            ..config(720, 576, PAL)
        };
        encode(&config, 5, &board)
    };
    assert!(at(3).is_ok());
    // So the error may not say that nothing fits, only what was tried.
    let Err(VideoError::Unsupported(what)) = at(31) else {
        panic!("it fits");
    };
    println!("{what}");
    assert!(
        what.contains("15 Mbit/s") && what.contains("Main Level"),
        "{what}"
    );
    assert!(
        what.contains("from 31 to 31") && !what.contains("coarsest"),
        "{what}"
    );
}

#[test]
fn macroblocks_stay_within_their_limit() {
    // At the finest quantiser noise takes well over the 4608 bits that a macroblock may have. Only
    // two in each row may exceed that, by 384 escape codes of 24 bits at the very most.
    let config = Mpeg2Config {
        quantiser: 1,
        ..config(320, 64, PAL)
    };
    let stream = encode(&config, 10, &|n| Ok(noise(320, 64, n, 128))).unwrap();
    let gop = &gops(&stream, &config)[0];
    println!(
        "quantiser {}, {:?}",
        gop.quantisers[0],
        gop.slices.iter().max()
    );
    assert!(gop.quantisers[0] > 1);
    assert!(gop
        .slices
        .iter()
        .all(|&bits| bits < 18 * 4608 + 2 * 384 * 25));
    assert!(
        gop.slices.iter().any(|&bits| bits > 15 * 4608),
        "coarser than needed"
    );
}

#[test]
fn motion_is_followed_but_not_out_of_the_picture() {
    // A window that moves over a larger, soft picture: noise, scaled up 12 times.
    let scene = noise(80, 80, 0, 64);
    let scene = bytes(&scene.planes[0]);
    let window = |n: u32, speed: [i32; 2]| {
        let [left, top] = speed.map(|s| (400 + s * n as i32) as usize);
        let at = |x: usize, y: usize| {
            let (x, y) = (left + x, top + y);
            let row = |r: usize| {
                let [a, b] = [0, 1].map(|c| usize::from(scene[r * 80 + x / 12 + c]));
                a * (12 - x % 12) + b * (x % 12)
            };
            ((row(y / 12) * (12 - y % 12) + row(y / 12 + 1) * (y % 12)) / 144) as u8
        };
        let luma = (0..176 * 144).map(|i| at(i % 176, i / 176)).collect();
        yuv(176, 144, [luma, vec![128; 88 * 72], vec![128; 88 * 72]])
    };
    let config = config(176, 144, PAL);
    for (speed, f_code) in [([1, 0], [1, 1]), ([-7, 5], [1, 1]), ([11, -18], [2, 3])] {
        let stream = encode(&config, 8, &|n| Ok(window(n, speed))).unwrap();
        let gop = &gops(&stream, &config)[0];
        println!("{speed:?}: {:?} {:?}", gop.f_codes, gop.sizes);
        for (f, least) in gop.f_codes[1..].iter().zip([f_code; 7]) {
            assert!(f[0] >= least[0] && f[1] >= least[1], "{speed:?}: {f:?}");
        }
        assert!(
            gop.sizes[1..].iter().all(|&s| s < gop.sizes[0] / 2),
            "{speed:?}"
        );
        // Our decoder calls a vector that leaves the picture damage.
        assert!(all_frames(&stream)
            .iter()
            .all(|f| f.status == FrameStatus::Good));
    }
}

#[test]
fn what_fits_at_no_quantiser_is_an_error() {
    // Samples that are black or white at random.
    let harsh = |n| {
        let mut frame = noise(720, 576, n, 64);
        for plane in &mut frame.planes {
            let Samples::U8(samples) = &mut plane.samples else {
                unreachable!()
            };
            samples
                .iter_mut()
                .for_each(|v| *v = if *v < 128 { 0 } else { 255 });
        }
        Ok(frame)
    };
    let config = config(720, 576, PAL);
    for threads in [1, 8] {
        let result = in_pool(threads, || encode(&config, 60, &harsh));
        let Err(VideoError::Unsupported(what)) = result else {
            panic!("{:?}", result.map(|s| s.len()));
        };
        println!("{what}");
        assert!(
            what.contains("15 Mbit/s") && what.contains("Main Level"),
            "{what}"
        );
        assert!(what.contains("frames 0 to 19"), "{what}");
    }
    // A few pictures alone may fill the buffer, which is all there before the first one is shown.
    let some = |n| Ok(noise(720, 576, n, 128));
    let stream = encode(&config, 2, &some).unwrap();
    let gops = gops(&stream, &config);
    assert!(gops[0].sizes.iter().sum::<u64>() > 2 * 15_000_000 / 25);
    assert_buffer_holds(&gops, 25.0);
}

#[test]
fn no_start_code_hides_in_the_data() {
    // 25 pictures of 4 rows, 7 headers in front of them and their own two.
    let config = Mpeg2Config {
        quantiser: 1,
        ..config(64, 64, PAL)
    };
    let stream = encode(&config, 25, &|n| Ok(noise(64, 64, n, 128))).unwrap();
    let all = stream.windows(3).filter(|w| **w == [0, 0, 1]).count();
    assert_eq!(all, 4 + 25 * (2 + 4) + 1);
    assert!(stream.starts_with(&code(0xB3, &[])));
}
