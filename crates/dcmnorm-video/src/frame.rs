//! Decoded frames: planes of 8- or 16-bit samples plus how to read their colour.

use serde::{Deserialize, Serialize};

use crate::VideoError;

/// A frame rate or aspect ratio.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Rational {
    pub num: u32,
    pub den: u32,
}

impl Rational {
    /// The frame rate that `fps` stands for, or `None` if it is none (zero, negative, not a number,
    /// above 1000 or below one frame in 1000 seconds).
    ///
    /// 23.976, 29.97, 59.94 and their like are rounded forms of 24000/1001 and so on, so anything
    /// that rounds to one of those is taken for it. Others keep their first six decimals.
    pub fn frame_rate(fps: f64) -> Option<Rational> {
        if !(0.001..=1000.0).contains(&fps) {
            return None;
        }
        let whole = fps.ceil();
        if [24.0, 30.0, 48.0, 60.0, 120.0].contains(&whole)
            && (fps - whole * 1000.0 / 1001.0).abs() < 0.005
        {
            return Some(Rational {
                num: whole as u32 * 1000,
                den: 1001,
            });
        }
        let (mut num, mut den) = ((fps * 1e6).round() as u32, 1_000_000);
        let (mut a, mut b) = (num, den);
        while b != 0 {
            (a, b) = (b, a % b);
        }
        num /= a;
        den /= a;
        Some(Rational { num, den })
    }
}

/// How the colour planes are subsampled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ChromaFormat {
    /// One plane, luma only.
    Grey,
    /// Chroma halved in both directions.
    Yuv420,
    /// Chroma halved horizontally.
    Yuv422,
    /// Chroma at full size.
    Yuv444,
}

impl ChromaFormat {
    /// Width and height of a chroma plane for a luma plane of `width` x `height`
    /// (odd sizes round up). `None` for `Grey`, which has no chroma.
    pub fn chroma_size(self, width: usize, height: usize) -> Option<(usize, usize)> {
        match self {
            ChromaFormat::Grey => None,
            ChromaFormat::Yuv420 => Some((width.div_ceil(2), height.div_ceil(2))),
            ChromaFormat::Yuv422 => Some((width.div_ceil(2), height)),
            ChromaFormat::Yuv444 => Some((width, height)),
        }
    }

    /// How many planes a frame of this format holds.
    pub fn plane_count(self) -> usize {
        if self == ChromaFormat::Grey {
            1
        } else {
            3
        }
    }
}

/// The YCbCr to RGB matrix.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[non_exhaustive]
pub enum Matrix {
    Bt601,
    Bt709,
    /// With non-constant luminance.
    Bt2020,
    Fcc,
    Smpte240m,
    /// One that isn't converted to RGB, by its `matrix_coefficients`.
    Other(u8),
}

impl Matrix {
    /// The matrix of a stream's `matrix_coefficients`, which every codec counts alike (ISO/IEC
    /// 23091-2). Unspecified (2) is BT.601, and so is a reserved code, which names no matrix.
    pub fn from_code(code: u8) -> Self {
        match code {
            1 => Matrix::Bt709,
            4 => Matrix::Fcc,
            7 => Matrix::Smpte240m,
            9 => Matrix::Bt2020,
            0 | 8 | 10..=17 => Matrix::Other(code),
            _ => Matrix::Bt601,
        }
    }

    /// Whether `to_rgb8` knows the matrix, for frames with this chroma; the error names it. Grey
    /// doesn't need one.
    pub fn supported(self, chroma: ChromaFormat) -> Result<(), VideoError> {
        let Matrix::Other(code) = self else {
            return Ok(());
        };
        let name = match code {
            // RGB has no chroma to leave out. With less of it the code is a mistake, and means as
            // much as an unspecified one.
            0 if chroma != ChromaFormat::Yuv444 => return Ok(()),
            0 => "RGB samples",
            8 => "YCgCo",
            10 => "BT.2020 with constant luminance",
            11 => "YDzDx",
            14 => "ICtCp",
            15 => "IPT-C2",
            16 | 17 => "reversible YCgCo",
            _ => "a matrix derived from the primaries",
        };
        Err(VideoError::Unsupported(format!(
            "its colours are {name} (matrix_coefficients {code})"
        )))
    }
}

/// How a frame's samples map to colour.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ColorInfo {
    pub matrix: Matrix,
    /// Full range uses all codes; otherwise luma is 16..=235 and chroma 16..=240 (scaled to the bit depth).
    pub full_range: bool,
}

impl Default for ColorInfo {
    /// Unspecified colour means BT.601, limited range.
    fn default() -> Self {
        ColorInfo {
            matrix: Matrix::Bt601,
            full_range: false,
        }
    }
}

/// The samples of one plane, row by row with no padding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Samples {
    U8(Vec<u8>),
    U16(Vec<u16>),
}

impl Samples {
    pub fn len(&self) -> usize {
        match self {
            Samples::U8(v) => v.len(),
            Samples::U16(v) => v.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// One plane: `samples` holds `width * height` values, row by row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plane {
    pub width: usize,
    pub height: usize,
    pub samples: Samples,
}

/// Whether the decoder trusts a frame's pixels.
///
/// `Good` means that the frame's data is complete and obeys the standard, and so does that of every
/// frame it is predicted from. A video stream has no checksums, so it does not mean:
///
/// - that no bit has changed. Many changed bits still read as valid data, as other samples or
///   motion. In MPEG-2 about half of all single changed bits are such. A header or parameter set
///   can change to another valid one, too, and then every frame that uses it may be wrong.
/// - that no frame is missing. A cut between two pictures leaves no trace, nor does one whose
///   surrounding pictures happen to have numbers that fit; after a long one the frames up to the
///   next keyframe may then be predicted from the wrong picture.
/// - that the frame is one picture. A cut from inside one picture to the same place in the next
///   joins them to a frame that looks whole.
/// - that the quantiser matrices are right. A quant matrix extension in front of one MPEG-2 picture
///   holds for all pictures up to the next one or the next sequence header, so when it is lost
///   unnoticed, all of those are `Good` with wrong samples. It goes unnoticed when a value in it
///   changes to another legal one, when its start code is damaged behind user data (which may hold
///   any bytes), and when it is cut out and no other such extension is left in the stream. While
///   one is left, any damage or gap that is noticed makes the matrices unknown, and the frames that
///   need them `Damaged`. A jump of the time code in front of a closed group of pictures does not:
///   a recording that was paused looks the same as one with whole groups cut out.
/// - that nothing follows the last picture. Files have all sorts of bytes there, so what is behind
///   the last slice is passed over, if that ends as it must and the picture is complete. Bytes with
///   the start code of a slice or picture count as one, though. Then the last picture, one more or
///   both are nearly always `Damaged`. Anywhere else, data left over behind a slice is damage.
///
/// H.264 numbers its reference pictures, so more is noticed there: a lost reference picture marks
/// every frame that uses it, or may use it, up to the next keyframe. Slices and macroblocks that are
/// missing or there twice, a missing field, a slice that doesn't end where its data does, and values
/// that the standard forbids mark their frame.
///
/// An H.264 stream that starts in the middle, as a trimmed recording does, or goes on behind a loss,
/// held references that nobody knows of. A frame is `Damaged` if it uses one, or a place in a
/// reference list where one may stand. The places become certain
///
/// - at an IDR picture, or one that drops all references;
/// - at another keyframe for the pictures shown behind it, as its recovery point message promises.
///   So an ordinary recording that is cut in front of a keyframe loses only the frames that are
///   shown before that;
/// - without either, when as many references have come as the stream may hold. Until then the latest
///   references of a P picture are known, but none of a B picture.
///
/// In a stream with long-term references only the first of these, or a command that drops all of
/// those, ends the doubt about them, and with it that about B pictures. If none of the stream's
/// commands mentions any, there are none. Lists that the slice spells out itself are as certain as
/// the pictures that they name. A command to drop or keep a picture that isn't held shows another
/// loss, but only if something is known to be missing since the last IDR picture; otherwise the
/// encoder wrote one of no use, and it is passed over.
///
/// What H.264 can't notice, besides changed bits that read as valid data:
///
/// - the loss of a picture that no other one is predicted from. It does no harm to the others.
/// - the loss of so many reference pictures that their numbers, which start over after 16 to 65536,
///   fit again, or of a keyframe right behind another one, as the pictures behind it fit the first
///   as well. Those may then be predicted from the wrong picture. Order counts that come again and
///   the end of a sequence show most other lost keyframes.
/// - that pictures were lost which the encoder may as well have left out itself, if the sequence
///   parameter set allows that. Marked are then the P frames that use one of them, and the B frames
///   whose lists go by the order of the pictures, as long as its place is held. (Those are marked
///   in an undamaged stream as well.) Commands to drop or keep references that were lost with it
///   can't be missed.
/// - a parameter set that was lost together with every trace of it, when an older one with the same
///   number is still there.
/// - which fields belong together, if the two that are left of two frames look like one whose
///   fields come in the usual order and distance. In the unusual order they are marked, even if they
///   are right.
/// - where the pictures in front of the first reference picture belong. They may be out of place.
///
/// HEVC names the pictures that each one needs, so a lost one marks every frame that uses it. Blocks
/// that are missing or there twice, slices that contradict each other, a slice or a part of one that
/// doesn't end where its data does, and values that the standard forbids mark their frame. Stray
/// bytes behind a parameter set don't, nor do those behind the last slice of the stream, if that ends
/// with its picture. Frames behind the end of a sequence, whose order count comes again or doesn't
/// fit the keyframe before them, or which bring another sequence parameter set without a keyframe,
/// are not predicted from what was there before. One changed bit can look like that, and then every
/// frame up to the next keyframe that needs older ones is `Damaged`: in a recording with a single
/// keyframe, the rest of it.
///
/// What it can't notice, besides changed bits that read as valid data (as any do in blocks of raw
/// samples, and most in a parameter set):
///
/// - the loss of a picture that no other one is predicted from. It does no harm to the others.
/// - the loss of a keyframe right behind another one, as the pictures behind it fit the first as
///   well. A type that has changed to a reserved one is such a loss, as decoders have to ignore those.
/// - the loss of a keyframe so far from the next picture that the order counts, which start over after
///   16 to 65536, fit again. Those behind it may then be predicted from the wrong picture. After a jump
///   of the order counts as long as that, the loss of one picture can also change the order of the rest.
/// - the loss of the end of a sequence, if the order counts go on behind it. A CRA picture then looks
///   like one in the middle, and its leading pictures are decoded instead of left out.
/// - a parameter set that was lost together with every trace of it, when an older one with the same
///   number is still there.
///
/// Missing and joined pictures change the number of frames, so callers that know how many there
/// should be must compare. What the container knows to be lost is in `Track::incomplete`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameStatus {
    Good,
    /// The decoder hit damage; the text says what.
    Damaged(String),
}

/// A decoded picture. Interlaced pictures are stored woven (both fields in one
/// frame). `planes` holds Y, then Cb and Cr unless `chroma` is `Grey`;
/// `bit_depth` is 8 to 12; 8 uses `Samples::U8`, more uses `Samples::U16`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub width: usize,
    pub height: usize,
    pub bit_depth: u8,
    pub chroma: ChromaFormat,
    pub color: ColorInfo,
    pub planes: Vec<Plane>,
    pub status: FrameStatus,
}
