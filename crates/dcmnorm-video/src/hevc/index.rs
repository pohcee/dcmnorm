//! The index of an HEVC stream: its pictures, their display order and where decoding can start.
//!
//! It reads the headers alone, but keeps the numbers, the picture buffer and the output queue of the
//! decoder, with pictures that have no samples. So it knows which pictures are never shown.

mod cut;

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::decode::{
    is_reference, mark_references, missing_references, parse_nal, parse_pps,
    parse_slice_segment_header, parse_sps, parse_vps_timing, peek_pps_id, peek_sps_id,
    remove_emulation_prevention, BitstreamReader, DecodeError, DecodedPicture,
    DecodedPictureBuffer, Flaw, NalUnit, NalUnitType, OutputLimits, OutputQueue,
    PictureReferenceStatus, PixelData, Pps, Sequence, SliceHeader, Sps, Start,
};
use super::video_error;
use crate::nal::{find_unit, without_zeros};
use crate::segment::{plan, AccessUnit};
use crate::{ChromaFormat, ColorInfo, Headers, Limits, Matrix, Rational};
use crate::{VideoCodec, VideoError, VideoIndex};

/// What a decoder needs to know to start at a keyframe, besides the stream itself.
///
/// That is only the parameter sets in force. A set holds until another one with its id replaces it,
/// so it can stand anywhere before the picture. `sets` says where; the decoder doesn't keep count
/// itself.
///
/// Every IRAP picture is a keyframe. The pictures behind it in display order use nothing from before
/// it, and neither do they hold numbers from there: references are given by their distance in picture
/// order count. At a CRA picture in the middle of a sequence the counts themselves come out lower
/// than from the start of the stream, all by the same number. The RASL pictures behind it do use
/// earlier ones. They are shown before it, so they are in the segment before.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct StreamState {
    /// In stream order, one entry for each change.
    sets: Vec<SetsInForce>,
    /// Positions of the first slices of pictures that are never shown, in stream order: those with
    /// pic_output_flag 0, RASL pictures without their references, and what is discarded at the start
    /// of another sequence. They have no unit of their own, but are at the end of the one before. (In
    /// the first unit they may also come first.) Others may predict from them.
    hidden: Vec<usize>,
    /// Positions of the first slices of pictures in front of which a keyframe was lost, in stream
    /// order: nothing from before them can be what the pictures behind them mean.
    gaps: Vec<usize>,
    /// Position of the first slice of the first picture that is shown.
    first_shown: usize,
    /// Position of the last slice. The stream may have a trailer behind it, which isn't part of it.
    last_slice: usize,
    /// The largest width and height that pictures are decoded at, which the frames are cut out of.
    pub(crate) coded: (u32, u32),
    /// See [`VideoIndex::leading_pictures_left_out`].
    pub(crate) left_out: u32,
    /// See [`VideoIndex::has_trailer`].
    pub(crate) trailer: bool,
}

/// The parameter sets for the slices from `at` on, until the next entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SetsInForce {
    /// Position of the first slice that uses them.
    at: usize,
    /// Positions of their NAL units.
    pub(super) sps: usize,
    pub(super) pps: usize,
    /// A set of the kind was sent since and can't be read. It may have changed them.
    pub(super) doubtful: bool,
}

impl StreamState {
    /// The parameter sets for the slice at `at`.
    pub(super) fn sets_at(&self, at: usize) -> Option<&SetsInForce> {
        let after = self.sets.partition_point(|s| s.at <= at);
        self.sets.get(after.checked_sub(1)?)
    }

    /// Whether the picture whose first slice is at `at` is never shown.
    pub(super) fn is_hidden(&self, at: usize) -> bool {
        self.hidden.binary_search(&at).is_ok()
    }

    /// Whether `nal`, which has the type of a slice, is only part of the stream's trailer.
    pub(super) fn is_trailer(&self, nal: &NalAt) -> bool {
        nal.at > self.last_slice
    }

    /// Whether the slice at `at` is the last one of the stream.
    pub(super) fn is_last(&self, at: usize) -> bool {
        at == self.last_slice
    }

    /// Whether a keyframe was lost in front of the picture whose first slice is at `at`.
    pub(super) fn is_gap(&self, at: usize) -> bool {
        self.gaps.binary_search(&at).is_ok()
    }

    /// Whether the slice at `at`, which isn't the first one of a hidden picture, is the first one of
    /// the picture that its unit shows, given that no slice before it in the unit was.
    pub(super) fn is_shown(&self, at: usize) -> bool {
        // Only the first unit can have hidden pictures in front.
        at >= self.first_shown
    }
}

/// How much of a slice is enough for nearly every header. The rest is only read if it isn't.
const HEADER_BYTES: usize = 512;
/// How much of a parameter set is read. None comes near that. Every segment reads those it needs, so
/// with more a small file could take forever.
const SET_BYTES: usize = 32 << 10;
/// No stream may show more frames than this after one that was decoded behind them (MaxDpbSize).
const MAX_REORDER: usize = 16;

const DAMAGED: DecodeError = DecodeError::InvalidSyntax("damaged NAL unit header");

/// Where a NAL unit is.
#[derive(Clone, Copy)]
pub(super) struct NalAt<'a> {
    /// Position of its start code.
    pub(super) at: usize,
    /// From its header on, without the zeros behind it.
    bytes: &'a [u8],
}

impl<'a> NalAt<'a> {
    /// The unit that starts at or behind `from`.
    pub(super) fn find(stream: &'a [u8], from: usize) -> Option<NalAt<'a>> {
        let (_, at, bytes) = find_unit(stream, from)?;
        Some(NalAt { at, bytes })
    }

    /// What is read of the parameter set at `at`.
    pub(super) fn set_at(stream: &'a [u8], at: usize) -> Option<NalAt<'a>> {
        // With its start code. So its end isn't looked for either if it is far away.
        let end = at.saturating_add(4 + SET_BYTES).min(stream.len());
        let nal = NalAt::find(&stream[..end], at)?;
        (nal.at == at).then(|| nal.start_of_set())
    }

    fn start_of_set(self) -> NalAt<'a> {
        let length = self.bytes.len().min(SET_BYTES);
        let bytes = without_zeros(&self.bytes[..length]);
        NalAt { bytes, ..self }
    }

    pub(super) fn parse(&self) -> Option<NalUnit<'a>> {
        parse_nal(self.bytes)
    }

    /// nal_unit_type and TemporalId, unless it is of another layer than the base layer, which is the
    /// only one that we decode. A damaged header most likely still has the right type.
    pub(super) fn header(&self) -> Option<(u8, u8)> {
        let [first, second] = *self.bytes.first_chunk()?;
        let base_layer = first & 1 == 0 && second >> 3 == 0;
        let temporal_id = (second & 7).saturating_sub(1);
        (base_layer || self.is_damaged()).then_some((first >> 1 & 63, temporal_id))
    }

    /// Whether its header can't be right. Then nothing in it is read.
    pub(super) fn is_damaged(&self) -> bool {
        let sound = |&[first, second]: &[u8; 2]| first & 0x80 == 0 && second & 7 > 0;
        !self.bytes.first_chunk().is_some_and(sound)
    }

    fn body(&self) -> &'a [u8] {
        self.bytes.get(2..).unwrap_or(&[])
    }

    /// first_slice_segment_in_pic_flag, of a slice.
    pub(super) fn starts_picture(&self) -> bool {
        self.body().first().is_some_and(|b| b & 0x80 != 0)
    }
}

/// Every NAL unit of a stream.
pub(super) fn nal_units(stream: &[u8]) -> impl Iterator<Item = NalAt<'_>> {
    let mut from = 0;
    std::iter::from_fn(move || {
        let nal = NalAt::find(stream, from)?;
        // Behind its start code, so also behind an empty one.
        from = nal.at + 3 + nal.bytes.len();
        Some(nal)
    })
}

pub(crate) fn index(stream: &[u8], limits: &Limits) -> Result<VideoIndex, VideoError> {
    let mut indexer = Indexer {
        limits,
        several_slices: has_several_slices(stream),
        last_slice: last_slice(stream),
        rates: BTreeMap::new(),
        sps: BTreeMap::new(),
        pps: BTreeMap::new(),
        pending: None,
        delimited: false,
        open: None,
        sequence: Sequence::default(),
        dpb: DecodedPictureBuffer::new(),
        output: OutputQueue::default(),
        pictures: Vec::new(),
        sets: Vec::new(),
        gaps: Vec::new(),
        unclear: false,
        ended: false,
        after_idr: false,
        opening: false,
        left_out: 0,
        trailer: false,
        format: None,
        checked: None,
        coded: (0, 0),
    };
    for nal in nal_units(stream) {
        indexer.take(nal)?;
    }
    indexer.finish(stream.len())
}

/// Whether most pictures at the start of the stream have more than one slice. That tells what a
/// slice is whose header can't be read.
fn has_several_slices(stream: &[u8]) -> bool {
    let is_slice = |nal: &NalAt| nal.header().is_some_and(|(kind, _)| is_slice(kind));
    let (mut all, mut later) = (0, 0);
    for nal in nal_units(stream).filter(is_slice).take(64) {
        all += 1;
        // One that is cut off in front of the flag says nothing.
        later += u32::from(!nal.body().is_empty() && !nal.starts_picture());
    }
    4 * later > all
}

/// Position of the last slice. The header of its NAL unit must make sense: by chance, stray bytes
/// behind the last picture can look like the start of a NAL unit, but hardly ever like a good one.
fn last_slice(stream: &[u8]) -> usize {
    let is_slice = |nal: &NalAt| nal.header().is_some_and(|(kind, _)| is_slice(kind));
    let slices = nal_units(stream).filter(|nal| is_slice(nal) && !nal.is_damaged());
    slices.last().map_or(usize::MAX, |nal| nal.at)
}

pub(super) fn is_slice(kind: u8) -> bool {
    NalUnitType::from(kind).is_vcl()
}

/// A parameter set as last sent.
struct Stored<T> {
    at: usize,
    /// Its data, without what may come behind the end of that.
    data: Vec<u8>,
    /// Or the tool in it that we don't support.
    set: Result<T, DecodeError>,
    /// A set was sent since that can't be read, and it may have been this one.
    doubtful: bool,
}

/// Takes in a parameter set with the data `data`; `id` is its id if that can be read, and `end` the
/// length of the data if it ends where it should.
fn store<T>(
    table: &mut BTreeMap<u32, Stored<T>>,
    nal: &NalAt,
    data: &[u8],
    id: Option<u32>,
    set: Result<T, DecodeError>,
    end: Option<usize>,
) {
    let complete = end.is_some();
    let data = &data[..end.unwrap_or(data.len())];
    let known = id.and_then(|id| table.get_mut(&id));
    let usable = match (&set, &known) {
        // Damaged, though it can be read. It is only better than nothing.
        (Ok(_), Some(_)) if !complete => false,
        (Ok(_) | Err(DecodeError::TooLarge { .. }), _) => true,
        // A changed bit can ask for a tool that we don't have. That must not cost the pictures that
        // the set before it is good for.
        (Err(DecodeError::Unsupported(_)), None) => true,
        _ => false,
    };
    match (id, known) {
        // Most streams repeat theirs before every keyframe.
        (_, Some(old)) if old.data == data => match set {
            Ok(_) => old.doubtful = !complete,
            // Only the header of this one is damaged.
            Err(DAMAGED) => {}
            Err(_) => old.doubtful = false,
        },
        (Some(id), _) if usable => {
            let new = Stored {
                at: nal.at,
                data: data.to_vec(),
                doubtful: !complete && set.is_ok(),
                set,
            };
            table.insert(id, new);
        }
        (_, Some(old)) => old.doubtful = true,
        (_, None) => table.values_mut().for_each(|old| old.doubtful = true),
    }
}

/// A slice segment with a readable header.
struct Slice {
    header: SliceHeader,
    sps: Arc<Sps>,
    /// Tiles let the addresses of its picture's slices go back, too.
    tiles: bool,
    /// Positions of the two sets, and whether one is doubtful.
    sets: (usize, usize, bool),
}

/// A picture whose slices are still coming in.
struct Open {
    /// Where its headers start.
    start: usize,
    /// Position of its first slice.
    at: usize,
    kind: NalUnitType,
    temporal_id: u8,
    /// Its first readable slice that isn't a dependent one.
    first: Option<Box<Slice>>,
    /// slice_segment_address of the latest slice.
    last_address: u32,
    /// See [`Indexer::unclear`].
    unclear: bool,
}

impl Open {
    /// Whether the slice, which doesn't say that it is the first of a picture, belongs to this one.
    fn takes(&self, kind: NalUnitType, temporal_id: u8, slice: &Slice) -> bool {
        let header = &slice.header;
        let same_picture = self.first.as_ref().is_none_or(|first| {
            let first = &first.header;
            first.slice_pic_parameter_set_id == header.slice_pic_parameter_set_id
                && (header.dependent_slice_segment_flag
                    || first.slice_pic_order_cnt_lsb == header.slice_pic_order_cnt_lsb)
        });
        same_picture
            && (self.kind, self.temporal_id) == (kind, temporal_id)
            && (slice.tiles || header.slice_segment_address > self.last_address)
    }
}

struct Picture {
    start: usize,
    /// Position of its first slice.
    at: usize,
    /// The order count within its sequence, if it is known.
    poc: Option<i32>,
    /// It starts a coded video sequence, and with it the order counts.
    restarts: bool,
    keyframe: bool,
    reference: bool,
    headless: bool,
    lost_references: bool,
    /// How many frames may be shown after it that were decoded before it.
    reorder: usize,
    shown: bool,
}

struct Indexer<'a> {
    limits: &'a Limits,
    /// See [`has_several_slices`].
    several_slices: bool,
    /// See [`StreamState::last_slice`].
    last_slice: usize,
    /// The clock ticks of the video parameter sets.
    rates: BTreeMap<u8, Option<(u32, u32)>>,
    sps: BTreeMap<u32, Stored<Arc<Sps>>>,
    pps: BTreeMap<u32, Stored<Arc<Pps>>>,
    /// Where the headers start that belong to the next picture.
    pending: Option<usize>,
    /// One of them can't be in the middle of a picture.
    delimited: bool,
    open: Option<Open>,
    sequence: Sequence,
    dpb: DecodedPictureBuffer,
    /// Numbers of pictures.
    output: OutputQueue<usize>,
    pictures: Vec<Picture>,
    sets: Vec<SetsInForce>,
    /// See [`StreamState::gaps`].
    gaps: Vec<usize>,
    /// Since the last picture there was something that may have been a keyframe: a picture whose header
    /// can't be read, one that can't be there, or the start of a NAL unit without its header.
    unclear: bool,
    /// A sequence ended since the last picture, if a damaged NAL unit header still has the right type.
    ended: bool,
    /// The last keyframe is an IDR picture.
    after_idr: bool,
    /// The stream starts with a CRA or BLA picture, and only leading pictures came behind it so far.
    opening: bool,
    /// See [`VideoIndex::leading_pictures_left_out`].
    left_out: u32,
    /// See [`VideoIndex::has_trailer`].
    trailer: bool,
    /// The first SPS in use, and the frame rate at that point. All pictures must have the same size
    /// and the same kind of samples, as we give out one of each.
    format: Option<(Arc<Sps>, Option<Rational>)>,
    /// Position of the SPS that was last compared with `format`.
    checked: Option<usize>,
    /// The largest coded width and height so far.
    coded: (u32, u32),
}

impl<'a> Indexer<'a> {
    fn take(&mut self, nal: NalAt<'a>) -> Result<(), VideoError> {
        let Some((kind, temporal_id)) = nal.header() else {
            self.unclear |= nal.is_damaged();
            // A zero as its second byte looks like one behind the NAL unit.
            if matches!(nal.bytes, [first] if matches!(first >> 1 & 63, 36 | 37)) {
                self.damaged_end();
            }
            return Ok(());
        };
        let damaged = nal.is_damaged();
        if is_slice(kind) && nal.at > self.last_slice {
            self.trailer = true;
            return Ok(());
        }
        if is_slice(kind) {
            return self.slice(&nal, kind.into(), temporal_id);
        }
        match kind {
            32 => {
                self.head(nal.at);
                let (rbsp, _) = remove_emulation_prevention(nal.body());
                self.rates.extend(parse_vps_timing(&rbsp));
            }
            33 => {
                self.head(nal.at);
                let whole = nal.bytes.len();
                let nal = nal.start_of_set();
                let (rbsp, _) = remove_emulation_prevention(nal.body());
                let set = if damaged {
                    Err(DAMAGED)
                } else {
                    parse_sps(&rbsp)
                };
                let set = set.and_then(|sps| {
                    sps.check_size(self.limits)?;
                    Ok(Arc::new(sps))
                });
                let end = set.as_ref().ok().and_then(|sps| sps.end);
                let end = end.filter(|_| nal.bytes.len() == whole);
                let id = peek_sps_id(&rbsp);
                store(&mut self.sps, &nal, &rbsp, id, set, end);
            }
            34 => {
                self.head(nal.at);
                let whole = nal.bytes.len();
                let nal = nal.start_of_set();
                let (rbsp, _) = remove_emulation_prevention(nal.body());
                let set = if damaged {
                    Err(DAMAGED)
                } else {
                    parse_pps(&rbsp)
                };
                let set = set.map(Arc::new);
                let end = set.as_ref().ok().and_then(|pps| pps.end);
                let end = end.filter(|_| nal.bytes.len() == whole);
                let id = peek_pps_id(&rbsp);
                store(&mut self.pps, &nal, &rbsp, id, set, end);
            }
            // An access unit delimiter, SEI, and the reserved and unspecified types that start an
            // access unit (7.4.2.4.4).
            35 | 39 | 41..=44 | 48..=55 => self.head(nal.at),
            // The end of a sequence, and of the stream, behind which another one may come.
            36 | 37 if !damaged => {
                self.close();
                self.sequence.end();
                self.forget_references();
            }
            36 | 37 => self.damaged_end(),
            // Filler data and the other types belong to the picture before. Reserved ones are to be
            // ignored, also those of slices (7.4.2.2).
            _ => {}
        }
        Ok(())
    }

    fn damaged_end(&mut self) {
        self.close();
        self.ended = true;
    }

    fn head(&mut self, at: usize) {
        self.pending.get_or_insert(at);
        self.delimited = true;
    }

    fn slice(
        &mut self,
        nal: &NalAt<'a>,
        kind: NalUnitType,
        temporal_id: u8,
    ) -> Result<(), VideoError> {
        let slice = self.read_slice(nal, kind)?;
        let start = self.pending.take().unwrap_or(nal.at);
        let delimited = std::mem::take(&mut self.delimited);
        let continued = self.open.as_mut().filter(|open| {
            !nal.starts_picture()
                && match &slice {
                    Some(slice) => open.takes(kind, temporal_id, slice),
                    // That of another picture, if it is a keyframe.
                    None => {
                        self.several_slices && !delimited && (open.kind == kind || !kind.is_irap())
                    }
                }
        });
        if let Some(open) = continued {
            if let Some(slice) = slice {
                open.last_address = slice.header.slice_segment_address;
                if !slice.header.dependent_slice_segment_flag {
                    open.first.get_or_insert(slice);
                }
            }
            return Ok(());
        }
        self.close();
        let last_address = slice
            .as_ref()
            .map_or(0, |slice| slice.header.slice_segment_address);
        self.open = Some(Open {
            start,
            at: nal.at,
            kind,
            temporal_id,
            first: slice.filter(|slice| !slice.header.dependent_slice_segment_flag),
            last_address,
            unclear: std::mem::take(&mut self.unclear),
        });
        Ok(())
    }

    /// Reads a slice header with the parameter sets that hold at its position. `None` if it can't be
    /// read.
    fn read_slice(
        &mut self,
        nal: &NalAt<'a>,
        kind: NalUnitType,
    ) -> Result<Option<Box<Slice>>, VideoError> {
        if nal.is_damaged() {
            return Ok(None);
        }
        let body = nal.body();
        let Some(pps) = pps_id(body, kind).and_then(|id| self.pps.get(&id)) else {
            return Ok(None);
        };
        let pps_set = pps.set.as_ref().map_err(|e| video_error(e.clone()))?;
        let Some(sps) = self.sps.get(&pps_set.pps_seq_parameter_set_id) else {
            return Ok(None);
        };
        let sps_set = sps.set.as_ref().map_err(|e| video_error(e.clone()))?;
        let mut length = HEADER_BYTES.min(body.len());
        loop {
            let (rbsp, _) = remove_emulation_prevention(&body[..length]);
            let header = parse_slice_segment_header(&rbsp, kind, sps_set, pps_set);
            // The coding tree must come behind it.
            let header = header.ok().filter(|h| h.header_size_bits / 8 < rbsp.len());
            if let Some(header) = header {
                let slice = Slice {
                    header,
                    sps: Arc::clone(sps_set),
                    tiles: pps_set.tiles_enabled_flag,
                    sets: (sps.at, pps.at, sps.doubtful || pps.doubtful),
                };
                self.check_format(&slice)?;
                return Ok(Some(Box::new(slice)));
            }
            if length == body.len() {
                return Ok(None);
            }
            length = body.len();
        }
    }

    /// Checks the SPS of a picture against those before it.
    fn check_format(&mut self, slice: &Slice) -> Result<(), VideoError> {
        let (at, ..) = slice.sets;
        if self.checked == Some(at) {
            return Ok(());
        }
        let sps = &slice.sps;
        if let Some((first, _)) = &self.format {
            // The coded size may change if the frames keep theirs.
            let sizes = |sps: &Sps| (sps.cropped_width(), sps.cropped_height());
            let depths = |sps: &Sps| (sps.bit_depth_luma, sps.bit_depth_chroma);
            let changed = if sizes(first) != sizes(sps) {
                Some("frame size")
            } else if depths(first) != depths(sps) {
                Some("bit depth")
            } else if first.chroma_format_idc != sps.chroma_format_idc {
                Some("chroma format")
            } else {
                None
            };
            if let Some(what) = changed {
                let what = format!("a change of {what} within a stream");
                return Err(VideoError::Unsupported(what));
            }
        }
        if sps.bit_depth_luma != sps.bit_depth_chroma {
            return Err(unsupported("bit depths that differ for luma and chroma"));
        }
        // We would give out pictures of half the height.
        if sps.vui.field_seq_flag {
            return Err(unsupported("fields that are pictures of their own"));
        }
        if let Some((first, _)) = &self.format {
            if color(first) != color(sps) {
                let what = "a change of colour within a stream";
                return Err(VideoError::Unsupported(what.into()));
            }
        } else {
            let of_vps = || *self.rates.get(&sps.sps_video_parameter_set_id)?;
            let rate = sps.vui.timing.or_else(of_vps).and_then(frame_rate);
            self.format = Some((Arc::clone(sps), rate));
        }
        let (width, height) = self.coded;
        self.coded = (
            width.max(sps.pic_width_in_luma_samples),
            height.max(sps.pic_height_in_luma_samples),
        );
        self.checked = Some(at);
        Ok(())
    }

    /// Adds the picture whose slices have come in.
    fn close(&mut self) {
        let Some(open) = self.open.take() else {
            return;
        };
        let start = self.sequence.start_picture(open.kind);
        if open.kind.is_irap() {
            self.after_idr = open.kind.is_idr();
        }
        let mut picture = Picture {
            start: open.start,
            at: open.at,
            poc: None,
            restarts: start.new_sequence || start.ends_another,
            keyframe: false,
            reference: true,
            headless: true,
            lost_references: false,
            reorder: MAX_REORDER,
            shown: true,
        };
        if self.sequence.skips(open.kind) {
            picture.shown = false;
            // Any other is missing for another reason, which must not look like this one.
            self.left_out += u32::from(self.opening && self.is_shown_early(&open, start));
            // Those have no RASL pictures.
            self.unclear |= self.after_idr;
        } else if self.enter(&open, start, &mut picture).is_some() {
            let first = self.pictures.is_empty() && open.kind.is_irap() && !self.after_idr;
            self.opening = first || self.opening && open.kind.is_leading();
        } else {
            self.opening = false;
            // The references before it are gone all the same, and so are the order counts.
            if picture.restarts {
                self.forget_references();
                self.output.start_new_sequence(false);
            }
            // Its type may be wrong as well.
            self.unclear = true;
            if open.kind.is_idr() {
                picture.poc = Some(0);
                self.sequence.end_picture(open.kind, open.temporal_id, 0);
            }
        }
        self.pictures.push(picture);
    }

    /// Whether a picture comes before the last keyframe in display order, as a leading one must.
    fn is_shown_early(&self, open: &Open, start: Start) -> bool {
        open.first.as_ref().is_some_and(|slice| {
            let order = self.sequence.order_count(&slice.header, &slice.sps, start);
            order.is_ok_and(|order| order < self.sequence.prev_tid0_poc)
        })
    }

    fn forget_references(&mut self) {
        self.dpb.unmark_all_references();
        self.dpb.cleanup_unused();
    }

    /// Does for a picture what the decoder will do, without samples. `None` if its header can't be
    /// read or is nonsense.
    fn enter(&mut self, open: &Open, start: Start, picture: &mut Picture) -> Option<()> {
        let slice = open.first.as_ref()?;
        let (sps, mut header) = (&slice.sps, slice.header.clone());
        header.poc = self.sequence.order_count(&header, sps, start).ok()?;
        let (sps_at, pps_at, doubtful) = slice.sets;
        let begins = start.new_sequence || start.ends_another;
        let other_sps = self.sets.last().is_some_and(|last| last.sps != sps_at);
        let restarts = !begins && (other_sps || self.ended);
        self.ended = false;
        let lost_start = self.sequence.contradicts(open.kind, header.poc, restarts);
        if lost_start {
            self.forget_references();
        }
        if lost_start {
            self.gaps.push(open.at);
            picture.restarts = true;
        }
        let references = mark_references(&header, sps, start, &self.dpb).ok()?;
        // The first picture behind an IDR picture names that alone, with the count 0. If that may be
        // what was lost, it must not be taken for the one before.
        let held = || self.dpb.pictures().iter().any(|p| p.is_reference());
        let like_first = open.unclear && references.all().eq([0]) && held();
        if like_first {
            self.forget_references();
            if !lost_start {
                self.gaps.push(open.at);
            }
            picture.restarts = true;
        }
        let same =
            |last: &SetsInForce| (last.sps, last.pps, last.doubtful) == (sps_at, pps_at, doubtful);
        if !self.sets.last().is_some_and(same) {
            self.sets.push(SetsInForce {
                at: open.at,
                sps: sps_at,
                pps: pps_at,
                doubtful,
            });
        }

        let limits = OutputLimits::from_sps(sps);
        if picture.restarts {
            // That is for the picture to say that starts the sequence, so not if that was lost.
            let discards = begins && header.discards_prior_pictures();
            self.output.start_new_sequence(discards);
        } else {
            let held = self.dpb.pictures().iter().filter(|p| p.is_reference());
            let held: Vec<i32> = held.map(|p| p.poc).collect();
            self.output
                .before_picture(&limits, held.len(), |poc| held.contains(&poc));
        }
        let missing = missing_references(&references, &self.dpb);
        for (poc, status) in missing {
            self.hold(poc, status, Some(Flaw::Missing));
        }
        // It may have been missing for an earlier picture already.
        let used = |poc: &i32| {
            let used = references.st_curr_before.iter();
            let mut used = used.chain(&references.st_curr_after);
            used.any(|p| p == poc) || references.lt_curr.contains(poc)
        };
        let mut held = self.dpb.pictures().iter();
        picture.lost_references =
            held.any(|p| p.flaw.is_some() && p.is_reference() && used(&p.poc));
        self.hold(header.poc, PictureReferenceStatus::ShortTerm, None);
        self.dpb.cleanup_unused();
        self.sequence
            .end_picture(open.kind, open.temporal_id, header.poc);
        let number = self.pictures.len();
        let waits = header.pic_output_flag.then_some((header.poc, number));
        self.output.after_picture(&limits, waits);

        picture.poc = Some(header.poc);
        picture.keyframe = open.kind.is_irap();
        picture.reference = is_reference(open.kind, open.temporal_id, sps);
        picture.headless = false;
        picture.reorder = sps.sps_max_num_reorder_pics as usize;
        // Until the queue lets it out.
        picture.shown = false;
        Some(())
    }

    /// Puts a picture without samples into the picture buffer.
    fn hold(&mut self, poc: i32, status: PictureReferenceStatus, flaw: Option<Flaw>) {
        let none = || PixelData::U8(Vec::new());
        let mut picture = DecodedPicture::new(none(), none(), none(), 0, 0, poc);
        picture.flaw = flaw;
        picture.mark(status);
        self.dpb.insert(Arc::new(picture));
    }

    fn finish(mut self, stream_end: usize) -> Result<VideoIndex, VideoError> {
        self.close();
        let Some((sps, frame_rate)) = &self.format else {
            return Err(if self.sps.is_empty() {
                VideoError::NotVideo("no HEVC sequence parameter set".into())
            } else if self.pictures.is_empty() {
                VideoError::NotVideo("the stream holds no pictures".into())
            } else {
                VideoError::Damaged {
                    frame: None,
                    reason: "no slice header can be read".into(),
                }
            });
        };
        self.output.output_all();
        while let Some(number) = self.output.pop() {
            self.pictures[number].shown = true;
        }
        let shown: Vec<&Picture> = self.pictures.iter().filter(|p| p.shown).collect();
        if shown.is_empty() {
            return Err(VideoError::NotVideo("the stream shows no pictures".into()));
        }
        if u32::try_from(shown.len()).is_err() {
            return Err(VideoError::Unsupported("more than 2^32 pictures".into()));
        }
        let ends = shown.iter().skip(1).map(|picture| picture.start);
        let ends = ends.chain([stream_end]);
        // What comes before the first one that is shown is in its unit.
        let mut offset = self.pictures[0].start;
        let mut units = Vec::with_capacity(shown.len());
        for ((picture, end), display_index) in
            shown.iter().zip(ends).zip(display_order(&self.pictures))
        {
            units.push(AccessUnit {
                offset,
                len: end - offset,
                display_index,
                keyframe: picture.keyframe,
                reference: picture.reference,
                headless: picture.headless,
                lost_references: [picture.lost_references; 2],
            });
            offset = end;
        }
        let hidden = self.pictures.iter().filter(|p| !p.shown);
        Ok(VideoIndex {
            codec: VideoCodec::Hevc,
            width: sps.cropped_width(),
            height: sps.cropped_height(),
            frame_rate: *frame_rate,
            color: color(sps),
            interlaced: false,
            bit_depth: sps.bit_depth_luma,
            chroma: match sps.chroma_format_idc {
                3 => ChromaFormat::Yuv444,
                _ => ChromaFormat::Yuv420,
            },
            segments: plan(&units),
            units,
            headers: Headers::Hevc(StreamState {
                sets: self.sets,
                gaps: self.gaps,
                hidden: hidden.map(|p| p.at).collect(),
                first_shown: shown[0].at,
                last_slice: self.last_slice,
                coded: self.coded,
                left_out: self.left_out,
                trailer: self.trailer,
            }),
        })
    }
}

fn unsupported(what: &str) -> VideoError {
    VideoError::Unsupported(format!("HEVC {what}"))
}

fn color(sps: &Sps) -> ColorInfo {
    ColorInfo {
        matrix: Matrix::from_code(sps.vui.matrix_coeffs),
        full_range: sps.vui.video_full_range_flag,
    }
}

/// slice_pic_parameter_set_id.
fn pps_id(body: &[u8], kind: NalUnitType) -> Option<u32> {
    // No id is so long that there could be emulation prevention in front of its end.
    let mut reader = BitstreamReader::new(&body[..body.len().min(8)]);
    reader.read_bits(if kind.is_irap() { 2 } else { 1 }).ok()?;
    reader.read_ue().ok()
}

/// Frames per second in lowest terms, of the length of a clock tick and the ticks per second.
fn frame_rate((den, num): (u32, u32)) -> Option<Rational> {
    let (mut a, mut b) = (num, den);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    (num > 0 && den > 0).then(|| Rational {
        num: num / a,
        den: den / a,
    })
}

/// Where each picture that is shown is shown: by its order count within its sequence. Whatever the
/// order counts are, this is a permutation of `0..` the number of them.
///
/// Damage can hide that a sequence starts, and then the counts of two would be mixed. So one also
/// starts at a picture with more frames before it in decoding order and behind it in display order
/// than there may be.
fn display_order(pictures: &[Picture]) -> Vec<u32> {
    let mut sequences = vec![0u32; pictures.len()];
    let mut sequence = 0;
    // The highest order counts of the sequence so far, from the highest on.
    let mut highest: Vec<i32> = Vec::with_capacity(MAX_REORDER + 2);
    let mut after_headless = false;
    for (n, picture) in pictures.iter().enumerate() {
        // Without a sign of loss, only what no stream may do counts: some understate the number.
        let allowed = if picture.lost_references || after_headless {
            picture.reorder
        } else {
            MAX_REORDER
        };
        let mixed = highest.get(allowed).zip(picture.poc);
        if picture.restarts || mixed.is_some_and(|(&high, poc)| high > poc) {
            sequence += 1;
            highest.clear();
        }
        sequences[n] = sequence;
        if let Some(poc) = picture.poc {
            let place = highest.partition_point(|&high| high >= poc);
            highest.insert(place, poc);
            highest.truncate(MAX_REORDER + 1);
        }
        after_headless = picture.headless;
    }

    // Twice the order count, which leaves room for pictures without one in between.
    let mut order: Vec<(u32, i64, u32)> = Vec::with_capacity(pictures.len());
    // The last picture that has one.
    let mut counted = 0;
    for (n, picture) in pictures.iter().enumerate() {
        let place = match picture.poc {
            Some(poc) => {
                counted = n;
                2 * i64::from(poc)
            }
            None if picture.shown => place_of_headless(pictures, &sequences, n, counted),
            None => continue,
        };
        if picture.shown {
            order.push((sequences[n], place, order.len() as u32));
        }
    }
    order.sort_unstable();
    let mut display = vec![0; order.len()];
    for (frame, (_, _, unit)) in order.into_iter().enumerate() {
        display[unit as usize] = frame as u32;
    }
    display
}

/// Where picture `n`, whose order count is unknown, is shown: where the order counts around it leave
/// one out, or else right before the next reference picture. `counted` is the last picture before it
/// with an order count, however many there are in between that have none.
fn place_of_headless(pictures: &[Picture], sequences: &[u32], n: usize, counted: usize) -> i64 {
    // Pictures further away in decoding order are shown further away, too.
    let before = (counted + 1).saturating_sub(2 * MAX_REORDER)..(counted + 1).min(n);
    let after = n + 1..pictures.len().min(n + 2 * MAX_REORDER + 1);
    let poc = |i: usize| {
        let same = sequences[i] == sequences[n];
        pictures[i].poc.filter(|_| same).map(i64::from)
    };
    let mut counts: Vec<i64> = before.filter_map(poc).collect();
    let Some(&before) = counts.iter().max() else {
        return i64::MIN;
    };
    counts.extend(after.clone().filter_map(poc));
    counts.sort_unstable();
    counts.dedup();
    let step = counts.windows(2).map(|w| w[1] - w[0]).min().unwrap_or(1);
    let gaps = counts.windows(2).filter(|w| w[1] - w[0] >= 2 * step);
    let nearest = gaps.map(|w| w[0]).min_by_key(|poc| (poc - before).abs());
    let nearest = nearest.filter(|poc| (poc - before).abs() <= MAX_REORDER as i64 * step);
    // Otherwise it can only be last of what comes before the next reference picture.
    let later = after.filter(|&i| pictures[i].reference);
    let next = later.filter_map(poc).find(|poc| *poc > before);
    let last = counts
        .iter()
        .rfind(|&&poc| next.is_none_or(|next| poc < next));
    2 * nearest.or(last.copied()).unwrap_or(before) + 1
}
