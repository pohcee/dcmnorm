//! Decoded frames: planes of 8- or 16-bit samples plus how to read their colour.

/// A frame rate or aspect ratio.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Rational {
    pub num: u32,
    pub den: u32,
}

/// How the colour planes are subsampled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum Matrix {
    Bt601,
    Bt709,
    Bt2020,
}

/// How a frame's samples map to colour.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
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
///   motion, and about half of all single changed bits are such.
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
