//! Writes H.264: High profile, progressive I and P frames with CABAC, one quantiser for all frames.
//!
//! Every keyframe starts a segment that takes nothing from the others, and where they are depends
//! on the frame rate alone. So segments are encoded side by side without changing a byte of the
//! output.

mod cabac;
mod deblock;
mod headers;
mod intra;
mod level;
mod macroblock;
mod motion;
mod picture;
mod transform;

pub use level::Level;

use level::{Budget, Format};
use macroblock::MbInfo;
use motion::Reference;
use picture::{Planes, Setting};

use crate::container::write::{movie, MovieFormat};
use crate::container::START_CODE;
use crate::{ChromaFormat, ColorInfo, Frame, FrameStatus, Plane, Rational, Samples, VideoError};

/// About the quality of x264's default.
pub const DEFAULT_QUANTISER: u8 = 23;

/// The coarsest quantiser there is.
const COARSEST: u8 = 51;

/// The most columns and rows of a frame, as our decoders take them.
pub const MAX_SIDE: u32 = 8192;

/// The most pixels of a frame, in whole macroblocks of 16x16: what level 6.2 allows.
pub const MAX_PIXELS: u32 = 139_264 * 256;

/// By how much the quantiser of a keyframe is finer: all frames up to the next one build on it.
const KEYFRAME_GAIN: i32 = 3;

/// How many bytes of frames may be held by segments that are encoded side by side.
const PARALLEL_BYTES: u64 = 512 << 20;

/// What to encode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct H264Config {
    /// Up to [`MAX_SIDE`] each, and [`MAX_PIXELS`] together. H.264 can only show an even number of
    /// columns and rows of 4:2:0 video, so an odd size gets one more, which repeats the last.
    pub width: u32,
    pub height: u32,
    pub frame_rate: Rational,
    /// 0 (best) to 51; see `DEFAULT_QUANTISER`. Six more halve the size, roughly.
    pub quantiser: u8,
    /// The highest level that the stream may need. A second of video that would exceed the bit rate
    /// this level allows gets a coarser quantiser.
    pub highest_level: Level,
}

/// One encoded frame: a NAL unit without a start code or length.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CodedFrame {
    pub(crate) nal: Vec<u8>,
    pub(crate) keyframe: bool,
}

/// An encoded video.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct H264Video {
    /// The size that decoders show: even.
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) frame_rate: Rational,
    pub(crate) level: Level,
    /// The parameter sets, as NAL units.
    pub(crate) sequence: Vec<u8>,
    pub(crate) picture: Vec<u8>,
    pub(crate) frames: Vec<CodedFrame>,
}

impl H264Video {
    /// The lowest level whose decoders can play it.
    pub fn level(&self) -> Level {
        self.level
    }

    /// Columns and rows that decoders show: the configured ones, rounded up to even numbers.
    pub fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    /// As an MP4 or QuickTime file.
    pub fn to_movie(&self, format: MovieFormat) -> Vec<u8> {
        movie(self, format)
    }

    /// As a bare stream (Annex B), with the parameter sets in front of each keyframe.
    pub fn to_stream(&self) -> Vec<u8> {
        let mut out = Vec::new();
        let mut put = |nal: &[u8]| {
            out.extend(START_CODE);
            out.extend(nal);
        };
        for frame in &self.frames {
            if frame.keyframe {
                put(&self.sequence);
                put(&self.picture);
            }
            put(&frame.nal);
        }
        out
    }
}

/// The level that a video of this size and frame rate needs whose frames, in order, have `sizes`
/// bytes. `None` if there is no such level, which is also the answer to a size or rate of zero.
///
/// Counts one frame kept for prediction, as the encoder here does.
pub fn level_needed(width: u32, height: u32, rate: Rational, sizes: &[usize]) -> Option<Level> {
    if width == 0 || height == 0 || rate.num == 0 || rate.den == 0 {
        return None;
    }
    format_of(width, height, rate).level(sizes)
}

fn format_of(width: u32, height: u32, rate: Rational) -> Format {
    Format {
        mb_width: width.div_ceil(16),
        mb_height: height.div_ceil(16),
        rate,
        references: 1,
    }
}

/// Encodes video frame by frame. It keeps the encoded data and the frames of the segments it is
/// working on.
pub struct H264Encoder {
    config: H264Config,
    format: Format,
    /// Frames from one keyframe to the next.
    segment: usize,
    /// How many segments to encode side by side.
    batch: usize,
    /// The frames of the segments to come, if those are encoded as a whole.
    waiting: Vec<Planes>,
    /// Otherwise the segment in work.
    current: Option<Segment>,
    segments: u32,
    done: Vec<CodedFrame>,
    /// Why frames that had been taken were lost.
    failed: Option<VideoError>,
    /// For tests: the frames as a decoder must rebuild them.
    rebuilt: Option<Vec<Frame>>,
}

impl H264Encoder {
    pub fn new(config: &H264Config) -> Result<Self, VideoError> {
        let invalid = |what: String| Err(VideoError::InvalidInput(what));
        let &H264Config {
            width,
            height,
            frame_rate: Rational { num, den },
            quantiser,
            highest_level,
        } = config;
        if width == 0 || height == 0 {
            return invalid(format!("a video cannot have a size of {width}x{height}"));
        }
        let pixels = || width.next_multiple_of(16) * height.next_multiple_of(16);
        if width > MAX_SIDE || height > MAX_SIDE || pixels() > MAX_PIXELS {
            return invalid(format!(
                "frames of {width}x{height} are too large for a video, which can have up to \
                 {MAX_SIDE} columns and rows, and up to {MAX_PIXELS} pixels in all, such as 8192x4352"
            ));
        }
        if num == 0 || den == 0 {
            return invalid(format!("a video cannot have a frame rate of {num}/{den}"));
        }
        if quantiser > COARSEST {
            return invalid(format!("quantiser {quantiser} is not 0 to {COARSEST}"));
        }
        let frame_rate = lowest_terms(config.frame_rate);
        // The stream counts half frames.
        if frame_rate.num > u32::MAX / 2 {
            return invalid(format!("H.264 cannot express a frame rate of {num}/{den}"));
        }
        let format = format_of(width, height, frame_rate);
        let beyond = |level: Level| {
            VideoError::Unsupported(format!(
                "H.264 of {width}x{height} at {} frames a second is beyond level {level}",
                f64::from(num) / f64::from(den)
            ))
        };
        match format.lowest() {
            None => return Err(beyond(Level::L6_2)),
            Some(level) if level > highest_level => return Err(beyond(highest_level)),
            Some(_) => {}
        }
        // Whole frames in a second or less. Even without motion, predictions from predictions
        // should end at some time.
        let segment = (frame_rate.num / frame_rate.den).clamp(1, 600) as usize;
        #[cfg(not(target_arch = "wasm32"))]
        let threads = rayon::current_num_threads();
        #[cfg(target_arch = "wasm32")]
        let threads = 1;
        // Besides its frames a segment holds a rebuilt one, four times: with samples in between.
        let frame = u64::from(format.mb_width * format.mb_height) * 384;
        let batch = PARALLEL_BYTES / (frame * (segment as u64 + 4));
        Ok(H264Encoder {
            config: H264Config {
                frame_rate,
                ..*config
            },
            format,
            segment,
            batch: batch.clamp(1, threads as u64) as usize,
            waiting: Vec::new(),
            current: None,
            segments: 0,
            done: Vec::new(),
            failed: None,
            rebuilt: None,
        })
    }

    /// Also keeps the frames as a decoder must rebuild them, for tests.
    #[doc(hidden)]
    pub fn keeping_reconstruction(mut self) -> Self {
        self.rebuilt = Some(Vec::new());
        self
    }

    /// Adds a frame: 8-bit `Yuv420` or `Grey` of the configured size in BT.601 limited range, as
    /// `from_rgb8` and `from_grey8` make it. Grey becomes colour without any.
    ///
    /// A frame that can't be taken is an error that leaves everything as it was, so that another may
    /// be tried. If the frames so far turn out not to fit into the level, that is the end: the same
    /// error comes again from everything after it.
    pub fn add(&mut self, frame: &Frame) -> Result<(), VideoError> {
        self.check_failed()?;
        let planes = self.padded(frame).map_err(|reason| {
            VideoError::InvalidInput(format!("a frame cannot be encoded: {reason}"))
        })?;
        // Without a limit that may need a second try, one segment at a time needs no waiting.
        if self.batch == 1 && self.config.highest_level == Level::L6_2 {
            let segment = self.current.get_or_insert_with(|| {
                self.segments += 1;
                Segment::new(self.segments - 1, self.config.quantiser)
            });
            segment.add(&self.format, &planes, self.rebuilt.is_some());
            if segment.frames.len() == self.segment {
                self.end_segment();
            }
            return Ok(());
        }
        // Not before there is another frame: the last segment of the video may take more bits, and
        // how many segments wait must not decide which one is taken for the last.
        if self.waiting.len() == self.segment * self.batch {
            self.encode_waiting(false)?;
        }
        self.waiting.push(planes);
        Ok(())
    }

    fn check_failed(&self) -> Result<(), VideoError> {
        self.failed.clone().map_or(Ok(()), Err)
    }

    fn end_segment(&mut self) {
        if let Some(segment) = self.current.take() {
            self.collect(segment);
        }
    }

    fn collect(&mut self, segment: Segment) {
        self.done.extend(segment.frames);
        let format = &self.format;
        let size = (self.config.width as usize, self.config.height as usize);
        if let Some(rebuilt) = &mut self.rebuilt {
            let shown = segment.rebuilt.iter().map(|p| shown(format, size, p));
            rebuilt.extend(shown);
        }
    }

    fn encode_waiting(&mut self, last: bool) -> Result<(), VideoError> {
        let waiting = std::mem::take(&mut self.waiting);
        let segments: Vec<&[Planes]> = waiting.chunks(self.segment).collect();
        let (first, count) = (self.segments, segments.len());
        let done = each(count, |n| {
            self.encode_segment(first + n as u32, segments[n], last && n + 1 == count)
        });
        self.segments += count as u32;
        for segment in done {
            match segment {
                Ok(segment) => self.collect(segment),
                Err(error) => {
                    self.failed = Some(error.clone());
                    return Err(error);
                }
            }
        }
        Ok(())
    }

    /// Encodes a segment with about the finest quantiser, from the configured one on, that the level
    /// allows.
    fn encode_segment(
        &self,
        number: u32,
        sources: &[Planes],
        last: bool,
    ) -> Result<Segment, VideoError> {
        let highest = self.config.highest_level;
        // The quantisers between these two are left to try. Nothing finer fits, or is asked for.
        let (mut finer, mut coarser) = (
            i32::from(self.config.quantiser) - 1,
            i32::from(COARSEST) + 1,
        );
        let mut quantiser = finer + 1;
        let mut best = None;
        let mut tries = 0;
        loop {
            tries += 1;
            let budget = Budget::new(&self.format, highest, sources.len(), (number == 0, last));
            // The highest level of all sets no limit here. `finish` checks it.
            let budget = budget.filter(|_| highest != Level::L6_2);
            let step = match self.try_segment(number, sources, quantiser as u8, budget) {
                (segment, room) if room >= 0 => {
                    best = Some(segment);
                    coarser = quantiser;
                    -room
                }
                (_, short) => {
                    finer = quantiser;
                    -short
                }
            };
            if coarser - finer <= 1 || step == 0 {
                break;
            }
            // Guesses are good but for strange content, where halving gets there for certain.
            quantiser = if tries > 3 {
                (finer + coarser) / 2
            } else {
                (quantiser + step).clamp(finer + 1, coarser - 1)
            };
        }
        best.ok_or_else(|| {
            VideoError::Unsupported(format!(
                "second {} of the video needs a higher bit rate than H.264 level {highest} allows \
                 with every quantiser",
                u64::from(number) * self.segment as u64 * u64::from(self.config.frame_rate.den)
                    / u64::from(self.config.frame_rate.num)
            ))
        })
    }

    /// Encodes a segment, up to where it is clear that it is too large. Also says by how many steps
    /// the quantiser could be finer, or, below zero, how many it lacks.
    fn try_segment(
        &self,
        number: u32,
        sources: &[Planes],
        quantiser: u8,
        mut budget: Option<Budget>,
    ) -> (Segment, i32) {
        let mut segment = Segment::new(number, quantiser);
        for planes in sources {
            let bytes = segment.add(&self.format, planes, self.rebuilt.is_some());
            if let Some(Err(short)) = budget.as_mut().map(|budget| budget.take(bytes)) {
                return (segment, -short);
            }
        }
        (segment, budget.map_or(0, |budget| budget.room()))
    }

    /// The encoded video. An error if there are no frames.
    pub fn finish(self) -> Result<H264Video, VideoError> {
        Ok(self.finish_with_reconstruction()?.0)
    }

    #[doc(hidden)]
    pub fn finish_with_reconstruction(mut self) -> Result<(H264Video, Vec<Frame>), VideoError> {
        self.check_failed()?;
        self.end_segment();
        if !self.waiting.is_empty() {
            self.encode_waiting(true)?;
        }
        if self.done.is_empty() {
            return Err(VideoError::InvalidInput(
                "a video needs at least one frame".into(),
            ));
        }
        let H264Config {
            width,
            height,
            frame_rate,
            highest_level,
            ..
        } = self.config;
        let sizes: Vec<usize> = self.done.iter().map(|f| on_disk(&f.nal)).collect();
        let level = self.format.level(&sizes).filter(|&l| l <= highest_level);
        let level = level.ok_or_else(|| {
            VideoError::Unsupported(format!(
                "the video needs a higher bit rate than H.264 level {highest_level} allows"
            ))
        })?;
        let video = H264Video {
            width: width.next_multiple_of(2),
            height: height.next_multiple_of(2),
            frame_rate,
            level,
            sequence: headers::sequence(&self.format, width, height, level),
            picture: headers::picture(&self.format),
            frames: self.done,
        };
        Ok((video, self.rebuilt.unwrap_or_default()))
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
        let mut padded = blank(&self.format);
        for (plane, from) in frame.planes.iter().enumerate() {
            let (width, height) = if plane == 0 { (width, height) } else { half };
            let samples = match &from.samples {
                Samples::U8(samples) if samples.len() == width * height => samples,
                _ => return Err("a plane has the wrong samples"),
            };
            if (from.width, from.height) != (width, height) {
                return Err("a plane has the wrong size");
            }
            let stride = stride_of(&self.format, plane);
            for (y, to) in padded[plane].chunks_exact_mut(stride).enumerate() {
                let row = &samples[y.min(height - 1) * width..][..width];
                to[..width].copy_from_slice(row);
                to[width..].fill(row[width - 1]);
            }
        }
        Ok(padded)
    }
}

/// Encodes `frames` frames. `frame(i)` gives each, in order; see `H264Encoder::add`.
pub fn encode(
    config: &H264Config,
    frames: u32,
    frame: &mut dyn FnMut(u32) -> Result<Frame, VideoError>,
) -> Result<H264Video, VideoError> {
    let mut encoder = H264Encoder::new(config)?;
    for n in 0..frames {
        encoder.add(&frame(n)?)?;
    }
    encoder.finish()
}

/// How many bytes a NAL unit takes in a bare stream, where it needs the most.
fn on_disk(nal: &[u8]) -> usize {
    START_CODE.len() + nal.len()
}

fn lowest_terms(rate: Rational) -> Rational {
    let (mut a, mut b) = (rate.num, rate.den);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    Rational {
        num: rate.num / a,
        den: rate.den / a,
    }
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

fn stride_of(format: &Format, plane: usize) -> usize {
    format.mb_width as usize * if plane == 0 { 16 } else { 8 }
}

/// A frame without colour.
fn blank(format: &Format) -> Planes {
    let count = format.mb_width as usize * format.mb_height as usize;
    [
        vec![0; count * 256],
        vec![128; count * 64],
        vec![128; count * 64],
    ]
}

/// What a decoder shows of a rebuilt frame.
fn shown(format: &Format, (width, height): (usize, usize), planes: &Planes) -> Frame {
    let (width, height) = (width.next_multiple_of(2), height.next_multiple_of(2));
    let sizes = [
        (width, height),
        (width / 2, height / 2),
        (width / 2, height / 2),
    ];
    let plane = |n: usize| {
        let (width, height) = sizes[n];
        let rows = planes[n].chunks_exact(stride_of(format, n)).take(height);
        Plane {
            width,
            height,
            samples: Samples::U8(rows.flat_map(|row| &row[..width]).copied().collect()),
        }
    };
    Frame {
        width,
        height,
        bit_depth: 8,
        chroma: ChromaFormat::Yuv420,
        color: ColorInfo::default(),
        planes: (0..3).map(plane).collect(),
        status: FrameStatus::Good,
    }
}

/// A keyframe and the frames up to the next one, encoded one after another.
struct Segment {
    number: u32,
    quantiser: i32,
    frames: Vec<CodedFrame>,
    reference: Option<Reference>,
    infos: Vec<MbInfo>,
    rebuilt: Vec<Planes>,
}

impl Segment {
    fn new(number: u32, quantiser: u8) -> Self {
        Segment {
            number,
            quantiser: quantiser.into(),
            frames: Vec::new(),
            reference: None,
            infos: Vec::new(),
            rebuilt: Vec::new(),
        }
    }

    /// Encodes the next frame. Returns its size in a stream.
    fn add(&mut self, format: &Format, source: &Planes, keep: bool) -> usize {
        let frame = self.frames.len() as u32;
        let qp = if frame == 0 {
            (self.quantiser - KEYFRAME_GAIN).max(0)
        } else {
            self.quantiser
        };
        let slice = headers::Slice {
            frame,
            idr_id: self.number % 2,
            qp,
            references: 1,
            usual_references: format.references,
        };
        let setting = Setting {
            source,
            reference: self.reference.as_ref(),
            before: &self.infos,
            mb_width: format.mb_width as usize,
            mb_height: format.mb_height as usize,
            qp,
        };
        let done = picture::encode(&setting, slice.header());
        let nal = slice.nal(&done.slice);
        let size = on_disk(&nal);
        self.frames.push(CodedFrame {
            nal,
            keyframe: frame == 0,
        });
        self.reference = Some(Reference::new(&done.rebuilt, stride_of(format, 0)));
        self.infos = done.infos;
        if keep {
            self.rebuilt.push(done.rebuilt);
        }
        size
    }
}
