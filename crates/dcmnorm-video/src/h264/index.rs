//! The index of an H.264 stream: its pictures, their display order and where decoding can start.
//!
//! It reads the headers alone, but keeps the decoder's own picture buffer, with pictures that have
//! no samples. So it knows at every picture what the decoder will know there.

mod cut;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::buffer::Coming;
use super::decode::{
    check_supported, find_start_code, has_mmco5, parse_nal_bytes, parse_pps, parse_slice_header,
    parse_sps, recovery_points, remove_emulation_prevention, BitstreamReader, DecodedPicture, Dpb,
    DpbState, Motion, NalUnit, NalUnitType, PictureMeta, PictureStructure, Pps, RecoveryPoint,
    SliceHeader, SliceType, Sps,
};
use super::video_error;
use crate::segment::{plan, AccessUnit};
use crate::{ChromaFormat, ColorInfo, Headers, Limits, Matrix, Rational};
use crate::{VideoCodec, VideoError, VideoIndex};

/// What a decoder needs to know to start at a keyframe, besides the stream itself.
///
/// For the same samples as from the start of the stream it takes three things:
///
/// - the parameter sets in force. A set holds until another one with its id replaces it, so it can
///   stand anywhere before the picture. `sets` says where; the decoder doesn't keep count itself.
/// - the numbers that a picture's order count and the gaps in frame_num are worked out from:
///   prevPicOrderCntMsb and prevPicOrderCntLsb, the frame_num and FrameNumOffset of the picture
///   before, and PrevRefFrameNum.
/// - which reference pictures are held, by structure, frame_num, order counts and long-term index.
///   Those that came before the keyframe must not be used any more, as the recovery point promises,
///   but they still take up places in the reference lists and in the sliding window. Without them
///   an index into a list could mean another picture, and a broken promise would go unnoticed.
///
/// The latter two are the decoder's [`DpbState`] right before the keyframe. Nothing else goes from
/// one picture to the next but samples and motion, and those only through the reference lists.
///
/// An IDR picture forgets all of it, so it has no entry in `starts`. Neither has the first picture
/// of a stream, which nothing comes before.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct StreamState {
    /// In stream order, one entry for each change.
    sets: Vec<SetsInForce>,
    /// The keyframes that are no IDR pictures, by their unit, and what is held before them.
    starts: Vec<(u32, DpbState)>,
    /// For each unit, where the first readable slice of each of its pictures is: of a frame, or of
    /// one or both fields. The decoder starts a picture nowhere else. 0 for none, as no slice can
    /// be at the start of a stream.
    pictures: Vec<[usize; 2]>,
    /// Position of the last readable slice of the stream.
    last_slice: usize,
    /// The size in samples that all pictures are decoded at, which the frames are cut out of.
    pub(crate) coded: (u32, u32),
    /// See [`Dpb::long_terms`].
    pub(super) long_terms: bool,
    /// What the decoder would not see in a unit itself, in the order of the units.
    marks: Vec<(u32, Mark)>,
}

/// What the index found out about a unit from what is around it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Mark {
    /// The first field of the frame can't be read. The one that can is the second.
    FirstFieldLost,
    /// The second field can't be read.
    SecondFieldLost,
    /// Its fields come in the other order than usual, and may be of two frames.
    DoubtfulPair,
    /// What can't be read calls itself an IDR picture.
    IdrLost,
    /// And this is a whole picture that calls itself a reference.
    ReferenceLost,
    /// The pictures before it are not those that it was made behind: its recovery point message says
    /// so, or an IDR picture was lost between them.
    BrokenLink,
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

    /// What is held before unit `unit`, a keyframe; `None` for nothing.
    pub(super) fn held_before(&self, unit: u32) -> Option<&DpbState> {
        let found = self.starts.binary_search_by_key(&unit, |(n, _)| *n);
        found.ok().map(|i| &self.starts[i].1)
    }

    /// Whether the slice at `at` is the first readable one of a picture of unit `unit`.
    pub(super) fn starts_picture(&self, unit: u32, at: usize) -> bool {
        self.pictures
            .get(unit as usize)
            .is_some_and(|p| p.contains(&at))
    }

    /// Whether the slice at `at` is the last readable one. Something that is no video may follow.
    pub(super) fn is_last(&self, at: usize) -> bool {
        at == self.last_slice
    }

    pub(super) fn is_marked(&self, unit: u32, mark: Mark) -> bool {
        let from = self.marks.partition_point(|(n, _)| *n < unit);
        let of_unit = self.marks[from..].iter().take_while(|(n, _)| *n == unit);
        of_unit.into_iter().any(|(_, m)| *m == mark)
    }
}

/// How much of a slice is enough for nearly every header. The rest is only read if it isn't.
const HEADER_BYTES: usize = 512;
/// No stream may show more frames than this after one that was decoded behind them (MaxDpbFrames).
const MAX_REORDER: usize = 16;
/// So many references may be noted down for the keyframes of a stream, and one more for so many
/// bytes of it. A stream of tiny pictures could make the index many times its own size otherwise.
const HELD_ANYWAY: usize = 1024;
const BYTES_PER_HELD: usize = 8;
/// No parameter set is longer: a few hundred numbers of at most 63 bits, and one byte in three to
/// keep start codes out. What comes behind may be endless, and would be read for each segment.
const MAX_SET_BYTES: usize = 12 << 10;
const BASELINE: u8 = 66;
const EXTENDED: u8 = 88;

/// Where a NAL unit is.
#[derive(Clone, Copy)]
pub(super) struct NalAt<'a> {
    /// Position of its start code.
    pub(super) at: usize,
    /// The length of that.
    start_code: usize,
    /// From its header byte on, without the zeros behind it.
    bytes: &'a [u8],
}

impl<'a> NalAt<'a> {
    /// The unit that starts at or behind `from`.
    pub(super) fn find(stream: &'a [u8], from: usize) -> Option<NalAt<'a>> {
        let (start, at) = find_start_code(stream, from)?;
        let end = find_start_code(stream, start).map_or(stream.len(), |(_, next)| next);
        let bytes = without_zeros(&stream[start..end]);
        Some(NalAt {
            at,
            start_code: start - at,
            bytes,
        })
    }

    /// The parameter set at `at`, as far as it can matter, without a look at what is behind that.
    pub(super) fn find_set(stream: &'a [u8], at: usize) -> Option<NalAt<'a>> {
        // Its start code may have three zeros.
        let end = at.saturating_add(4 + MAX_SET_BYTES).min(stream.len());
        let nal = NalAt::find(&stream[..end], at)?;
        (nal.at == at).then(|| nal.as_set())
    }

    /// Of a parameter set, as much as can matter.
    fn as_set(&self) -> NalAt<'a> {
        let end = self.bytes.len().min(MAX_SET_BYTES);
        NalAt {
            bytes: without_zeros(&self.bytes[..end]),
            ..*self
        }
    }

    /// Behind its last byte.
    fn end(&self) -> usize {
        self.at + self.start_code + self.bytes.len()
    }

    pub(super) fn parse(&self) -> Option<NalUnit<'a>> {
        parse_nal_bytes(self.bytes)
    }

    /// nal_ref_idc and nal_unit_type.
    pub(super) fn header(&self) -> Option<(u8, u8)> {
        let header = *self.bytes.first()?;
        Some((header >> 5 & 3, header & 0x1F))
    }

    /// The forbidden bit in its header says that it is damaged.
    fn is_forbidden(&self) -> bool {
        self.bytes.first().is_some_and(|header| header & 0x80 != 0)
    }

    fn body(&self) -> &'a [u8] {
        self.bytes.get(1..).unwrap_or(&[])
    }
}

fn without_zeros(bytes: &[u8]) -> &[u8] {
    let zeros = bytes.iter().rev().take_while(|&&b| b == 0).count();
    &bytes[..bytes.len() - zeros]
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
    build(stream, limits, false)
}

/// The index as one single segment, with what is held before every unit, which the decoder compares
/// with what it holds itself. Only the tests and the conformance script have use for that.
#[doc(hidden)]
pub fn index_with_all_states(stream: &[u8], limits: &Limits) -> Result<VideoIndex, VideoError> {
    let mut index = build(stream, limits, true)?;
    let all = 0..index.frame_count();
    index.segments = vec![crate::Segment {
        units: all.clone(),
        frames: all,
    }];
    Ok(index)
}

fn build(stream: &[u8], limits: &Limits, every_state: bool) -> Result<VideoIndex, VideoError> {
    let mut indexer = Indexer {
        every_state,
        held: if every_state {
            usize::MAX
        } else {
            HELD_ANYWAY + stream.len() / BYTES_PER_HELD
        },
        limits,
        several_slices: has_several_slices(stream),
        sps: BTreeMap::new(),
        pps: BTreeMap::new(),
        pending: None,
        delimited: false,
        redundant: None,
        ended: false,
        subset: false,
        last_kind: 0,
        recovery: None,
        current: None,
        headless: None,
        dpb: Dpb::new(0),
        counts: BTreeSet::new(),
        first_field: None,
        leading_parity: None,
        field_distance: 1,
        after_headless: false,
        units: Vec::new(),
        state: StreamState {
            sets: Vec::new(),
            starts: Vec::new(),
            pictures: Vec::new(),
            last_slice: 0,
            coded: (0, 0),
            long_terms: false,
            marks: Vec::new(),
        },
        format: None,
        checked: None,
        interlaced: false,
    };
    for nal in nal_units(stream) {
        indexer.take(nal)?;
    }
    indexer.finish(stream.len())
}

/// Whether most pictures at the start of the stream have more than one slice. That tells what a
/// slice is whose header can't be read.
fn has_several_slices(stream: &[u8]) -> bool {
    let slices = nal_units(stream).filter(|nal| matches!(nal.header(), Some((_, 1 | 5))));
    let (mut all, mut later) = (0, 0);
    for nal in slices.take(64) {
        all += 1;
        // A first_mb_in_slice of 0 is a single bit, 1.
        later += u32::from(nal.body().first().is_some_and(|b| b & 0x80 == 0));
    }
    4 * later > all
}

/// A parameter set as last sent.
struct Stored<'a, T> {
    at: usize,
    body: &'a [u8],
    set: T,
    /// A set was sent since that can't be read, and it may have been this one.
    doubtful: bool,
}

/// Takes in a parameter set. `None` for one that can't be read; `id` is its id if that can be.
fn store<'a, T>(
    table: &mut BTreeMap<u32, Stored<'a, T>>,
    nal: &NalAt<'a>,
    id: Option<u32>,
    set: Option<T>,
) {
    let known = id.filter(|id| table.contains_key(id));
    match (id, set) {
        (Some(id), Some(set)) => {
            let body = nal.body();
            match table.get_mut(&id) {
                // Most streams repeat theirs before every keyframe.
                Some(old) if old.body == body => old.doubtful = false,
                _ => {
                    let at = nal.at;
                    let doubtful = false;
                    let new = Stored {
                        at,
                        body,
                        set,
                        doubtful,
                    };
                    table.insert(id, new);
                }
            }
        }
        _ => {
            for (id, old) in table {
                old.doubtful |= known.is_none_or(|known| known == *id);
            }
        }
    }
}

struct StoredPps {
    sps_id: u32,
    /// `None` for one with slice groups, which we don't support.
    pps: Option<Arc<Pps>>,
}

/// A slice with a readable header.
struct Slice {
    header: SliceHeader,
    idr: bool,
    ref_idc: u8,
    sps: Arc<Sps>,
    /// Positions of the two sets, and whether one is doubtful.
    sets: (usize, usize, bool),
}

impl Slice {
    fn is_followed_by(&self, next: &Slice) -> bool {
        starts_picture(
            (&self.header, self.idr, self.ref_idc),
            (&next.header, next.idr, next.ref_idc),
        )
    }

    /// Whether `redundant` is a slice of the same picture in its redundant form, which may have
    /// other parameter sets.
    fn has_redundant(&self, redundant: &Slice) -> bool {
        !has_other_numbers(
            (&self.header, self.idr, self.ref_idc),
            (&redundant.header, redundant.idr, redundant.ref_idc),
        )
    }
}

/// Whether the slice `b` starts another picture than the one that `a` is of (7.4.1.2.4). Each has
/// its header, whether it is of an IDR picture, and its nal_ref_idc.
pub(super) fn starts_picture(a: (&SliceHeader, bool, u8), b: (&SliceHeader, bool, u8)) -> bool {
    a.0.pic_parameter_set_id != b.0.pic_parameter_set_id || has_other_numbers(a, b)
}

/// The same, whatever parameter sets they have.
fn has_other_numbers(
    (a, a_idr, a_ref_idc): (&SliceHeader, bool, u8),
    (b, b_idr, b_ref_idc): (&SliceHeader, bool, u8),
) -> bool {
    a.frame_num != b.frame_num
        || a.field_pic_flag != b.field_pic_flag
        || a.bottom_field_flag != b.bottom_field_flag
        || (a_ref_idc == 0) != (b_ref_idc == 0)
        || a.pic_order_cnt_lsb != b.pic_order_cnt_lsb
        || a.delta_pic_order_cnt_bottom != b.delta_pic_order_cnt_bottom
        || a.delta_pic_order_cnt != b.delta_pic_order_cnt
        || a_idr != b_idr
        || a.idr_pic_id != b.idr_pic_id
}

enum Read {
    Slice(Box<Slice>),
    /// Of a redundant picture, which is never decoded.
    Redundant(Box<Slice>),
    /// With first_mb_in_slice, if that much can be read.
    Unreadable(Option<u32>),
}

/// A picture, field or frame, whose slices are still coming in.
struct Open {
    /// Where its unit starts if it is the first of one.
    start: usize,
    /// Position of its first slice, readable or not.
    at: usize,
    /// Its first readable slice, and where that is.
    first: Option<(usize, Slice)>,
    /// first_mb_in_slice of the latest slice.
    last_mb: u32,
    /// It has a slice with a first_mb_in_slice of 0.
    has_start: bool,
    /// It has I slices only, and all can be read.
    intra: bool,
    /// A slice that can't be read calls itself one of an IDR picture.
    idr: bool,
    /// And one of a reference.
    reference: bool,
    /// It comes behind the end of a sequence, so it must be an IDR picture.
    starts: bool,
    recovery: Option<RecoveryPoint>,
}

/// A frame, two fields of one, or a field whose other one is missing.
struct Unit {
    start: usize,
    /// The order count within its period.
    poc: i32,
    /// An IDR picture or one with memory management operation 5: the order counts start over.
    restarts: bool,
    keyframe: bool,
    reference: bool,
    headless: bool,
    lost_references: bool,
    /// How many frames may be shown after it that were decoded before it.
    reorder: usize,
}

/// The first field of a frame, while the second may still come.
struct FirstField {
    bottom: bool,
    poc: i32,
    frame_num: u32,
    reference: bool,
}

/// What all pictures of a stream must have in common, as we give out one size and one format.
struct Format {
    coded: (u32, u32),
    sps: Arc<Sps>,
}

struct Indexer<'a> {
    limits: &'a Limits,
    /// Note down what is held before every unit, not only before keyframes.
    every_state: bool,
    /// How many more references may be noted down.
    held: usize,
    /// See [`has_several_slices`].
    several_slices: bool,
    sps: BTreeMap<u32, Stored<'a, Arc<Sps>>>,
    pps: BTreeMap<u32, Stored<'a, StoredPps>>,
    /// Where the headers start that belong to the next picture.
    pending: Option<usize>,
    /// One of them can't be in the middle of a picture.
    delimited: bool,
    /// A slice of a redundant picture that isn't the one before it. Either that picture still
    /// comes, out of order, or it was lost or looks like a redundant one itself.
    redundant: Option<Open>,
    /// A sequence ended, and no picture has started since.
    ended: bool,
    /// There was a subset SPS, which other views and depth have.
    subset: bool,
    /// The type of the NAL unit before.
    last_kind: u8,
    recovery: Option<RecoveryPoint>,
    current: Option<Open>,
    /// A picture behind `current` of which no slice can be read so far.
    headless: Option<Open>,
    dpb: Dpb,
    /// The order counts of the top and bottom fields (`true`) since they started over.
    counts: BTreeSet<(bool, i32)>,
    first_field: Option<FirstField>,
    /// Which field came first in the last whole pair of references: `true` for the bottom one. Until
    /// there is one, that of the first frame or pair whose fields have an order.
    leading_parity: Option<bool>,
    /// And how much later the order count of the second was.
    field_distance: i32,
    /// The unit before is headless.
    after_headless: bool,
    units: Vec<Unit>,
    state: StreamState,
    format: Option<Format>,
    /// Position of the SPS that was last compared with `format`.
    checked: Option<usize>,
    interlaced: bool,
}

impl<'a> Indexer<'a> {
    fn take(&mut self, nal: NalAt<'a>) -> Result<(), VideoError> {
        let Some((ref_idc, kind)) = nal.header() else {
            return Ok(());
        };
        let last_kind = std::mem::replace(&mut self.last_kind, kind);
        match kind {
            1..=5 => return self.slice(&nal, ref_idc, kind),
            // Out of place, these are slices with a changed bit in front, and maybe of an IDR
            // picture, whose loss the numbers of the pictures behind it may not show.
            13 if !matches!(last_kind, 7 | 13) => return self.slice(&nal, ref_idc, kind),
            21 if !self.subset => return self.slice(&nal, ref_idc, kind),
            6 => {
                self.head(nal.at, true);
                let rbsp = remove_emulation_prevention(nal.body());
                let points = recovery_points(&rbsp).unwrap_or_default();
                self.recovery = points.last().copied().or(self.recovery);
            }
            7 => {
                self.head(nal.at, true);
                self.store_sps(&nal.as_set());
            }
            8 => {
                self.head(nal.at, true);
                self.store_pps(&nal.as_set());
            }
            // An access unit delimiter comes first, so a message before it was for another picture.
            9 => {
                self.head(nal.at, true);
                self.recovery = None;
            }
            // A prefix for the slice behind it, which any slice may have (MVC, SVC).
            14 => self.head(nal.at, false),
            // The end of a sequence or of the stream.
            10 | 11 => {
                self.ended = true;
                self.delimited = true;
            }
            15..=18 => {
                self.subset |= kind == 15;
                self.head(nal.at, true);
            }
            // Filler data, auxiliary pictures and the other views of MVC
            // belong to the picture before them.
            _ => {}
        }
        Ok(())
    }

    fn head(&mut self, at: usize, delimits: bool) {
        self.pending.get_or_insert(at);
        self.delimited |= delimits;
    }

    fn store_sps(&mut self, nal: &NalAt<'a>) {
        let rbsp = remove_emulation_prevention(nal.body());
        // Cropped to nothing, it is damaged.
        let sps = parse_sps(&rbsp).ok();
        let sps = sps.filter(|sps| sps.width() > 0 && sps.height() > 0 && !nal.is_forbidden());
        let id = rbsp.get(3..).and_then(|rest| read_ue(rest, 0));
        store(&mut self.sps, nal, id, sps.map(Arc::new));
    }

    fn store_pps(&mut self, nal: &NalAt<'a>) {
        let rbsp = remove_emulation_prevention(nal.body());
        let (id, sps_id) = (read_ue(&rbsp, 0), read_ue(&rbsp, 1));
        // The scaling lists depend on the SPS, but not on the one that is there now.
        let set = match (parse_pps(&rbsp, None), sps_id) {
            (Ok(pps), Some(sps_id)) => Some(StoredPps {
                sps_id,
                pps: Some(Arc::new(pps)),
            }),
            (Err(reason), Some(sps_id)) if reason.contains("slice groups") => {
                // In other profiles it is damaged, and one that could be read is better.
                let sps = self.sps.get(&sps_id);
                let allowed = sps.is_none_or(|sps| may_have_slice_groups(&sps.set));
                let first = !id.is_some_and(|id| self.pps.contains_key(&id));
                (allowed || first).then_some(StoredPps { sps_id, pps: None })
            }
            _ => None,
        };
        let set = set.filter(|_| !nal.is_forbidden());
        store(&mut self.pps, nal, id, set);
    }

    fn slice(&mut self, nal: &NalAt<'a>, ref_idc: u8, kind: u8) -> Result<(), VideoError> {
        let read = self.read_slice(nal, ref_idc, kind)?;
        if let Read::Redundant(slice) = read {
            let of = |open: &Option<Open>| {
                let first = open.as_ref().and_then(|open| open.first.as_ref());
                first.is_some_and(|(_, first)| first.has_redundant(&slice))
            };
            let known = of(&self.redundant) || self.redundant.is_none() && of(&self.current);
            if !known {
                self.close_redundant();
                let mut open = self.unreadable(nal.at, ref_idc, kind);
                open.first = Some((nal.at, *slice));
                self.redundant = Some(open);
            }
            return Ok(());
        }
        let mut begin = None;
        if let Read::Slice(slice) = &read {
            let of = |open: &mut Open| {
                let first = open.first.as_ref();
                first.is_some_and(|(_, first)| slice.has_redundant(first))
            };
            if let Some(open) = self.redundant.take_if(of) {
                begin = Some((open.start, open.at));
                self.recovery = self.recovery.or(open.recovery);
                self.ended |= open.starts;
            }
        }
        self.close_redundant();
        let slice = match read {
            Read::Slice(slice) => *slice,
            Read::Unreadable(first_mb) => {
                let open = self.headless.is_some() || self.current.is_some();
                if open && self.several_slices && !self.delimited && first_mb != Some(0) {
                    if let Some(headless) = &mut self.headless {
                        headless.idr |= kind == 5;
                        headless.reference |= ref_idc > 0;
                        self.pending = None;
                    } else if let Some(current) = &mut self.current {
                        current.intra = false;
                        self.pending = None;
                    }
                    return Ok(());
                }
                self.close_headless();
                self.headless = Some(self.unreadable(nal.at, ref_idc, kind));
                return Ok(());
            }
            Read::Redundant(_) => return Ok(()),
        };
        self.state.last_slice = nal.at;
        self.state.long_terms |= uses_long_terms(&slice.header);
        let (start, at) = begin.unwrap_or((self.pending.unwrap_or(nal.at), nal.at));
        self.pending = None;
        let delimited = std::mem::take(&mut self.delimited);

        let first_mb = slice.header.first_mb_in_slice;
        let intra = slice.header.slice_type == SliceType::I;
        let same = self.current.as_mut().filter(|open| {
            // Parameter sets can't change within a picture.
            let same = matches!(&open.first, Some((_, first))
                if !first.is_followed_by(&slice) && first.sets == slice.sets);
            // The same numbers again, 16 or more frames later: those in between are gone.
            same && !(first_mb == 0 && open.has_start)
        });
        if let Some(open) = same {
            if self.headless.is_none() || first_mb > open.last_mb {
                // What looked like a picture in between was a slice of this one.
                let unreadable = self.headless.take().is_some();
                if first_mb < open.last_mb && may_have_any_slice_order(&slice.sps) {
                    return Err(unsupported("arbitrary slice order"));
                }
                open.last_mb = first_mb;
                open.has_start |= first_mb == 0;
                open.intra &= intra && !unreadable;
                // A message that came between its slices is out of place, and not for the next.
                self.recovery = None;
                return Ok(());
            }
        }

        self.close_current();
        // The first slices of this picture may be the ones that can't be read.
        let headless = self.headless.take_if(|_| first_mb > 0 && !delimited);
        self.close_headless();
        self.current = Some(match headless {
            Some(open) => Open {
                first: Some((nal.at, slice)),
                last_mb: first_mb,
                ..open
            },
            None => Open {
                start,
                at,
                first: Some((nal.at, slice)),
                last_mb: first_mb,
                has_start: first_mb == 0,
                intra,
                idr: false,
                reference: false,
                starts: std::mem::take(&mut self.ended),
                recovery: self.recovery.take(),
            },
        });
        Ok(())
    }

    /// A picture that starts with the slice at `at`, which can't be read.
    fn unreadable(&mut self, at: usize, ref_idc: u8, kind: u8) -> Open {
        let ended = std::mem::take(&mut self.ended);
        self.delimited = false;
        Open {
            start: self.pending.take().unwrap_or(at),
            at,
            first: None,
            last_mb: 0,
            has_start: true,
            intra: false,
            idr: kind == 5 || ended,
            reference: ref_idc > 0,
            starts: ended,
            recovery: self.recovery.take(),
        }
    }

    /// Its picture never came, so there was a picture that can't be read.
    fn close_redundant(&mut self) {
        if let Some(open) = self.redundant.take() {
            self.close_headless();
            let first = None;
            self.headless = Some(Open { first, ..open });
            self.close_headless();
        }
    }

    /// Reads a slice header with the parameter sets that hold at its position.
    fn read_slice(&mut self, nal: &NalAt<'a>, ref_idc: u8, kind: u8) -> Result<Read, VideoError> {
        // Only the Extended profile has data partitions and SP and SI slices. A changed bit can
        // make such a one of an ordinary slice, and that must not cost the other pictures.
        let extended = |sps: &Sps| sps.profile_idc == EXTENDED;
        if matches!(kind, 2..=4) && self.sps.values().any(|sps| extended(&sps.set)) {
            return Err(unsupported("data partitioning"));
        }
        let body = nal.body();
        let mut length = HEADER_BYTES.min(body.len());
        loop {
            let rbsp = remove_emulation_prevention(&body[..length]);
            let first_mb = read_ue(&rbsp, 0);
            let sets = read_ue(&rbsp, 2).and_then(|id| {
                let pps = self.pps.get(&id)?;
                Some((pps, self.sps.get(&pps.set.sps_id)?))
            });
            let readable = matches!(kind, 1 | 5) && !nal.is_forbidden();
            let (true, Some((pps, sps))) = (readable, sets) else {
                return Ok(Read::Unreadable(first_mb));
            };
            check_supported(&sps.set).map_err(video_error)?;
            let Some(pps_set) = &pps.set.pps else {
                // The SPS may have come after the PPS.
                if may_have_slice_groups(&sps.set) {
                    return Err(unsupported("slice groups"));
                }
                return Ok(Read::Unreadable(first_mb));
            };
            let switching = read_ue(&rbsp, 1).is_some_and(|t| matches!(t, 3 | 4 | 8 | 9));
            if switching && extended(&sps.set) {
                return Err(unsupported("SP and SI slices"));
            }
            let nal_type = NalUnitType::from(if kind == 5 { 5 } else { 1 });
            let header = parse_slice_header(&rbsp, &sps.set, pps_set, nal_type, ref_idc).ok();
            // Behind the end the parser reads zeros. The macroblocks must come before that.
            let header = header.filter(|(_, reader)| reader.bits_remaining() > 0);
            if let Some((header, _)) = header {
                let redundant = header.redundant_pic_cnt > 0;
                let slice = Slice {
                    header,
                    idr: kind == 5,
                    ref_idc,
                    sps: Arc::clone(&sps.set),
                    sets: (sps.at, pps.at, sps.doubtful || pps.doubtful),
                };
                if redundant {
                    return Ok(Read::Redundant(Box::new(slice)));
                }
                self.check_format(&slice)?;
                return Ok(Read::Slice(Box::new(slice)));
            }
            if length == body.len() {
                return Ok(Read::Unreadable(first_mb));
            }
            length = body.len();
        }
    }

    /// Checks the SPS of a picture against the limits and against those before it.
    fn check_format(&mut self, slice: &Slice) -> Result<(), VideoError> {
        let (at, ..) = slice.sets;
        if self.checked == Some(at) {
            return Ok(());
        }
        let sps = &slice.sps;
        let (width, height) = (sps.width(), sps.height());
        let coded = coded_size(sps);
        self.limits.check((width, height), Some(coded))?;
        if let Some(Format {
            coded: first,
            sps: old,
        }) = &self.format
        {
            let changed = if *first != coded || (old.width(), old.height()) != (width, height) {
                "frame size"
            } else if old.bit_depth_luma_minus8 != sps.bit_depth_luma_minus8 {
                "bit depth"
            } else if old.chroma_format_idc != sps.chroma_format_idc {
                "chroma format"
            } else {
                ""
            };
            if !changed.is_empty() {
                let what = format!("a change of {changed} within a stream");
                return Err(VideoError::Unsupported(what));
            }
        } else {
            let sps = Arc::clone(sps);
            self.format = Some(Format { coded, sps });
        }
        self.interlaced |= !sps.frame_mbs_only_flag;
        self.checked = Some(at);
        Ok(())
    }

    /// Adds the picture without a readable slice to the units, and the one before it.
    fn close_headless(&mut self) {
        let Some(open) = self.headless.take() else {
            return;
        };
        self.close_current();
        // Fields come in pairs, so it is most likely the other one of the field before it.
        let second = self.first_field.take().is_some();
        // Then that unit is whole, and the next field starts another one.
        self.after_headless = !second;
        let unit = self.units.len() as u32 - u32::from(second);
        let reference = open.reference && !second;
        self.dpb.pass_unreadable(open.idr, reference);
        if reference {
            self.state.marks.push((unit, Mark::ReferenceLost));
        }
        if second {
            self.state.marks.push((unit, Mark::SecondFieldLost));
        }
        if open.idr {
            self.state.marks.push((unit, Mark::IdrLost));
        }
        if second {
            return;
        }
        self.state.pictures.push([0; 2]);
        self.units.push(Unit {
            start: open.start,
            poc: 0,
            restarts: false,
            keyframe: false,
            reference: true,
            headless: true,
            lost_references: false,
            reorder: 0,
        });
    }

    /// Adds the current picture to the units, and does to the picture buffer what decoding it
    /// will do.
    fn close_current(&mut self) {
        let Some(open) = self.current.take() else {
            return;
        };
        let Some((first_at, slice)) = open.first else {
            return;
        };
        let (header, sps) = (&slice.header, &slice.sps);
        let (sps_at, pps_at, doubtful) = slice.sets;
        let same =
            |last: &SetsInForce| (last.sps, last.pps, last.doubtful) == (sps_at, pps_at, doubtful);
        if !self.state.sets.last().is_some_and(same) {
            self.state.sets.push(SetsInForce {
                at: open.at,
                sps: sps_at,
                pps: pps_at,
                doubtful,
            });
        }

        let mmco5 = has_mmco5(&header.mmco_ops);
        let reference = slice.ref_idc > 0;
        let bottom = header.bottom_field_flag;
        let may_be_second = header.field_pic_flag && !slice.idr && !mmco5 && !open.starts;
        let second = match &self.first_field {
            Some(first) => {
                may_be_second
                    && first.bottom != bottom
                    && first.frame_num == header.frame_num
                    && first.reference == reference
            }
            // Behind a picture that can't be read, the field that usually comes second is the
            // other one of that.
            None => may_be_second && self.after_headless && self.leading_parity == Some(!bottom),
        };

        // Nothing but the order of their fields tells pictures apart that are no references. If they
        // start with the one that usually comes second, most likely the other one is missing. The
        // stream may change the order, but nobody can tell.
        let mut second = second;
        let first = self.first_field.as_ref().filter(|_| second && !reference);
        if let Some(first) = first.filter(|_| self.leading_parity == Some(bottom)) {
            let poc = self.dpb.compute_poc(sps, header, NalUnitType::Slice, 0);
            second = poc.wrapping_sub(first.poc) == self.field_distance;
            if second {
                let unit = self.units.len() as u32 - 1;
                self.state.marks.push((unit, Mark::DoubtfulPair));
            }
        }

        let promise = open.recovery.filter(|_| !second);
        let exact = promise.is_some_and(|p| p.recovery_frame_cnt == 0 && p.exact_match_flag);
        let mut keyframe = !second && (slice.idr || exact && open.intra);
        let mut broken = promise.is_some_and(|p| p.broken_link_flag) || open.starts && !slice.idr;
        let noted = keyframe || self.every_state && !second;
        if noted && !slice.idr && !self.units.is_empty() {
            let state = self.dpb.state();
            match self.held.checked_sub(state.len()) {
                Some(left) => {
                    self.held = left;
                    self.state.starts.push((self.units.len() as u32, state));
                }
                // Decoding can start before it instead.
                None => keyframe = false,
            }
        }

        let unit = self.units.len() as u32;
        let first_lost = second && self.first_field.is_none();
        if first_lost {
            let mark = (unit - 1, Mark::FirstFieldLost);
            self.state.marks.push(mark);
        }
        let coming = Coming {
            sps,
            header,
            idr: slice.idr,
            ref_idc: slice.ref_idc,
            second,
            first_lost,
            broken_link: broken,
            keyframe,
        };
        // Nothing to predict from has been seen yet.
        let nothing_before =
            self.dpb.prev_ref_frame_num().is_none() && !slice.idr && !second && !keyframe;
        // Its place in the picture buffer, without samples.
        let no_samples = PictureMeta {
            width: 0,
            height: 0,
            frame_num: 0,
            pic_order_cnt: 0,
            field_poc: [0; 2],
            mb_width: 0,
            is_intra: open.intra,
            structure: PictureStructure::Frame,
            chroma_422: false,
            sample_bytes: 1,
        };
        let entered = coming.enter(&mut self.dpb, &no_samples);
        // Between two restarts of the order counts each comes once (8.2.1).
        if slice.idr || broken {
            self.counts.clear();
        }
        let counts = |of: [i32; 2]| {
            let fields = [(false, of[0]), (true, of[1])].into_iter();
            fields.filter(|(b, _)| !header.field_pic_flag || *b == bottom)
        };
        let mut again = false;
        for count in counts(entered.field_poc) {
            again |= !self.counts.insert(count);
        }
        if again && !second {
            self.dpb.lose_all();
            broken = true;
        }
        if again && !second || mmco5 {
            self.counts.clear();
            self.counts.extend(counts(entered.meta.field_poc));
        }
        if broken {
            self.state.marks.push((unit, Mark::BrokenLink));
        }
        let (frame_num, pic_order_cnt) = (entered.meta.frame_num, entered.meta.pic_order_cnt);
        let [top, below] = entered.meta.field_poc;
        let none = Vec::new;
        let picture =
            DecodedPicture::new_complete(entered.meta, none(), none(), none(), Motion::default());
        coming.leave(&mut self.dpb, Arc::new(picture));

        let first = self.first_field.take();
        let before = self.units.last_mut().filter(|_| second);
        if let Some(unit) = before {
            unit.poc = if unit.headless {
                pic_order_cnt
            } else {
                unit.poc.min(pic_order_cnt)
            };
            unit.reference |= reference;
            unit.headless = false;
            if let Some(picture) = self.state.pictures.last_mut() {
                picture[1] = first_at;
            }
            if let Some(first) = first.filter(|_| reference || self.leading_parity.is_none()) {
                self.leading_parity = Some(first.bottom);
                self.field_distance = pic_order_cnt.wrapping_sub(first.poc);
            }
        } else {
            if self.leading_parity.is_none() && !header.field_pic_flag && top != below {
                self.leading_parity = Some(below < top);
                self.field_distance = below.wrapping_sub(top).wrapping_abs();
            }
            self.state.pictures.push([first_at, 0]);
            self.units.push(Unit {
                start: open.start,
                poc: pic_order_cnt,
                restarts: slice.idr || mmco5,
                keyframe,
                reference,
                headless: false,
                lost_references: entered.lost || nothing_before || broken,
                reorder: sps
                    .max_num_reorder_frames
                    .map_or(MAX_REORDER, |n| MAX_REORDER.min(n as usize)),
            });
            self.first_field = header.field_pic_flag.then_some(FirstField {
                bottom,
                poc: pic_order_cnt,
                frame_num,
                reference,
            });
        }
        self.after_headless = false;
    }

    fn finish(mut self, stream_end: usize) -> Result<VideoIndex, VideoError> {
        self.close_redundant();
        self.close_current();
        self.close_headless();
        let Some(Format { sps, coded }) = &self.format else {
            return Err(if self.sps.is_empty() {
                VideoError::NotVideo("no H.264 sequence parameter set".into())
            } else if self.units.is_empty() {
                VideoError::NotVideo("the stream holds no pictures".into())
            } else {
                VideoError::Damaged {
                    frame: None,
                    reason: "no slice header can be read".into(),
                }
            });
        };
        self.state.coded = *coded;
        if u32::try_from(self.units.len()).is_err() {
            return Err(VideoError::Unsupported("more than 2^32 pictures".into()));
        }
        let ends = self.units.iter().skip(1).map(|unit| unit.start);
        let ends = ends.chain([stream_end]);
        let units: Vec<AccessUnit> = self
            .units
            .iter()
            .zip(ends)
            .zip(display_order(&self.units))
            .map(|((unit, end), display_index)| AccessUnit {
                offset: unit.start,
                len: end - unit.start,
                display_index,
                keyframe: unit.keyframe,
                reference: unit.reference,
                headless: unit.headless,
                lost_references: [unit.lost_references; 2],
            })
            .collect();
        Ok(VideoIndex {
            codec: VideoCodec::H264,
            width: sps.width(),
            height: sps.height(),
            frame_rate: frame_rate(sps),
            color: color_of(sps),
            interlaced: self.interlaced,
            bit_depth: 8 + sps.bit_depth_luma_minus8 as u8,
            chroma: match sps.chroma_format_idc {
                0 => ChromaFormat::Grey,
                1 => ChromaFormat::Yuv420,
                _ => ChromaFormat::Yuv422,
            },
            segments: plan(&units),
            units,
            headers: Headers::H264(self.state),
        })
    }
}

/// The size that pictures are decoded at, or the largest number for more than that.
pub(super) fn coded_size(sps: &Sps) -> (u32, u32) {
    let fields = if sps.frame_mbs_only_flag { 1 } else { 2 };
    let samples = |units: u32, each: u32| units.saturating_add(1).saturating_mul(each);
    (
        samples(sps.pic_width_in_mbs_minus1, 16),
        samples(sps.pic_height_in_map_units_minus1, 16 * fields),
    )
}

/// Whether the picture makes long-term references, or drops them.
fn uses_long_terms(header: &SliceHeader) -> bool {
    let mut commands = header.mmco_ops.iter();
    header.long_term_reference_flag
        || commands.any(|&(op, of)| matches!((op, of), (2 | 3 | 6, _) | (4, 1..)))
}

fn unsupported(what: &str) -> VideoError {
    VideoError::Unsupported(format!("H.264 {what}"))
}

/// Baseline and Extended are the only profiles with slice groups.
fn may_have_slice_groups(sps: &Sps) -> bool {
    matches!(sps.profile_idc, BASELINE | EXTENDED)
}

/// Those two again, and not if the stream says that it keeps to Main as well.
fn may_have_any_slice_order(sps: &Sps) -> bool {
    matches!(sps.profile_idc, BASELINE | EXTENDED) && !sps.constraint_set1_flag
}

/// The ue(v) behind `skip` others at the start of `rbsp`.
fn read_ue(rbsp: &[u8], skip: usize) -> Option<u32> {
    // Three of them are never longer.
    let mut reader = BitstreamReader::new(&rbsp[..rbsp.len().min(32)]);
    for _ in 0..skip {
        reader.read_ue().ok()?;
    }
    let value = reader.read_ue().ok()?;
    (!reader.overrun()).then_some(value)
}

pub(super) fn color_of(sps: &Sps) -> ColorInfo {
    ColorInfo {
        matrix: Matrix::from_code(sps.matrix_coefficients),
        full_range: sps.video_full_range_flag,
    }
}

/// Frames per second in lowest terms. A clock tick is the time of a field (E.2.1).
fn frame_rate(sps: &Sps) -> Option<Rational> {
    let num = u64::from(sps.time_scale?);
    let den = 2 * u64::from(sps.num_units_in_tick?);
    let (mut a, mut b) = (num, den);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    if num == 0 || den == 0 {
        return None;
    }
    Some(Rational {
        num: u32::try_from(num / a).ok()?,
        den: u32::try_from(den / a).ok()?,
    })
}

/// Where each unit is shown: by its order count within its period. Whatever the order counts are,
/// this is a permutation of `0..units.len()`.
///
/// Damage can hide that a period ends, and then the counts of two would be mixed. So a period also
/// ends at a picture with more frames before it in decoding order and behind it in display order
/// than there may be.
fn display_order(units: &[Unit]) -> Vec<u32> {
    let mut periods = vec![0u32; units.len()];
    let mut period = 0;
    // The highest order counts of the period so far, from the highest on.
    let mut highest: Vec<i32> = Vec::with_capacity(MAX_REORDER + 2);
    // The first of the headless units right before.
    let mut headless: Option<usize> = None;
    // The headless units that take the place of the IDR picture that they may have been.
    let mut openers = vec![false; units.len()];
    for (n, unit) in units.iter().enumerate() {
        if unit.headless {
            headless.get_or_insert(n);
            periods[n] = period;
            continue;
        }
        // Without a sign of loss, only what no stream may do counts: some understate the number.
        let allowed = if unit.lost_references || headless.is_some() {
            unit.reorder
        } else {
            MAX_REORDER
        };
        let hidden = highest.get(allowed).is_some_and(|&poc| poc > unit.poc);
        if unit.restarts || hidden {
            period += 1;
            highest.clear();
            if let Some(first) = headless.filter(|_| !unit.restarts) {
                periods[first..n].fill(period);
                openers[first..n].fill(true);
            }
        }
        periods[n] = period;
        let place = highest.partition_point(|&poc| poc >= unit.poc);
        highest.insert(place, unit.poc);
        highest.truncate(MAX_REORDER + 1);
        headless = None;
    }

    // Twice the order count, which leaves room for headless units in between.
    let mut last_known = None;
    let mut place = |n: usize| match &units[n] {
        unit if !unit.headless => {
            last_known = Some(n);
            2 * i64::from(unit.poc)
        }
        _ if openers[n] => i64::MIN,
        _ => place_of_headless(units, &periods, n, last_known),
    };
    let mut order: Vec<(u32, i64, u32)> = (0..units.len())
        .map(|n| (periods[n], place(n), n as u32))
        .collect();
    order.sort_unstable();
    let mut display = vec![0; units.len()];
    for (shown, (_, _, n)) in order.into_iter().enumerate() {
        display[n as usize] = shown as u32;
    }
    display
}

/// Where unit `n`, whose order count is unknown, is shown: where the order counts around it leave
/// one out, or else right before the next reference picture. `last_known` is the last unit before it
/// whose order count is known.
fn place_of_headless(units: &[Unit], periods: &[u32], n: usize, last_known: Option<usize>) -> i64 {
    let known = |i: &usize| periods[*i] == periods[n] && !units[*i].headless;
    let poc = |i: usize| i64::from(units[i].poc);
    let Some(last_known) = last_known.filter(known) else {
        return i64::MIN;
    };
    // However far back that is: behind many others like it, it still comes after those.
    let last = last_known.saturating_sub(2 * MAX_REORDER)..last_known + 1;
    // Pictures further away in decoding order are shown further away, too.
    let ahead = n + 1..units.len().min(n + 2 * MAX_REORDER + 1);
    let mut counts: Vec<i64> = last.filter(known).map(poc).collect();
    let Some(before) = counts.iter().copied().max() else {
        return i64::MIN;
    };
    counts.extend(ahead.clone().filter(known).map(poc));
    counts.sort_unstable();
    counts.dedup();
    let step = counts.windows(2).map(|w| w[1] - w[0]).min().unwrap_or(1);
    let gaps = counts.windows(2).filter(|w| w[1] - w[0] >= 2 * step);
    let nearest = gaps.map(|w| w[0]).min_by_key(|poc| (poc - before).abs());
    let nearest = nearest.filter(|poc| (poc - before).abs() <= MAX_REORDER as i64 * step);
    // Otherwise it can only be last of what comes before the next reference picture.
    let later = ahead.filter(known);
    let mut later = later.filter(|&i| units[i].reference).map(poc);
    let next = later.find(|poc| *poc > before);
    let last = counts
        .iter()
        .rfind(|&&poc| next.is_none_or(|next| poc < next));
    2 * nearest.or(last.copied()).unwrap_or(before) + 1
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::h264::decode::BitWriter;

    /// The NAL unit of some bits, none of which need emulation prevention.
    fn nal(header: u8, bits: &mut BitWriter) -> Vec<u8> {
        [&[0, 0, 1, header][..], &bits.finish()].concat()
    }

    fn sps() -> Vec<u8> {
        let mut w = BitWriter::default();
        // Order counts of type 2, 4 bits of frame_num, 4 references.
        w.u(8, 77).u(8, 0).u(8, 40).ue(0).ue(0).ue(2).ue(4);
        w.u(1, 0).ue(3).ue(2).u(3, 0b110).u(1, 0);
        nal(0x67, &mut w)
    }

    fn pps(init_qp: i32) -> Vec<u8> {
        let mut w = BitWriter::default();
        w.ue(0).ue(0).u(2, 0).ue(0).ue(0).ue(0).u(3, 0);
        w.se(init_qp).se(0).se(0).u(3, 0);
        nal(0x68, &mut w)
    }

    /// A picture of I slices, an IDR if `frame_num` is 0.
    fn picture(frame_num: u32) -> Vec<u8> {
        let mut w = BitWriter::default();
        w.ue(0).ue(7).ue(0).u(4, frame_num);
        if frame_num == 0 {
            w.ue(0).u(1, 0);
        }
        w.u(1, 0).se(0).u(16, 0xA5A5);
        nal(if frame_num == 0 { 0x65 } else { 0x41 }, &mut w)
    }

    fn state_of(parts: &[Vec<u8>]) -> StreamState {
        match index(&parts.concat(), &Limits::default()).unwrap().headers {
            Headers::H264(state) => state,
            _ => panic!("another codec"),
        }
    }

    #[test]
    fn the_sets_in_force_are_found_by_position() {
        let mut cut = pps(3);
        cut.truncate(5);
        let parts = [
            sps(),
            pps(1),
            picture(0),
            // The same again changes nothing.
            sps(),
            pps(1),
            picture(1),
            pps(2),
            picture(2),
            // It was to change something, but nobody knows what.
            cut,
            picture(3),
            pps(2),
            picture(4),
        ];
        let at = |n: usize| parts[..n].iter().map(Vec::len).sum::<usize>();
        let state = state_of(&parts);
        let found = [2, 5, 7, 9, 11].map(|n| {
            let sets = state.sets_at(at(n)).unwrap();
            (sets.sps, sets.pps, sets.doubtful)
        });
        let expected = [(1, false), (1, false), (6, false), (6, true), (6, false)];
        assert_eq!(found, expected.map(|(n, doubtful)| (0, at(n), doubtful)));
        assert_eq!(state.sets_at(0), None);
    }

    #[test]
    fn a_keyframe_that_is_no_idr_knows_the_references_before_it() {
        let recovery = vec![0, 0, 1, 6, 6, 1, 0xC4, 0x80];
        let parts = [sps(), pps(0), picture(0), picture(1), recovery, picture(2)];
        let state = state_of(&parts);
        assert_eq!(state.held_before(0), None);
        assert_eq!(state.held_before(1), None);
        let held = state.held_before(2).unwrap();
        // That is all that the decoder takes over.
        let mut dpb = Dpb::new(4);
        let frame = PictureMeta {
            width: 64,
            height: 48,
            frame_num: 0,
            pic_order_cnt: 0,
            field_poc: [0; 2],
            mb_width: 4,
            is_intra: true,
            structure: PictureStructure::Frame,
            chroma_422: false,
            sample_bytes: 1,
        };
        dpb.restore(held, &frame);
        assert_eq!(dpb.state(), *held);
        let references = dpb.short_term_ref_list(2, 16, false, false);
        let references = references.iter();
        let numbers: Vec<_> = references.map(|r| (r.frame_num, r.pic_order_cnt)).collect();
        assert_eq!(numbers, [(1, 2), (0, 0)]);
        assert_eq!(dpb.prev_ref_frame_num(), Some(1));
    }
}
