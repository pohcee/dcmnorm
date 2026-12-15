//! Decodes pictures. So far only intra frame pictures; the others are refused by name.

use std::ops::Range;

use super::headers::{
    parse_picture, parse_picture_coding, parse_quant_matrix_ext, parse_sequence,
    parse_sequence_ext, Matrix64, PictureCoding, PictureType, StartCodes, EXTENSION, FIRST_SLICE,
    GROUP, LAST_SLICE, PICTURE, SEQUENCE,
};
use super::idct::idct;
use super::vlc::{
    coefficient, dc_difference, macroblock_address_increment, motion_code, CoefficientTable,
    Syntax, TABLE_ONE, TABLE_ZERO,
};
use super::{check_repeat, HeadersInForce, Info, IntraMatrix};
use crate::bits::BitReader;
use crate::{
    AccessUnit, ChromaFormat, Frame, FrameStatus, Plane, Samples, Segment, VideoError, VideoIndex,
};

/// The scan orders of 7.3: the place in a block (row by row) of each coefficient as it is sent.
const ZIGZAG: [u8; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
    13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59,
    52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
const ALTERNATE: [u8; 64] = [
    0, 8, 16, 24, 1, 9, 2, 10, 17, 25, 32, 40, 48, 56, 57, 49, 41, 33, 26, 18, 3, 11, 4, 12, 19,
    27, 34, 42, 50, 58, 35, 43, 51, 59, 20, 28, 5, 13, 6, 14, 21, 29, 36, 44, 52, 60, 37, 45, 53,
    61, 22, 30, 7, 15, 23, 31, 38, 46, 54, 62, 39, 47, 55, 63,
];

/// The intra matrix of 6.3.11 when none is sent, row by row.
const DEFAULT_INTRA_MATRIX: [u8; 64] = [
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

/// Decodes the wanted frames of one segment, one picture at a time, in display order.
pub(crate) struct SegmentDecoder<'a> {
    stream: &'a [u8],
    index: &'a VideoIndex,
    /// The units still to decode, in decode order.
    units: std::vec::IntoIter<AccessUnit>,
    /// Frames decoded before their turn to be shown.
    early: Vec<(u32, Frame)>,
    /// Frames still to hand out.
    frames: Range<u32>,
    /// The headers last used and the intra matrix of `intra_matrix`.
    matrix: Option<(HeadersInForce, [u8; 64])>,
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
            early: Vec::new(),
            frames,
            matrix: None,
        })
    }

    fn next_frame(&mut self) -> Result<Frame, VideoError> {
        loop {
            let next = self.frames.start;
            if let Some(i) = self.early.iter().position(|(n, _)| *n == next) {
                return Ok(self.early.swap_remove(i).1);
            }
            let unit = self.units.next().ok_or_else(wrong_index)?;
            let frame = self.decode_unit(&unit)?;
            if self.frames.contains(&unit.display_index) {
                self.early.push((unit.display_index, frame));
            }
        }
    }

    fn decode_unit(&mut self, unit: &AccessUnit) -> Result<Frame, VideoError> {
        let end = unit.offset.checked_add(unit.len);
        let bytes = end
            .and_then(|end| self.stream.get(unit.offset..end))
            .ok_or_else(wrong_index)?;

        let mut picture = Picture::new(self.index);
        let mut damage = Damage(None);
        if unit.headless {
            damage.note(|| "its picture header is lost or cannot be read".into());
            return Ok(picture.into_frame(self.index, damage));
        }
        let mut coding: Option<PictureCoding> = None;
        let mut codes = StartCodes::new(bytes).peekable();
        while let Some((pos, code)) = codes.next() {
            let end = codes.peek().map_or(bytes.len(), |&(p, _)| p);
            let body = bytes.get(pos + 4..end).unwrap_or(&[]);
            match code {
                PICTURE => {
                    coding = None;
                    match parse_picture(body).map(|h| h.kind) {
                        Some(PictureType::I) => {}
                        Some(PictureType::P) => return Err(unsupported("P pictures")),
                        Some(PictureType::B) => return Err(unsupported("B pictures")),
                        // A picture without slices: the index does not list it.
                        None => {
                            damage.note(|| "a picture header cannot be read".into());
                            continue;
                        }
                    }
                    // Its extension must come next, or there is no telling how to read it.
                    let ext = codes.next_if(|&(_, c)| c == EXTENSION);
                    coding = ext.and_then(|(pos, _)| {
                        let end = codes.peek().map_or(bytes.len(), |&(p, _)| p);
                        parse_picture_coding(bytes.get(pos + 4..end)?)
                    });
                    match &coding {
                        Some(c) if c.structure != 3 => {
                            return Err(unsupported("field pictures"));
                        }
                        Some(_) => {}
                        None => {
                            damage.note(|| "the picture coding extension cannot be read".into())
                        }
                    }
                }
                // The next picture begins here, so slices after it are not this one's.
                SEQUENCE | GROUP => coding = None,
                FIRST_SLICE..=LAST_SLICE => {
                    let Some(coding) = &coding else {
                        damage.note(|| "slices without a picture header".into());
                        continue;
                    };
                    let (known, matrix) = self.intra_matrix(unit.offset + pos)?;
                    if !known {
                        damage.note(|| "the header with its quantiser matrix is lost".into());
                    }
                    let slice = Slice::new(body, coding, &matrix);
                    if let Err(reason) = slice.decode(code, &mut picture) {
                        damage.note(|| format!("slice {code}: {reason}"));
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
        Ok(picture.into_frame(self.index, damage))
    }

    /// The intra matrix in force for a slice at `at`, row by row, and whether it is known to be
    /// that; if not, it is the one of the last readable sequence header.
    fn intra_matrix(&mut self, at: usize) -> Result<(bool, [u8; 64]), VideoError> {
        let headers = &self.index.headers;
        let i = headers.partition_point(|h| h.at < at);
        let now = i.checked_sub(1).map(|i| headers[i]);
        let now = now.ok_or_else(wrong_index)?;
        let known = now.intra_matrix != IntraMatrix::Unknown;
        if let Some((headers, matrix)) = &self.matrix {
            if *headers == now {
                return Ok((known, *matrix));
            }
        }
        let mut sent = self.sequence_matrix(&now)?;
        if let IntraMatrix::Extension(at) = now.intra_matrix {
            let body = body_at(self.stream, at, EXTENSION)?;
            sent = parse_quant_matrix_ext(body).ok_or_else(wrong_index)?;
        }
        let matrix = sent.map_or(DEFAULT_INTRA_MATRIX, |sent| {
            let mut matrix = [0; 64];
            for (value, place) in sent.into_iter().zip(ZIGZAG) {
                matrix[usize::from(place)] = value;
            }
            matrix
        });
        self.matrix = Some((now, matrix));
        Ok((known, matrix))
    }

    /// The matrix of the sequence header in force, which must describe the indexed pictures.
    fn sequence_matrix(&self, now: &HeadersInForce) -> Result<Option<Matrix64>, VideoError> {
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
            rate: None,
        };
        check_repeat(&expected, &seq, ext.as_ref())?;
        Ok(seq.intra_matrix)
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

fn unsupported(what: &str) -> VideoError {
    VideoError::Unsupported(format!("decoding MPEG-2 {what}"))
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
struct Damage(Option<String>);

impl Damage {
    fn note(&mut self, reason: impl FnOnce() -> String) {
        self.0.get_or_insert_with(reason);
    }
}

/// A picture being decoded: 4:2:0 planes that hold whole macroblocks.
struct Picture {
    mb_width: usize,
    mb_height: usize,
    /// Slices carry more row bits after their start code: in pictures of over 2800 lines (6.2.4).
    slices_extended: bool,
    /// Y, Cb, Cr; a luma row is `mb_width * 16` samples and a chroma row half of that.
    planes: [Vec<u8>; 3],
    /// Which macroblocks have been decoded.
    decoded: Vec<bool>,
}

impl Picture {
    /// All black until macroblocks arrive.
    fn new(index: &VideoIndex) -> Self {
        let mb_width = index.width.div_ceil(16) as usize;
        // An interlaced sequence has whole macroblocks in each field (6.3.3).
        let mb_height = if index.interlaced {
            2 * index.height.div_ceil(32) as usize
        } else {
            index.height.div_ceil(16) as usize
        };
        let macroblocks = mb_width * mb_height;
        Picture {
            mb_width,
            mb_height,
            slices_extended: index.height > 2800,
            planes: [
                vec![16; macroblocks * 256],
                vec![128; macroblocks * 64],
                vec![128; macroblocks * 64],
            ],
            decoded: vec![false; macroblocks],
        }
    }

    /// Writes an intra block with its top left sample at (`x`, `y`), on every `step`th row.
    fn put(&mut self, plane: usize, x: usize, y: usize, step: usize, block: &[i32; 64]) {
        let stride = self.mb_width * if plane == 0 { 16 } else { 8 };
        for (r, samples) in block.chunks(8).enumerate() {
            let start = (y + r * step) * stride + x;
            let row = &mut self.planes[plane][start..start + 8];
            for (to, &from) in row.iter_mut().zip(samples) {
                *to = from.clamp(0, 255) as u8;
            }
        }
    }

    /// Crops the planes to the display size.
    fn into_frame(self, index: &VideoIndex, damage: Damage) -> Frame {
        let (width, height) = (index.width as usize, index.height as usize);
        let half = (width.div_ceil(2), height.div_ceil(2));
        let sizes = [(width, height), half, half];
        let strides = [self.mb_width * 16, self.mb_width * 8, self.mb_width * 8];
        let planes = self.planes.into_iter().zip(sizes).zip(strides);
        let planes = planes.map(|((samples, (width, height)), stride)| {
            let mut cropped = Vec::with_capacity(width * height);
            for row in samples.chunks_exact(stride).take(height) {
                cropped.extend_from_slice(&row[..width]);
            }
            Plane {
                width,
                height,
                samples: Samples::U8(cropped),
            }
        });
        Frame {
            width,
            height,
            bit_depth: 8,
            chroma: ChromaFormat::Yuv420,
            color: index.color,
            planes: planes.collect(),
            status: damage.0.map_or(FrameStatus::Good, FrameStatus::Damaged),
        }
    }
}

const CUT: &str = "the data ends too early";

/// Reads one slice of an intra frame picture.
struct Slice<'a> {
    r: BitReader<'a>,
    coding: &'a PictureCoding,
    matrix: &'a [u8; 64],
    scan: &'static [u8; 64],
    table: &'static CoefficientTable,
    quantiser_scale: i32,
    /// The DC predictors of Y, Cb and Cr.
    dc: [i32; 3],
}

impl<'a> Slice<'a> {
    fn new(body: &'a [u8], coding: &'a PictureCoding, matrix: &'a [u8; 64]) -> Self {
        Slice {
            r: BitReader::new(body),
            coding,
            matrix,
            scan: if coding.alternate_scan {
                &ALTERNATE
            } else {
                &ZIGZAG
            },
            table: if coding.intra_vlc_format {
                &TABLE_ONE
            } else {
                &TABLE_ZERO
            },
            quantiser_scale: 0,
            dc: [1 << (7 + coding.intra_dc_precision); 3],
        }
    }

    fn decode(mut self, code: u8, picture: &mut Picture) -> Syntax<()> {
        let mut row = usize::from(code) - 1;
        // Rows past 175 do not fit the start code.
        if picture.slices_extended {
            row += (self.bits(3)? as usize) << 7;
        }
        if row >= picture.mb_height {
            return Err("it lies below the picture");
        }
        self.quantiser_scale()?;
        // intra_slice_flag and its byte, then extra_bit_slice with a byte after every 1.
        while self.flag()? {
            self.bits(8)?;
        }

        // The first increment counts from just before the row.
        let mut next = 0;
        loop {
            let step = macroblock_address_increment(&mut self.r)?;
            if next > 0 && step != 1 {
                return Err("an intra picture skips macroblocks");
            }
            next += step;
            let column = next - 1;
            if column >= picture.mb_width {
                return Err("it runs past the end of its row");
            }
            let at = row * picture.mb_width + column;
            if picture.decoded[at] {
                return Err("a macroblock is sent twice");
            }
            self.macroblock(picture, column, row)?;
            picture.decoded[at] = true;
            // Enough zeros for a start code end the slice; past the end of the data all is zero.
            if self.r.peek(23) == 0 {
                return Ok(());
            }
        }
    }

    fn macroblock(&mut self, picture: &mut Picture, column: usize, row: usize) -> Syntax<()> {
        // Table B.2: 1 is intra, 01 is intra with a new quantiser scale.
        let new_scale = !self.flag()?;
        if new_scale && !self.flag()? {
            return Err("invalid macroblock type");
        }
        let field_dct = !self.coding.frame_pred_frame_dct && self.flag()?;
        if new_scale {
            self.quantiser_scale()?;
        }
        if self.coding.concealment_motion_vectors {
            self.skip_motion_vector()?;
            if !self.flag()? {
                return Err("a marker bit is missing");
            }
        }

        for block in 0..4 {
            let samples = self.intra_block(0)?;
            let x = column * 16 + block % 2 * 8;
            let lower = block / 2;
            if field_dct {
                picture.put(0, x, row * 16 + lower, 2, &samples);
            } else {
                picture.put(0, x, row * 16 + lower * 8, 1, &samples);
            }
        }
        for plane in [1, 2] {
            let samples = self.intra_block(plane)?;
            picture.put(plane, column * 8, row * 8, 1, &samples);
        }
        Ok(())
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

    /// A concealment vector only helps to patch lost neighbours, so its value is not used.
    fn skip_motion_vector(&mut self) -> Syntax<()> {
        for f_code in self.coding.f_code[0] {
            if !(1..=9).contains(&f_code) {
                return Err("invalid motion vector range");
            }
            if motion_code(&mut self.r)? != 0 {
                self.bits(f_code - 1)?;
            }
        }
        Ok(())
    }

    /// Reads, dequantises (7.2 to 7.4) and transforms one block of plane `plane`.
    fn intra_block(&mut self, plane: usize) -> Syntax<[i32; 64]> {
        let precision = self.coding.intra_dc_precision;
        let dc = self.dc[plane] + dc_difference(&mut self.r, plane == 0)?;
        if !(0..1 << (8 + precision)).contains(&dc) {
            return Err("a DC coefficient is out of range");
        }
        self.dc[plane] = dc;

        let mut block = [0i32; 64];
        block[0] = dc << (3 - precision);
        let mut sum = block[0];
        let mut n = 0;
        while let Some((run, level)) = coefficient(&mut self.r, self.table)? {
            n += run + 1;
            let place = *self
                .scan
                .get(n)
                .ok_or("a block has too many coefficients")?;
            let place = usize::from(place);
            // The standard's 2 * level * matrix * scale / 32, which rounds towards zero.
            let value = level * i32::from(self.matrix[place]) * self.quantiser_scale / 16;
            block[place] = value.clamp(-2048, 2047);
            sum += block[place];
        }
        // Mismatch control: an even sum flips the lowest bit of the last coefficient.
        if sum & 1 == 0 {
            block[63] ^= 1;
        }
        idct(&mut block);
        Ok(block)
    }

    fn bits(&mut self, n: u32) -> Syntax<u32> {
        self.r.read(n).ok_or(CUT)
    }

    fn flag(&mut self) -> Syntax<bool> {
        self.r.flag().ok_or(CUT)
    }
}

#[cfg(test)]
mod tests {
    use super::super::vlc::tests::Bits;
    use super::*;
    use crate::{decode_segment, index, Limits, VideoCodec};

    /// A one-picture intra stream, written bit by bit.
    struct Stream {
        height: u32,
        progressive: bool,
        dc_precision: u32,
        /// The five flags from frame_pred_frame_dct to alternate_scan.
        flags: &'static str,
        /// A start code and what follows it, per slice.
        slices: Vec<(u8, Bits)>,
    }

    impl Default for Stream {
        fn default() -> Self {
            Stream {
                height: 16,
                progressive: true,
                dc_precision: 0,
                flags: "10000",
                slices: Vec::new(),
            }
        }
    }

    impl Stream {
        /// Decodes the picture, which is one macroblock wide.
        fn decode(&self) -> Frame {
            let mut sequence = Bits::default();
            sequence.number(16, 12).number(self.height & 0xFFF, 12);
            sequence.number(1, 4).number(3, 4).number(1, 18);
            sequence.put("1").number(0, 10).put("000");
            let mut sequence_ext = Bits::default();
            sequence_ext.put("0001 00000000");
            sequence_ext.number(self.progressive.into(), 1).put("01 00");
            sequence_ext.number(self.height >> 12, 2).number(0, 12);
            sequence_ext.put("1").number(0, 16);
            let mut picture = Bits::default();
            picture.number(0, 10).put("001").number(0xFFFF, 16).put("0");
            let mut coding = Bits::default();
            // Horizontal f_code 3 and vertical f_code 1, for concealment vectors.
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
            for (code, bits) in headers.into_iter().chain(slices) {
                stream.extend_from_slice(&[0, 0, 1, code]);
                stream.extend_from_slice(&bits.bytes());
            }
            let ix = index(&stream, VideoCodec::Mpeg2, &Limits::default()).unwrap();
            let mut frames = decode_segment(&stream, &ix, 0, 0..1).unwrap();
            frames.remove(0)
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
