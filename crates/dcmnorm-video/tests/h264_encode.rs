//! The H.264 encoder: what our decoder makes of its streams, and the rules they must keep.
//! scripts/video-h264-encode.py has FFmpeg decode them too, and compares sizes with x264.
#![cfg(feature = "video-h264")]

use dcmnorm_video::h264::encode::{
    encode, level_needed, H264Config, H264Encoder, H264Video, Level, DEFAULT_QUANTISER,
};
use dcmnorm_video::{
    decode_frames, from_grey8, from_rgb8, index, Frame, FrameStatus, Limits, Rational, Samples,
    VideoCodec, VideoError,
};
use sha2::{Digest, Sha256};

fn config(width: u32, height: u32) -> H264Config {
    H264Config {
        width,
        height,
        frame_rate: Rational { num: 10, den: 1 },
        quantiser: DEFAULT_QUANTISER,
        highest_level: Level::L6_2,
    }
}

/// Numbers that look random but are always the same.
fn noise(seed: u32) -> impl FnMut() -> u8 {
    let mut state = seed.wrapping_mul(0x9E37_79B9) | 1;
    move || {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        (state >> 11) as u8
    }
}

/// A texture that moves by fractions of samples, a box that moves the other way, and some noise.
fn scene(width: u32, height: u32, n: u32) -> Frame {
    let mut grain = noise(n + 1);
    let mut rgb = Vec::new();
    for y in 0..height {
        for x in 0..width {
            let (u, v) = (4 * x + 5 * n, 4 * y + 3 * n);
            let wave = |a: u32, b: u32| (a % b).abs_diff(b / 2) * 255 / b;
            let mut pixel = [wave(u + v, 90), wave(u + 2 * v, 134), wave(3 * u, 170)];
            let (left, top) = (60_u32.wrapping_sub(3 * n) % 64, 20 + n);
            if (left..left + 30).contains(&x) && (top..top + 25).contains(&y) {
                pixel = [200, 40 + x % 7 * 20, 60];
            }
            rgb.extend(pixel.map(|p| (p + u32::from(grain() % 8)).min(255) as u8));
        }
    }
    from_rgb8(&rgb, width as usize, height as usize).unwrap()
}

fn rough(width: u32, height: u32, n: u32) -> Frame {
    let mut next = noise(1000 + n);
    let rgb: Vec<u8> = (0..width * height * 3).map(|_| next()).collect();
    from_rgb8(&rgb, width as usize, height as usize).unwrap()
}

fn samples(frame: &Frame) -> Vec<u8> {
    let mut out = Vec::new();
    for plane in &frame.planes {
        let Samples::U8(plane) = &plane.samples else {
            panic!("the encoder is for 8 bits");
        };
        out.extend(plane);
    }
    out
}

fn decoded(stream: &[u8]) -> Vec<Vec<u8>> {
    let mut frames = Vec::new();
    let index = index(stream, VideoCodec::H264, &Limits::default()).unwrap();
    decode_frames(stream, &index, 0..index.frame_count(), &mut |_, frame| {
        assert_eq!(frame.status, FrameStatus::Good);
        frames.push(samples(&frame));
        Ok(())
    })
    .unwrap();
    frames
}

/// Encodes and checks that our decoder makes of the stream what the encoder says it does.
fn check(
    what: &str,
    config: &H264Config,
    count: u32,
    frame: impl Fn(u32) -> Frame,
) -> (H264Video, Vec<Frame>) {
    let mut encoder = H264Encoder::new(config).unwrap().keeping_reconstruction();
    for n in 0..count {
        encoder.add(&frame(n)).unwrap();
    }
    let (video, rebuilt) = encoder.finish_with_reconstruction().unwrap();
    assert_eq!(rebuilt.len(), count as usize, "{what}");
    let frames = decoded(&video.to_stream());
    assert_eq!(frames.len(), count as usize, "{what}");
    for (n, (ours, rebuilt)) in frames.iter().zip(&rebuilt).enumerate() {
        assert_eq!((rebuilt.width, rebuilt.height), {
            let (width, height) = video.size();
            (width as usize, height as usize)
        });
        assert!(*ours == samples(rebuilt), "{what}: frame {n} differs");
    }
    (video, rebuilt)
}

#[test]
fn our_decoder_rebuilds_what_the_encoder_does() {
    for quantiser in [0, 4, 12, 20, 23, 30, 40, 51] {
        let config = H264Config {
            quantiser,
            ..config(144, 112)
        };
        check(&format!("quantiser {quantiser}"), &config, 14, |n| {
            scene(144, 112, n)
        });
    }
    for (width, height) in [
        (1, 1),
        (2, 2),
        (16, 16),
        (17, 33),
        (16, 200),
        (200, 16),
        (355, 287),
    ] {
        let what = format!("{width}x{height}");
        check(&what, &config(width, height), 4, |n| {
            scene(width, height, n)
        });
    }
}

/// At fine quantisers noise takes more bits than the samples themselves, which are sent instead.
#[test]
fn noise_is_sent_as_it_is_when_that_is_shorter() {
    for quantiser in [0, 1, 8, 23] {
        let config = H264Config {
            quantiser,
            ..config(80, 64)
        };
        let (video, rebuilt) = check("noise", &config, 12, |n| rough(80, 64, n));
        // 20 macroblocks with 3200 bits at most, and some for headers.
        let most = 12 * (20 * 400 + 100);
        assert!(video.to_stream().len() < most, "quantiser {quantiser}");
        if quantiser == 0 {
            let exact = rebuilt.iter().enumerate();
            let exact = exact.filter(|(n, f)| samples(f) == samples(&rough(80, 64, *n as u32)));
            assert_eq!(exact.count(), 12);
        }
    }
}

#[test]
fn quality_is_good_at_the_default() {
    let (_, rebuilt) = check("quality", &config(144, 112), 10, |n| scene(144, 112, n));
    for (n, frame) in rebuilt.iter().enumerate() {
        let source = samples(&scene(144, 112, n as u32));
        let pairs = source.iter().zip(samples(frame));
        let error: u64 = pairs.map(|(&a, b)| u64::from(a.abs_diff(b)).pow(2)).sum();
        // 38 dB.
        assert!(error * 1000 < source.len() as u64 * 10_306, "{n}: {error}");
    }
}

#[test]
fn a_still_picture_costs_next_to_nothing() {
    let still = scene(320, 240, 0);
    let (video, _) = check("still", &config(320, 240), 10, |_| still.clone());
    let one = check("one", &config(320, 240), 1, |_| still.clone()).0;
    let [all, first] = [&video, &one].map(|v| v.to_stream().len());
    assert!(all < first + first / 4, "{all} {first}");
}

#[test]
fn grey_becomes_colour_without_any() {
    let grey: Vec<u8> = (0..64 * 48).map(|i| (i % 251) as u8).collect();
    let frame = from_grey8(&grey, 64, 48).unwrap();
    let (_, rebuilt) = check("grey", &config(64, 48), 3, |_| frame.clone());
    for frame in rebuilt {
        assert!(samples(&frame)[64 * 48..].iter().all(|&v| v == 128));
    }
}

/// The types of the NAL units of a stream.
fn nal_types(stream: &[u8]) -> Vec<u8> {
    let starts = stream.windows(4).enumerate();
    let starts = starts.filter(|(_, w)| **w == [0, 0, 0, 1]);
    starts.map(|(at, _)| stream[at + 4] & 31).collect()
}

#[test]
fn a_keyframe_comes_every_second_at_least() {
    for (num, den, every) in [(10, 1, 10), (30000, 1001, 29), (5, 2, 2), (1, 4, 1)] {
        let config = H264Config {
            frame_rate: Rational { num, den },
            ..config(32, 32)
        };
        let count = 2 * every + 1;
        let (video, _) = check("keyframes", &config, count, |n| scene(32, 32, n));
        let expected: Vec<u8> = (0..count)
            .flat_map(|n| {
                if n % every == 0 {
                    vec![7, 8, 5]
                } else {
                    vec![1]
                }
            })
            .collect();
        assert_eq!(nal_types(&video.to_stream()), expected, "{num}/{den}");
    }
}

/// Frames a whole segment apart are in different ones, which are encoded side by side.
#[cfg(not(target_arch = "wasm32"))]
#[test]
fn the_number_of_threads_changes_nothing() {
    let run = |threads: usize, highest_level: Level| {
        let pool = rayon::ThreadPoolBuilder::new().num_threads(threads);
        let config = H264Config {
            highest_level,
            ..config(96, 80)
        };
        let encode = || encode(&config, 45, &mut |n| Ok(scene(96, 80, n))).unwrap();
        pool.build().unwrap().install(encode)
    };
    let one = run(1, Level::L6_2);
    for threads in [2, 3, 16] {
        assert!(run(threads, Level::L6_2) == one, "{threads} threads");
    }
    assert!(run(4, Level::L4_1) == one);
    assert!(run(1, Level::L4_1) == one);
}

/// Where a level limits the bits, a segment is encoded again until it fits, and the first and the
/// last one may take more. None of that may depend on when the segments are encoded: with one
/// thread, one by one.
#[cfg(not(target_arch = "wasm32"))]
#[test]
fn the_number_of_threads_changes_nothing_at_the_limit_of_a_level() {
    let highest_level = Level::from_idc(11).unwrap();
    let limited = H264Config {
        highest_level,
        ..config(176, 144)
    };
    let frames: Vec<Frame> = (0..5).map(|n| rough(176, 144, n)).collect();
    let run = |threads: usize, config: &H264Config, count: u32| {
        let pool = rayon::ThreadPoolBuilder::new().num_threads(threads);
        let encode = || encode(config, count, &mut |n| Ok(frames[n as usize % 5].clone())).unwrap();
        pool.build().unwrap().install(encode)
    };
    // Ten frames are a segment.
    let mut sizes = Vec::new();
    for count in [9, 10, 11, 19, 20, 21, 30] {
        let one = run(1, &limited, count);
        assert!(one.level() <= highest_level);
        for threads in [2, 8] {
            assert!(run(threads, &limited, count) == one, "{count}: {threads}");
        }
        sizes.push(one.to_stream().len());
    }
    // It did set a limit, and what it allows is used: 240 kbit a second and a buffer of 625 kbit.
    assert!(run(1, &config(176, 144), 10).level() > highest_level);
    let allowed = |seconds: usize| (240_000 * seconds + 625_000) / 8;
    for (seconds, size) in [(1, sizes[1]), (2, sizes[4]), (3, sizes[6])] {
        assert!(size < allowed(seconds), "{seconds}: {size}");
        assert!(size > allowed(seconds) * 3 / 4, "{seconds}: {size}");
    }
}

/// The same bytes on every platform: this test also runs where the numbers were not made.
#[test]
fn the_stream_is_always_the_same() {
    let video = encode(&config(100, 60), 12, &mut |n| Ok(scene(100, 60, n))).unwrap();
    let hash = Sha256::digest(video.to_stream());
    let hash: String = hash.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(
        hash,
        "39e097a59cfd7a15d9ce048c01901083a288f578d992e6e79124b7ecd8141893"
    );
}

/// Streams of this encoder that FFmpeg has decoded, in test/files/video/encoder: a wrong table would
/// not show if our decoder had the same. scripts/video-h264-encode.py has FFmpeg check them again.
///
/// If the encoder is changed on purpose, run this with DCMNORM_WRITE_STREAMS=1, then the script,
/// which prints what to put into `decoded.sha256`.
#[test]
fn ffmpeg_has_decoded_the_same() {
    let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let folder = folder.join("../../test/files/video/encoder");
    let rewrite = std::env::var_os("DCMNORM_WRITE_STREAMS").is_some();
    let hashes = std::fs::read_to_string(folder.join("decoded.sha256")).unwrap();
    type Source = fn(u32, u32, u32) -> Frame;
    let cases: [(&str, u8, [u32; 2], u32, Source); 5] = [
        ("fine", 6, [143, 111], 6, scene),
        ("usual", 23, [143, 111], 14, scene),
        ("coarse", 41, [143, 111], 14, scene),
        ("noise", 1, [48, 48], 4, rough),
        // Frame numbers start again after 256 of them.
        ("long", 30, [32, 32], 300, scene),
    ];
    for (name, quantiser, [width, height], count, source) in cases {
        let config = H264Config {
            quantiser,
            frame_rate: Rational {
                num: if count > 256 { 290 } else { 10 },
                den: 1,
            },
            ..config(width, height)
        };
        let (video, rebuilt) = check(name, &config, count, |n| source(width, height, n));
        let path = folder.join(name).with_extension("h264");
        if rewrite {
            std::fs::write(&path, video.to_stream()).unwrap();
            continue;
        }
        assert!(std::fs::read(&path).unwrap() == video.to_stream(), "{name}");
        let mut hash = Sha256::new();
        rebuilt.iter().for_each(|frame| hash.update(samples(frame)));
        let hash: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        assert!(
            hashes.contains(&format!("{hash}  {name}.h264")),
            "{name}: {hash}"
        );
    }
}

#[test]
fn the_level_is_the_one_that_is_needed() {
    let level = |width, height, num, quantiser| {
        let config = H264Config {
            frame_rate: Rational { num, den: 1 },
            quantiser,
            ..config(width, height)
        };
        let video = encode(&config, 2, &mut |n| Ok(rough(width, height, n))).unwrap();
        // It is in the sequence parameter set, behind the profile and its constraints.
        assert_eq!(video.to_stream()[7], video.level().idc());
        video.level().to_string()
    };
    assert_eq!(level(176, 144, 10, 51), "1.0");
    // The keyframe alone is larger than the buffer of level 1.
    assert_eq!(level(176, 144, 10, 4), "1.1");
    assert_eq!(level(640, 480, 30, 51), "3.0");
    let rate = Rational { num: 25, den: 1 };
    assert_eq!(
        level_needed(1920, 1080, rate, &[10_000; 9]),
        Some(Level::L4_0)
    );
    assert_eq!(level_needed(0, 16, rate, &[]), None);
}

#[test]
fn a_level_that_is_asked_for_is_kept() {
    // This noise needs more than the 5 Mbit/s of level 2.1 (in High profile).
    let highest_level = Level::from_idc(21).unwrap();
    let config = H264Config {
        frame_rate: Rational { num: 15, den: 1 },
        quantiser: 18,
        highest_level,
        ..config(176, 144)
    };
    let mut encoder = H264Encoder::new(&config).unwrap();
    for n in 0..40 {
        encoder.add(&rough(176, 144, n % 3)).unwrap();
    }
    let video = encoder.finish().unwrap();
    assert!(video.level() <= highest_level);
    let free = H264Config {
        highest_level: Level::L6_2,
        ..config
    };
    let free = encode(&free, 3, &mut |n| Ok(rough(176, 144, n))).unwrap();
    assert!(free.to_stream().len() / 3 > video.to_stream().len() / 40);
    assert_eq!(Level::from_idc(14), None);
}

#[test]
fn what_cannot_be_encoded_is_refused() {
    let refused = |config: H264Config| H264Encoder::new(&config).err().unwrap();
    let zero = refused(config(0, 10));
    assert!(matches!(zero, VideoError::InvalidInput(_)), "{zero}");
    assert!(H264Encoder::new(&config(8192, 4352)).is_ok());
    for (width, height) in [(8193, 16), (16, 8193), (8192, 8192), (8192, 4353)] {
        let large = refused(config(width, height)).to_string();
        assert!(large.contains(&format!("{width}x{height}")), "{large}");
        assert!(large.contains("8192 columns") && large.contains("35651584 pixels"));
    }
    for (num, den) in [(0, 1), (1, 0), (u32::MAX, 1)] {
        let frame_rate = Rational { num, den };
        let error = refused(H264Config {
            frame_rate,
            ..config(16, 16)
        });
        assert!(matches!(error, VideoError::InvalidInput(_)), "{error}");
    }
    let error = refused(H264Config {
        quantiser: 52,
        ..config(16, 16)
    });
    assert!(error.to_string().contains("quantiser 52"), "{error}");
    let error = refused(H264Config {
        highest_level: Level::L4_1,
        ..config(3840, 2160)
    });
    assert!(error.to_string().contains("beyond level 4.1"), "{error}");

    let mut encoder = H264Encoder::new(&config(32, 32)).unwrap();
    let error = encoder.add(&scene(16, 32, 0)).unwrap_err();
    assert!(error.to_string().contains("another size"), "{error}");
    // That did no harm.
    encoder.add(&scene(32, 32, 0)).unwrap();
    assert_eq!(decoded(&encoder.finish().unwrap().to_stream()).len(), 1);

    // Frames that do not fit into the level are lost, so there is no video without them either.
    let config = H264Config {
        frame_rate: Rational { num: 15, den: 1 },
        highest_level: Level::from_idc(10).unwrap(),
        ..config(176, 144)
    };
    let mut encoder = H264Encoder::new(&config).unwrap();
    let blocks = |n: u32| {
        let mut next = noise(n);
        let blocks: Vec<u8> = (0..44 * 36).map(|_| next() / 128 * 255).collect();
        let at = |i: usize| blocks[i / 176 / 4 * 44 + i % 176 / 4];
        from_grey8(&(0..176 * 144).map(at).collect::<Vec<u8>>(), 176, 144).unwrap()
    };
    // The encoder holds back up to a second of video per thread before it encodes any.
    let frames = 15 * (rayon::current_num_threads() as u32 + 2);
    let error = (0..frames).find_map(|n| encoder.add(&blocks(n)).err());
    let error = error.unwrap();
    assert!(
        error
            .to_string()
            .contains("higher bit rate than H.264 level 1.0"),
        "{error}"
    );
    assert_eq!(encoder.add(&blocks(0)).unwrap_err(), error);
    assert_eq!(encoder.finish().unwrap_err(), error);

    let config = self::config(32, 32);
    let error = H264Encoder::new(&config).unwrap().finish();
    let error = error.unwrap_err();
    assert!(error.to_string().contains("at least one frame"), "{error}");
}
