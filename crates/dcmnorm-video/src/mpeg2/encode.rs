//! Writes MPEG-2 streams: Main Profile, progressive I and P pictures, one quantiser per GOP.
//!
//! Every GOP starts with a sequence header, is closed and takes nothing from the others, so GOPs
//! are encoded side by side and each can be decoded alone. The rows of a picture depend only on the
//! pictures before it, so they run side by side too. Neither changes a byte of the output.

use super::decode::{intra_value, other_value, transformed, DEFAULT_INTRA_MATRIX, ZIGZAG};
use super::headers::{frame_rate, EXTENSION, GROUP, PICTURE, SEQUENCE, SEQUENCE_END};
use super::idct::{fdct, FDCT_BITS};
use super::motion::{
    predict_luma, write_component, Lines, Part, Planes, Prediction, Source, Vector,
};
use super::vlc::{
    macroblock, write_address_increment, write_coded_block_pattern, write_coefficient,
    write_dc_difference, write_end_of_block, write_macroblock_type, WORDS_ONE, WORDS_ZERO,
};
use crate::bits::BitWriter;
use crate::{ChromaFormat, ColorInfo, Frame, FrameStatus, Plane, Rational, Samples, VideoError};

/// The coarsest quantiser that keeps luma at 38 dB or better on every test clip (the test `quality`).
pub const DEFAULT_QUANTISER: u8 = 3;

/// What to encode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Mpeg2Config {
    pub width: u32,
    pub height: u32,
    /// One of the eight rates that MPEG-2 has; see `nearest_frame_rate`.
    pub frame_rate: Rational,
    /// 1 (best) to 31; see `DEFAULT_QUANTISER`. A second of video that would exceed the bit rate
    /// its level allows gets a coarser one.
    pub quantiser: u8,
}

/// The eight frame rates by their code, from 1 on.
fn frame_rates() -> impl Iterator<Item = (u32, Rational)> {
    (1..=8).filter_map(|code| Some((code, frame_rate(code, 0, 0)?)))
}

/// Compares two rates without rounding.
fn at_most(a: Rational, b: Rational) -> bool {
    u64::from(a.num) * u64::from(b.den) <= u64::from(b.num) * u64::from(a.den)
}

/// The rate nearest to `fps` of the eight that MPEG-2 has, from those that are not above `max`.
///
/// It can be far off: 10 gives 24000/1001. Whether that matters is up to the caller. What is no rate
/// counts as the nearest one that is, and not-a-number as 25. If all eight are above `max`, the
/// result is the lowest.
pub fn nearest_frame_rate(fps: f64, max: Rational) -> Rational {
    let fps = if fps.is_nan() {
        25.0
    } else {
        fps.clamp(0.0, 1000.0)
    };
    let mut rates = frame_rates().map(|(_, rate)| rate);
    let lowest = rates.next().expect("there are eight rates");
    let distance = |r: Rational| (f64::from(r.num) / f64::from(r.den) - fps).abs();
    rates
        .filter(|&r| max.den != 0 && at_most(r, max))
        .fold(lowest, |best, r| {
            if distance(r) < distance(best) {
                r
            } else {
                best
            }
        })
}

/// What a level of Main Profile allows (tables 8-11 to 8-14). The first edition of the standard gave
/// High Level 1152 lines, which its amendments cut to 1088.
struct Level {
    name: &'static str,
    /// level_identification.
    code: u32,
    width: u32,
    height: u32,
    /// Pictures a second.
    rate: u32,
    /// Luma samples a second, in whole macroblocks.
    samples: u64,
    /// Bits a second.
    bit_rate: i64,
    /// The size of the VBV buffer in units of 16384 bits.
    buffer: u32,
}

const MAIN_LEVEL: u32 = 0b1000;

/// The lower one first. Low Level and High-1440 Level are left out although they would fit some
/// videos: DICOM has one transfer syntax for Main Profile at Main Level and one for Main Profile at
/// High Level, and none for the other two (PS3.5).
const LEVELS: [Level; 2] = [
    Level {
        name: "Main Level",
        code: MAIN_LEVEL,
        width: 720,
        height: 576,
        rate: 30,
        samples: 10_368_000,
        bit_rate: 15_000_000,
        buffer: 112,
    },
    Level {
        name: "High Level",
        code: 0b0100,
        width: 1920,
        height: 1088,
        rate: 60,
        samples: 62_668_800,
        bit_rate: 80_000_000,
        buffer: 597,
    },
];

/// The farthest a vector goes, in half samples either way. f_code 5 is enough for it, which every
/// level here allows in both directions (table 8-8).
const FARTHEST: i32 = 255;

/// The f_code of a direction that a picture has no vectors for.
const NO_VECTORS: u32 = 15;

/// A macroblock of 4:2:0 has at most this many bits, but for two in each row (table 8-6).
const MACROBLOCK_BITS: u64 = 4608;

/// The coarsest quantiser there is.
const COARSEST: u8 = 31;

/// How many bytes of frames may be held by GOPs that are encoded side by side.
const PARALLEL_BYTES: usize = 512 << 20;

/// Encodes `frames` frames to a bare MPEG-2 stream, Main Profile at Main Level if that allows the
/// size and the frame rate, otherwise at High Level.
///
/// `frame(i)` may be called from several threads and in any order, but once for each frame at most.
/// It gives 8-bit `Yuv420` or `Grey` frames of the configured size in BT.601 limited range, as
/// `from_rgb8` and `from_grey8` make them. The first error it returns, counted by frame, is
/// returned. Main Profile has no grey, so grey frames get neutral chroma.
pub fn encode(
    config: &Mpeg2Config,
    frames: u32,
    frame: &(dyn Fn(u32) -> Result<Frame, VideoError> + Sync),
) -> Result<Vec<u8>, VideoError> {
    let mut stream = Vec::new();
    Encoder::new(config, frames, false)?.run(frame, &mut |gop| stream.extend(gop.stream))?;
    Ok(stream)
}

/// For tests: also gives the pictures as the encoder itself rebuilds them, which a decoder must
/// match.
#[doc(hidden)]
pub fn encode_with_reconstruction(
    config: &Mpeg2Config,
    frames: u32,
    frame: &(dyn Fn(u32) -> Result<Frame, VideoError> + Sync),
) -> Result<(Vec<u8>, Vec<Frame>), VideoError> {
    let (mut stream, mut rebuilt) = (Vec::new(), Vec::new());
    Encoder::new(config, frames, true)?.run(frame, &mut |gop| {
        stream.extend(gop.stream);
        rebuilt.extend(gop.rebuilt);
    })?;
    Ok((stream, rebuilt))
}

/// Runs `job` for 0 to `count` - 1, side by side on native builds.
fn each<T: Send>(count: usize, job: impl Fn(usize) -> T + Sync + Send) -> Vec<T> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        use rayon::prelude::*;
        (0..count).into_par_iter().map(job).collect()
    }
    #[cfg(target_arch = "wasm32")]
    (0..count).map(job).collect()
}

struct Encoder {
    config: Mpeg2Config,
    /// How many frames there are, and how many GOPs they are split into.
    frames: u32,
    gops: u32,
    level: &'static Level,
    /// The frame rate in lowest terms, and its code.
    rate: Rational,
    rate_code: u32,
    mb_width: usize,
    mb_height: usize,
    /// Return the rebuilt pictures.
    keep: bool,
}

struct EncodedGop {
    stream: Vec<u8>,
    rebuilt: Vec<Frame>,
}

/// How a macroblock of a P picture is predicted.
#[derive(Clone, Copy)]
struct Choice {
    intra: bool,
    /// Zero if intra, as the predictor of the next vector then is.
    vector: Vector,
}

/// The pictures that a P picture builds on.
struct Earlier<'a> {
    /// As decoded.
    planes: &'a Planes,
    /// The vectors that the picture itself was predicted with, per macroblock.
    vectors: &'a [Vector],
}

/// One encoded row of macroblocks.
struct Row {
    slice: Vec<u8>,
    /// The rebuilt samples, as many rows as the macroblocks have.
    samples: [Vec<u8>; 3],
    /// Whether the macroblocks keep to `MACROBLOCK_BITS`.
    legal: bool,
}

impl Encoder {
    fn new(config: &Mpeg2Config, frames: u32, keep: bool) -> Result<Self, VideoError> {
        let invalid = |what: String| Err(VideoError::InvalidInput(what));
        let &Mpeg2Config {
            width,
            height,
            frame_rate,
            quantiser,
        } = config;
        if frames == 0 {
            return invalid("a video needs at least one frame".into());
        }
        // 14 bits in two parts, of which the standard wants the lower 12 not to be zero (6.3.3).
        if [width, height]
            .iter()
            .any(|v| v & 0xFFF == 0 || v >> 14 != 0)
        {
            return invalid(format!("MPEG-2 cannot express a size of {width}x{height}"));
        }
        if !(1..=COARSEST).contains(&quantiser) {
            return invalid(format!("quantiser {quantiser} is not 1 to {COARSEST}"));
        }
        let same = |r: Rational| at_most(r, frame_rate) && at_most(frame_rate, r);
        let known = frame_rates().find(|&(_, r)| frame_rate.den != 0 && same(r));
        let Some((rate_code, rate)) = known else {
            let Rational { num, den } = frame_rate;
            return invalid(format!("MPEG-2 has no frame rate of {num}/{den}"));
        };

        let (mb_width, mb_height) = (width.div_ceil(16), height.div_ceil(16));
        let samples = u64::from(mb_width * mb_height) * 256;
        let fits = |level: &&Level| {
            // Main Level has more than 480 lines only at 25 frames a second (8.2.1).
            if level.code == MAIN_LEVEL && height > 480 && (rate.num, rate.den) != (25, 1) {
                return false;
            }
            let second = Rational {
                num: level.rate,
                den: 1,
            };
            width <= level.width
                && height <= level.height
                && at_most(rate, second)
                && samples * u64::from(rate.num) <= level.samples * u64::from(rate.den)
        };
        let level = LEVELS.iter().find(fits).ok_or_else(|| {
            VideoError::Unsupported(format!(
                "MPEG-2 of {width}x{height} at {}/{} frames a second is beyond High Level \
                 (1920x1088, 60 frames and 62668800 samples a second)",
                rate.num, rate.den
            ))
        })?;
        // Whole frames in a second or less. That is at most 60, so no macroblock comes near the
        // 132 times that it may be predicted in P pictures before it must be intra (Annex A).
        let longest = rate.num / rate.den;
        Ok(Encoder {
            config: *config,
            frames,
            gops: frames.div_ceil(longest),
            level,
            rate,
            rate_code,
            mb_width: mb_width as usize,
            mb_height: mb_height as usize,
            keep,
        })
    }

    /// The number of the first frame of GOP `gop`. They are all about equally long, because a short
    /// one at the end would need a keyframe for a few frames.
    fn start_of(&self, gop: u32) -> u32 {
        (u64::from(gop) * u64::from(self.frames) / u64::from(self.gops)) as u32
    }

    /// Encodes everything and passes the GOPs on in order.
    fn run(
        &self,
        frame: &(dyn Fn(u32) -> Result<Frame, VideoError> + Sync),
        sink: &mut dyn FnMut(EncodedGop),
    ) -> Result<(), VideoError> {
        #[cfg(not(target_arch = "wasm32"))]
        let threads = rayon::current_num_threads();
        #[cfg(target_arch = "wasm32")]
        let threads = 1;
        // A GOP holds its frames, because it may need them again, and two rebuilt ones.
        let held = self.frames.div_ceil(self.gops) as usize + 2;
        let bytes = held * self.mb_width * self.mb_height * 384;
        let batch = (PARALLEL_BYTES / bytes).clamp(1, threads) as u32;
        let mut next = 0;
        while next < self.gops {
            let count = batch.min(self.gops - next);
            for gop in each(count as usize, |i| self.gop(next + i as u32, frame)) {
                // The first error is the one of the lowest frame, whatever else ran beside it.
                sink(gop?);
            }
            next += count;
        }
        Ok(())
    }

    /// Encodes one GOP with the first quantiser, from the configured one on, that the level allows.
    fn gop(
        &self,
        gop: u32,
        frame: &(dyn Fn(u32) -> Result<Frame, VideoError> + Sync),
    ) -> Result<EncodedGop, VideoError> {
        let start = self.start_of(gop);
        let end = self.start_of(gop + 1);
        let mut sources = Vec::new();
        for quantiser in self.config.quantiser..=COARSEST {
            let source = |n: usize| {
                let n = start + n as u32;
                self.padded(&frame(n)?).map_err(|reason| {
                    VideoError::InvalidInput(format!("frame {n} cannot be encoded: {reason}"))
                })
            };
            if let Some(done) = self.try_gop(start..end, quantiser, &mut sources, source)? {
                return Ok(done);
            }
        }
        Err(VideoError::Unsupported(format!(
            "frames {start} to {} need more than the {} Mbit/s of MPEG-2 Main Profile at {} with \
             every quantiser from {} to {COARSEST}",
            end - 1,
            self.level.bit_rate / 1_000_000,
            self.level.name,
            self.config.quantiser
        )))
    }

    /// Encodes the frames of `range`, or stops with `None` once it is clear that the level does not
    /// allow the outcome. `sources` holds the frames that are known; `source` gets the others.
    fn try_gop(
        &self,
        range: std::ops::Range<u32>,
        quantiser: u8,
        sources: &mut Vec<Planes>,
        source: impl Fn(usize) -> Result<Planes, VideoError>,
    ) -> Result<Option<EncodedGop>, VideoError> {
        let count = range.len();
        let last = range.end == self.frames;
        let mut budget = BitBudget::new(self.level, self.rate, count, last);
        let mut stream = self.headers(range.start);
        let mut rebuilt = Vec::new();
        let mut before: Option<(Planes, Vec<Vector>)> = None;
        let mut counted = 0;
        for n in 0..count {
            if n == sources.len() {
                sources.push(source(n)?);
            }
            let earlier = before
                .as_ref()
                .map(|(planes, vectors)| Earlier { planes, vectors });
            let picture = PictureEncoder {
                encoder: self,
                quantiser: i32::from(quantiser),
                source: &sources[n],
                earlier,
            };
            let Some(done) = picture.run(n as u32, &mut stream) else {
                return Ok(None);
            };
            if last && n + 1 == count {
                stream.extend([0, 0, 1, SEQUENCE_END]);
            }
            if !budget.spend(8 * (stream.len() - counted) as i64) {
                return Ok(None);
            }
            counted = stream.len();
            if self.keep {
                rebuilt.push(self.cropped(&done.0));
            }
            before = Some(done);
        }
        Ok(Some(EncodedGop { stream, rebuilt }))
    }

    /// The frame in whole macroblocks, its last column and row repeated.
    fn padded(&self, frame: &Frame) -> Result<Planes, &'static str> {
        let (width, height) = (self.config.width as usize, self.config.height as usize);
        if (frame.width, frame.height) != (width, height) {
            return Err("it has another size than the video");
        }
        if frame.bit_depth != 8
            || !matches!(frame.chroma, ChromaFormat::Yuv420 | ChromaFormat::Grey)
        {
            return Err("it is neither 8-bit 4:2:0 nor 8-bit grey");
        }
        if frame.color != ColorInfo::default() {
            return Err("its colour is not BT.601 limited range");
        }
        if frame.planes.len() != frame.chroma.plane_count() {
            return Err("it has the wrong number of planes");
        }
        let half = (width.div_ceil(2), height.div_ceil(2));
        let mut padded = Planes::black(self.mb_width, self.mb_height);
        for (plane, from) in frame.planes.iter().enumerate() {
            let (width, height) = if plane == 0 { (width, height) } else { half };
            let samples = match &from.samples {
                Samples::U8(samples) if samples.len() == width * height => samples,
                _ => return Err("a plane has the wrong samples"),
            };
            if (from.width, from.height) != (width, height) {
                return Err("a plane has the wrong size");
            }
            let stride = padded.stride_of(plane);
            for (y, to) in padded.samples[plane].chunks_exact_mut(stride).enumerate() {
                let row = &samples[y.min(height - 1) * width..][..width];
                to[..width].copy_from_slice(row);
                to[width..].fill(row[width - 1]);
            }
        }
        Ok(padded)
    }

    /// The counterpart: what a decoder shows of a rebuilt picture.
    fn cropped(&self, planes: &Planes) -> Frame {
        let (width, height) = (self.config.width as usize, self.config.height as usize);
        let half = (width.div_ceil(2), height.div_ceil(2));
        let sizes = [(width, height), half, half].into_iter().enumerate();
        Frame {
            width,
            height,
            bit_depth: 8,
            chroma: ChromaFormat::Yuv420,
            color: ColorInfo::default(),
            planes: sizes
                .map(|(plane, (width, height))| Plane {
                    width,
                    height,
                    samples: Samples::U8(planes.cropped(plane, width, height)),
                })
                .collect(),
            status: FrameStatus::Good,
        }
    }

    /// The sequence header, its extensions and the GOP header (6.2.2) in front of frame `first`.
    fn headers(&self, first: u32) -> Vec<u8> {
        let (width, height) = (self.config.width, self.config.height);
        // The most the level allows, not what the stream needs: without a vbv_delay this is how
        // fast data may come, not how fast it does, and all GOPs must say the same.
        let bit_rate = self.level.bit_rate as u32 / 400;
        let buffer = self.level.buffer;
        let mut w = BitWriter::default();
        start_code(&mut w, SEQUENCE);
        w.put(width & 0xFFF, 12);
        w.put(height & 0xFFF, 12);
        // DICOM wants high definition marked as a 16:9 display (PS3.5 8.2.6). Samples stay square,
        // because the display extension below gives the display the size of the picture. Every
        // other size says that samples are square.
        let wide = matches!((width, height), (1280, 720) | (1920, 1080));
        w.put(if wide { 3 } else { 1 }, 4);
        w.put(self.rate_code, 4);
        w.put(bit_rate & 0x3_FFFF, 18);
        w.put(1, 1);
        w.put(buffer & 0x3FF, 10);
        // No constrained parameters (that is for MPEG-1), and the default matrices.
        w.put(0, 3);

        start_code(&mut w, EXTENSION);
        w.put(1, 4);
        // Main Profile.
        w.put(4, 4);
        w.put(self.level.code, 4);
        // Progressive, 4:2:0.
        w.put(0b1_01, 3);
        w.put(width >> 12, 2);
        w.put(height >> 12, 2);
        w.put(bit_rate >> 18, 12);
        w.put(1, 1);
        w.put(buffer >> 10, 8);
        // Not low_delay, and the frame rate as its code says.
        w.put(0, 8);

        // Sequence display extension.
        start_code(&mut w, EXTENSION);
        w.put(2, 4);
        // Unspecified video format; a description follows: primaries, transfer and matrix of BT.601.
        w.put(5, 3);
        w.put(1, 1);
        for _ in 0..3 {
            w.put(6, 8);
        }
        w.put(width, 14);
        w.put(1, 1);
        w.put(height, 14);

        start_code(&mut w, GROUP);
        let [drop_frame, hours, minutes, seconds, pictures] = time_code(first, self.rate);
        w.put(drop_frame, 1);
        w.put(hours, 5);
        w.put(minutes, 6);
        w.put(1, 1);
        w.put(seconds, 6);
        w.put(pictures, 6);
        // Closed, and no broken link.
        w.put(0b10, 2);
        w.finish()
    }
}

fn start_code(w: &mut BitWriter, code: u8) {
    w.align();
    w.put(1 << 8 | u32::from(code), 32);
}

/// drop_frame_flag, hours, minutes, seconds and pictures of a frame (6.3.8).
fn time_code(frame: u32, rate: Rational) -> [u32; 5] {
    // Pictures are numbered as if 23.976, 29.97 and 59.94 were whole.
    let base = rate.num.div_ceil(rate.den);
    // Only 29.97 may make up for that, by leaving out numbers 0 and 1 of every minute but each
    // tenth: ten minutes have 17982 frames, the first one 1800 and the others 1798.
    let drop = (rate.num, rate.den) == (30000, 1001);
    let (minutes, rest) = if drop {
        let (tens, rest) = (frame / 17982, frame % 17982);
        match rest.checked_sub(1800) {
            None => (10 * tens, rest),
            Some(rest) => (10 * tens + 1 + rest / 1798, rest % 1798 + 2),
        }
    } else {
        (frame / (60 * base), frame % (60 * base))
    };
    let hours = minutes / 60 % 24;
    [drop.into(), hours, minutes % 60, rest / base, rest % base]
}

/// The standard's model of a decoder's buffer (Annex C) while one GOP passes through it. It fills
/// at the level's bit rate until it is full, and each picture is taken out at once.
///
/// What other GOPs leave in it is not known here. So every GOP is held to this: if `RESERVE` is
/// there when it starts, it never runs out and the same is there again for the next one. That also
/// keeps each GOP's average at or below the bit rate.
struct BitBudget {
    /// All in bits times `rate.num`, to have whole numbers.
    level: i64,
    full: i64,
    reserve: i64,
    per_picture: i64,
    scale: i64,
    /// Pictures still to come.
    left: i64,
}

impl BitBudget {
    /// `last` is for the GOP that nothing comes after.
    fn new(level: &Level, rate: Rational, pictures: usize, last: bool) -> Self {
        let scale = i64::from(rate.num);
        let full = i64::from(level.buffer) * 16384 * scale;
        let per_picture = level.bit_rate * i64::from(rate.den);
        // A video shorter than it takes to fill the buffer is all there before it starts. (Only a
        // whole video can be that short: the GOPs of a longer one have about half a second at least.)
        let short = last && pictures as i64 * per_picture < full;
        // Three quarters leave room for a large keyframe and for a large picture at the end.
        let (start, reserve) = if short {
            (full, i64::MIN / 2)
        } else {
            (full / 4 * 3, full / 4 * 3)
        };
        BitBudget {
            level: start,
            full,
            reserve,
            per_picture,
            scale,
            left: pictures as i64,
        }
    }

    /// Takes out a picture. False if it is not there in time, or if the reserve cannot be reached
    /// any more.
    fn spend(&mut self, bits: i64) -> bool {
        self.left -= 1;
        self.level -= bits * self.scale;
        let in_time = self.level >= 0;
        self.level = self.full.min(self.level + self.per_picture);
        in_time && self.level + self.left * self.per_picture >= self.reserve
    }
}

/// Encodes one picture.
struct PictureEncoder<'a> {
    encoder: &'a Encoder,
    /// Half the quantiser_scale.
    quantiser: i32,
    source: &'a Planes,
    /// `None` for an I picture.
    earlier: Option<Earlier<'a>>,
}

impl PictureEncoder<'_> {
    /// Adds picture `number` of its GOP to `stream`. Returns how a decoder rebuilds it and the
    /// vectors it uses, or `None` if its macroblocks are too large.
    fn run(&self, number: u32, stream: &mut Vec<u8>) -> Option<(Planes, Vec<Vector>)> {
        let (mb_width, mb_height) = (self.encoder.mb_width, self.encoder.mb_height);
        let choices: Vec<Choice> = match &self.earlier {
            Some(earlier) => each(mb_height, |row| self.choose(earlier, row)).concat(),
            None => {
                let intra = Choice {
                    intra: true,
                    vector: [0; 2],
                };
                vec![intra; mb_width * mb_height]
            }
        };
        let f_code = [0, 1].map(|t| {
            let fits = |f: &u32| {
                let half = 16 << (f - 1);
                choices.iter().all(|c| (-half..half).contains(&c.vector[t]))
            };
            (1..).find(fits).unwrap_or(1)
        });
        stream.extend(self.headers(number, f_code));
        let rows = each(mb_height, |row| {
            let choices = &choices[row * mb_width..][..mb_width];
            self.row(row, choices, f_code)
        });
        let mut planes = Planes {
            stride: mb_width * 16,
            samples: Default::default(),
        };
        for row in &rows {
            if !row.legal {
                return None;
            }
            stream.extend(&row.slice);
            for (to, from) in planes.samples.iter_mut().zip(&row.samples) {
                to.extend(from);
            }
        }
        Some((planes, choices.iter().map(|c| c.vector).collect()))
    }

    /// The picture header and the picture coding extension.
    fn headers(&self, number: u32, f_code: [u32; 2]) -> Vec<u8> {
        let mut w = BitWriter::default();
        start_code(&mut w, PICTURE);
        w.put(number, 10);
        w.put(if self.earlier.is_some() { 2 } else { 1 }, 3);
        // No vbv_delay: the bit rate varies.
        w.put(0xFFFF, 16);
        if self.earlier.is_some() {
            // full_pel_forward_vector and forward_f_code, which MPEG-2 has elsewhere.
            w.put(0b0_111, 4);
        }
        w.put(0, 1);

        start_code(&mut w, EXTENSION);
        w.put(8, 4);
        let forward = if self.earlier.is_some() {
            f_code
        } else {
            [NO_VECTORS; 2]
        };
        for f_code in forward.into_iter().chain([NO_VECTORS; 2]) {
            w.put(f_code, 4);
        }
        // 8 bits for DC, a frame picture, not top_field_first.
        w.put(0, 2);
        w.put(3, 2);
        w.put(0, 1);
        // frame_pred_frame_dct, no concealment vectors, linear scale, table B.15, zigzag.
        w.put(0b1_0_0_1_0, 5);
        // No repeated field, chroma is progressive and so is the frame, no composite display.
        w.put(0b0_1_1_0, 4);
        w.finish()
    }

    fn reference<'b>(&self, earlier: &'b Earlier, column: usize, row: usize) -> Source<'b> {
        Source {
            planes: Some(earlier.planes),
            size: [self.encoder.mb_width * 16, self.encoder.mb_height * 16],
            lines: Lines::All,
            x: column * 16,
            y: row * 16,
        }
    }

    /// Decides how to predict each macroblock of a row.
    fn choose(&self, earlier: &Earlier, row: usize) -> Vec<Choice> {
        let mut left = [0; 2];
        let choose = |column| {
            let search = Search {
                block: luma_block(self.source, column, row),
                reference: self.reference(earlier, column, row),
                predictor: left,
                lambda: self.quantiser as u32,
            };
            let at = row * self.encoder.mb_width + column;
            let right = if column + 1 < self.encoder.mb_width {
                earlier.vectors[at + 1]
            } else {
                [0; 2]
            };
            let below = earlier.vectors.get(at + self.encoder.mb_width);
            let guesses = [left, earlier.vectors[at], right, *below.unwrap_or(&[0; 2])];
            let (vector, cost) = search.run(&guesses);
            let intra = intra_cost(&search.block) + INTRA_PENALTY < cost;
            left = if intra { [0; 2] } else { vector };
            Choice {
                intra,
                vector: left,
            }
        };
        (0..self.encoder.mb_width).map(choose).collect()
    }

    /// Writes one row as a slice.
    fn row(&self, row: usize, choices: &[Choice], f_code: [u32; 2]) -> Row {
        let stride = self.encoder.mb_width * 16;
        let mut samples = [stride * 16, stride * 4, stride * 4].map(|len| vec![0; len]);
        let mut w = BitWriter::default();
        start_code(&mut w, row as u8 + 1);
        w.put(self.quantiser as u32, 5);
        w.put(0, 1);

        let mut dc = FIRST_DC;
        let mut predictor = [0; 2];
        let mut skipped = 0;
        let mut too_large = 0;
        for (column, choice) in choices.iter().enumerate() {
            let before = w.len();
            let macroblock = self.macroblock(column, row, choice);
            macroblock.store(&mut samples, stride, column);
            let Macroblock {
                intra,
                vector,
                pattern,
                levels,
                ..
            } = &macroblock;
            // The first and the last one of a slice must be there (6.1.2).
            let inner = column > 0 && column + 1 < choices.len();
            if !intra && *vector == [0; 2] && *pattern == 0 && inner {
                skipped += 1;
                dc = FIRST_DC;
                predictor = [0; 2];
                continue;
            }
            write_address_increment(&mut w, skipped + 1);
            skipped = 0;
            // Without a vector of its own a macroblock has the zero one, but only if it has blocks.
            let moves = !intra && (*vector != [0; 2] || *pattern == 0);
            let flags = match (intra, moves, *pattern != 0) {
                (true, ..) => macroblock::INTRA,
                (_, true, true) => macroblock::FORWARD | macroblock::PATTERN,
                (_, true, false) => macroblock::FORWARD,
                _ => macroblock::PATTERN,
            };
            write_macroblock_type(&mut w, self.earlier.is_none(), flags);
            if moves {
                for t in 0..2 {
                    write_component(&mut w, f_code[t], predictor[t], vector[t]);
                }
            }
            predictor = *vector;
            if !intra {
                dc = FIRST_DC;
                if *pattern != 0 {
                    write_coded_block_pattern(&mut w, *pattern);
                }
            }
            for block in (0..6).filter(|b| pattern >> (5 - b) & 1 != 0) {
                if *intra {
                    let plane = PLANE_OF[block];
                    let value = levels[block][0];
                    write_dc_difference(&mut w, plane == 0, value - dc[plane]);
                    dc[plane] = value;
                }
                write_levels(&mut w, &levels[block], *intra);
            }
            too_large += usize::from(w.len() - before > MACROBLOCK_BITS);
        }
        Row {
            slice: w.finish(),
            samples,
            legal: too_large <= 2,
        }
    }

    /// Transforms, quantises and rebuilds one macroblock.
    fn macroblock(&self, column: usize, row: usize, choice: &Choice) -> Macroblock {
        let mut prediction = Prediction::new();
        if let (Some(earlier), false) = (&self.earlier, choice.intra) {
            let source = self.reference(earlier, column, row);
            prediction.add(&source, Part::Whole, choice.vector, false);
        }
        let mut result = Macroblock {
            intra: choice.intra,
            vector: choice.vector,
            pattern: 0,
            levels: [[0; 64]; 6],
            // For an intra macroblock all zero, and then all written over.
            rebuilt: prediction,
        };
        for (block, levels) in result.levels.iter_mut().enumerate() {
            let plane = PLANE_OF[block];
            let stride = self.source.stride_of(plane);
            let size = if plane == 0 { 16 } else { 8 };
            // Where the block is in its macroblock.
            let (x, y) = if plane == 0 {
                (block % 2 * 8, block / 2 * 8)
            } else {
                (0, 0)
            };
            let source =
                &self.source.samples[plane][(row * size + y) * stride + column * size + x..];
            let rebuilt = match plane {
                0 => &mut result.rebuilt.luma[..],
                _ => &mut result.rebuilt.chroma[plane - 1][..],
            };
            let rebuilt = &mut rebuilt[y * size + x..];
            let mut samples: [i32; 64] = std::array::from_fn(|i| {
                let (x, y) = (i % 8, i / 8);
                i32::from(source[y * stride + x]) - i32::from(rebuilt[y * size + x])
            });
            fdct(&mut samples);
            let coded = if choice.intra {
                quantise_intra(&mut samples, self.quantiser, levels);
                true
            } else {
                quantise_other(&mut samples, self.quantiser, levels)
            };
            if !coded {
                continue;
            }
            result.pattern |= 1 << (5 - block);
            for (i, value) in transformed(samples).into_iter().enumerate() {
                let to = &mut rebuilt[i / 8 * size + i % 8];
                *to = (i32::from(*to) + value).clamp(0, 255) as u8;
            }
        }
        result
    }
}

/// What the DC predictors start from with 8 bits (7.2.1).
const FIRST_DC: [i32; 3] = [128; 3];

/// The plane that each block of a macroblock belongs to.
const PLANE_OF: [usize; 6] = [0, 0, 0, 0, 1, 2];

struct Macroblock {
    intra: bool,
    vector: Vector,
    /// coded_block_pattern.
    pattern: usize,
    /// The quantised coefficients in the order they are sent.
    levels: [[i32; 64]; 6],
    rebuilt: Prediction,
}

impl Macroblock {
    /// Copies the rebuilt samples to their place in a row of macroblocks.
    fn store(&self, row: &mut [Vec<u8>; 3], stride: usize, column: usize) {
        let [cb, cr] = &self.rebuilt.chroma;
        let blocks: [(&[u8], usize); 3] = [(&self.rebuilt.luma, 16), (cb, 8), (cr, 8)];
        for (to, (samples, size)) in row.iter_mut().zip(blocks) {
            let stride = stride / 16 * size;
            for (to, from) in to.chunks_exact_mut(stride).zip(samples.chunks_exact(size)) {
                to[column * size..][..size].copy_from_slice(from);
            }
        }
    }
}

/// Quantises the coefficients of `fdct` to `levels`, and turns them into what a decoder makes of
/// those.
fn quantise_intra(coefficients: &mut [i32; 64], quantiser: i32, levels: &mut [i32; 64]) {
    for (level, &place) in levels.iter_mut().zip(&ZIGZAG).skip(1) {
        let place = usize::from(place);
        let step = i32::from(DEFAULT_INTRA_MATRIX[place]) * 2 * quantiser;
        // A level stands for level * step / 16, and FDCT_BITS is 4. Rounding down a little more
        // than up costs less quality than it saves bits.
        *level = divided(coefficients[place], step, step * 3 / 8);
        coefficients[place] = intra_value(*level, step);
    }
    const { assert!(FDCT_BITS == 4) };
    // With 8 bits DC counts in eights.
    levels[0] = ((coefficients[0] + 64) >> 7).clamp(0, 255);
    coefficients[0] = levels[0] * 8;
}

/// The same for what is left after prediction. False if there is nothing to send.
fn quantise_other(coefficients: &mut [i32; 64], quantiser: i32, levels: &mut [i32; 64]) -> bool {
    let step = 16 * 2 * quantiser;
    let mut any = false;
    for (level, &place) in levels.iter_mut().zip(&ZIGZAG) {
        let place = usize::from(place);
        // A level stands for the middle of the values that are rounded down to it.
        *level = divided(coefficients[place], step, 0);
        coefficients[place] = other_value(*level, step);
        any |= *level != 0;
    }
    any
}

/// `value / step` towards zero after `more` is added to its magnitude.
fn divided(value: i32, step: i32, more: i32) -> i32 {
    let magnitude = value.abs() + more;
    // Most are zero, and this is much faster than a division.
    if magnitude < step {
        return 0;
    }
    (magnitude / step).min(2047) * value.signum()
}

/// Writes the levels of a block as runs of zeros and what follows, but for an intra block's DC.
fn write_levels(w: &mut BitWriter, levels: &[i32; 64], intra: bool) {
    let words = if intra { &WORDS_ONE } else { &WORDS_ZERO };
    let start = usize::from(intra);
    let mut next = start;
    for (at, &level) in levels.iter().enumerate().skip(start) {
        if level != 0 {
            write_coefficient(w, words, !intra && next == 0, at - next, level);
            next = at + 1;
        }
    }
    write_end_of_block(w, words);
}

fn luma_block(planes: &Planes, column: usize, row: usize) -> [u8; 256] {
    let mut block = [0; 256];
    let rows = planes.samples[0][row * 16 * planes.stride..].chunks(planes.stride);
    for (to, from) in block.as_chunks_mut::<16>().0.iter_mut().zip(rows) {
        to.copy_from_slice(&from[column * 16..][..16]);
    }
    block
}

/// How much cheaper an intra macroblock must look to be chosen: it sends all its blocks.
const INTRA_PENALTY: u32 = 512;

/// How far the samples are from the mean of their block, which DC alone would give.
fn intra_cost(luma: &[u8; 256]) -> u32 {
    let block = |x: usize, y: usize| {
        let samples = || (0..8).flat_map(move |r| &luma[(y + r) * 16 + x..][..8]);
        let mean = (samples().map(|&v| u32::from(v)).sum::<u32>() + 32) / 64;
        let distance = samples().map(|v| u32::from(v.abs_diff(mean as u8)));
        distance.sum::<u32>()
    };
    block(0, 0) + block(8, 0) + block(0, 8) + block(8, 8)
}

/// The sum of absolute differences of one row of samples.
#[inline(always)]
fn difference(a: &[u8], b: &[u8]) -> u32 {
    let pairs = a[..16].iter().zip(&b[..16]);
    pairs.map(|(a, b)| u32::from(a.abs_diff(*b))).sum()
}

/// Looks for the vector that predicts a macroblock best.
struct Search<'a> {
    block: [u8; 256],
    reference: Source<'a>,
    /// What the vector is sent as a difference to.
    predictor: Vector,
    /// What a bit is worth in sums of differences.
    lambda: u32,
}

impl Search<'_> {
    /// Returns the best vector and what it costs. `guesses` are tried first, after no motion.
    fn run(&self, guesses: &[Vector]) -> (Vector, u32) {
        let mut best = ([0; 2], self.cost([0; 2], u32::MAX));
        for guess in guesses {
            // In whole samples to begin with.
            self.improve(&mut best, guess.map(|v| v >> 1 << 1));
        }
        // Wide steps first, to find motion that no neighbour has.
        for step in [16, 8, 4, 2, 1] {
            // Single samples go on until no neighbour is better, the others only once around.
            for _ in 0..if step == 1 { 16 } else { 1 } {
                if !self.around(&mut best, 2 * step) {
                    break;
                }
            }
        }
        self.around(&mut best, 1);
        best
    }

    /// Tries the eight vectors at `step` half samples around the best one so far.
    fn around(&self, best: &mut (Vector, u32), step: i32) -> bool {
        let [x, y] = best.0;
        let mut better = false;
        for (dx, dy) in [
            (-1, 0),
            (1, 0),
            (0, -1),
            (0, 1),
            (-1, -1),
            (1, -1),
            (-1, 1),
            (1, 1),
        ] {
            better |= self.improve(best, [x + dx * step, y + dy * step]);
        }
        better
    }

    fn improve(&self, best: &mut (Vector, u32), vector: Vector) -> bool {
        let in_range = vector.iter().all(|v| v.abs() <= FARTHEST);
        // The standard forbids vectors that leave the picture (7.6.3.8).
        if !in_range || !self.reference.covers(Part::Whole, vector) {
            return false;
        }
        let cost = self.cost(vector, best.1);
        if cost < best.1 {
            *best = (vector, cost);
            return true;
        }
        false
    }

    /// What `vector`, which must stay inside the picture, costs. Anything from `stop` up may be
    /// too low.
    fn cost(&self, vector: Vector, stop: u32) -> u32 {
        let bits = |t: usize| {
            let difference = (vector[t] - self.predictor[t]).unsigned_abs();
            2 * (32 - difference.leading_zeros()) + 1
        };
        // No motion needs no vector.
        let mut cost = match vector {
            [0, 0] => 0,
            _ => self.lambda * (bits(0) + bits(1)),
        };
        let whole = vector.iter().all(|v| v & 1 == 0);
        let moved;
        let (samples, stride) = match self.reference.planes {
            Some(planes) if whole => {
                let x = (self.reference.x as i32 + (vector[0] >> 1)) as usize;
                let y = (self.reference.y as i32 + (vector[1] >> 1)) as usize;
                (&planes.samples[0][y * planes.stride + x..], planes.stride)
            }
            _ => {
                moved = predict_luma(&self.reference, vector);
                (&moved[..], 16)
            }
        };
        for (n, row) in self.block.as_chunks::<16>().0.iter().enumerate() {
            cost += difference(row, &samples[n * stride..]);
            if n % 4 == 3 && cost >= stop {
                break;
            }
        }
        cost
    }
}
