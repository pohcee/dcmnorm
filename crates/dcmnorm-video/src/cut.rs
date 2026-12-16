//! One segment on its own: the bytes it needs and an index of just those, for a decoder that has
//! neither the rest of the stream nor the rest of the index (another worker in a browser).

use std::ops::Range;

use serde::{Deserialize, Serialize};

use crate::{mpeg2, segment_frames, AccessUnit, Headers, Segment};
use crate::{Frame, Limits, VideoError, VideoIndex};

/// A segment cut out of a video, see [`VideoIndex::cut`].
///
/// It can be stored or sent with serde and read back by the same version of this crate only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SegmentCut {
    /// What to take from the stream: these bytes, in this order and with nothing between them, are
    /// what [`frames`](Self::frames) wants. Headers from before the segment, then its pictures.
    #[serde(skip)]
    pub parts: Vec<Range<usize>>,
    /// How many bytes that is.
    len: usize,
    /// More than one was joined, see [`behind`](Self::behind).
    joined: bool,
    /// Holds the one segment. Its positions count from the start of the joined parts; frames keep
    /// their numbers in the whole video.
    index: VideoIndex,
}

/// The parts of a stream that a cut takes, in order and apart from each other.
pub(crate) struct Joined(Vec<Range<usize>>);

impl Joined {
    /// `parts` may touch or overlap, and reach past the end of the stream.
    pub(crate) fn new(mut parts: Vec<Range<usize>>, stream_len: usize) -> Self {
        parts.sort_unstable_by_key(|p| p.start);
        let mut joined: Vec<Range<usize>> = Vec::with_capacity(parts.len());
        for part in parts {
            match joined.last_mut() {
                Some(before) if part.start <= before.end => before.end = before.end.max(part.end),
                _ => joined.push(part),
            }
        }
        for part in &mut joined {
            part.end = part.end.min(stream_len);
        }
        Joined(joined)
    }

    /// Where the byte `at` of the stream is in the joined parts.
    pub(crate) fn moved(&self, at: usize) -> usize {
        let mut before = 0;
        for part in &self.0 {
            if at < part.end {
                return before + at.saturating_sub(part.start);
            }
            before += part.len();
        }
        before
    }
}

impl VideoIndex {
    /// Segment `segment` with everything it takes to decode it, out of the indexed `stream`.
    ///
    /// A keyframe of H.264 can promise too much. Then decoding ends with
    /// [`VideoError::NeedsEarlier`], and takes [`SegmentCut::behind`].
    pub fn cut(&self, stream: &[u8], segment: usize) -> Result<SegmentCut, VideoError> {
        let no_segment = || VideoError::InvalidInput(format!("there is no segment {segment}"));
        let segment = self.segments.get(segment).ok_or_else(no_segment)?;
        let run = segment.units.start as usize..segment.units.end as usize;
        let units = self.units.get(run).ok_or_else(no_segment)?;
        let (Some(first), Some(last)) = (units.first(), units.last()) else {
            return Err(no_segment());
        };
        let pictures = first.offset..last.offset.saturating_add(last.len).min(stream.len());

        // One function for each codec gives the bytes and the headers that go with them.
        let (joined, headers) = match &self.headers {
            Headers::Mpeg2(headers) => {
                let (joined, headers) = mpeg2::cut(headers, &pictures, stream.len());
                (joined, Headers::Mpeg2(headers))
            }
            #[cfg(feature = "video-h264")]
            Headers::H264(state) => {
                let (joined, state) = state.cut(stream, &segment.units, &pictures);
                (joined, Headers::H264(state))
            }
            #[cfg(feature = "video-hevc")]
            Headers::Hevc(state) => {
                let (joined, state) = state.cut(stream, &pictures);
                (joined, Headers::Hevc(state))
            }
        };
        let units: Vec<AccessUnit> = units
            .iter()
            .map(|unit| unit.moved(|at| joined.moved(at)))
            .collect();
        let segments = vec![Segment {
            units: 0..units.len() as u32,
            frames: segment.frames.clone(),
        }];
        let index = VideoIndex {
            codec: self.codec,
            width: self.width,
            height: self.height,
            frame_rate: self.frame_rate,
            color: self.color,
            interlaced: self.interlaced,
            bit_depth: self.bit_depth,
            chroma: self.chroma,
            units,
            segments,
            headers,
        };
        Ok(SegmentCut {
            len: joined.0.iter().map(|part| part.len()).sum(),
            parts: joined.0,
            joined: false,
            index,
        })
    }

    /// Whether segment `segment` never needs the ones before it, whatever its keyframe promises. It
    /// takes the segments from the last such one on for [`SegmentCut::behind`]. The first is one.
    pub fn stands_alone(&self, segment: usize) -> bool {
        match (&self.headers, self.segments.get(segment)) {
            #[cfg(feature = "video-h264")]
            (Headers::H264(state), Some(segment)) => state.is_safe_start(segment.units.start),
            _ => true,
        }
    }

    /// The frames that the index alone knows to be damaged, in order: their own header is lost.
    /// Decoding finds the others.
    pub fn unreadable_frames(&self) -> Vec<u32> {
        let headless = self.units.iter().filter(|unit| unit.headless);
        let mut frames: Vec<u32> = headless.map(|unit| unit.display_index).collect();
        frames.sort_unstable();
        frames
    }
}

impl AccessUnit {
    /// With its position run through `moved`.
    fn moved(&self, moved: impl Fn(usize) -> usize) -> AccessUnit {
        // Without `..`: a position added later must not be forgotten.
        let AccessUnit {
            offset,
            len,
            display_index,
            keyframe,
            reference,
            headless,
            lost_references,
        } = *self;
        AccessUnit {
            offset: moved(offset),
            len,
            display_index,
            keyframe,
            reference,
            headless,
            lost_references,
        }
    }
}

impl Headers {
    /// The size that the pictures are decoded at, if it isn't that of the frames rounded up.
    fn coded_size(&self) -> Option<(u32, u32)> {
        match self {
            Headers::Mpeg2(_) => None,
            #[cfg(feature = "video-h264")]
            Headers::H264(state) => Some(state.coded),
            #[cfg(feature = "video-hevc")]
            Headers::Hevc(state) => Some(state.coded),
        }
    }

    /// Adds what `next` says of its units `run`, which become those from `first` on. Their bytes come
    /// behind `before` others.
    #[cfg_attr(not(feature = "video-h264"), allow(unused_variables))]
    fn append(
        &mut self,
        next: &Headers,
        run: &Range<u32>,
        first: u32,
        before: usize,
    ) -> Result<(), VideoError> {
        match (self, next) {
            #[cfg(feature = "video-h264")]
            (Headers::H264(state), Headers::H264(next)) => {
                state.append(next, run, first, before);
                Ok(())
            }
            _ => Err(VideoError::InvalidInput("not segments of H.264".into())),
        }
    }
}

impl SegmentCut {
    /// The last of `cuts` with the segments before it, which the others are, in order and without a
    /// gap. Its bytes are those of all of them, one after another. The first may be such a one itself.
    pub fn behind(cuts: Vec<SegmentCut>) -> Result<SegmentCut, VideoError> {
        let mut cuts = cuts.into_iter();
        let nothing = || VideoError::InvalidInput("no segments to join".into());
        let mut all = cuts.next().ok_or_else(nothing)?;
        // The units of the latest segment start here at the earliest.
        let mut latest = 0;
        for next in cuts {
            let wrong = if next.joined {
                "only the first of the segments to join may be joined itself"
            } else if next.range().start != all.range().end {
                "the segments to join are not in a row"
            } else {
                ""
            };
            if !wrong.is_empty() {
                return Err(VideoError::InvalidInput(wrong.into()));
            }
            let held = &mut all.index.units;
            // Not where the last unit ends: a segment may have none that those before it lack.
            let before = all.len;
            all.len = all.len.saturating_add(next.len);
            all.joined = true;
            // A segment goes on through the keyframe behind it if pictures of its own follow that.
            let first = next.index.units.first().map(|u| u.display_index);
            let shared = held[latest..]
                .iter()
                .position(|u| Some(u.display_index) == first)
                .map_or(0, |at| held.len() - latest - at);
            latest = held.len() - shared;
            let from = held.len() as u32;
            let own = next.index.units.iter().skip(shared);
            held.extend(own.map(|unit| unit.moved(|at| before.saturating_add(at))));
            let run = shared as u32..next.index.units.len() as u32;
            let headers = &mut all.index.headers;
            headers.append(&next.index.headers, &run, from, before)?;
            all.parts.extend(next.parts);
            all.index.segments = vec![Segment {
                units: 0..all.index.units.len() as u32,
                frames: next
                    .index
                    .segments
                    .first()
                    .map_or(0..0, |s| s.frames.clone()),
            }];
        }
        Ok(all)
    }

    /// The numbers that its frames have in the whole video.
    pub fn range(&self) -> Range<u32> {
        let only = self.index.segments.first();
        only.map_or(0..0, |segment| segment.frames.clone())
    }

    /// Decodes the frames of `wanted`, which must lie in [`range`](Self::range), one at a time and
    /// in display order. `bytes` are the joined [`parts`](Self::parts).
    ///
    /// Damage is no error, as with [`decode_segment`](crate::decode_segment). The memory stays
    /// bounded however long the segment is, and nothing is decoded ahead of the frame asked for.
    ///
    /// Neither the cut nor the bytes are trusted, so frames may be as large as the default
    /// [`Limits`] say, also if the video was indexed with others.
    pub fn frames<'a>(
        &'a self,
        bytes: &'a [u8],
        wanted: Range<u32>,
    ) -> Result<impl Iterator<Item = Result<(u32, Frame), VideoError>> + 'a, VideoError> {
        let held = self.range();
        if wanted.start < held.start || wanted.end > held.end {
            return Err(VideoError::InvalidInput(format!(
                "frames {wanted:?} of a segment that holds {held:?}"
            )));
        }
        // `index` has seen to all of this, but this one may come from anywhere.
        let VideoIndex { width, height, .. } = self.index;
        Limits::default().check((width, height), self.index.headers.coded_size())?;
        // Otherwise a short text could have the same bytes decoded over and over.
        let mut units = self.index.units.windows(2);
        if !units.all(|u| u[0].offset.saturating_add(u[0].len) <= u[1].offset) {
            let text = "the pictures of the segment are not in order";
            return Err(VideoError::InvalidInput(text.into()));
        }
        segment_frames(bytes, &self.index, 0, &wanted)
    }
}
