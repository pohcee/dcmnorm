//! A video for a caller that decodes it in pieces and side by side, such as a page with several
//! workers: [`index_video`] reads the stream once and says which bytes each segment takes, and
//! [`VideoSegmentDecoder`] decodes a segment from those bytes alone.

use std::borrow::Cow;
use std::fmt;
use std::io::{Read, Seek, SeekFrom};
use std::ops::Range;

use dcmnorm_video::{
    container, index, to_grey8, to_rgb8, ChromaFormat, Frame, FrameStatus, Limits, SegmentCut,
    VideoCodec, VideoError,
};

use super::frame_index::{index_frames, IndexFramesOptions};
use super::types::ReadError;
use super::{mpeg, video};

/// Why a video could not be indexed or a segment not decoded.
#[derive(Debug)]
pub enum VideoSegmentsError {
    /// The source is no DICOM file that can be read.
    Read(ReadError),
    /// It is something else than a video this build decodes; the text names it.
    Unsupported(String),
    /// It should be such a video, but it cannot be decoded.
    Invalid(String),
    /// The segment can't be decoded without the [`VideoSegment::earlier`] ones before it.
    NeedsEarlier,
    /// The caller mixed up its arguments.
    Argument(String),
}

impl fmt::Display for VideoSegmentsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Read(error) => error.fmt(f),
            Self::Unsupported(text) | Self::Invalid(text) | Self::Argument(text) => {
                f.write_str(text)
            }
            Self::NeedsEarlier => VideoError::NeedsEarlier.fmt(f),
        }
    }
}

impl std::error::Error for VideoSegmentsError {}

impl From<VideoError> for VideoSegmentsError {
    fn from(error: VideoError) -> Self {
        match error {
            VideoError::Unsupported(_) | VideoError::TooLarge { .. } => {
                Self::Unsupported(error.to_string())
            }
            VideoError::NeedsEarlier => Self::NeedsEarlier,
            _ => Self::Invalid(error.to_string()),
        }
    }
}

/// A run of frames that decodes on its own.
#[derive(Debug, Clone, PartialEq)]
pub struct VideoSegment {
    /// Its frames, counted from 0 in display order. Those of all segments join up.
    pub frames: Range<u32>,
    /// `(offset, length)` of the bytes it takes, to be joined in this order: in the source, or in
    /// [`VideoFileIndex::stream`] if there is one.
    pub spans: Vec<(u64, u64)>,
    /// For [`VideoSegmentDecoder::new`], of the same version of this library.
    pub index: String,
    /// A keyframe of H.264 can promise that it depends on nothing before it when that is not so.
    /// Then decoding ends with [`VideoSegmentsError::NeedsEarlier`], and takes so many of the
    /// segments before this one as well. 0 if that can't be.
    pub earlier: u32,
}

/// A video file without its pixels.
#[derive(Debug, Clone, PartialEq)]
pub struct VideoFileIndex {
    /// `MPEG-2`, `H.264` or `HEVC`.
    pub codec: &'static str,
    /// The size of the decoded frames, which the stream's pictures are scaled to.
    pub rows: u16,
    pub columns: u16,
    pub samples_per_pixel: u16,
    /// How many frames the stream holds. This is what counts.
    pub frames: u32,
    /// What the file claims (NumberOfFrames).
    pub declared_frames: u32,
    /// Frames a second according to the stream.
    pub frame_rate: Option<f64>,
    pub segments: Vec<VideoSegment>,
    /// Frames that are damaged beyond reading their header. Decoding finds the other damaged ones.
    pub unreadable: Vec<u32>,
    /// What is known to be lost around the stream, such as packets or the end of the file.
    pub incomplete: Option<String>,
    /// The bare stream if the file wraps it in a container (MPEG-TS, MPEG-PS, MP4).
    pub stream: Option<Vec<u8>>,
}

fn codec_name(codec: VideoCodec) -> &'static str {
    match codec {
        VideoCodec::Mpeg2 => "MPEG-2",
        VideoCodec::H264 => "H.264",
        VideoCodec::Hevc => "HEVC",
        // The enum may grow.
        #[allow(unreachable_patterns)]
        _ => "video",
    }
}

/// Where the fragments of encapsulated pixel data are in `value`, without the Basic Offset Table,
/// and whether the last one is cut off.
fn fragments(value: &[u8]) -> Result<(Vec<Range<usize>>, bool), VideoSegmentsError> {
    let mut found = Vec::new();
    let mut at = 0;
    let mut cut_off = true;
    while let Some(header) = value.get(at..).and_then(|rest| rest.first_chunk::<8>()) {
        let [g0, g1, e0, e1, length @ ..] = *header;
        match (u16::from_le_bytes([g0, g1]), u16::from_le_bytes([e0, e1])) {
            (0xFFFE, 0xE000) => {}
            (0xFFFE, 0xE0DD) => {
                cut_off = false;
                break;
            }
            _ => {
                let text = "the pixel data is not made of fragments";
                return Err(VideoSegmentsError::Invalid(text.into()));
            }
        }
        let start = at + 8;
        let end = start.saturating_add(u32::from_le_bytes(length) as usize);
        found.push(start..end.min(value.len()));
        if end > value.len() {
            break;
        }
        at = end;
        // A value of defined length has no delimiter.
        cut_off = at < value.len();
    }
    if found.len() < 2 {
        return Err(VideoSegmentsError::Invalid(
            "no video data to decode".into(),
        ));
    }
    found.remove(0);
    Ok((found, cut_off))
}

/// Reads the pixel data once and finds every frame and segment of the video in it. Nothing is
/// decoded. The memory it takes is that of the pixel data, or twice as much if they come in several
/// fragments or in a container.
pub fn index_video<R: Read + Seek + ?Sized>(
    source: &mut R,
) -> Result<VideoFileIndex, VideoSegmentsError> {
    let invalid = VideoSegmentsError::Invalid;
    let layout =
        index_frames(source, &IndexFramesOptions::default()).map_err(VideoSegmentsError::Read)?;
    let facts = (layout.pixel.as_ref())
        .ok_or_else(|| VideoSegmentsError::Unsupported("the file has no pixel data".into()))?;
    let uid = &facts.transfer_syntax_uid;
    let codec = video::video_codec_of(uid).ok_or_else(|| {
        VideoSegmentsError::Unsupported(format!("{uid} is not a video transfer syntax"))
    })?;
    if !mpeg::decodes_natively(uid) {
        let name = codec_name(codec);
        let text = format!("{name} video ({uid}) cannot be decoded here");
        return Err(VideoSegmentsError::Unsupported(text));
    }
    let (rows, columns) = (facts.rows, facts.columns);
    let shape = FrameShape {
        rows,
        columns,
        samples_per_pixel: facts.samples_per_pixel,
    };
    shape.check().map_err(invalid)?;

    let read = |error| {
        VideoSegmentsError::Read(ReadError::Io {
            source: error,
            context: "reading the pixel data",
        })
    };
    let mut value = Vec::new();
    let room = usize::try_from(layout.value_length)
        .ok()
        .filter(|&length| value.try_reserve_exact(length).is_ok());
    if room.is_none() {
        let length = layout.value_length;
        return Err(invalid(format!(
            "the {length} bytes of pixel data do not fit in memory"
        )));
    }
    source
        .seek(SeekFrom::Start(layout.value_offset))
        .map_err(read)?;
    source
        .take(layout.value_length)
        .read_to_end(&mut value)
        .map_err(read)?;

    let (parts, cut_off) = fragments(&value)?;
    let data = match &parts[..] {
        [only] => Cow::Borrowed(&value[only.clone()]),
        parts => {
            let mut joined = Vec::new();
            let length = parts.iter().map(Range::len).sum();
            if joined.try_reserve_exact(length).is_err() {
                return Err(invalid(format!(
                    "the {length} bytes of video do not fit in memory"
                )));
            }
            parts
                .iter()
                .for_each(|part| joined.extend_from_slice(&value[part.clone()]));
            Cow::Owned(joined)
        }
    };
    let track = container::elementary_stream(&data, codec)?;
    let found = index(&track.stream, codec, &Limits::default())?;
    if found.frame_count() == 0 {
        return Err(invalid("the video stream holds no frames".into()));
    }
    // Known now, so that nobody has to find out frame by frame.
    if shape.samples_per_pixel == 3 && found.chroma != ChromaFormat::Grey {
        found.color.matrix.supported(found.chroma)?;
    }

    // A container is taken apart, and then the segments are in what came out of it. A bare stream
    // is all of the fragments, so that its bytes can be read from the source.
    let wrapped = matches!(track.stream, Cow::Owned(_));
    let spans_of = |bytes: &Range<usize>| -> Vec<(u64, u64)> {
        if wrapped {
            return vec![(bytes.start as u64, bytes.len() as u64)];
        }
        let mut spans = Vec::new();
        let mut before = 0;
        for part in &parts {
            let start = bytes.start.max(before) - before;
            let end = bytes.end.saturating_sub(before).min(part.len());
            if start < end {
                let offset = layout.value_offset + (part.start + start) as u64;
                spans.push((offset, (end - start) as u64));
            }
            before += part.len();
        }
        spans
    };
    let mut earlier = 0;
    let segments = (0..found.segments.len())
        .map(|segment| {
            earlier = match found.stands_alone(segment) {
                true => 0,
                false => earlier + 1,
            };
            let cut = found.cut(&track.stream, segment)?;
            Ok(VideoSegment {
                frames: cut.range(),
                spans: cut.parts.iter().flat_map(spans_of).collect(),
                index: serde_json::to_string(&cut).map_err(|e| invalid(e.to_string()))?,
                earlier,
            })
        })
        .collect::<Result<_, VideoSegmentsError>>()?;

    let end_is_lost = || "the file ends inside its pixel data".to_owned();
    Ok(VideoFileIndex {
        codec: codec_name(codec),
        rows,
        columns,
        samples_per_pixel: facts.samples_per_pixel,
        frames: found.frame_count(),
        declared_frames: facts.number_of_frames,
        frame_rate: (found.frame_rate)
            .filter(|rate| rate.num > 0 && rate.den > 0)
            .map(|rate| f64::from(rate.num) / f64::from(rate.den)),
        segments,
        unreadable: found.unreadable_frames(),
        incomplete: track.incomplete.or_else(|| cut_off.then(end_is_lost)),
        stream: match track.stream {
            Cow::Owned(stream) => Some(stream),
            Cow::Borrowed(_) => None,
        },
    })
}

/// The frames that a decoder gives out: their size and `SamplesPerPixel` as in the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameShape {
    pub rows: u16,
    pub columns: u16,
    pub samples_per_pixel: u16,
}

impl FrameShape {
    fn check(&self) -> Result<(), String> {
        let (rows, columns, limits) = (self.rows, self.columns, Limits::default());
        if rows == 0 || columns == 0 {
            return Err(format!(
                "Rows ({rows}) and Columns ({columns}) must not be zero"
            ));
        }
        // Frames are scaled to this, and a small file can set it to anything.
        let (max_width, max_height) = (limits.max_width, limits.max_height);
        if u32::from(columns) > max_width || u32::from(rows) > max_height {
            return Err(format!(
                "Columns x Rows is {columns}x{rows}, and video frames take memory for up to \
                 {max_width}x{max_height} here"
            ));
        }
        let samples = self.samples_per_pixel;
        if !matches!(samples, 1 | 3) {
            return Err(format!(
                "video has 1 or 3 samples per pixel, and SamplesPerPixel is {samples}"
            ));
        }
        Ok(())
    }

    fn pixels(&self, frame: &Frame) -> Result<Vec<u8>, VideoError> {
        let (width, height) = (usize::from(self.columns), usize::from(self.rows));
        if self.samples_per_pixel == 1 {
            return to_grey8(frame, width, height);
        }
        let rgb = to_rgb8(frame, width, height)?;
        let mut rgba = vec![255; width * height * 4];
        for (to, from) in rgba.chunks_exact_mut(4).zip(rgb.chunks_exact(3)) {
            to[..3].copy_from_slice(from);
        }
        Ok(rgba)
    }
}

/// A decoded frame of a video.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoFrame {
    /// Its number in the video, counted from 0.
    pub number: u32,
    /// Rows x Columns pixels: RGBA, or one grey byte each if SamplesPerPixel is 1.
    pub pixels: Vec<u8>,
    /// Why the pixels must not be trusted, if so.
    pub damage: Option<String>,
}

type Frames = Box<dyn Iterator<Item = Result<(u32, Frame), VideoError>>>;

/// Decodes frames of one segment, one at a time and in display order. It holds a few pictures,
/// however long the segment is, and goes on from where it is: the next frame costs one picture,
/// while a new decoder starts at the segment's keyframe.
pub struct VideoSegmentDecoder {
    /// Borrows from `held`, hence the order of the fields and `Drop`.
    frames: Option<Frames>,
    held: *mut (SegmentCut, Vec<u8>),
    shape: FrameShape,
}

impl VideoSegmentDecoder {
    /// `bytes` are the joined [`VideoSegment::spans`], `indexes` is its [`VideoSegment::index`], and
    /// `wanted` are frames of that segment. After [`VideoSegmentsError::NeedsEarlier`], `bytes` and
    /// `indexes` are those of the earlier segments and of this one, in order.
    pub fn new(
        bytes: Vec<u8>,
        indexes: &[impl AsRef<str>],
        shape: FrameShape,
        wanted: Range<u32>,
    ) -> Result<Self, VideoSegmentsError> {
        shape.check().map_err(VideoSegmentsError::Argument)?;
        let cuts = indexes
            .iter()
            .map(|index| serde_json::from_str(index.as_ref()))
            .collect::<Result<Vec<SegmentCut>, _>>()
            .map_err(|e| {
                VideoSegmentsError::Argument(format!("not the index of a segment: {e}"))
            })?;
        let cut =
            SegmentCut::behind(cuts).map_err(|e| VideoSegmentsError::Argument(e.to_string()))?;
        let mut decoder = VideoSegmentDecoder {
            frames: None,
            held: Box::into_raw(Box::new((cut, bytes))),
            shape,
        };
        // SAFETY: `held` comes from a box that only `drop` frees, after `frames`, and that nobody
        // changes. So the borrow is good for as long as `frames` lives, which is never given out.
        let (cut, bytes): &'static (SegmentCut, Vec<u8>) = unsafe { &*decoder.held };
        let frames = cut.frames(bytes, wanted).map_err(|error| match error {
            VideoError::InvalidInput(text) => VideoSegmentsError::Argument(text),
            error => error.into(),
        })?;
        decoder.frames = Some(Box::new(frames));
        Ok(decoder)
    }

    /// The next wanted frame, also if it is damaged; `None` after the last.
    pub fn next_frame(&mut self) -> Result<Option<VideoFrame>, VideoSegmentsError> {
        let Some((number, frame)) = self.frames.as_mut().and_then(Iterator::next).transpose()?
        else {
            return Ok(None);
        };
        Ok(Some(VideoFrame {
            number,
            pixels: self.shape.pixels(&frame)?,
            damage: match frame.status {
                FrameStatus::Good => None,
                FrameStatus::Damaged(reason) => Some(reason),
            },
        }))
    }
}

impl Drop for VideoSegmentDecoder {
    fn drop(&mut self) {
        self.frames = None;
        // SAFETY: from `Box::into_raw` in `new`, freed here only, and its borrower is gone.
        drop(unsafe { Box::from_raw(self.held) });
    }
}
