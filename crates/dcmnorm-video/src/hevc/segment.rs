//! Decodes the frames of a segment one picture at a time.

use std::collections::BTreeMap;
use std::ops::Range;
use std::sync::Arc;

use super::decode::{
    is_reference, parse_pps, parse_sps, DecodeError, Decoder, NalUnit, NalUnitType, Picture,
    PixelData, Pps, SliceHeader, Sps,
};
use super::index::{is_slice, nal_units, NalAt, SetsInForce, StreamState};
use crate::{
    AccessUnit, ChromaFormat, Frame, FrameStatus, Headers, Limits, Plane, Samples, Segment,
    VideoError, VideoIndex,
};

/// Decodes the wanted frames of one segment in display order, and holds no more pictures than the
/// stream needs: its references, and those that wait for their turn to be shown.
///
/// Which slices make a picture, and which pictures are shown, is for the index to say.
///
/// A frame comes out the same, samples and mark, whatever else is wanted: it is always decoded from
/// the start of its own segment, and leaving out a picture changes nothing for the others, as nothing
/// may be predicted from it.
pub(crate) struct SegmentDecoder<'a> {
    stream: &'a [u8],
    index: &'a VideoIndex,
    state: &'a StreamState,
    /// Units still to go through, up to the last wanted one.
    units: Range<u32>,
    /// Frames still to hand out.
    frames: Range<u32>,
    decoder: Decoder,
    sets: Option<SetsInForce>,
    /// The parameter sets that were read, by their positions.
    read_sets: ReadSets,
    waiting: Vec<Shown>,
    /// How many pictures have been decoded, not only read past.
    decoded: usize,
}

/// Pictures may take turns with their parameter sets.
#[derive(Default)]
struct ReadSets {
    sps: BTreeMap<usize, Arc<Sps>>,
    pps: BTreeMap<usize, Arc<Pps>>,
}

/// More than twice as many as can be in force at a time: 16 and 64.
const MOST_READ_SETS: usize = 160;

/// More pictures than an index ever has wait for an earlier one to be shown: the 16 that the standard
/// allows, and as many again around one that can't be read and has its place by a guess.
const MAX_WAITING: usize = 64;

impl ReadSets {
    /// The sets at `at`, read from `stream`. `None` if they aren't there.
    fn get(&mut self, stream: &[u8], at: &SetsInForce) -> Option<(Arc<Sps>, Arc<Pps>)> {
        if self.sps.len() + self.pps.len() > MOST_READ_SETS {
            *self = ReadSets::default();
        }
        let sps = read_set(&mut self.sps, stream, at.sps, NalUnitType::Sps, parse_sps)?;
        let pps = read_set(&mut self.pps, stream, at.pps, NalUnitType::Pps, parse_pps)?;
        Some((sps, pps))
    }
}

fn read_set<T>(
    read: &mut BTreeMap<usize, Arc<T>>,
    stream: &[u8],
    at: usize,
    kind: NalUnitType,
    parse: fn(&[u8]) -> Result<T, DecodeError>,
) -> Option<Arc<T>> {
    if let Some(set) = read.get(&at) {
        return Some(Arc::clone(set));
    }
    let nal = NalAt::set_at(stream, at)?.parse()?;
    if nal.nal_unit_type != kind {
        return None;
    }
    let set = Arc::new(parse(&nal.rbsp).ok()?);
    read.insert(at, Arc::clone(&set));
    Some(set)
}

/// A frame that waits for its turn.
struct Shown {
    display_index: u32,
    /// Or why it isn't there. It is black then.
    picture: Result<Picture, String>,
}

/// What becomes of a picture.
#[derive(Clone, Copy)]
enum Role {
    /// It is the frame of its unit.
    Frame { unit: AccessUnit, wanted: bool },
    /// It is never shown, but others may be predicted from it.
    Hidden,
}

impl<'a> SegmentDecoder<'a> {
    pub(crate) fn new(
        stream: &'a [u8],
        index: &'a VideoIndex,
        segment: &Segment,
        wanted: &Range<u32>,
    ) -> Result<Self, VideoError> {
        let Headers::Hevc(state) = &index.headers else {
            return Err(wrong_index());
        };
        // An index that was sent may say anything.
        let chroma = matches!(index.chroma, ChromaFormat::Yuv420 | ChromaFormat::Yuv444);
        if !chroma || !(8..=12).contains(&index.bit_depth) {
            return Err(wrong_index());
        }
        let units = index
            .units
            .get(segment.units.start as usize..segment.units.end as usize)
            .ok_or_else(wrong_index)?;
        let start = segment.frames.start.max(wanted.start);
        let frames = start..segment.frames.end.min(wanted.end).max(start);
        let last = units
            .iter()
            .rposition(|unit| frames.contains(&unit.display_index));
        let count = last.map_or(0, |last| last as u32 + 1);
        Ok(SegmentDecoder {
            stream,
            index,
            state,
            units: segment.units.start..segment.units.start + count,
            frames,
            // The index has checked every parameter set that is used.
            decoder: Decoder::new(Limits::with_max_size(u32::MAX, u32::MAX)),
            sets: None,
            read_sets: ReadSets::default(),
            waiting: Vec::new(),
            decoded: 0,
        })
    }

    fn next_frame(&mut self) -> Result<Frame, VideoError> {
        loop {
            let next = self.frames.start;
            let found = self.waiting.iter().position(|s| s.display_index == next);
            if let Some(found) = found {
                return Ok(self.waiting.swap_remove(found).frame(self.index));
            }
            let n = self.units.next().ok_or_else(wrong_index)?;
            self.decode_unit(n)?;
        }
    }

    /// Decodes the picture of a unit, and those in it that are never shown.
    fn decode_unit(&mut self, n: u32) -> Result<(), VideoError> {
        let unit = *self.index.units.get(n as usize).ok_or_else(wrong_index)?;
        let end = unit.offset.checked_add(unit.len);
        let bytes = end.and_then(|end| self.stream.get(unit.offset..end));
        let bytes = bytes.ok_or_else(wrong_index)?;
        let wanted = self.frames.contains(&unit.display_index);

        let mut role = None;
        let mut slices: Vec<NalAt> = Vec::new();
        let mut shown = false;
        for mut nal in nal_units(bytes) {
            nal.at += unit.offset;
            let Some((kind, _)) = nal.header() else {
                continue;
            };
            let next = match kind {
                36 | 37 if !nal.is_damaged() => None,
                _ if !is_slice(kind) || self.state.is_trailer(&nal) => continue,
                _ if self.state.is_hidden(nal.at) => Some(Role::Hidden),
                _ if !shown && self.state.is_shown(nal.at) => {
                    shown = true;
                    Some(Role::Frame { unit, wanted })
                }
                _ => {
                    slices.push(nal);
                    continue;
                }
            };
            // Another picture starts here, or a sequence ends.
            self.picture(role, &slices)?;
            slices.clear();
            role = next;
            if role.is_some() {
                slices.push(nal);
            } else {
                self.decoder.end_sequence();
            }
        }
        self.picture(role, &slices)?;
        // The index found a picture here.
        if shown {
            Ok(())
        } else {
            Err(wrong_index())
        }
    }

    fn picture(&mut self, role: Option<Role>, slices: &[NalAt]) -> Result<(), VideoError> {
        let (Some(role), Some(first)) = (role, slices.first()) else {
            return Ok(());
        };
        let picture = self.decode_picture(role, slices, first)?;
        if let Role::Frame { unit, wanted: true } = role {
            // Those that can't be read take no memory, and there may be any number of them.
            let decoded = self.waiting.iter().filter(|s| s.picture.is_ok());
            if decoded.count() >= MAX_WAITING {
                return Err(wrong_index());
            }
            let picture = match picture {
                Ok(Some(picture)) => Ok(picture),
                Ok(None) => return Err(wrong_index()),
                Err(reason) => Err(reason),
            };
            self.waiting.push(Shown {
                display_index: unit.display_index,
                picture,
            });
        }
        Ok(())
    }

    /// Decodes a picture if anyone needs it, and does what it means for those behind it. Returns it
    /// if it is wanted, or why nothing of it can be decoded.
    fn decode_picture(
        &mut self,
        role: Role,
        slices: &[NalAt],
        first: &NalAt,
    ) -> Result<Result<Option<Picture>, String>, VideoError> {
        let (kind, temporal_id) = first.header().ok_or_else(wrong_index)?;
        let kind = NalUnitType::from(kind);
        let (wanted, number, headless) = match role {
            Role::Frame { unit, wanted } => (wanted, Some(unit.display_index), unit.headless),
            Role::Hidden => (false, None, false),
        };
        if self.state.is_gap(first.at) {
            self.decoder.forget_references();
        }
        let start = self.decoder.sequence.start_picture(kind);
        if self.decoder.sequence.skips(kind) {
            // Shown behind its keyframe, or it would be in the segment before.
            let reason = "it is predicted from pictures in front of the keyframe before it";
            return Ok(Err(reason.into()));
        }
        let lost = |decoder: &mut Decoder, reason: String| {
            // As the index has it: the references before it are gone all the same, and so are the
            // order counts.
            if start.new_sequence {
                decoder.forget_references();
            }
            if kind.is_idr() {
                decoder.sequence.end_picture(kind, temporal_id, 0);
            }
            Ok(Err(reason))
        };
        if headless {
            let reason = "its slice headers are lost or cannot be read";
            return lost(&mut self.decoder, reason.into());
        }
        let doubtful = match self.use_sets_at(first.at)? {
            Ok(doubtful) => doubtful,
            Err(error) => return lost(&mut self.decoder, format!("its parameter sets: {error}")),
        };

        // The first slices may be lost. What comes in front of one that can be read is, too.
        let mut unread = None;
        let mut slices = slices.iter();
        let opening = slices.by_ref().find_map(|nal| {
            let slice = self
                .read(nal)
                .filter(|(_, sh)| !sh.dependent_slice_segment_flag);
            if slice.is_none() {
                unread = Some("a slice header cannot be read");
            }
            Some((self.state.is_last(nal.at), slice?))
        });
        let Some((last, (nal, mut header))) = opening else {
            // The index has read one.
            return Err(wrong_index());
        };
        let reference = is_reference(
            kind,
            temporal_id,
            self.decoder.sps().ok_or_else(wrong_index)?,
        );
        let decode = wanted || reference;
        if let Err(error) = self.decoder.enter(&mut header, start, decode) {
            return lost(&mut self.decoder, error.to_string());
        }
        if !decode {
            return Ok(Ok(None));
        }
        self.decoded += 1;
        if doubtful {
            let reason = "its parameter sets may be lost";
            self.decoder.note_damage(|| reason.into());
        }
        if let Some(reason) = unread {
            self.decoder.note_damage(|| reason.into());
        }
        // Whatever is wrong with a slice is noted in the picture.
        let _ = self.decoder.decode_slice_data(&nal, header, last);
        for nal in slices {
            let last = self.state.is_last(nal.at);
            let Some((nal, mut header)) = self.read(nal) else {
                let reason = "a slice header cannot be read";
                self.decoder.note_damage(|| reason.into());
                continue;
            };
            if self.decoder.joins_picture(&mut header) {
                let _ = self.decoder.decode_slice_data(&nal, header, last);
            } else {
                let reason = "it has a slice of another picture";
                self.decoder.note_damage(|| reason.into());
            }
        }
        Ok(self
            .decoder
            .close(number, reference, wanted)
            .map_err(|e| e.to_string()))
    }

    /// A slice and its header, if that can be read and data comes behind it.
    fn read(&self, nal: &NalAt<'a>) -> Option<(NalUnit<'a>, SliceHeader)> {
        let nal = nal.parse()?;
        let header = self.decoder.read_slice(&nal, nal.nal_unit_type).ok()?;
        (header.header_size_bits / 8 < nal.rbsp.len()).then_some((nal, header))
    }

    /// Gives the decoder the parameter sets for the slice at `at`, which must describe the indexed
    /// pictures. Returns whether they may be the wrong ones, or why they don't fit each other.
    fn use_sets_at(&mut self, at: usize) -> Result<Result<bool, DecodeError>, VideoError> {
        let from = *self.state.sets_at(at).ok_or_else(wrong_index)?;
        if self.sets == Some(from) {
            return Ok(Ok(from.doubtful));
        }
        let sets = self.read_sets.get(self.stream, &from);
        let (sps, pps) = sets.ok_or_else(wrong_index)?;
        let index = self.index;
        // What is cropped away takes memory, too. The index has checked its size.
        let coded = self.state.coded;
        if sps.pic_width_in_luma_samples > coded.0 || sps.pic_height_in_luma_samples > coded.1 {
            return Err(wrong_index());
        }
        let chroma = match sps.chroma_format_idc {
            3 => ChromaFormat::Yuv444,
            _ => ChromaFormat::Yuv420,
        };
        let size = (sps.cropped_width(), sps.cropped_height());
        if size != (index.width, index.height)
            || (sps.bit_depth_luma, sps.bit_depth_chroma) != (index.bit_depth, index.bit_depth)
            || chroma != index.chroma
        {
            return Err(wrong_index());
        }
        self.sets = None;
        if let Err(error) = self.decoder.use_sets(sps, pps) {
            return Ok(Err(error));
        }
        self.sets = Some(from);
        Ok(Ok(from.doubtful))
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

impl Shown {
    fn frame(self, index: &VideoIndex) -> Frame {
        let (width, height) = (index.width as usize, index.height as usize);
        let chroma = index.chroma.chroma_size(width, height).unwrap_or((0, 0));
        let sizes = [(width, height), chroma, chroma];
        let (samples, damage) = match self.picture {
            Ok(Picture {
                y, u, v, damage, ..
            }) => ([y, u, v].map(samples), damage),
            Err(reason) => {
                let mut plane = 0;
                let black = sizes.map(|(width, height)| {
                    let black = if plane == 0 { 16u16 } else { 128 };
                    plane += 1;
                    match index.bit_depth {
                        8 => Samples::U8(vec![black as u8; width * height]),
                        deep => Samples::U16(vec![black << (deep - 8); width * height]),
                    }
                });
                (black, Some(reason))
            }
        };
        let planes = sizes.into_iter().zip(samples);
        let planes = planes.map(|((width, height), samples)| Plane {
            width,
            height,
            samples,
        });
        Frame {
            width,
            height,
            bit_depth: index.bit_depth,
            chroma: index.chroma,
            color: index.color,
            planes: planes.collect(),
            status: damage.map_or(FrameStatus::Good, FrameStatus::Damaged),
        }
    }
}

fn samples(plane: PixelData) -> Samples {
    match plane {
        PixelData::U8(samples) => Samples::U8(samples),
        PixelData::U16(samples) => Samples::U16(samples),
    }
}

/// How many pictures are decoded for the frames of `wanted` that segment `segment` holds. Only for
/// the tests.
#[doc(hidden)]
pub fn decoded_pictures(
    stream: &[u8],
    index: &VideoIndex,
    segment: usize,
    wanted: Range<u32>,
) -> Result<usize, VideoError> {
    let segment = index.segments.get(segment).ok_or_else(wrong_index)?;
    let mut decoder = SegmentDecoder::new(stream, index, segment, &wanted)?;
    decoder.by_ref().try_for_each(|frame| frame.map(drop))?;
    Ok(decoder.decoded)
}

fn wrong_index() -> VideoError {
    VideoError::InvalidInput("the index does not belong to this stream".into())
}
