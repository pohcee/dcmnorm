//! Decodes the pictures of a segment: I, P and B, as frames or as pairs of fields.

use std::ops::Range;

use super::headers::{
    parse_picture, parse_picture_coding, parse_quant_matrix_ext, parse_sequence,
    parse_sequence_ext, Matrices, PictureCoding, PictureType, StartCodes, EXTENSION, FIRST_SLICE,
    GROUP, LAST_SLICE, PICTURE, SEQUENCE,
};
use super::idct::idct;
use super::motion::{
    opposite_parity, Lines, Part, Planes, Prediction, Predictors, Source, Vector, BLACK,
};
use super::vlc::{
    coded_block_pattern, coefficient, dc_difference, first_coefficient, macroblock,
    macroblock_address_increment, macroblock_type, CoefficientTable, Syntax, TABLE_ONE, TABLE_ZERO,
};
use super::{check_repeat, color_of, HeadersInForce, Info, MatrixSource, StreamHeaders};
use crate::bits::BitReader;
use crate::{
    AccessUnit, ChromaFormat, ColorInfo, Frame, FrameStatus, Headers, Plane, Samples, Segment,
    VideoError, VideoIndex,
};

/// The scan orders of 7.3: the place in a block (row by row) of each coefficient as it is sent.
pub(super) const ZIGZAG: [u8; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
    13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59,
    52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
const ALTERNATE: [u8; 64] = [
    0, 8, 16, 24, 1, 9, 2, 10, 17, 25, 32, 40, 48, 56, 57, 49, 41, 33, 26, 18, 3, 11, 4, 12, 19,
    27, 34, 42, 50, 58, 35, 43, 51, 59, 20, 28, 5, 13, 6, 14, 21, 29, 36, 44, 52, 60, 37, 45, 53,
    61, 22, 30, 7, 15, 23, 31, 38, 46, 54, 62, 39, 47, 55, 63,
];

/// The intra matrix of 6.3.11 when none is sent, row by row. The non-intra one is 16 throughout.
pub(super) const DEFAULT_INTRA_MATRIX: [u8; 64] = [
    8, 16, 19, 22, 26, 27, 29, 34, //
    16, 16, 22, 24, 27, 29, 34, 37, //
    19, 22, 26, 27, 29, 34, 34, 38, //
    22, 22, 26, 27, 29, 34, 37, 40, //
    22, 26, 27, 29, 32, 35, 40, 48, //
    26, 27, 29, 32, 35, 40, 48, 58, //
    26, 27, 29, 34, 38, 46, 56, 69, //
    27, 29, 35, 38, 46, 56, 69, 83,
];

/// Table 7-6: quantiser_scale for each code when q_scale_type is 1. Code 0 is forbidden.
const NON_LINEAR_SCALE: [u8; 32] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 40, 44, 48, 52, 56, 64,
    72, 80, 88, 96, 104, 112,
];

/// Decodes the wanted frames of one segment, one picture at a time, in display order. It holds the
/// last two reference pictures and the one being decoded, however long the segment is.
pub(crate) struct SegmentDecoder<'a> {
    stream: &'a [u8],
    index: &'a VideoIndex,
    /// The units still to decode, in decode order.
    units: std::vec::IntoIter<AccessUnit>,
    /// The last two reference pictures, the earlier one first. A reference picture is shown after
    /// the B pictures decoded behind it, so it also waits here for its turn.
    references: [Option<Decoded>; 2],
    /// A picture of unknown type that waits for its turn. It may have been a reference, but nobody
    /// is predicted from it.
    unknown: Option<Decoded>,
    /// Frames still to hand out.
    frames: Range<u32>,
    /// The headers last used and the matrices in force under them.
    matrices: Option<(HeadersInForce, QuantMatrices)>,
    /// False to read the pictures only for their damage.
    pixels: bool,
}

/// What reading a unit shows without making its picture.
#[derive(Clone, Copy)]
pub(super) struct Checked {
    /// It has damage in its own data, not counting what it is predicted from or the matrices.
    pub damaged: bool,
    /// Some of it is predicted from the earlier of its two reference pictures.
    pub uses_earlier: bool,
}

/// Reads every unit but makes no pictures, which takes a fraction of the time.
pub(super) fn check_units(stream: &[u8], index: &VideoIndex) -> Vec<Checked> {
    let check = |units: &[AccessUnit]| -> Vec<Checked> {
        let mut decoder = SegmentDecoder {
            stream,
            index,
            units: Vec::new().into_iter(),
            references: [None, None],
            unknown: None,
            frames: 0..0,
            matrices: None,
            pixels: false,
        };
        let check = |unit| {
            let picture = decoder.decode_unit(unit);
            Checked {
                damaged: !picture.as_ref().is_ok_and(|p| !p.damage.own),
                uses_earlier: picture.is_ok_and(|p| p.uses_earlier),
            }
        };
        units.iter().map(check).collect()
    };
    #[cfg(not(target_arch = "wasm32"))]
    {
        use rayon::prelude::*;
        index.units.par_chunks(8).flat_map_iter(check).collect()
    }
    #[cfg(target_arch = "wasm32")]
    check(&index.units)
}

/// A picture with all its slices decoded.
struct Decoded {
    display_index: u32,
    color: ColorInfo,
    /// `None` when none of it can be read; it counts as black.
    planes: Option<Planes>,
    damage: Damage,
    /// Some of it is predicted from the earlier of its two reference pictures.
    uses_earlier: bool,
}

/// The intra and the non-intra matrix in force, row by row.
#[derive(Clone, Copy)]
struct QuantMatrices {
    values: [[u8; 64]; 2],
    /// Whether each is known to be in force; if not, it is that of the last readable sequence
    /// header.
    known: [bool; 2],
}

impl<'a> SegmentDecoder<'a> {
    pub(crate) fn new(
        stream: &'a [u8],
        index: &'a VideoIndex,
        segment: &Segment,
        wanted: &Range<u32>,
    ) -> Result<Self, VideoError> {
        let units = index
            .units
            .get(segment.units.start as usize..segment.units.end as usize)
            .ok_or_else(wrong_index)?;
        let start = segment.frames.start.max(wanted.start);
        let frames = start..segment.frames.end.min(wanted.end).max(start);
        Ok(SegmentDecoder {
            stream,
            index,
            units: needed_units(units, &frames).into_iter(),
            references: [None, None],
            unknown: None,
            frames,
            matrices: None,
            pixels: true,
        })
    }

    /// Decodes its frames, and says how many pictures that took.
    pub(crate) fn count_pictures(mut self) -> Result<usize, VideoError> {
        let before = self.units.len();
        self.by_ref().try_for_each(|frame| frame.map(drop))?;
        Ok(before - self.units.len())
    }

    fn next_frame(&mut self) -> Result<Frame, VideoError> {
        let next = self.frames.start;
        loop {
            let mut held = self.references.iter().flatten().chain(&self.unknown);
            if let Some(picture) = held.find(|p| p.display_index == next) {
                return Ok(picture.frame(self.index));
            }
            let unit = self.units.next().ok_or_else(wrong_index)?;
            let picture = self.decode_unit(&unit)?;
            if unit.reference && !unit.headless {
                self.references.swap(0, 1);
                self.references[1] = Some(picture);
            } else if unit.display_index == next {
                return Ok(picture.frame(self.index));
            } else if unit.headless && unit.display_index > next {
                // Only one can wait: the next picture that has to wait shows this one first.
                self.unknown = Some(picture);
            }
        }
    }

    fn headers(&self) -> Result<&'a StreamHeaders, VideoError> {
        match &self.index.headers {
            Headers::Mpeg2(headers) => Ok(headers),
            #[cfg(feature = "video-h264")]
            Headers::H264(_) => Err(wrong_index()),
            #[cfg(feature = "video-hevc")]
            Headers::Hevc(_) => Err(wrong_index()),
        }
    }

    fn decode_unit(&mut self, unit: &AccessUnit) -> Result<Decoded, VideoError> {
        let end = unit.offset.checked_add(unit.len);
        let bytes = end
            .and_then(|end| self.stream.get(unit.offset..end))
            .ok_or_else(wrong_index)?;

        let headers = self.headers()?;
        let color = color_of(&headers.in_force, self.stream, unit);
        let (mb_width, mb_height) = size_in_macroblocks(self.index);
        let unreadable = if unit.headless {
            Some("its picture header is lost or cannot be read")
        } else if unit.len < least_bytes(mb_width, mb_height) {
            // Without this a small file could ask for minutes of work on huge, empty pictures.
            Some("it has too few bytes for a picture of its size")
        } else {
            None
        };
        if let Some(reason) = unreadable {
            return Ok(Decoded {
                display_index: unit.display_index,
                color,
                planes: None,
                damage: Damage {
                    reason: Some(reason.into()),
                    own: true,
                },
                uses_earlier: false,
            });
        }
        let mut picture = Picture::new(self.index, self.pixels);
        let mut damage = Damage::default();
        let mut uses_earlier = false;
        // The picture whose slices come next, and the lines of the one before it in this unit.
        let mut coding: Option<PictureCoding> = None;
        let mut kind = PictureType::I;
        let mut lines = Lines::All;
        let mut before: Option<Lines> = None;
        let mut codes = StartCodes::new(bytes).peekable();
        // Behind the last slice of the stream may be something that is no video. What looks like one
        // more slice may be one, of a picture that lost its header.
        let ends_stream = headers.last_unit == unit.offset;
        let slices = StartCodes::new(bytes).filter(|_| ends_stream);
        let slices = slices.filter(|&(_, code)| (FIRST_SLICE..=LAST_SLICE).contains(&code));
        let last_slice = slices.last().map(|(pos, _)| pos);
        while let Some((pos, code)) = codes.next() {
            let end = codes.peek().map_or(bytes.len(), |&(p, _)| p);
            let body = bytes.get(pos + 4..end).unwrap_or(&[]);
            match code {
                PICTURE => {
                    before = coding.take().map(|_| lines).or(before);
                    let Some(header) = parse_picture(body) else {
                        // A picture without slices: the index does not list it.
                        damage.note(|| "a picture header cannot be read".into());
                        continue;
                    };
                    kind = header.kind;
                    // Its extension must come next, or there is no telling how to read it.
                    let ext = codes.next_if(|&(_, c)| c == EXTENSION);
                    coding = ext.and_then(|(pos, _)| {
                        let end = codes.peek().map_or(bytes.len(), |&(p, _)| p);
                        parse_picture_coding(bytes.get(pos + 4..end)?)
                    });
                    let Some(read) = &coding else {
                        damage.note(|| "the picture coding extension cannot be read".into());
                        continue;
                    };
                    lines = match read.structure {
                        1 => Lines::Field(0),
                        2 => Lines::Field(1),
                        _ => Lines::All,
                    };
                    let wrong = match (before, lines) {
                        (_, Lines::Field(_)) if !self.index.interlaced => {
                            "a field picture in a progressive sequence"
                        }
                        (None, _) => continue,
                        (Some(Lines::Field(a)), Lines::Field(b)) if a != b => continue,
                        _ => "two pictures in one frame that are not its two fields",
                    };
                    damage.note(|| wrong.into());
                    coding = None;
                }
                // The next picture begins here, so slices after it are not this one's.
                SEQUENCE | GROUP => coding = None,
                FIRST_SLICE..=LAST_SLICE => {
                    let Some(coding) = &coding else {
                        damage.note(|| "slices without a picture header".into());
                        continue;
                    };
                    let matrices = self.matrices_at(unit.offset + pos)?;
                    let references = self.references_of(unit, kind, before);
                    let mut slice = Slice::new(body, coding, kind, lines, &matrices, &references);
                    slice.may_trail = last_slice == Some(pos);
                    picture.used = Used::default();
                    if let Err(reason) = slice.decode(code, &mut picture) {
                        damage.note(|| format!("slice {code}: {reason}"));
                    }
                    let used = &picture.used;
                    uses_earlier |= used.references[0];
                    for (used, known) in used.matrices.into_iter().zip(matrices.known) {
                        if used && !known {
                            damage.inherit("its quantiser matrix may be lost".into());
                        }
                    }
                    for (used, source) in used.references.into_iter().zip(&references.sources) {
                        match source.check() {
                            Err(reason) if used && source.keyframe => damage.note(|| reason),
                            Err(reason) if used => damage.inherit(reason),
                            _ => {}
                        }
                    }
                    if used.outside {
                        damage.note(|| {
                            format!("slice {code}: a motion vector points outside the picture")
                        });
                    }
                    if last_slice == Some(pos) && picture.is_complete() {
                        break;
                    }
                }
                _ => {}
            }
        }
        let missing = picture.decoded.iter().filter(|d| !**d).count();
        if missing > 0 {
            let all = picture.decoded.len();
            damage.note(|| format!("{missing} of {all} macroblocks are missing"));
        }
        Ok(Decoded {
            display_index: unit.display_index,
            color,
            planes: picture.planes,
            damage,
            uses_earlier,
        })
    }

    /// What a picture of `kind` in `unit` is predicted from (7.6.2). `before` is the field of the
    /// same frame that was decoded first, if any.
    fn references_of(
        &self,
        unit: &AccessUnit,
        kind: PictureType,
        before: Option<Lines>,
    ) -> References<'_> {
        let source = |nth: usize| Reference {
            picture: self.references[nth].as_ref().filter(|_| !unit.keyframe),
            lost: unit.lost_references[nth],
            keyframe: unit.keyframe,
        };
        References {
            // P pictures have the last reference picture only, B pictures one on either side.
            sources: [source(usize::from(kind != PictureType::B)), source(1)],
            own: before.filter(|_| kind == PictureType::P),
        }
    }

    /// The matrices in force for a slice at `at`.
    fn matrices_at(&mut self, at: usize) -> Result<QuantMatrices, VideoError> {
        let headers = &self.headers()?.in_force;
        let i = headers.partition_point(|h| h.at < at);
        let now = i.checked_sub(1).map(|i| headers[i]);
        let now = now.ok_or_else(wrong_index)?;
        if let Some((headers, matrices)) = &self.matrices {
            if *headers == now {
                return Ok(*matrices);
            }
        }
        let sent = self.sequence_matrices(&now)?;
        let mut matrices = QuantMatrices {
            values: [DEFAULT_INTRA_MATRIX, [16; 64]],
            known: now.matrices.map(|m| m != MatrixSource::Unknown),
        };
        for (i, values) in matrices.values.iter_mut().enumerate() {
            let sent = match now.matrices[i] {
                MatrixSource::Extension(at) => {
                    let body = body_at(self.stream, at, EXTENSION)?;
                    parse_quant_matrix_ext(body).ok_or_else(wrong_index)?[i]
                }
                _ => sent[i],
            };
            for (value, place) in sent.iter().flatten().zip(ZIGZAG) {
                values[usize::from(place)] = *value;
            }
        }
        self.matrices = Some((now, matrices));
        Ok(matrices)
    }

    /// The matrices of the sequence header in force, which must describe the indexed pictures.
    fn sequence_matrices(&self, now: &HeadersInForce) -> Result<Matrices, VideoError> {
        let body = body_at(self.stream, now.sequence, SEQUENCE)?;
        let seq = parse_sequence(body).ok_or_else(wrong_index)?;
        let ext = match now.sequence_ext {
            Some(at) => {
                let body = body_at(self.stream, at, EXTENSION)?;
                Some(parse_sequence_ext(body).ok_or_else(wrong_index)?)
            }
            None => None,
        };
        let expected = Info {
            width: self.index.width,
            height: self.index.height,
            chroma: 1,
            progressive: !self.index.interlaced,
            low_delay: false,
            rate: None,
            base_rate: None,
        };
        check_repeat(&expected, &seq, ext.as_ref())?;
        Ok(seq.matrices)
    }
}

impl Iterator for SegmentDecoder<'_> {
    type Item = Result<(u32, Frame), VideoError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.frames.is_empty() {
            return None;
        }
        let result = self.next_frame().map(|f| (self.frames.start, f));
        // Nothing can follow an error: later frames may depend on what failed.
        self.frames.start = match result {
            Ok(_) => self.frames.start + 1,
            Err(_) => self.frames.end,
        };
        Some(result)
    }
}

fn wrong_index() -> VideoError {
    VideoError::InvalidInput("the index does not belong to this stream".into())
}

/// What follows the start code `code` at `at`, where the index saw one.
fn body_at(stream: &[u8], at: usize, code: u8) -> Result<&[u8], VideoError> {
    stream
        .get(at..)
        .and_then(|s| s.strip_prefix(&[0, 0, 1, code]))
        .ok_or_else(wrong_index)
}

/// The units to decode for `frames`: theirs, and the reference pictures those are predicted from.
fn needed_units(units: &[AccessUnit], frames: &Range<u32>) -> Vec<AccessUnit> {
    // Going backwards: how many of the nearest earlier reference pictures are still needed.
    let mut references = 0;
    let mut needed = Vec::new();
    for unit in units.iter().rev() {
        let used = unit.reference && references > 0;
        // A headless unit may not be a reference at all, so it does not take another one's place.
        references -= u32::from(used && !unit.headless);
        if used || frames.contains(&unit.display_index) {
            if unit.headless {
                needed.push(*unit);
                continue;
            }
            references = references.max(match (unit.keyframe, unit.reference) {
                (true, _) => 0,
                (false, true) => 1,
                (false, false) => 2,
            });
            needed.push(*unit);
        }
    }
    needed.reverse();
    needed
}

/// The first thing found wrong with a picture.
#[derive(Default)]
struct Damage {
    reason: Option<String>,
    /// Whether anything is wrong with its own data.
    own: bool,
}

impl Damage {
    fn note(&mut self, reason: impl FnOnce() -> String) {
        self.own = true;
        self.reason.get_or_insert_with(reason);
    }

    /// For damage elsewhere that this picture depends on.
    fn inherit(&mut self, reason: String) {
        self.reason.get_or_insert(reason);
    }
}

impl Decoded {
    /// Crops the planes to the display size.
    fn frame(&self, index: &VideoIndex) -> Frame {
        let (width, height) = (index.width as usize, index.height as usize);
        let half = (width.div_ceil(2), height.div_ceil(2));
        let sizes = [(width, height), half, half];
        let planes = sizes.into_iter().enumerate().map(|(plane, size)| {
            let (width, height) = size;
            let cropped = match &self.planes {
                Some(planes) => planes.cropped(plane, width, height),
                None => vec![BLACK[plane]; width * height],
            };
            Plane {
                width,
                height,
                samples: Samples::U8(cropped),
            }
        });
        let damage = self.damage.reason.clone();
        Frame {
            width,
            height,
            bit_depth: 8,
            chroma: ChromaFormat::Yuv420,
            color: self.color,
            planes: planes.collect(),
            status: damage.map_or(FrameStatus::Good, FrameStatus::Damaged),
        }
    }
}

/// A picture that others are predicted from.
struct Reference<'a> {
    picture: Option<&'a Decoded>,
    /// Another picture may be missing in its place.
    lost: bool,
    /// The predicted field belongs to a keyframe, which may use no other frame (7.6.3.5).
    keyframe: bool,
}

impl Reference<'_> {
    /// Says what is wrong with a frame that is predicted from it.
    fn check(&self) -> Result<(), String> {
        let reason = match self.picture {
            _ if self.keyframe => "the second field of a keyframe needs another frame",
            _ if self.lost => "a picture it is predicted from is missing from the stream",
            None => "it needs an earlier reference picture, and none comes before it",
            Some(picture) if picture.damage.reason.is_some() => {
                return Err(format!(
                    "it is predicted from frame {}, which is damaged",
                    picture.display_index
                ))
            }
            Some(_) => return Ok(()),
        };
        Err(reason.into())
    }
}

struct References<'a> {
    /// For forward and for backward prediction.
    sources: [Reference<'a>; 2],
    /// The first field of the frame being decoded, when its second is predicted from it.
    own: Option<Lines>,
}

/// What the slices decoded so far relied on.
#[derive(Default)]
struct Used {
    /// The intra matrix and the non-intra one.
    matrices: [bool; 2],
    /// The forward and the backward reference.
    references: [bool; 2],
    /// Samples outside a reference picture, which the standard forbids (7.6.3.8).
    outside: bool,
}

/// The width and height of the pictures in macroblocks.
fn size_in_macroblocks(index: &VideoIndex) -> (usize, usize) {
    let mb_height = if index.interlaced {
        // An interlaced sequence has whole macroblocks in each field (6.3.3).
        2 * index.height.div_ceil(32)
    } else {
        index.height.div_ceil(16)
    };
    (index.width.div_ceil(16) as usize, mb_height as usize)
}

/// No picture with all its macroblocks is smaller. Every row has at least one slice: a start code,
/// 6 bits of header, 3 bits for the shortest macroblock and the address increments, which take 11
/// bits for 33 macroblocks at best.
fn least_bytes(mb_width: usize, mb_height: usize) -> usize {
    mb_height * (4 + (9 + mb_width / 3) / 8)
}

/// A picture being decoded.
struct Picture {
    mb_width: usize,
    mb_height: usize,
    /// Slices carry more row bits after their start code: in pictures of over 2800 lines (6.2.4).
    slices_extended: bool,
    /// `None` when only the damage is of interest.
    planes: Option<Planes>,
    /// Which macroblocks have been decoded; with field pictures, those of the top field first.
    decoded: Vec<bool>,
    used: Used,
}

impl Picture {
    /// All of its macroblocks are decoded.
    fn is_complete(&self) -> bool {
        self.decoded.iter().all(|decoded| *decoded)
    }

    /// All black until macroblocks arrive.
    fn new(index: &VideoIndex, pixels: bool) -> Self {
        let (mb_width, mb_height) = size_in_macroblocks(index);
        Picture {
            mb_width,
            mb_height,
            slices_extended: index.height > 2800,
            planes: pixels.then(|| Planes::black(mb_width, mb_height)),
            decoded: vec![false; mb_width * mb_height],
            used: Used::default(),
        }
    }

    /// Writes an intra block, or adds a residual one to the prediction that is there, with its top
    /// left sample at (`x`, `y`) and on every `step`th row of the frame.
    fn put(
        &mut self,
        plane: usize,
        (x, y, step): (usize, usize, usize),
        block: &[i32; 64],
        add: bool,
    ) {
        let Some(planes) = &mut self.planes else {
            return;
        };
        let stride = planes.stride_of(plane);
        for (r, samples) in block.chunks(8).enumerate() {
            let start = (y + r * step) * stride + x;
            let row = &mut planes.samples[plane][start..start + 8];
            for (to, &from) in row.iter_mut().zip(samples) {
                let base = if add { i32::from(*to) } else { 0 };
                *to = (base + from).clamp(0, 255) as u8;
            }
        }
    }

    /// Writes the prediction of the macroblock at (`column`, `row`) of `lines`.
    fn put_prediction(&mut self, lines: Lines, column: usize, row: usize, from: &Prediction) {
        let Some(planes) = &mut self.planes else {
            return;
        };
        let [cb, cr] = &from.chroma;
        let blocks: [(&[u8], usize); 3] = [(&from.luma, 16), (cb, 8), (cr, 8)];
        for (plane, (samples, size)) in blocks.into_iter().enumerate() {
            let stride = planes.stride_of(plane);
            for (r, samples) in samples.chunks_exact(size).enumerate() {
                let start = lines.in_frame(row * size + r) * stride + column * size;
                planes.samples[plane][start..start + size].copy_from_slice(samples);
            }
        }
    }
}

const CUT: &str = "the data ends too early";

/// How a macroblock is predicted (tables 6-17 and 6-18).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Motion {
    Frame,
    /// Field prediction: one vector in a field picture, one per field in a frame picture.
    Field,
    /// 16x8 motion compensation.
    Halves,
    DualPrime,
}

/// Reads one slice.
struct Slice<'a> {
    r: BitReader<'a>,
    /// Anything may follow if the slice completes the picture.
    may_trail: bool,
    coding: &'a PictureCoding,
    kind: PictureType,
    /// Those of the frame that this picture is.
    lines: Lines,
    matrices: &'a QuantMatrices,
    references: &'a References<'a>,
    scan: &'static [u8; 64],
    intra_table: &'static CoefficientTable,
    quantiser_scale: i32,
    /// The DC predictors of Y, Cb and Cr.
    dc: [i32; 3],
    vectors: Predictors,
    /// The directions of the last macroblock, which a skipped one in a B picture repeats; none
    /// after an intra macroblock.
    directions: [bool; 2],
}

impl<'a> Slice<'a> {
    fn new(
        body: &'a [u8],
        coding: &'a PictureCoding,
        kind: PictureType,
        lines: Lines,
        matrices: &'a QuantMatrices,
        references: &'a References<'a>,
    ) -> Self {
        Slice {
            r: BitReader::new(body),
            may_trail: false,
            coding,
            kind,
            lines,
            matrices,
            references,
            scan: if coding.alternate_scan {
                &ALTERNATE
            } else {
                &ZIGZAG
            },
            intra_table: if coding.intra_vlc_format {
                &TABLE_ONE
            } else {
                &TABLE_ZERO
            },
            quantiser_scale: 0,
            dc: first_dc(coding),
            vectors: Predictors::default(),
            directions: [false; 2],
        }
    }

    fn decode(mut self, code: u8, picture: &mut Picture) -> Syntax<()> {
        let mut row = usize::from(code) - 1;
        // Rows past 175 do not fit the start code.
        if picture.slices_extended {
            row += (self.bits(3)? as usize) << 7;
        }
        let rows = picture.mb_height / self.lines.step();
        if row >= rows {
            return Err("it lies below the picture");
        }
        // Where this row's macroblocks are in `picture.decoded`.
        let first = match self.lines {
            Lines::Field(1) => rows + row,
            _ => row,
        } * picture.mb_width;
        self.quantiser_scale()?;
        // intra_slice_flag and its byte, then extra_bit_slice with a byte after every 1.
        while self.flag()? {
            self.bits(8)?;
        }

        let claim = |picture: &mut Picture, column: usize| {
            if std::mem::replace(&mut picture.decoded[first + column], true) {
                return Err("a macroblock is sent twice");
            }
            Ok(())
        };
        // The first increment counts from just before the row.
        let mut next = 0usize;
        loop {
            let step = macroblock_address_increment(&mut self.r)?;
            let column = next.saturating_add(step - 1).min(picture.mb_width);
            if column == picture.mb_width {
                return Err("it runs past the end of its row");
            }
            if next > 0 {
                for column in next..column {
                    claim(picture, column)?;
                    self.skipped(picture, column, row)?;
                }
            }
            claim(picture, column)?;
            if let Err(reason) = self.macroblock(picture, column, row) {
                picture.decoded[first + column] = false;
                return Err(reason);
            }
            next = column + 1;
            // Enough zeros for a start code end the slice; past the end of the data all is zero.
            if self.r.peek(23) == 0 {
                return Ok(());
            }
            let may_trail = self.may_trail && next == picture.mb_width && picture.is_complete();
            if may_trail && self.r.fills_with_zeros() {
                return Ok(());
            }
        }
    }

    /// A macroblock that is not sent is its prediction (7.6.6).
    fn skipped(&mut self, picture: &mut Picture, column: usize, row: usize) -> Syntax<()> {
        self.dc = first_dc(self.coding);
        match self.kind {
            PictureType::I => return Err("an intra picture skips macroblocks"),
            PictureType::P => {
                self.vectors = Predictors::default();
                self.directions = [true, false];
            }
            PictureType::B if self.directions == [false; 2] => {
                return Err("a macroblock is skipped after an intra one");
            }
            PictureType::B => {}
        }
        let mut prediction = Prediction::new();
        self.predict_unsent(picture, &mut prediction, column, row);
        picture.put_prediction(self.lines, column, row, &prediction);
        Ok(())
    }

    /// Predicts a macroblock without vectors of its own from the predictors as they stand.
    fn predict_unsent(
        &self,
        picture: &mut Picture,
        prediction: &mut Prediction,
        column: usize,
        row: usize,
    ) {
        for direction in [0, 1].into_iter().filter(|&d| self.directions[d]) {
            let block = Block {
                direction,
                lines: self.lines,
                part: Part::Whole,
                vector: self.vectors.get(direction),
                average: direction == 1 && self.directions[0],
            };
            self.predict(picture, prediction, (column, row), block);
        }
    }

    fn macroblock(&mut self, picture: &mut Picture, column: usize, row: usize) -> Syntax<()> {
        let kind = macroblock_type(&mut self.r, self.kind)?;
        let has = |flag: u16| kind & flag != 0;
        let intra = has(macroblock::INTRA);
        let directions = [has(macroblock::FORWARD), has(macroblock::BACKWARD)];
        let frame_picture = self.lines == Lines::All;
        // Whether macroblocks of this picture choose between frame and field.
        let choice = frame_picture && !self.coding.frame_pred_frame_dct;

        let motion = if directions != [false; 2] && (choice || !frame_picture) {
            match (self.bits(2)?, frame_picture) {
                (1, _) => Motion::Field,
                (2, true) => Motion::Frame,
                (2, false) => Motion::Halves,
                (3, _) => Motion::DualPrime,
                _ => return Err("invalid motion type"),
            }
        } else {
            Motion::Frame
        };
        let field_dct = choice && (intra || has(macroblock::PATTERN)) && self.flag()?;
        if has(macroblock::QUANT) {
            self.quantiser_scale()?;
        }

        let mut pattern = 0;
        if intra {
            if self.coding.concealment_motion_vectors {
                self.skip_concealment_vector()?;
            } else {
                self.vectors = Predictors::default();
            }
            pattern = 63;
            picture.used.matrices[0] = true;
        } else {
            self.dc = first_dc(self.coding);
            let mut prediction = Prediction::new();
            if directions == [false; 2] {
                // Only in a P picture: no motion (7.6.3.5).
                self.vectors = Predictors::default();
                self.directions = [true, false];
                self.predict_unsent(picture, &mut prediction, column, row);
            } else {
                for direction in [0, 1].into_iter().filter(|&d| directions[d]) {
                    let average = direction == 1 && directions[0];
                    let at = (column, row);
                    self.motion(picture, &mut prediction, at, direction, motion, average)?;
                }
            }
            if has(macroblock::PATTERN) {
                pattern = coded_block_pattern(&mut self.r)?;
                picture.used.matrices[1] = true;
            }
            picture.put_prediction(self.lines, column, row, &prediction);
        }
        self.directions = directions;

        for block in (0..6).filter(|block| pattern >> (5 - block) & 1 != 0) {
            let plane = [0, 0, 0, 0, 1, 2][block];
            let samples = if intra {
                self.intra_block(plane)?
            } else {
                self.other_block()?
            };
            if picture.planes.is_none() {
                continue;
            }
            let samples = transformed(samples);
            let (right, lower) = (block % 2, block / 2);
            let step = self.lines.step();
            let place = if plane > 0 {
                (column * 8, self.lines.in_frame(row * 8), step)
            } else if field_dct {
                (column * 16 + right * 8, row * 16 + lower, 2)
            } else {
                let y = self.lines.in_frame(row * 16 + lower * 8);
                (column * 16 + right * 8, y, step)
            };
            picture.put(plane, place, &samples, !intra);
        }
        Ok(())
    }

    /// Reads a macroblock's vectors for one direction and predicts from them (7.6.5).
    fn motion(
        &mut self,
        picture: &mut Picture,
        prediction: &mut Prediction,
        at: (usize, usize),
        direction: usize,
        motion: Motion,
        average: bool,
    ) -> Syntax<()> {
        let f_code = self.coding.f_code[direction];
        let frame_picture = self.lines == Lines::All;
        let half_height = frame_picture && motion != Motion::Frame;
        let dual_prime = motion == Motion::DualPrime;
        if dual_prime && self.kind != PictureType::P {
            return Err("dual prime prediction in a B picture");
        }
        let parts: &[Part] = match motion {
            Motion::Halves => &[Part::Half(0), Part::Half(1)],
            Motion::Field if frame_picture => &[Part::Field(0), Part::Field(1)],
            _ => &[Part::Whole],
        };
        for (nth, &part) in parts.iter().enumerate() {
            let lines = match motion {
                Motion::Frame => Lines::All,
                // Found below, for either parity.
                Motion::DualPrime => Lines::All,
                _ => Lines::Field(self.flag()?.into()),
            };
            let (vector, correction) = self.vectors.read(
                &mut self.r,
                f_code,
                (nth, direction),
                half_height,
                dual_prime,
            )?;
            let mut predict = |lines, part, vector, average| {
                let block = Block {
                    direction,
                    lines,
                    part,
                    vector,
                    average,
                };
                self.predict(picture, prediction, at, block);
            };
            if !dual_prime {
                predict(lines, part, vector, average);
                continue;
            }
            // Each field from the one of its own parity and, averaged in, from the other one.
            let fields: &[(usize, Part)] = match self.lines {
                Lines::All => &[(0, Part::Field(0)), (1, Part::Field(1))],
                Lines::Field(0) => &[(0, Part::Whole)],
                Lines::Field(_) => &[(1, Part::Whole)],
            };
            for &(parity, part) in fields {
                // Table 7-11: in a frame, the later field is three fields from the other parity.
                let later = frame_picture && (parity == 1) == self.coding.top_field_first;
                let distance = if later { 3 } else { 1 };
                let other = opposite_parity(vector, correction, distance, parity);
                predict(Lines::Field(parity), part, vector, false);
                predict(Lines::Field(1 - parity), part, other, true);
            }
        }
        if parts.len() == 1 {
            self.vectors.copy_first(direction);
        }
        Ok(())
    }

    /// Predicts part of the macroblock at `(column, row)`.
    fn predict(
        &self,
        picture: &mut Picture,
        prediction: &mut Prediction,
        (column, row): (usize, usize),
        block: Block,
    ) {
        let own = self.references.own == Some(block.lines);
        let planes = if own {
            picture.planes.as_ref()
        } else {
            picture.used.references[block.direction] = true;
            let source = &self.references.sources[block.direction];
            source.picture.and_then(|p| p.planes.as_ref())
        };
        let y = match block.part {
            Part::Whole => row * 16,
            // A macroblock of the frame is eight lines of each field.
            Part::Field(_) => row * 8,
            Part::Half(half) => row * 16 + half * 8,
        };
        let source = Source {
            planes,
            size: [picture.mb_width * 16, picture.mb_height * 16],
            lines: block.lines,
            x: column * 16,
            y,
        };
        let inside = source.covers(block.part, block.vector);
        if picture.planes.is_some() {
            prediction.add(&source, block.part, block.vector, block.average);
        }
        picture.used.outside |= !inside;
    }

    fn quantiser_scale(&mut self) -> Syntax<()> {
        let code = self.bits(5)?;
        if code == 0 {
            return Err("invalid quantiser scale");
        }
        self.quantiser_scale = if self.coding.non_linear_quantiser {
            NON_LINEAR_SCALE[code as usize].into()
        } else {
            2 * code as i32
        };
        Ok(())
    }

    /// A concealment vector only helps to patch lost neighbours, so nothing is predicted from it.
    /// Vectors after it still count from it.
    fn skip_concealment_vector(&mut self) -> Syntax<()> {
        if self.lines != Lines::All {
            self.flag()?;
        }
        let f_code = self.coding.f_code[0];
        self.vectors
            .read(&mut self.r, f_code, (0, 0), false, false)?;
        self.vectors.copy_first(0);
        if !self.flag()? {
            return Err("a marker bit is missing");
        }
        Ok(())
    }

    /// Reads and dequantises (7.2 to 7.4) one intra block of plane `plane`.
    fn intra_block(&mut self, plane: usize) -> Syntax<[i32; 64]> {
        let precision = self.coding.intra_dc_precision;
        let dc = self.dc[plane] + dc_difference(&mut self.r, plane == 0)?;
        if !(0..1 << (8 + precision)).contains(&dc) {
            return Err("a DC coefficient is out of range");
        }
        self.dc[plane] = dc;

        let mut block = [0i32; 64];
        block[0] = dc << (3 - precision);
        let mut place = 1;
        while let Some((run, level)) = coefficient(&mut self.r, self.intra_table)? {
            let i = self.place(&mut place, run)?;
            let weight = i32::from(self.matrices.values[0][i]);
            block[i] = intra_value(level, weight * self.quantiser_scale);
        }
        Ok(block)
    }

    /// The same for a block that is added to a prediction.
    fn other_block(&mut self) -> Syntax<[i32; 64]> {
        let mut block = [0i32; 64];
        let mut place = 0;
        let mut next = first_coefficient(&mut self.r, &TABLE_ZERO)?;
        while let Some((run, level)) = next {
            let i = self.place(&mut place, run)?;
            let weight = i32::from(self.matrices.values[1][i]);
            block[i] = other_value(level, weight * self.quantiser_scale);
            next = coefficient(&mut self.r, &TABLE_ZERO)?;
        }
        Ok(block)
    }

    /// Skips `run` places of the scan and takes the one after them.
    fn place(&self, next: &mut usize, run: usize) -> Syntax<usize> {
        let at = *next + run;
        *next = at + 1;
        let place = self.scan.get(at);
        Ok((*place.ok_or("a block has too many coefficients")?).into())
    }

    fn bits(&mut self, n: u32) -> Syntax<u32> {
        self.r.read(n).ok_or(CUT)
    }

    fn flag(&mut self) -> Syntax<bool> {
        self.r.flag().ok_or(CUT)
    }
}

/// One vector's worth of prediction.
struct Block {
    /// Forward (0) or backward (1).
    direction: usize,
    /// The lines of the reference to predict from.
    lines: Lines,
    part: Part,
    vector: Vector,
    /// Average it with what the macroblock has so far.
    average: bool,
}

/// What the DC predictors are reset to (7.2.1).
fn first_dc(coding: &PictureCoding) -> [i32; 3] {
    [1 << (7 + coding.intra_dc_precision); 3]
}

/// What a level of an intra block stands for (7.4.2.3), but for its DC coefficient. `step` is the
/// matrix entry times the quantiser scale. The division rounds towards zero, as the standard's does.
pub(super) fn intra_value(level: i32, step: i32) -> i32 {
    (level * step / 16).clamp(-2048, 2047)
}

/// The same for a block that is added to a prediction.
pub(super) fn other_value(level: i32, step: i32) -> i32 {
    ((2 * level + level.signum()) * step / 32).clamp(-2048, 2047)
}

/// Mismatch control (7.4.4), then the transform.
pub(super) fn transformed(mut block: [i32; 64]) -> [i32; 64] {
    // An even sum flips the lowest bit of the last coefficient.
    if block.iter().sum::<i32>() & 1 == 0 {
        block[63] ^= 1;
    }
    idct(&mut block);
    block
}

#[cfg(test)]
mod tests {
    use super::super::vlc::tests::Bits;
    use super::*;
    use crate::{decode_segment, index, Limits, VideoCodec};

    /// A stream of one intra picture and maybe a P picture, written bit by bit.
    struct Stream {
        height: u32,
        progressive: bool,
        dc_precision: u32,
        /// The five flags from frame_pred_frame_dct to alternate_scan.
        flags: &'static str,
        /// A start code and what follows it, per slice.
        slices: Vec<(u8, Bits)>,
        low_delay: bool,
        /// The P picture's temporal reference and only slice.
        second: Option<(u32, Bits)>,
    }

    impl Default for Stream {
        fn default() -> Self {
            Stream {
                height: 16,
                progressive: true,
                dc_precision: 0,
                flags: "10000",
                slices: Vec::new(),
                low_delay: false,
                second: None,
            }
        }
    }

    impl Stream {
        /// Decodes the last picture, which is one macroblock wide.
        fn decode(&self) -> Frame {
            let mut sequence = Bits::default();
            sequence.number(16, 12).number(self.height & 0xFFF, 12);
            sequence.number(1, 4).number(3, 4).number(1, 18);
            sequence.put("1").number(0, 10).put("000");
            let mut sequence_ext = Bits::default();
            sequence_ext.put("0001 00000000");
            sequence_ext.number(self.progressive.into(), 1).put("01 00");
            sequence_ext.number(self.height >> 12, 2).number(0, 12);
            sequence_ext.put("1").number(0, 8);
            sequence_ext.number(self.low_delay.into(), 1).number(0, 7);
            let mut picture = Bits::default();
            picture.number(0, 10).put("001").number(0xFFFF, 16).put("0");
            let mut second = Bits::default();
            let number = self.second.as_ref().map_or(0, |s| s.0);
            second.number(number, 10).put("010").number(0xFFFF, 16);
            second.put("0 111 0");
            let mut coding = Bits::default();
            // Horizontal f_code 3 and vertical f_code 1.
            coding.put("1000 0011 0001 1111 1111");
            coding
                .number(self.dc_precision, 2)
                .put("11 0")
                .put(self.flags);
            coding.put("0 1 1 0");

            let mut stream = Vec::new();
            let headers = [
                (SEQUENCE, &sequence),
                (EXTENSION, &sequence_ext),
                (PICTURE, &picture),
                (EXTENSION, &coding),
            ];
            let slices = self.slices.iter().map(|(code, bits)| (*code, bits));
            let second = self.second.iter().flat_map(|(_, slice)| {
                let headers = [(PICTURE, &second), (EXTENSION, &coding)];
                headers.into_iter().chain([(1, slice)])
            });
            for (code, bits) in headers.into_iter().chain(slices).chain(second) {
                stream.extend_from_slice(&[0, 0, 1, code]);
                stream.extend_from_slice(&bits.bytes());
            }
            let ix = index(&stream, VideoCodec::Mpeg2, &Limits::default()).unwrap();
            let mut frames = decode_segment(&stream, &ix, 0, 0..ix.frame_count()).unwrap();
            frames.pop().unwrap()
        }
    }

    /// The start of a slice and its one macroblock, up to the macroblock type.
    const PLAIN: &str = "00001 0 1 1";
    /// A block that keeps the DC predictor and has nothing else, per plane and table.
    const SAME_LUMA: &str = "100 10";
    const SAME_CHROMA: &str = "00 10";

    fn slice(parts: &[&str]) -> Bits {
        let mut bits = Bits::default();
        for part in parts {
            bits.put(part);
        }
        bits
    }

    fn samples(frame: &Frame, plane: usize) -> &[u8] {
        match &frame.planes[plane].samples {
            Samples::U8(v) => v,
            Samples::U16(_) => unreachable!(),
        }
    }

    #[test]
    fn dc_has_8_to_11_bits() {
        for dc_precision in 0..4 {
            // Luma goes up by 32 grey levels in its first block, Cr down by 16 in its only one.
            let mut bits = slice(&[PLAIN]);
            let size = 6 + dc_precision as usize;
            bits.put(["1111 0", "1111 10", "1111 110", "1111 1110"][dc_precision as usize]);
            bits.number(32 << dc_precision, size).put("10");
            bits.put(SAME_LUMA).put(SAME_LUMA).put(SAME_LUMA);
            bits.put(SAME_CHROMA);
            let size = 5 + dc_precision as usize;
            bits.put(["1111 0", "1111 10", "1111 110", "1111 1110"][dc_precision as usize]);
            bits.number((1 << size) - 1 - (16 << dc_precision), size)
                .put("10");
            let frame = Stream {
                dc_precision,
                slices: vec![(1, bits)],
                ..Stream::default()
            }
            .decode();
            assert_eq!(frame.status, FrameStatus::Good);
            assert!(samples(&frame, 0).iter().all(|&v| v == 160));
            assert!(samples(&frame, 1).iter().all(|&v| v == 128));
            assert!(samples(&frame, 2).iter().all(|&v| v == 112));
        }
    }

    #[test]
    fn a_dc_out_of_range_is_damage() {
        // 128 + 255 does not fit 8 bits.
        let bits = slice(&[PLAIN, "1111 110 11111111 10"]);
        let frame = Stream {
            slices: vec![(1, bits)],
            ..Stream::default()
        }
        .decode();
        let FrameStatus::Damaged(reason) = frame.status else {
            panic!("{:?}", frame.status);
        };
        assert!(reason.contains("DC coefficient"), "{reason}");
    }

    #[test]
    fn field_dct_weaves_the_two_halves() {
        // dct_type 1; the third block, the bottom field's first, is 32 levels brighter.
        let bits = slice(&[
            PLAIN,
            "1",
            SAME_LUMA,
            SAME_LUMA,
            "1111 0 100000 10",
            SAME_LUMA,
            SAME_CHROMA,
            SAME_CHROMA,
        ]);
        let frame = Stream {
            height: 16,
            flags: "00000",
            slices: vec![(1, bits)],
            ..Stream::default()
        }
        .decode();
        assert_eq!(frame.status, FrameStatus::Good);
        for (y, row) in samples(&frame, 0).chunks(16).enumerate() {
            let expected = if y % 2 == 0 { 128 } else { 160 };
            assert!(row.iter().all(|&v| v == expected), "row {y}");
        }
    }

    #[test]
    fn slice_extras_and_concealment_vectors_are_read_past() {
        let bits = slice(&[
            // Quantiser scale, intra_slice_flag and its byte, two extra bytes, the end.
            "00001",
            "1 10000000",
            "1 11111111",
            "1 01010101",
            "0",
            // Address, type "new scale" and the scale.
            "1",
            "01",
            "00010",
            // Vector: horizontal code -2 with two more bits, vertical 0; then the marker.
            "001 1 01",
            "1",
            "1",
            SAME_LUMA,
            SAME_LUMA,
            SAME_LUMA,
            SAME_LUMA,
            SAME_CHROMA,
            SAME_CHROMA,
        ]);
        let frame = Stream {
            flags: "11000",
            slices: vec![(1, bits)],
            ..Stream::default()
        }
        .decode();
        assert_eq!(frame.status, FrameStatus::Good);
        assert!(samples(&frame, 0).iter().all(|&v| v == 128));
    }

    /// What becomes of a P picture whose one macroblock is all motion, in a picture of its size.
    fn moved(vector: &str, number: u32, low_delay: bool) -> FrameStatus {
        let grey = [SAME_LUMA, SAME_LUMA, SAME_LUMA, SAME_LUMA];
        let intra = slice(&[&[PLAIN], &grey[..], &[SAME_CHROMA, SAME_CHROMA]].concat());
        let frame = Stream {
            slices: vec![(1, intra)],
            low_delay,
            // Slice header, address 1, type "motion, not coded".
            second: Some((number, slice(&["00001 0 1 001", vector]))),
            ..Stream::default()
        }
        .decode();
        assert!(samples(&frame, 0).iter().all(|&v| v == 128));
        frame.status
    }

    #[test]
    fn a_vector_that_leaves_the_picture_is_damage() {
        assert_eq!(moved("1 1", 1, false), FrameStatus::Good);
        // Half a sample to the right, left, down and up, and as far as f_code 3 goes.
        for vector in [
            "01 0 00 1",
            "01 1 00 1",
            "1 01 0",
            "1 01 1",
            "0000 0011 000 11 1",
        ] {
            let FrameStatus::Damaged(reason) = moved(vector, 1, false) else {
                panic!("{vector} is good");
            };
            assert!(reason.contains("points outside"), "{vector}: {reason}");
        }
    }

    #[test]
    fn numbers_may_be_left_out_only_with_low_delay() {
        // Two numbers without a picture: lost ones, unless the encoder may skip pictures.
        assert_eq!(moved("1 1", 3, true), FrameStatus::Good);
        assert!(matches!(moved("1 1", 3, false), FrameStatus::Damaged(_)));
    }

    #[test]
    fn dequantises_with_either_scale_scan_and_table() {
        // Level 5 after no zeros: the second coefficient of the scan. Scale code 9.
        for (flags, code, end, scale, place) in [
            ("10000", "0010 0110 0", "10", 18, 1),
            ("10010", "1110 1 0", "0110", 18, 1),
            ("10101", "0010 0110 0", "10", 10, 8),
            ("10111", "1110 1 0", "0110", 10, 8),
        ] {
            let mut bits = slice(&["01001 0 1 1", "100", code, end]);
            for dc in ["100", "100", "100", "00", "00"] {
                bits.put(dc).put(end);
            }
            let frame = Stream {
                flags,
                slices: vec![(1, bits)],
                ..Stream::default()
            }
            .decode();
            assert_eq!(frame.status, FrameStatus::Good, "{flags}");
            // Both places have weight 16 in the default matrix, so this is 5 * 16 * scale / 16.
            let mut expected = [0; 64];
            expected[0] = 1024;
            expected[place] = 5 * scale;
            expected[63] = 1;
            idct(&mut expected);
            for (y, row) in expected.chunks(8).enumerate() {
                let got = samples(&frame, 0)[y * 16..][..8].iter();
                assert!(
                    got.map(|&v| i32::from(v)).eq(row.iter().copied()),
                    "{flags}"
                );
            }
        }
    }

    #[test]
    fn rows_past_the_start_codes_use_the_extension() {
        let slices = (0..177u32).map(|row| {
            let mut bits = Bits::default();
            bits.number(row >> 7, 3).put(PLAIN);
            // The last row is brighter.
            bits.put(if row == 176 {
                "1111 0 100000 10"
            } else {
                SAME_LUMA
            });
            bits.put(SAME_LUMA).put(SAME_LUMA).put(SAME_LUMA);
            bits.put(SAME_CHROMA).put(SAME_CHROMA);
            ((row & 127) as u8 + 1, bits)
        });
        let frame = Stream {
            height: 177 * 16,
            slices: slices.collect(),
            ..Stream::default()
        }
        .decode();
        assert_eq!(frame.status, FrameStatus::Good);
        let luma = samples(&frame, 0);
        assert!(luma[..176 * 256].iter().all(|&v| v == 128));
        assert!(luma[176 * 256..].iter().all(|&v| v == 160));
    }

    #[test]
    fn an_interlaced_sequence_has_whole_macroblocks_per_field() {
        let row = || {
            slice(&[
                PLAIN,
                SAME_LUMA,
                SAME_LUMA,
                SAME_LUMA,
                SAME_LUMA,
                SAME_CHROMA,
                SAME_CHROMA,
            ])
        };
        // 40 lines: 3 rows of macroblocks if progressive, 4 if not.
        for (progressive, rows) in [(true, 3), (false, 4)] {
            for sent in [rows - 1, rows] {
                let frame = Stream {
                    height: 40,
                    progressive,
                    slices: (1..=sent).map(|code| (code, row())).collect(),
                    ..Stream::default()
                }
                .decode();
                assert_eq!(frame.status == FrameStatus::Good, sent == rows);
                assert_eq!(frame.planes[0].samples.len(), 16 * 40);
                assert_eq!(frame.planes[1].samples.len(), 8 * 20);
            }
        }
    }

    #[test]
    fn scans_visit_every_place_once() {
        for scan in [ZIGZAG, ALTERNATE] {
            let mut sorted = scan;
            sorted.sort_unstable();
            assert!(sorted.iter().copied().eq(0..64));
        }
    }

    #[test]
    fn only_units_that_the_wanted_frames_need_are_decoded() {
        let needed_of = |kinds: &[(u32, char)], frames: Range<u32>| -> Vec<u32> {
            let units: Vec<AccessUnit> = kinds
                .iter()
                .map(|&(display_index, kind)| AccessUnit {
                    offset: 0,
                    len: 0,
                    display_index,
                    keyframe: kind == 'I',
                    reference: kind != 'B',
                    headless: kind == '?',
                    lost_references: [false; 2],
                })
                .collect();
            let units = needed_units(&units, &frames);
            units.iter().map(|u| u.display_index).collect()
        };
        // Decode order I2 B0 B1 P5 B3 B4 I8 B6 B7, shown as numbered; an open GOP at each end.
        let mut kinds = [
            (2, 'I'),
            (0, 'B'),
            (1, 'B'),
            (5, 'P'),
            (3, 'B'),
            (4, 'B'),
            (8, 'I'),
            (6, 'B'),
            (7, 'B'),
        ];
        let needed = |frames| needed_of(&kinds, frames);
        assert_eq!(needed(2..3), [2]);
        assert_eq!(needed(8..9), [8]);
        assert_eq!(needed(5..6), [2, 5]);
        assert_eq!(needed(4..5), [2, 5, 4]);
        assert_eq!(needed(6..7), [2, 5, 8, 6]);
        assert_eq!(needed(5..9), [2, 5, 8, 6, 7]);
        assert_eq!(needed(3..3), [] as [u32; 0]);
        // A picture without a header needs nothing, and others may or may not need it.
        kinds[4].1 = '?';
        assert_eq!(needed_of(&kinds, 3..4), [3]);
        assert_eq!(needed_of(&kinds, 4..5), [2, 5, 3, 4]);
    }
}
