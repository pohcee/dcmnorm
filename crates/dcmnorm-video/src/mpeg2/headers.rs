//! MPEG-2 start codes and the headers the index needs. Every parser returns `None` for a header
//! that is too short or has a forbidden value, so damaged data is skipped, never trusted.

use crate::bits::BitReader;
use crate::{ColorInfo, Matrix, Rational};

pub(crate) const PICTURE: u8 = 0x00;
/// Start codes of slices; the code says which macroblock row the slice is in.
pub(crate) const FIRST_SLICE: u8 = 0x01;
pub(crate) const LAST_SLICE: u8 = 0xAF;
pub(crate) const SEQUENCE: u8 = 0xB3;
pub(crate) const EXTENSION: u8 = 0xB5;
pub(crate) const USER_DATA: u8 = 0xB2;
pub(crate) const SEQUENCE_END: u8 = 0xB7;
pub(crate) const GROUP: u8 = 0xB8;

/// Walks the `00 00 01 xx` start codes of a stream in one pass, yielding the position of the
/// first zero and the code byte. Cost is linear in the stream length.
pub(crate) struct StartCodes<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> StartCodes<'a> {
    pub(crate) fn new(data: &'a [u8]) -> Self {
        StartCodes { data, pos: 0 }
    }
}

impl Iterator for StartCodes<'_> {
    type Item = (usize, u8);

    fn next(&mut self) -> Option<(usize, u8)> {
        let d = self.data;
        let mut i = self.pos;
        // Look at the third byte: it rules out a start code at i, i+1 and i+2 unless it is 0 or 1.
        while i + 4 <= d.len() {
            match d[i + 2] {
                0 => i += 1,
                1 if d[i] == 0 && d[i + 1] == 0 => {
                    self.pos = i + 3;
                    return Some((i, d[i + 3]));
                }
                _ => i += 3,
            }
        }
        self.pos = d.len();
        None
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Sequence {
    pub width: u32,
    pub height: u32,
    pub frame_rate_code: u32,
    /// The intra and the non-intra matrix. Without one its default applies, not an earlier one.
    pub matrices: Matrices,
}

/// A quantiser matrix in the order it is sent, which is always the zigzag scan.
pub(crate) type Matrix64 = [u8; 64];

/// The matrices a header loads: first for intra blocks, then for the others.
pub(crate) type Matrices = [Option<Matrix64>; 2];

fn read_matrices(r: &mut BitReader) -> Option<Matrices> {
    let mut matrices = [None; 2];
    for m in &mut matrices {
        if r.flag()? {
            *m = Some(read_matrix(r)?);
        }
    }
    Some(matrices)
}

fn read_matrix(r: &mut BitReader) -> Option<Matrix64> {
    let mut matrix = [0; 64];
    for v in &mut matrix {
        *v = r.read(8)? as u8;
    }
    // A zero is forbidden, so one means damage.
    (!matrix.contains(&0)).then_some(matrix)
}

/// `payload` is what follows the start code.
pub(crate) fn parse_sequence(payload: &[u8]) -> Option<Sequence> {
    let mut r = BitReader::new(payload);
    let width = r.read(12)?;
    let height = r.read(12)?;
    let aspect = r.read(4)?;
    let frame_rate_code = r.read(4)?;
    r.skip(18)?;
    // The marker bit is always 1; a header without it is noise.
    if !r.flag()? {
        return None;
    }
    r.skip(10 + 1)?;
    let matrices = read_matrices(&mut r)?;
    (width != 0 && height != 0 && aspect != 0 && frame_rate_code != 0).then_some(Sequence {
        width,
        height,
        frame_rate_code,
        matrices,
    })
}

/// The extension's id, the top four bits of its first byte.
pub(crate) fn extension_id(payload: &[u8]) -> Option<u8> {
    payload.first().map(|b| b >> 4)
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct SequenceExt {
    pub progressive: bool,
    /// 1 = 4:2:0, 2 = 4:2:2, 3 = 4:4:4.
    pub chroma: u32,
    pub width_ext: u32,
    pub height_ext: u32,
    /// The stream has no B pictures, and its temporal references may leave numbers out.
    pub low_delay: bool,
    pub rate_n: u32,
    pub rate_d: u32,
}

pub(crate) fn parse_sequence_ext(payload: &[u8]) -> Option<SequenceExt> {
    let mut r = BitReader::new(payload);
    if r.read(4)? != 1 {
        return None;
    }
    r.skip(8)?;
    let progressive = r.flag()?;
    let chroma = r.read(2)?;
    let width_ext = r.read(2)?;
    let height_ext = r.read(2)?;
    r.skip(12 + 1 + 8)?;
    let low_delay = r.flag()?;
    let rate_n = r.read(2)?;
    let rate_d = r.read(5)?;
    (chroma != 0).then_some(SequenceExt {
        progressive,
        chroma,
        width_ext,
        height_ext,
        low_delay,
        rate_n,
        rate_d,
    })
}

/// The matrix named by a sequence display extension, as colour information. Everything that is
/// unspecified or not handled stays at the default (BT.601 limited).
pub(crate) fn parse_display_ext(payload: &[u8]) -> Option<ColorInfo> {
    let mut r = BitReader::new(payload);
    if r.read(4)? != 2 {
        return None;
    }
    r.skip(3)?;
    let mut color = ColorInfo::default();
    if r.flag()? {
        r.skip(16)?;
        color.matrix = match r.read(8)? {
            1 => Matrix::Bt709,
            9 => Matrix::Bt2020,
            _ => Matrix::Bt601,
        };
    }
    // The display size, with a marker bit in the middle: a shorter extension is a damaged one.
    r.skip(14)?;
    let marker = r.flag()?;
    r.skip(14)?;
    marker.then_some(color)
}

/// The frame rate for a code and the extension's multiplier, reduced.
pub(crate) fn frame_rate(code: u32, n: u32, d: u32) -> Option<Rational> {
    let (num, den) = match code {
        1 => (24000, 1001),
        2 => (24, 1),
        3 => (25, 1),
        4 => (30000, 1001),
        5 => (30, 1),
        6 => (50, 1),
        7 => (60000, 1001),
        8 => (60, 1),
        _ => return None,
    };
    let (num, den) = (num * (n + 1), den * (d + 1));
    let g = gcd(num, den);
    Some(Rational {
        num: num / g,
        den: den / g,
    })
}

fn gcd(a: u32, b: u32) -> u32 {
    if b == 0 {
        a
    } else {
        gcd(b, a % b)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PictureType {
    I,
    P,
    B,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct PictureHeader {
    /// 10 bits; the two fields of a frame carry the same value.
    pub temporal_reference: u32,
    pub kind: PictureType,
}

/// The temporal reference alone, for a picture header that cannot be read as a whole.
pub(crate) fn parse_temporal_reference(payload: &[u8]) -> Option<u32> {
    BitReader::new(payload).read(10)
}

pub(crate) fn parse_picture(payload: &[u8]) -> Option<PictureHeader> {
    let mut r = BitReader::new(payload);
    let temporal_reference = r.read(10)?;
    let kind = match r.read(3)? {
        1 => PictureType::I,
        2 => PictureType::P,
        3 => PictureType::B,
        _ => return None,
    };
    r.skip(16)?;
    Some(PictureHeader {
        temporal_reference,
        kind,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct GroupHeader {
    /// Of the first frame shown after this header, unless the fields cannot be a time.
    pub time_code: Option<TimeCode>,
    /// The B pictures right after the first I picture use only that one, nothing from before.
    pub closed: bool,
    /// An edit removed what came before, so the B pictures right after the first I picture have
    /// lost their earlier reference.
    pub broken_link: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TimeCode {
    pub drop_frame: bool,
    pub hours: u32,
    pub minutes: u32,
    pub seconds: u32,
    pub pictures: u32,
}

impl TimeCode {
    /// Counts the frames up to it at `rate` frames a second.
    pub(crate) fn frames(self, rate: u32) -> Option<u32> {
        let minutes = self.hours * 60 + self.minutes;
        // Every minute but each tenth skips the numbers 0 and 1.
        let dropped = if self.drop_frame {
            2 * (minutes - minutes / 10)
        } else {
            0
        };
        (self.pictures < rate)
            .then(|| ((minutes * 60 + self.seconds) * rate + self.pictures).saturating_sub(dropped))
    }
}

pub(crate) fn parse_group(payload: &[u8]) -> Option<GroupHeader> {
    let mut r = BitReader::new(payload);
    let drop_frame = r.flag()?;
    let hours = r.read(5)?;
    let minutes = r.read(6)?;
    let marker = r.flag()?;
    let seconds = r.read(6)?;
    let pictures = r.read(6)?;
    let time_code = TimeCode {
        drop_frame,
        hours,
        minutes,
        seconds,
        pictures,
    };
    let valid = marker && hours < 24 && minutes < 60 && seconds < 60;
    Some(GroupHeader {
        time_code: valid.then_some(time_code),
        closed: r.flag()?,
        broken_link: r.flag()?,
    })
}

/// The matrices a quant matrix extension loads. `None` is an extension that cannot be read.
/// 4:2:0 has no matrices of its own for chroma, so those are not looked at.
pub(crate) fn parse_quant_matrix_ext(payload: &[u8]) -> Option<Matrices> {
    let mut r = BitReader::new(payload);
    if r.read(4)? != 3 {
        return None;
    }
    read_matrices(&mut r)
}

/// The most bytes that extensions can have: camera parameters (id 11), a picture coding extension,
/// and any other one of a picture, which is a picture display extension with three offsets.
const CAMERA_PARAMETERS_BYTES: usize = 48;
const PICTURE_CODING_BYTES: usize = 7;
const PICTURE_DISPLAY_BYTES: usize = 14;
const SEQUENCE_EXT_BYTES: usize = 6;
/// Of a picture header, without the extra information that no encoder may send yet.
const PICTURE_BYTES: usize = 5;
const START_CODE_BYTES: usize = 4;

/// The length of what a start code announces, without the zeros that may follow anything.
fn content_len(payload: &[u8]) -> usize {
    payload.iter().rposition(|&b| b != 0).map_or(0, |i| i + 1)
}

/// Whether a readable sequence header is followed by more than belongs to it. Then the flag of a
/// matrix may be damaged, so that the matrix was not read. Its extension without a start code is
/// no such sign.
pub(crate) fn sequence_has_rest(payload: &[u8], matrices: &Matrices) -> bool {
    let own = 8 + 64 * matrices.iter().flatten().count();
    content_len(payload) > own + START_CODE_BYTES + SEQUENCE_EXT_BYTES
}

/// Whether what follows a picture header, an extension or another start code between a picture
/// header and its first slice may hide a quant matrix extension. Either that extension's own code
/// or id is damaged, or its start code is gone, and then its bytes look like the end of the header
/// in front of it. User data and the ITU-T extension (id 12) can hold anything, so there it goes
/// unnoticed.
pub(crate) fn may_hide_matrix_ext(code: u8, payload: &[u8]) -> bool {
    let longest = match (code, extension_id(payload)) {
        (USER_DATA, _) | (EXTENSION, Some(3 | 12)) => return false,
        // Its own extension without a start code is no such sign.
        (PICTURE, _) => PICTURE_BYTES + START_CODE_BYTES + PICTURE_CODING_BYTES,
        (EXTENSION, Some(8)) => PICTURE_CODING_BYTES,
        (EXTENSION, Some(11)) => CAMERA_PARAMETERS_BYTES,
        // Reserved and misplaced ids too: a short extension that is damaged loads no matrix.
        _ => PICTURE_DISPLAY_BYTES,
    };
    content_len(payload) > longest
}

/// Whether behind another start code there is all of a quant matrix extension that loads something,
/// and nothing else. Then that code is damaged. Three bits make it user data, which is taken at its
/// word.
pub(crate) fn is_matrix_ext_in_disguise(code: u8, payload: &[u8]) -> bool {
    !matches!(code, EXTENSION | USER_DATA)
        && extension_id(payload) == Some(3)
        && matrix_ext_len(payload).is_some_and(|len| len > 64 && len >= content_len(payload))
}

fn matrix_ext_len(payload: &[u8]) -> Option<usize> {
    let mut r = BitReader::new(payload);
    r.skip(4)?;
    read_matrices(&mut r)?;
    // Those for chroma, which 4:2:0 does not have.
    read_matrices(&mut r)?;
    Some(r.bytes_read())
}

/// Whether a quant matrix extension is followed by more than belongs to it, so that one of its
/// flags or the start code after it is damaged.
pub(crate) fn matrix_ext_has_rest(payload: &[u8]) -> bool {
    matrix_ext_len(payload).is_none_or(|len| content_len(payload) > len)
}

/// The picture coding extension: how this picture's slices are to be read.
#[derive(Debug, Clone, Copy)]
pub(crate) struct PictureCoding {
    /// `[forward, backward][horizontal, vertical]`.
    pub f_code: [[u32; 2]; 2],
    /// DC coefficients have 8 plus this many bits.
    pub intra_dc_precision: u32,
    /// 1 = top field, 2 = bottom field, 3 = frame.
    pub structure: u32,
    pub top_field_first: bool,
    /// All prediction and DCT in a frame picture is frame-based, and macroblocks do not say so.
    pub frame_pred_frame_dct: bool,
    pub concealment_motion_vectors: bool,
    pub non_linear_quantiser: bool,
    /// Intra blocks use table B.15 in place of B.14.
    pub intra_vlc_format: bool,
    pub alternate_scan: bool,
    pub repeat_first_field: bool,
}

pub(crate) fn parse_picture_coding(payload: &[u8]) -> Option<PictureCoding> {
    let mut r = BitReader::new(payload);
    if r.read(4)? != 8 {
        return None;
    }
    let mut f_code = [[0; 2]; 2];
    for f in f_code.iter_mut().flatten() {
        *f = r.read(4)?;
    }
    let intra_dc_precision = r.read(2)?;
    let structure = r.read(2)?;
    let mut coding = PictureCoding {
        f_code,
        intra_dc_precision,
        structure,
        top_field_first: r.flag()?,
        frame_pred_frame_dct: r.flag()?,
        concealment_motion_vectors: r.flag()?,
        non_linear_quantiser: r.flag()?,
        intra_vlc_format: r.flag()?,
        alternate_scan: r.flag()?,
        repeat_first_field: false,
    };
    coding.repeat_first_field = r.flag()?;
    // The rest of the extension must be there for the header to count as read.
    r.skip(3)?;
    (structure != 0).then_some(coding)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_start_codes_however_the_zeros_fall() {
        let d = [5, 0, 0, 0, 0, 1, 0xB3, 9, 0, 0, 1, 0, 0, 0, 1, 0xB8];
        let found: Vec<_> = StartCodes::new(&d).collect();
        assert_eq!(found, vec![(3, 0xB3), (8, 0), (12, 0xB8)]);
    }

    #[test]
    fn a_start_code_with_no_code_byte_is_not_one() {
        assert_eq!(StartCodes::new(&[0, 0, 1]).count(), 0);
    }

    #[test]
    fn drop_frame_time_codes_skip_two_numbers_a_minute() {
        let frames = |minutes, seconds, pictures| {
            let code = TimeCode {
                drop_frame: true,
                hours: 1,
                minutes,
                seconds,
                pictures,
            };
            code.frames(30).unwrap()
        };
        // An hour of 29.97 frames a second.
        assert_eq!(frames(0, 0, 0), 107_892);
        assert_eq!(frames(1, 0, 2), frames(0, 59, 29) + 1);
        assert_eq!(frames(10, 0, 0), frames(9, 59, 29) + 1);
    }
}
