//! Decoded Picture Buffer (H.264 spec 8.2.5).
//!
//! Stores decoded reference frames for use by P/B slice motion compensation.
//! Manages short-term reference marking via sliding window (spec 8.2.5.3).

use std::collections::BTreeSet;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::h264::decode::nal::NalUnitType;
use crate::h264::decode::slice::SliceHeader;
use crate::h264::decode::sps::Sps;

/// Reference status of a picture in the DPB.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReferenceStatus {
    /// Not used for reference.
    Unused,
    /// Short-term reference (identified by frame_num).
    ShortTerm,
    /// Long-term reference (identified by long_term_frame_idx).
    LongTerm(u32),
}

/// Whether a picture is a frame or a field.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PictureStructure {
    Frame,
    TopField,
    BottomField,
}

/// Motion data of a decoded picture, read as the co-located picture by
/// direct-mode prediction.
#[derive(Debug, Clone, Default)]
pub struct Motion {
    /// Per-4x4-block L0 motion vectors (for temporal direct mode co-located access).
    pub mv_l0: Vec<[i16; 2]>,
    /// Per-4x4-block L0 reference indices.
    pub ref_idx_l0: Vec<i8>,
    /// Per-4x4-block POC of the L0 reference picture used (for temporal direct mode mapping).
    pub ref_poc_l0: Vec<i32>,
    /// Per-4x4-block POC of the L1 reference frame used (temporal direct
    /// mode maps it into the current L0 list when L0 is unused).
    pub ref_poc_l1: Vec<i32>,
    /// Per-4x4-block L1 motion vectors (for spatial direct co-located L1 check).
    pub mv_l1: Vec<[i16; 2]>,
    /// Per-4x4-block L1 reference indices (for spatial direct co-located L1 check).
    pub ref_idx_l1: Vec<i8>,
    /// MBAFF pictures: `mb_field_decoding_flag` per MB pair (empty otherwise).
    /// Direct mode maps a co-located pair coded differently from the current
    /// MB (frame vs field) per spec Table 8-6.
    pub mb_field: Vec<bool>,
}

impl Motion {
    /// Motion data for a picture whose content is unknown (all blocks intra).
    fn unavailable(total_mbs: usize) -> Self {
        let n = total_mbs * 16;
        Self {
            mv_l0: vec![[0; 2]; n],
            ref_idx_l0: vec![-1; n],
            ref_poc_l0: vec![-1; n],
            ref_poc_l1: vec![-1; n],
            mv_l1: vec![[0; 2]; n],
            ref_idx_l1: vec![-1; n],
            mb_field: Vec::new(),
        }
    }
}

/// Picture metadata fixed when a picture is created.
#[derive(Debug, Clone, Copy)]
pub(crate) struct PictureMeta {
    /// Coded (MB-aligned) width of the planes.
    pub(crate) width: u32,
    /// Coded (MB-aligned) height of the planes.
    pub(crate) height: u32,
    pub(crate) frame_num: u32,
    pub(crate) pic_order_cnt: i32,
    /// TopFieldOrderCnt and BottomFieldOrderCnt (both the POC for a field)
    pub(crate) field_poc: [i32; 2],
    pub(crate) mb_width: u32,
    pub(crate) is_intra: bool,
    pub(crate) structure: PictureStructure,
    /// 4:2:2 chroma planes (full height) instead of 4:2:0
    pub(crate) chroma_422: bool,
    /// Bytes per sample in the planes: 1 for 8-bit, 2 for 10-bit
    pub(crate) sample_bytes: u8,
}

impl PictureMeta {
    /// Of either field, if this is a frame.
    fn field(self, bottom: bool) -> Self {
        let structure = if bottom {
            PictureStructure::BottomField
        } else {
            PictureStructure::TopField
        };
        Self {
            height: self.height / 2,
            structure,
            ..self
        }
    }

    /// Black planes of this size and format.
    pub(crate) fn black(&self) -> [Vec<u8>; 3] {
        let luma = self.width as usize * self.height as usize;
        let chroma = if self.chroma_422 { luma / 2 } else { luma / 4 };
        let plane = |samples: usize, value: u16| match self.sample_bytes {
            1 => vec![value as u8; samples],
            // It is 10 bits then.
            _ => (4 * value).to_le_bytes().repeat(samples),
        };
        [plane(luma, 16), plane(chroma, 128), plane(chroma, 128)]
    }
}

/// Why the samples or the motion of a picture may not be what the stream means.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Flaws {
    /// This is not the picture that was meant, which is not there.
    pub(crate) missing: bool,
    /// It belongs to this frame, which is damaged.
    pub(crate) damaged: Option<u32>,
    /// It is from before the keyframe where decoding started, which promised that no picture behind
    /// it would need it. Only its place was kept.
    pub(crate) unpromised: bool,
}

impl Flaws {
    pub(crate) fn or(self, other: Flaws) -> Flaws {
        Flaws {
            missing: self.missing || other.missing,
            damaged: self.damaged.or(other.damaged),
            unpromised: self.unpromised || other.unpromised,
        }
    }
}

/// A finished picture in the DPB, shared via Arc.
pub struct DecodedPicture {
    pub width: u32,
    pub height: u32,
    pub frame_num: u32,
    pub pic_order_cnt: i32,
    /// TopFieldOrderCnt and BottomFieldOrderCnt, used by MBAFF field MBs
    /// (implicit weights, direct-mode co-located field choice)
    pub field_poc: [i32; 2],
    /// Width in macroblocks (for indexing into the motion data).
    pub mb_width: u32,
    /// Whether this picture is intra-only (all MBs are intra).
    pub is_intra: bool,
    /// Whether this decoded picture is a frame, top field, or bottom field.
    pub structure: PictureStructure,
    /// 4:2:2 chroma planes (full height) instead of 4:2:0
    pub(crate) chroma_422: bool,
    /// Bytes per sample in the planes: 1 for 8-bit, 2 for 10-bit
    pub(crate) sample_bytes: u8,
    /// Y, Cb, Cr planes in coded layout (stride = width, width / 2, in
    /// samples).
    planes: Arc<[Vec<u8>; 3]>,
    motion: Motion,
    pub(crate) flaws: Flaws,
    /// For a PAFF view (see `field_view`, `pair_frame`), the picture(s) it
    /// was made from; direct mode reads the co-located motion there
    pub(crate) view_source: Option<ViewSource>,
}

/// The decoded picture(s) behind a PAFF view.
pub(crate) enum ViewSource {
    /// A frame view of a complementary field pair: [top, bottom]
    Pair([Arc<DecodedPicture>; 2]),
    /// A field view of a decoded frame
    FieldOf(Arc<DecodedPicture>),
}

impl core::fmt::Debug for DecodedPicture {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("DecodedPicture")
            .field("width", &self.width)
            .field("height", &self.height)
            .field("frame_num", &self.frame_num)
            .field("pic_order_cnt", &self.pic_order_cnt)
            .field("structure", &self.structure)
            .finish()
    }
}

impl DecodedPicture {
    /// Field `bottom` of a decoded frame, as a separate picture for field
    /// pictures referencing it: every other line, the field's POC. Motion
    /// data is not carried over (direct mode treats it as intra).
    pub(crate) fn field_view(self: &Arc<Self>, bottom: bool) -> DecodedPicture {
        let lines = |plane: &[u8], stride: usize| -> Vec<u8> {
            plane
                .chunks(stride.max(1))
                .skip(bottom as usize)
                .step_by(2)
                .flatten()
                .copied()
                .collect()
        };
        let w = self.row_bytes();
        let poc = self.field_poc[bottom as usize];
        let meta = PictureMeta {
            width: self.width,
            height: self.height / 2,
            frame_num: self.frame_num,
            pic_order_cnt: poc,
            field_poc: [poc, poc],
            mb_width: self.mb_width,
            is_intra: self.is_intra,
            chroma_422: self.chroma_422,
            sample_bytes: self.sample_bytes,
            structure: if bottom {
                PictureStructure::BottomField
            } else {
                PictureStructure::TopField
            },
        };
        let total_mbs = self.mb_width as usize * (self.height as usize / 32);
        let mut view = DecodedPicture::new_complete(
            meta,
            lines(self.luma(), w),
            lines(self.chroma(0), w / 2),
            lines(self.chroma(1), w / 2),
            Motion::unavailable(total_mbs),
        );
        view.flaws = self.flaws;
        view.view_source = Some(ViewSource::FieldOf(self.clone()));
        view
    }

    /// The frame of a complementary field pair, for frame pictures
    /// referencing it: the fields' lines interleaved, POC the smaller of
    /// theirs. Motion data is not carried over.
    pub(crate) fn pair_frame(
        top: &Arc<DecodedPicture>,
        bottom: &Arc<DecodedPicture>,
    ) -> DecodedPicture {
        let interleave = |t: &[u8], b: &[u8], stride: usize| -> Vec<u8> {
            let stride = stride.max(1);
            let mut out = Vec::with_capacity(t.len() + b.len());
            for (lt, lb) in t.chunks(stride).zip(b.chunks(stride)) {
                out.extend_from_slice(lt);
                out.extend_from_slice(lb);
            }
            out
        };
        let w = top.row_bytes();
        let meta = PictureMeta {
            width: top.width,
            height: top.height * 2,
            frame_num: top.frame_num,
            pic_order_cnt: top.pic_order_cnt.min(bottom.pic_order_cnt),
            field_poc: [top.pic_order_cnt, bottom.pic_order_cnt],
            mb_width: top.mb_width,
            is_intra: top.is_intra && bottom.is_intra,
            chroma_422: top.chroma_422,
            sample_bytes: top.sample_bytes,
            structure: PictureStructure::Frame,
        };
        let total_mbs = top.mb_width as usize * (top.height as usize / 8);
        let mut view = DecodedPicture::new_complete(
            meta,
            interleave(top.luma(), bottom.luma(), w),
            interleave(top.chroma(0), bottom.chroma(0), w / 2),
            interleave(top.chroma(1), bottom.chroma(1), w / 2),
            Motion::unavailable(total_mbs),
        );
        view.flaws = top.flaws.or(bottom.flaws);
        view.view_source = Some(ViewSource::Pair([top.clone(), bottom.clone()]));
        view
    }

    /// A fully decoded picture.
    pub(crate) fn new_complete(
        meta: PictureMeta,
        y: Vec<u8>,
        u: Vec<u8>,
        v: Vec<u8>,
        motion: Motion,
    ) -> Self {
        Self {
            width: meta.width,
            height: meta.height,
            frame_num: meta.frame_num,
            pic_order_cnt: meta.pic_order_cnt,
            field_poc: meta.field_poc,
            mb_width: meta.mb_width,
            is_intra: meta.is_intra,
            structure: meta.structure,
            chroma_422: meta.chroma_422,
            sample_bytes: meta.sample_bytes,
            planes: Arc::new([y, u, v]),
            motion,
            flaws: Flaws::default(),
            view_source: None,
        }
    }

    /// A picture that stands for one that is not there, with the samples `planes`.
    fn stand_in(meta: PictureMeta, planes: Arc<[Vec<u8>; 3]>, flaws: Flaws) -> Self {
        let mbs = meta.mb_width as usize * (meta.height as usize / 16);
        let none = Vec::new;
        let motion = Motion::unavailable(mbs);
        let picture = Self::new_complete(meta, none(), none(), none(), motion);
        Self {
            planes,
            flaws,
            ..picture
        }
    }

    fn meta(&self) -> PictureMeta {
        PictureMeta {
            width: self.width,
            height: self.height,
            frame_num: self.frame_num,
            pic_order_cnt: self.pic_order_cnt,
            field_poc: self.field_poc,
            mb_width: self.mb_width,
            is_intra: self.is_intra,
            structure: self.structure,
            chroma_422: self.chroma_422,
            sample_bytes: self.sample_bytes,
        }
    }

    /// The luma plane.
    #[inline]
    pub(crate) fn luma(&self) -> &[u8] {
        &self.planes[0]
    }

    /// A chroma plane (0 = Cb, 1 = Cr).
    #[inline]
    pub(crate) fn chroma(&self, plane: usize) -> &[u8] {
        &self.planes[1 + plane.min(1)]
    }

    /// Bytes per luma row.
    #[inline]
    pub(crate) fn row_bytes(&self) -> usize {
        self.width as usize * self.sample_bytes as usize
    }

    /// Motion data, read as the co-located picture's by direct mode.
    pub(crate) fn motion(&self) -> &Motion {
        &self.motion
    }

    /// Reference to chroma plane `plane` (0 = Cb, 1 = Cr) starting at byte
    /// `offset`, for [`chroma_mc`](crate::h264::decode::inter_pred::chroma_mc).
    #[inline]
    pub(crate) fn chroma_ref(&self, plane: usize, offset: usize) -> ChromaRef<'_> {
        ChromaRef {
            pic: self,
            plane,
            offset,
        }
    }
}

/// A chroma plane of a reference picture from a byte offset (field-aware
/// motion compensation starts at the field's first line).
#[derive(Clone, Copy)]
pub(crate) struct ChromaRef<'a> {
    pub(crate) pic: &'a DecodedPicture,
    pub(crate) plane: usize,
    pub(crate) offset: usize,
}

/// A DPB entry wrapping an Arc<DecodedPicture> with mutable status.
struct DpbEntry {
    pic: Arc<DecodedPicture>,
    reference: ReferenceStatus,
    doubt: Doubt,
    /// A frame's two fields, for field pictures referencing it (PAFF)
    field_views: core::cell::OnceCell<[Arc<DecodedPicture>; 2]>,
    /// The frame of a complementary field pair, cached on the pair's
    /// second field, for frame pictures referencing it (PAFF)
    frame_view: core::cell::OnceCell<Arc<DecodedPicture>>,
}

impl DpbEntry {
    /// Marks it as unused, or with `field` only that field: the other one of a frame stays.
    fn drop_field(&mut self, field: Option<PictureStructure>) {
        let Some(field) = field.filter(|_| self.pic.structure == PictureStructure::Frame) else {
            self.reference = ReferenceStatus::Unused;
            return;
        };
        let left = self.pic.field_view(field == PictureStructure::TopField);
        *self = DpbEntry {
            pic: Arc::new(left),
            reference: self.reference,
            doubt: self.doubt,
            field_views: core::cell::OnceCell::new(),
            frame_view: core::cell::OnceCell::new(),
        };
    }
}

/// What is not known of a reference because the stream lacks pictures.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Doubt {
    /// The picture itself is not there.
    missing: bool,
    /// Whether it is still held, and for a missing one its order count. So its place in a list that
    /// the stream doesn't spell out isn't known, and neither are the places behind it.
    unsure: bool,
    /// A missing one that the encoder left out itself, as the SPS allows, and whose order count
    /// nobody knows. The lists of B pictures go without it (8.2.4.2.3).
    left_out: bool,
}

/// The stream held references here that we may not know of, because it doesn't start at an IDR
/// picture or lacks pictures. Where they would stand in a list, and behind that, the list is not
/// known.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct Unseen {
    /// There may be short-term ones. Not any more once as many frames are known as fit in.
    short: bool,
    /// They come before this order count, as a keyframe behind them promises: pictures from there
    /// on can be decoded without anything from before it.
    before: Option<i32>,
    /// There may be long-term ones, which only an IDR picture or a command ends. See
    /// [`Dpb::long_terms`].
    long: bool,
}

/// A reference in a list, and whether it is known to be the one that the stream means there.
#[derive(Debug, Clone)]
pub(crate) struct Listed {
    pub(crate) pic: Arc<DecodedPicture>,
    long_term_frame_idx: Option<u32>,
    doubt: Doubt,
    /// This stands for all that are [`Unseen`], with the order count that they get in the list.
    /// `pic` is another one, as there is none.
    unseen: Option<i32>,
}

impl Listed {
    pub(crate) fn flaws(&self) -> Flaws {
        let missing = self.doubt.missing || self.doubt.unsure;
        let of_place = Flaws {
            missing,
            ..Flaws::default()
        };
        self.pic.flaws.or(of_place)
    }

    pub(crate) fn is_long_term(&self) -> bool {
        self.long_term_frame_idx.is_some()
    }

    /// Where it belongs among the order counts.
    fn order(&self) -> i32 {
        self.unseen.unwrap_or(self.pic.pic_order_cnt)
    }

    /// It stands for those that are [`Unseen`].
    fn unseen(&self, order: i32) -> Listed {
        Listed {
            pic: Arc::clone(&self.pic),
            long_term_frame_idx: None,
            doubt: Doubt {
                missing: true,
                unsure: true,
                left_out: false,
            },
            unseen: Some(order),
        }
    }

    /// It stands in for a picture that is not held.
    fn not_held(&self) -> Listed {
        Listed {
            doubt: Doubt {
                missing: true,
                ..Doubt::default()
            },
            ..self.clone()
        }
    }
}

impl core::ops::Deref for Listed {
    type Target = DecodedPicture;

    fn deref(&self) -> &DecodedPicture {
        &self.pic
    }
}

/// Everything a [`Dpb`] holds but the samples and motion of its pictures.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct DpbState {
    prev_poc_msb: i32,
    prev_poc_lsb: u32,
    prev_frame_num: u32,
    prev_frame_num_offset: i32,
    prev_ref_frame_num: Option<u32>,
    after_unreadable: Option<bool>,
    lone_field: bool,
    unseen: Option<Unseen>,
    /// The stream left out references itself since the last picture that dropped all.
    has_left_out: bool,
    /// In the order in which the sliding window drops them.
    references: Vec<HeldReference>,
}

/// See [`DpbState::is_possible`].
const MAX_HELD_FIELDS: usize = 2 * 32;

impl DpbState {
    /// The number of references held.
    pub(crate) fn len(&self) -> usize {
        self.references.len()
    }

    /// Whether a stream can come to it: the numbers are in their ranges, and no more is held than
    /// marking leaves. The standard allows 16 frames, but a damaged stream can have both fields of one
    /// at each of the 32 long-term indices. With more than 16 of those there are no short-term ones.
    pub(crate) fn is_possible(&self) -> bool {
        let frame_num = |n: u32| n < 1 << 16;
        let fields = |held: &HeldReference| match held.structure {
            PictureStructure::Frame => 2,
            _ => 1,
        };
        self.references.iter().map(fields).sum::<usize>() <= MAX_HELD_FIELDS
            && self.prev_ref_frame_num.is_none_or(frame_num)
            && self.references.iter().all(|held| {
                frame_num(held.frame_num) && held.long_term_frame_idx.is_none_or(|idx| idx < 32)
            })
    }
}

/// A reference picture without its samples.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct HeldReference {
    structure: PictureStructure,
    frame_num: u32,
    pic_order_cnt: i32,
    field_poc: [i32; 2],
    long_term_frame_idx: Option<u32>,
    doubt: Doubt,
}

/// The Decoded Picture Buffer.
pub struct Dpb {
    max_ref_frames: usize,
    entries: Vec<DpbEntry>,
    // POC type 0 state
    prev_poc_msb: i32,
    prev_poc_lsb: u32,
    // POC types 1 and 2 state: frame_num and FrameNumOffset of the previous
    // picture (spec 8.2.1.2)
    prev_frame_num: u32,
    prev_frame_num_offset: i32,
    /// PrevRefFrameNum (spec 7.4.3): frame_num of the last reference picture,
    /// `None` before the first one
    prev_ref_frame_num: Option<u32>,
    /// The picture before is one that can't be read, and whether it calls itself a reference.
    after_unreadable: Option<bool>,
    /// The latest entry is a field that the other one has not followed yet.
    lone_field: bool,
    unseen: Option<Unseen>,
    /// The stream left out references itself since the last picture that dropped all.
    has_left_out: bool,
    /// The stream uses long-term references somewhere. If there may be some that we don't know of,
    /// they take up room, so that a short-term one may be gone earlier than it seems. Others are
    /// not expected in a stream that never mentions any.
    pub(crate) long_terms: bool,
    /// The black frame and field that fill the lists when nothing is held.
    blank: [core::cell::OnceCell<Arc<DecodedPicture>>; 2],
}

impl Dpb {
    pub fn new(max_ref_frames: usize) -> Self {
        Self {
            max_ref_frames,
            entries: Vec::new(),
            prev_poc_msb: 0,
            prev_poc_lsb: 0,
            prev_frame_num: 0,
            prev_frame_num_offset: 0,
            prev_ref_frame_num: None,
            after_unreadable: None,
            lone_field: false,
            unseen: None,
            has_left_out: false,
            long_terms: false,
            blank: Default::default(),
        }
    }

    /// Update capacity when a new SPS is parsed.
    pub fn set_max_ref_frames(&mut self, max_ref_frames: u32) {
        self.max_ref_frames = max_ref_frames as usize;
    }

    /// Clear the entire DPB. Called on IDR.
    pub fn clear(&mut self) {
        self.entries.clear();
        self.lone_field = false;
        self.unseen = None;
        self.has_left_out = false;
        self.prev_poc_msb = 0;
        self.prev_poc_lsb = 0;
        self.prev_frame_num = 0;
        self.prev_frame_num_offset = 0;
        // If the IDR picture is no reference, this must not depend on what came before it.
        self.prev_ref_frame_num = None;
    }

    /// What it holds, without samples.
    pub(crate) fn state(&self) -> DpbState {
        let held = |entry: &DpbEntry| HeldReference {
            structure: entry.pic.structure,
            frame_num: entry.pic.frame_num,
            pic_order_cnt: entry.pic.pic_order_cnt,
            field_poc: entry.pic.field_poc,
            long_term_frame_idx: match entry.reference {
                ReferenceStatus::LongTerm(index) => Some(index),
                _ => None,
            },
            doubt: entry.doubt,
        };
        DpbState {
            prev_poc_msb: self.prev_poc_msb,
            prev_poc_lsb: self.prev_poc_lsb,
            prev_frame_num: self.prev_frame_num,
            prev_frame_num_offset: self.prev_frame_num_offset,
            prev_ref_frame_num: self.prev_ref_frame_num,
            after_unreadable: self.after_unreadable,
            lone_field: self.lone_field,
            unseen: self.unseen,
            has_left_out: self.has_left_out,
            references: self.entries.iter().map(held).collect(),
        }
    }

    /// Puts it into a state of another one. The references become black pictures of the size and
    /// format of `frame`: they take up their places in the reference lists, but nothing that is
    /// wanted may be predicted from them.
    pub(crate) fn restore(&mut self, state: &DpbState, frame: &PictureMeta) {
        self.prev_poc_msb = state.prev_poc_msb;
        self.prev_poc_lsb = state.prev_poc_lsb;
        self.prev_frame_num = state.prev_frame_num;
        self.prev_frame_num_offset = state.prev_frame_num_offset;
        self.prev_ref_frame_num = state.prev_ref_frame_num;
        self.after_unreadable = state.after_unreadable;
        self.lone_field = state.lone_field;
        self.unseen = state.unseen;
        self.has_left_out = state.has_left_out;
        self.entries.clear();
        let black = [*frame, frame.field(false)].map(|of| Arc::new(of.black()));
        for held in &state.references {
            let (shape, planes) = match held.structure {
                PictureStructure::Frame => (*frame, &black[0]),
                _ => (frame.field(false), &black[1]),
            };
            let meta = PictureMeta {
                frame_num: held.frame_num,
                pic_order_cnt: held.pic_order_cnt,
                field_poc: held.field_poc,
                structure: held.structure,
                ..shape
            };
            let flaws = Flaws {
                unpromised: true,
                ..Flaws::default()
            };
            let pic = DecodedPicture::stand_in(meta, Arc::clone(planes), flaws);
            let reference = match held.long_term_frame_idx {
                Some(index) => ReferenceStatus::LongTerm(index),
                None => ReferenceStatus::ShortTerm,
            };
            self.push(Arc::new(pic), reference, held.doubt);
        }
    }

    fn push(&mut self, pic: Arc<DecodedPicture>, reference: ReferenceStatus, doubt: Doubt) {
        self.entries.push(DpbEntry {
            pic,
            reference,
            doubt,
            field_views: core::cell::OnceCell::new(),
            frame_view: core::cell::OnceCell::new(),
        });
    }

    /// The stream goes on behind pictures that we haven't seen.
    pub(crate) fn lose_track(&mut self) {
        self.unseen = Some(Unseen {
            short: true,
            before: None,
            long: true,
        });
    }

    /// A keyframe that is no IDR picture starts at this order count. Of what it did not see, no
    /// picture that can be decoded behind it is shown later.
    pub(crate) fn pass_keyframe(&mut self, order: i32) {
        if let Some(unseen) = self.unseen.as_mut().filter(|unseen| unseen.short) {
            // A later one promises less.
            if unseen.before.is_none() {
                unseen.before = Some(order);
                // They are among the unseen.
                self.entries
                    .retain(|e| !e.doubt.missing || e.doubt.left_out);
            }
        }
    }

    /// Whether short-term references may be held that we don't know of.
    fn may_hold_more(&self) -> bool {
        self.unseen.is_some_and(|unseen| unseen.short)
    }

    /// Whether long-term ones may be.
    fn may_hold_long_terms(&self) -> bool {
        self.long_terms && self.unseen.is_some_and(|unseen| unseen.long)
    }

    /// Whether nothing is known of the order in the lists of a B picture with this order count,
    /// before commands change it. It is that of the order counts.
    fn b_order_is_unknown(&self, order: i32) -> bool {
        let mut entries = self.entries.iter();
        let unseen = self.unseen.filter(|unseen| unseen.short);
        self.may_hold_long_terms()
            || entries.any(|e| e.doubt.left_out)
            || unseen.is_some_and(|unseen| unseen.before.is_none_or(|before| order < before))
    }

    /// Nothing that was held since the last picture that dropped all can be missing. So a command
    /// for a picture that isn't held is one of no use.
    fn knows_all(&self) -> bool {
        self.unseen.is_none() && !self.has_left_out
    }

    /// Pictures are missing before the next one, which may have marked any of those held.
    fn doubt_all(&mut self) {
        self.lose_track();
        for entry in &mut self.entries {
            entry.doubt.unsure = true;
        }
    }

    /// Nothing that is held may be used any more.
    pub(crate) fn lose_all(&mut self) {
        self.lose_track();
        for entry in &mut self.entries {
            entry.doubt.missing = true;
            entry.doubt.unsure = true;
        }
    }

    /// A picture follows that can't be read. `idr` if it calls itself an IDR picture: then nothing
    /// from before it is used behind it.
    pub(crate) fn pass_unreadable(&mut self, idr: bool, reference: bool) {
        self.after_unreadable = Some(reference || self.after_unreadable == Some(true));
        if idr {
            self.lose_all();
        }
    }

    /// A picture has been taken in. `lone_field` if it is a field that waits for the other one.
    pub(crate) fn picture_done(&mut self, lone_field: bool) {
        self.lone_field = lone_field;
        self.after_unreadable = None;
    }

    /// A black picture for one that isn't decoded.
    pub(crate) fn stand_in(
        &self,
        frame: &PictureMeta,
        meta: PictureMeta,
        flaws: Flaws,
    ) -> DecodedPicture {
        let black = self.blank(frame, meta.structure != PictureStructure::Frame);
        DecodedPicture::stand_in(meta, Arc::clone(&black.planes), flaws)
    }

    /// The other field of the one before never came. Its place is taken, so that the frame keeps
    /// its own in the lists.
    pub(crate) fn complete_lone_field(&mut self) {
        if !std::mem::take(&mut self.lone_field) {
            return;
        }
        let Some(last) = self.entries.last() else {
            return;
        };
        let (pic, reference) = (Arc::clone(&last.pic), last.reference);
        let structure = match pic.structure {
            PictureStructure::Frame => return,
            PictureStructure::TopField => PictureStructure::BottomField,
            PictureStructure::BottomField => PictureStructure::TopField,
        };
        let meta = PictureMeta {
            structure,
            ..pic.meta()
        };
        let other = DecodedPicture::stand_in(meta, Arc::clone(&pic.planes), pic.flaws);
        let doubt = Doubt {
            missing: true,
            ..Doubt::default()
        };
        self.push(Arc::new(other), reference, doubt);
        self.doubt_all();
    }

    /// PrevRefFrameNum (spec 7.4.3), `None` before the first reference picture.
    pub(crate) fn prev_ref_frame_num(&self) -> Option<u32> {
        self.prev_ref_frame_num
    }

    /// Record the frame_num a reference picture leaves as PrevRefFrameNum
    /// (0 for a picture with MMCO 5).
    pub(crate) fn set_prev_ref_frame_num(&mut self, frame_num: u32) {
        self.prev_ref_frame_num = Some(frame_num);
    }

    /// Decoding process for gaps in frame_num (spec 8.2.5.2): when a
    /// picture's frame_num skips values after PrevRefFrameNum, each skipped
    /// value becomes a "non-existing" short-term reference frame, inserted
    /// through the sliding window so that it pushes older references out.
    /// They are never output, and a picture that refers to one is damaged.
    /// Only the last `max_num_ref_frames` of a long gap can survive the
    /// sliding window, so earlier ones are skipped. `frame` has the size and
    /// the format of a frame.
    ///
    /// Whether pictures must have been lost: the SPS doesn't allow gaps, or
    /// this is none that it could allow.
    pub(crate) fn fill_frame_num_gap(
        &mut self,
        sps: &Sps,
        header: &SliceHeader,
        frame: &PictureMeta,
    ) -> bool {
        let after_unreadable = std::mem::take(&mut self.after_unreadable);
        // log2_max_frame_num_minus4 is at most 12
        let max_frame_num = 1u32 << (sps.log2_max_frame_num_minus4 + 4).min(16);
        let frame_num = header.frame_num;
        let Some(prev) = self.prev_ref_frame_num else {
            return false;
        };
        if frame_num == (prev + 1) % max_frame_num {
            // A reference in between has no number left, unless it was an IDR picture.
            if after_unreadable == Some(true) {
                self.lose_all();
                return true;
            }
            return false;
        }
        // The same number again is forbidden, so there it is a gap of a whole
        // round. `prev` is out of range only when the SPS changed without an
        // IDR.
        let allowed = sps.gaps_in_frame_num_value_allowed_flag
            && after_unreadable.is_none()
            && frame_num != prev
            && prev < max_frame_num;
        if allowed {
            self.has_left_out = true;
        } else {
            self.doubt_all();
        }
        let prev = prev % max_frame_num;
        let missing = (frame_num + max_frame_num - prev - 1) % max_frame_num;
        let skip = missing.saturating_sub(self.max_ref_frames.max(1) as u32);
        let mut unused = (prev + 1 + skip) % max_frame_num;
        while unused != frame_num {
            // It shows the latest reference, should a stream use it all the same.
            let latest = self.short_term_ref_list(unused, max_frame_num, false, false);
            // Not what stands for those that nobody knows of: the index doesn't expect any long-term
            // ones yet, and must come to the same order counts.
            let mut latest = latest.into_iter().filter(|listed| listed.unseen.is_none());
            let latest = latest.next().map(|listed| listed.pic);
            let latest = latest.unwrap_or_else(|| self.blank(frame, false));
            let field_poc = match sps.pic_order_cnt_type {
                0 => latest.field_poc.map(|p| p.wrapping_add(2)),
                _ => self.left_out_order_counts(sps, header, unused, prev),
            };
            let meta = PictureMeta {
                frame_num: unused,
                pic_order_cnt: field_poc[0].min(field_poc[1]),
                field_poc,
                is_intra: true,
                ..latest.meta()
            };
            // With samples of one from before a recovery point, decoding has to go back for it.
            let flaws = Flaws {
                unpromised: latest.flaws.unpromised,
                ..Flaws::default()
            };
            let pic = DecodedPicture::stand_in(meta, Arc::clone(&latest.planes), flaws);
            let doubt = Doubt {
                missing: true,
                unsure: !allowed,
                left_out: allowed && sps.pic_order_cnt_type == 0,
            };
            self.insert_marked(Arc::new(pic), ReferenceStatus::ShortTerm, true);
            if let Some(entry) = self.entries.last_mut() {
                entry.doubt = doubt;
            }
            unused = (unused + 1) % max_frame_num;
        }
        self.prev_ref_frame_num = Some((frame_num + max_frame_num - 1) % max_frame_num);
        !allowed
    }

    /// TopFieldOrderCnt and BottomFieldOrderCnt of a reference frame `frame_num` that was left out
    /// between `prev` and the picture of `header`, for types 1 and 2.
    fn left_out_order_counts(
        &self,
        sps: &Sps,
        header: &SliceHeader,
        frame_num: u32,
        prev: u32,
    ) -> [i32; 2] {
        let max_frame_num = 1i32 << (sps.log2_max_frame_num_minus4 + 4).min(16);
        // FrameNumOffset of the picture behind the gap is known by now, and frame_num wraps in the
        // gap at most once.
        let wraps_behind = header.frame_num < prev && frame_num > header.frame_num;
        let offset = self.prev_frame_num_offset;
        let offset = offset.wrapping_sub(if wraps_behind { max_frame_num } else { 0 });
        if sps.pic_order_cnt_type == 1 {
            let top = Self::expected_poc_type1(sps, frame_num, offset, 1);
            [top, top.wrapping_add(sps.offset_for_top_to_bottom_field)]
        } else {
            [Self::compute_poc_type2(frame_num, offset, NalUnitType::Slice, 1); 2]
        }
    }

    /// A black frame, or a field of it, that stands for a reference when there is none at all.
    fn blank(&self, frame: &PictureMeta, is_field_pic: bool) -> Arc<DecodedPicture> {
        let meta = if is_field_pic {
            frame.field(false)
        } else {
            *frame
        };
        let black = || {
            let planes = Arc::new(meta.black());
            Arc::new(DecodedPicture::stand_in(meta, planes, Flaws::default()))
        };
        Arc::clone(self.blank[usize::from(is_field_pic)].get_or_init(black))
    }

    /// Brings an initial list to the length that the slice header says (spec 8.2.4.2), and marks
    /// what isn't known in it. Entries that the list has no picture for are missing ones.
    /// `b_order` is the order count of a B picture.
    pub(crate) fn finish_initial_list(
        &self,
        list: &mut Vec<Listed>,
        b_order: Option<i32>,
        active: u32,
        frame: &PictureMeta,
        is_field_pic: bool,
    ) {
        let mut unsure = b_order.is_some_and(|order| self.b_order_is_unknown(order));
        for listed in list.iter_mut() {
            unsure |= listed.doubt.unsure;
            listed.doubt.unsure = unsure;
        }
        list.truncate(active as usize);
        while list.len() < active as usize {
            let filler = match list.last() {
                Some(last) => last.not_held(),
                None => Listed {
                    pic: self.blank(frame, is_field_pic),
                    long_term_frame_idx: None,
                    doubt: Doubt {
                        missing: true,
                        ..Doubt::default()
                    },
                    unseen: None,
                },
            };
            list.push(filler);
        }
    }

    /// Insert a decoded picture into the DPB.
    /// Applies sliding window marking if needed (spec 8.2.5.3).
    #[cfg(test)]
    pub fn insert(&mut self, pic: Arc<DecodedPicture>, reference: ReferenceStatus) {
        self.insert_marked(pic, reference, true);
    }

    /// Insert a picture; `sliding_window` is false when its slice header
    /// marks references adaptively (MMCO), which replaces the sliding window.
    pub(crate) fn insert_marked(
        &mut self,
        pic: Arc<DecodedPicture>,
        reference: ReferenceStatus,
        sliding_window: bool,
    ) {
        // No two short-term references share a frame_num but the fields of a frame. Where a
        // damaged stream repeats one, the old picture goes, or they would add up without end.
        if reference == ReferenceStatus::ShortTerm {
            self.entries.retain(|e| {
                e.reference != ReferenceStatus::ShortTerm
                    || e.pic.frame_num != pic.frame_num
                    || Self::is_pair_field(&pic, &e.pic)
            });
        }
        // Sliding window only applies to short-term references (spec 8.2.5.3)
        if sliding_window && reference == ReferenceStatus::ShortTerm {
            // Don't evict the complementary field of the picture being inserted.
            // Two fields with the same frame_num form a pair and count as one
            // reference frame (spec 7.4.3.1). Skip eviction if the new field
            // completes an existing pair.
            let completes_pair = pic.structure != PictureStructure::Frame
                && self.entries.iter().any(|e| {
                    e.reference == ReferenceStatus::ShortTerm
                        && e.pic.frame_num == pic.frame_num
                        && e.pic.structure != pic.structure
                        && e.pic.structure != PictureStructure::Frame
                });
            if !completes_pair {
                self.sliding_window_mark();
            }
        }
        self.push(pic, reference, Doubt::default());
        self.remove_unused();
    }

    /// Get the list of short-term reference pictures, sorted by descending PicNum.
    /// Used to build ref_pic_list_0 for P slices (spec 8.2.4.2.1 / 8.2.4.2.5).
    ///
    /// The order is by descending FrameNumWrap (spec 8.2.4.1): `frame_num`, less
    /// `max_frame_num` for pictures whose frame_num is above the current
    /// picture's `frame_num`. That is decoding order, which isn't display (POC)
    /// order once B-pictures are used as references.
    ///
    /// For field pictures (`is_field_pic=true`): field ordering per spec 8.2.4.2.5 —
    /// group fields by frame, frames by descending FrameNumWrap, and within each
    /// frame emit the same-parity field before the opposite-parity field.
    pub(crate) fn short_term_ref_list(
        &self,
        frame_num: u32,
        max_frame_num: u32,
        is_field_pic: bool,
        bottom_field_flag: bool,
    ) -> Vec<Listed> {
        let mut refs: Vec<_> = self.short_term_refs(is_field_pic);

        let frame_num_wrap = |p: &Listed| {
            if p.frame_num > frame_num {
                i64::from(p.frame_num) - i64::from(max_frame_num)
            } else {
                i64::from(p.frame_num)
            }
        };
        if is_field_pic {
            // Spec 8.2.4.2.2 / 8.2.4.2.5: frames by descending FrameNumWrap,
            // then long-term frames by LongTermFrameIdx, each split into
            // fields of alternating parity
            let mut frames = Self::field_groups(refs);
            sort_few(&mut frames, |f| core::cmp::Reverse(frame_num_wrap(&f[0])));
            if let Some((at, unseen)) = self.unseen_in_p_list(frames.len(), is_field_pic) {
                frames.insert(at, vec![unseen]);
            }
            let mut list = Self::alternate_parity(&frames, bottom_field_flag);
            list.extend(self.long_term_fields(bottom_field_flag));
            return list;
        }
        sort_few(&mut refs, |p| core::cmp::Reverse(frame_num_wrap(p)));
        if let Some((at, unseen)) = self.unseen_in_p_list(refs.len(), is_field_pic) {
            refs.insert(at, unseen);
        }
        // Append long-term refs sorted by ascending long_term_frame_idx (spec 8.2.4.2.1)
        refs.extend(self.long_term_ref_list());
        refs
    }

    /// What stands for the unseen references in the list of a P picture, and where, if it has
    /// `frames` short-term ones.
    fn unseen_in_p_list(&self, frames: usize, is_field_pic: bool) -> Option<(usize, Listed)> {
        // They are older than those that we have seen. But if long-term ones take up room, only the
        // latest is sure to be held still.
        let at = match self.may_hold_long_terms() {
            true => frames.min(1),
            false if self.may_hold_more() => frames,
            false => return None,
        };
        let any = self.any_reference(is_field_pic)?;
        Some((at, any.unseen(0)))
    }

    fn any_reference(&self, is_field_pic: bool) -> Option<Listed> {
        let last = self.short_term_refs(is_field_pic).pop();
        last.or_else(|| self.long_term_refs(is_field_pic).pop())
    }

    /// Group reference fields into the frames (complementary field pairs)
    /// they belong to: fields share a frame_num; a frame entry is its own
    /// group. Groups keep the order of their first field.
    fn field_groups(pics: Vec<Listed>) -> Vec<Vec<Listed>> {
        let mut groups: Vec<Vec<Listed>> = Vec::new();
        for p in pics {
            let pair = groups.iter_mut().find(|g| {
                p.unseen.or(g[0].unseen).is_none()
                    && p.structure != PictureStructure::Frame
                    && g[0].structure != PictureStructure::Frame
                    && g[0].frame_num == p.frame_num
            });
            match pair {
                Some(g) => g.push(p),
                None => groups.push(vec![p]),
            }
        }
        groups
    }

    /// Fields of `frames` (in frame order) alternating in parity, starting
    /// with the current field's: one cursor takes the next frame holding a
    /// reference field of the current parity, the other the next holding
    /// one of the other parity; when one runs out the other continues
    /// (spec 8.2.4.2.5). A frame entry provides both parities.
    fn alternate_parity(frames: &[Vec<Listed>], bottom_field_flag: bool) -> Vec<Listed> {
        let field = |f: &Vec<Listed>, bottom: bool| {
            f.iter()
                .find(|p| match p.structure {
                    _ if p.unseen.is_some() => true,
                    PictureStructure::Frame => true,
                    PictureStructure::BottomField => bottom,
                    PictureStructure::TopField => !bottom,
                })
                .cloned()
        };
        let same: Vec<_> = frames
            .iter()
            .filter_map(|f| field(f, bottom_field_flag))
            .collect();
        let other: Vec<_> = frames
            .iter()
            .filter_map(|f| field(f, !bottom_field_flag))
            .collect();
        let mut out = Vec::with_capacity(same.len() + other.len());
        let (mut a, mut b) = (same.into_iter(), other.into_iter());
        loop {
            let (x, y) = (a.next(), b.next());
            if x.is_none() && y.is_none() {
                break;
            }
            out.extend(x);
            out.extend(y);
        }
        out
    }

    /// Long-term reference fields for a field picture's lists: frames by
    /// ascending LongTermFrameIdx, split into alternating-parity fields.
    fn long_term_fields(&self, bottom_field_flag: bool) -> Vec<Listed> {
        let mut lt = self.long_term_refs(true);
        sort_few(&mut lt, |p| p.long_term_frame_idx);
        let mut frames: Vec<Vec<Listed>> = Vec::new();
        for p in lt {
            let same = |f: &&mut Vec<Listed>| f[0].long_term_frame_idx == p.long_term_frame_idx;
            match frames.iter_mut().find(same) {
                Some(frame) => frame.push(p),
                None => frames.push(vec![p]),
            }
        }
        Self::alternate_parity(&frames, bottom_field_flag)
    }

    /// B-slice field list (spec 8.2.4.2.4 / 8.2.4.2.5): frames ordered by
    /// the POC of their reference fields (the smaller when both are), those
    /// not after the current field first (`after_first` reverses that, for
    /// list 1), split into alternating-parity fields, then the long-term
    /// fields.
    fn b_field_list(
        &self,
        current_poc: i32,
        bottom_field_flag: bool,
        after_first: bool,
    ) -> Vec<Listed> {
        let short_term = self.b_short_term_refs(true, current_poc);
        let frames = Self::field_groups(short_term);
        let poc = |f: &Vec<Listed>| f.iter().map(Listed::order).min().unwrap_or(0);
        let mut before: Vec<_> = frames
            .iter()
            .filter(|f| poc(f) <= current_poc)
            .cloned()
            .collect();
        sort_few(&mut before, |f| core::cmp::Reverse(poc(f)));
        let mut after: Vec<_> = frames
            .iter()
            .filter(|f| poc(f) > current_poc)
            .cloned()
            .collect();
        sort_few(&mut after, |f| poc(f));
        let ordered: Vec<_> = if after_first {
            after.into_iter().chain(before).collect()
        } else {
            before.into_iter().chain(after).collect()
        };
        let mut list = Self::alternate_parity(&ordered, bottom_field_flag);
        list.extend(self.long_term_fields(bottom_field_flag));
        list
    }

    /// Reference pictures with status `status` (ShortTerm, or any
    /// LongTerm), as the current picture structure sees them, with their
    /// LongTermFrameIdx. A field picture sees a frame as its two fields; a
    /// frame picture sees a complementary reference field pair as one frame
    /// and cannot use a lone reference field (spec 8.2.4.2.1, 8.2.4.2.2). The
    /// views are built once per DPB entry, so repeated calls return the same
    /// pictures.
    fn ref_pictures(&self, long_term: bool, is_field_pic: bool) -> Vec<Listed> {
        let status = |e: &DpbEntry| match e.reference {
            ReferenceStatus::ShortTerm if !long_term => Some(None),
            ReferenceStatus::LongTerm(idx) if long_term => Some(Some(idx)),
            _ => None,
        };
        let mut out = Vec::new();
        for (i, e) in self.entries.iter().enumerate() {
            let Some(idx) = status(e) else { continue };
            let listed = |pic: &Arc<DecodedPicture>| Listed {
                pic: Arc::clone(pic),
                long_term_frame_idx: idx,
                doubt: e.doubt,
                unseen: None,
            };
            let is_frame = e.pic.structure == PictureStructure::Frame;
            if is_field_pic {
                if is_frame {
                    let views = e.field_views.get_or_init(|| {
                        [false, true].map(|bottom| Arc::new(e.pic.field_view(bottom)))
                    });
                    out.extend(views.iter().map(listed));
                } else {
                    out.push(listed(&e.pic));
                }
            } else if is_frame {
                out.push(listed(&e.pic));
            } else {
                // The first field of a complete pair, earlier in the DPB
                let partner = self.entries[..i].iter().find(|o| {
                    o.pic.structure != PictureStructure::Frame
                        && o.pic.structure != e.pic.structure
                        && o.pic.frame_num == e.pic.frame_num
                        && status(o) == Some(idx)
                });
                if let Some(o) = partner {
                    let (top, bottom) = if e.pic.structure == PictureStructure::TopField {
                        (&e.pic, &o.pic)
                    } else {
                        (&o.pic, &e.pic)
                    };
                    let frame = e
                        .frame_view
                        .get_or_init(|| Arc::new(DecodedPicture::pair_frame(top, bottom)));
                    let mut pair = listed(frame);
                    pair.doubt.missing |= o.doubt.missing;
                    pair.doubt.unsure |= o.doubt.unsure;
                    out.push(pair);
                }
            }
        }
        out
    }

    /// Every long-term reference picture with its LongTermFrameIdx, as the
    /// current picture structure sees them (see `ref_pictures`).
    pub(crate) fn long_term_refs(&self, is_field_pic: bool) -> Vec<Listed> {
        self.ref_pictures(true, is_field_pic)
    }

    /// Every short-term reference picture, as the current picture
    /// structure sees them, in no particular order.
    pub(crate) fn short_term_refs(&self, is_field_pic: bool) -> Vec<Listed> {
        self.ref_pictures(false, is_field_pic)
    }

    /// Those that B pictures have in their lists, for one with the order count `current_poc`.
    fn b_short_term_refs(&self, is_field_pic: bool, current_poc: i32) -> Vec<Listed> {
        let mut refs = self.short_term_refs(is_field_pic);
        refs.retain(|p| !p.doubt.left_out);
        // In front, so that it comes first among equals.
        let before = self.unseen.filter(|u| u.short).and_then(|u| u.before);
        if let Some(before) = before.filter(|before| *before <= current_poc) {
            let any = self.any_reference(is_field_pic);
            let unseen = any.map(|any| any.unseen(before.saturating_sub(1)));
            refs.splice(..0, unseen);
        }
        refs
    }

    /// Build ref_pic_list_0 for B slices (spec 8.2.4.2.3 / 8.2.4.2.5).
    /// Short-term refs with POC < current sorted by descending POC,
    /// then refs with POC > current sorted by ascending POC.
    /// For field pictures, additionally group by frame_num with same-parity first.
    pub(crate) fn ref_list_l0_b(
        &self,
        current_poc: i32,
        is_field_pic: bool,
        bottom_field_flag: bool,
    ) -> Vec<Listed> {
        if is_field_pic {
            return self.b_field_list(current_poc, bottom_field_flag, false);
        }
        let short_term = self.b_short_term_refs(false, current_poc);

        let mut before: Vec<_> = short_term
            .iter()
            .filter(|p| p.order() <= current_poc)
            .cloned()
            .collect();
        sort_few(&mut before, |a| core::cmp::Reverse(a.order())); // descending

        let mut after: Vec<_> = short_term
            .iter()
            .filter(|p| p.order() > current_poc)
            .cloned()
            .collect();
        sort_few(&mut after, |a| a.order()); // ascending

        before.extend(after);

        // Append long-term refs (spec 8.2.4.2.3)
        before.extend(self.long_term_ref_list());
        before
    }

    /// Build ref_pic_list_1 for B slices (spec 8.2.4.2.4 / 8.2.4.2.5).
    /// Short-term refs with POC > current sorted by ascending POC,
    /// then refs with POC <= current sorted by descending POC.
    /// If L1 == L0 and has more than one entry, swap the first two.
    pub(crate) fn ref_list_l1_b(
        &self,
        current_poc: i32,
        is_field_pic: bool,
        bottom_field_flag: bool,
    ) -> Vec<Listed> {
        let mut after = if is_field_pic {
            self.b_field_list(current_poc, bottom_field_flag, true)
        } else {
            self.frame_list_l1_b(current_poc)
        };

        // Spec 8.2.4.2.4: if L1 == L0 and has more than one entry, swap first two
        let l0 = self.ref_list_l0_b(current_poc, is_field_pic, bottom_field_flag);
        if after.len() > 1
            && after.len() == l0.len()
            && after
                .iter()
                .zip(l0.iter())
                .all(|(a, b)| Arc::ptr_eq(&a.pic, &b.pic) && a.unseen == b.unseen)
        {
            after.swap(0, 1);
        }

        after
    }

    /// Frame-picture list 1 before the L0 comparison (spec 8.2.4.2.3).
    fn frame_list_l1_b(&self, current_poc: i32) -> Vec<Listed> {
        let short_term = self.b_short_term_refs(false, current_poc);

        let mut after: Vec<_> = short_term
            .iter()
            .filter(|p| p.order() > current_poc)
            .cloned()
            .collect();
        sort_few(&mut after, |a| a.order()); // ascending

        let mut before: Vec<_> = short_term
            .iter()
            .filter(|p| p.order() <= current_poc)
            .cloned()
            .collect();
        sort_few(&mut before, |a| core::cmp::Reverse(a.order())); // descending

        after.extend(before);

        // Append long-term refs (spec 8.2.4.2.4)
        after.extend(self.long_term_ref_list());
        after
    }

    /// Apply ref_pic_list_modification to reorder a reference list (spec 8.2.4.3).
    /// `ops`: list of (modification_of_pic_nums_idc, abs_diff_pic_num_minus1)
    /// `curr_pic_num`: CurrPicNum (= frame_num for frames, 2*frame_num+1 for fields)
    /// `max_pic_num`: MaxPicNum (= MaxFrameNum for frames, 2*MaxFrameNum for fields)
    /// `is_field_pic`: true for field pictures (PicNum = 2*frame_num + parity_bit)
    /// `bottom_field_flag`: current field parity (only meaningful when is_field_pic)
    /// `short_term`: every short-term reference picture. A command can name one
    /// that the initial list had no room for, or that an earlier command pushed
    /// out of it (spec 8.2.4.3.1 picks from all short-term references).
    /// `long_term`: every long-term reference with its LongTermFrameIdx, for
    /// commands naming a LongTermPicNum (spec 8.2.4.3.2).
    /// A command that names a picture which isn't held puts a missing one into
    /// its place.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn apply_ref_list_modification(
        ref_list: &mut Vec<Listed>,
        ops: &[(u32, u32)],
        curr_pic_num: u32,
        max_pic_num: u32,
        is_field_pic: bool,
        bottom_field_flag: bool,
        short_term: &[Listed],
        long_term: &[Listed],
    ) -> Result<(), &'static str> {
        let num_active = ref_list.len();
        let mut pred_pic_num = curr_pic_num;
        let mut ref_idx_lx = 0usize;

        for &(idc, val) in ops {
            // Per spec 8.2.4.3.1, ref_idx_lx must stay in [0, num_active - 1].
            if ref_idx_lx >= num_active {
                return Err("more reference list modifications than entries");
            }
            if idc == 2 {
                // Long-term reference by LongTermPicNum (spec 8.2.4.3.2):
                // LongTermFrameIdx for frames, 2 * idx + 1 for a field of
                // the current parity and 2 * idx for the other
                let named = long_term.iter().find(|p| {
                    let idx = p.long_term_frame_idx.unwrap_or(0);
                    let lt_pic_num = if is_field_pic {
                        let same_parity =
                            (p.structure == PictureStructure::BottomField) == bottom_field_flag;
                        2 * idx + same_parity as u32
                    } else {
                        idx
                    };
                    lt_pic_num == val
                });
                Self::insert_at(ref_list, ref_idx_lx, named, num_active);
                ref_idx_lx += 1;
                continue;
            }
            if idc > 1 {
                continue; // idc=3 terminates the loop (handled by caller)
            }
            let abs_diff = val + 1;
            // Spec 8.2.4.3.1: modular arithmetic on pic_num. Use wrapping
            // ops to handle malformed streams where abs_diff exceeds the
            // valid range without panicking.
            let pic_num = if idc == 0 {
                if pred_pic_num >= abs_diff {
                    pred_pic_num - abs_diff
                } else {
                    pred_pic_num
                        .wrapping_add(max_pic_num)
                        .wrapping_sub(abs_diff)
                }
            } else {
                let sum = pred_pic_num.wrapping_add(abs_diff);
                if sum >= max_pic_num {
                    sum.wrapping_sub(max_pic_num)
                } else {
                    sum
                }
            };
            pred_pic_num = pic_num;

            // Spec 8.2.4.3.1: find the picture, shift entries right to make room,
            // insert at ref_idx_lx, then remove duplicates after ref_idx_lx.
            // For field pictures, PicNum = 2*frame_num + parity_bit (spec 8.2.4.1).
            let pic_num_match = |p: &Listed| -> bool {
                if is_field_pic {
                    let p_is_bottom = p.structure == PictureStructure::BottomField;
                    let same_parity = p_is_bottom == bottom_field_flag;
                    let p_pic_num = p.frame_num * 2 + if same_parity { 1 } else { 0 };
                    p_pic_num == pic_num
                } else {
                    p.frame_num == pic_num
                }
            };
            // It is named, so it is held, whatever was lost.
            let named = short_term.iter().find(|p| pic_num_match(p)).cloned();
            let named = named.map(|mut named| {
                named.doubt.unsure = false;
                named
            });
            Self::insert_at(ref_list, ref_idx_lx, named.as_ref(), num_active);

            ref_idx_lx += 1;
        }
        Ok(())
    }

    /// Put `named` at `ref_idx` of a list of `num_active` entries, shifting the
    /// rest right, and drop its later copies (spec 8.2.4.3.1 and 8.2.4.3.2,
    /// where PicNumF / LongTermPicNumF identify the same picture).
    fn insert_at(
        ref_list: &mut Vec<Listed>,
        ref_idx: usize,
        named: Option<&Listed>,
        num_active: usize,
    ) {
        let Some(named) = named else {
            let missing = ref_list[ref_idx].not_held();
            ref_list.insert(ref_idx, missing);
            ref_list.truncate(num_active);
            return;
        };
        ref_list.insert(ref_idx, named.clone());
        let mut at = 0;
        ref_list.retain(|listed| {
            at += 1;
            let same =
                Arc::ptr_eq(&listed.pic, &named.pic) && listed.doubt.missing == named.doubt.missing;
            at <= ref_idx + 1 || !same
        });
        while ref_list.len() < num_active {
            ref_list.push(named.not_held());
        }
        ref_list.truncate(num_active);
    }

    /// Compute Picture Order Count for the current picture (spec 8.2.1).
    /// TopFieldOrderCnt and BottomFieldOrderCnt of a frame from its
    /// PicOrderCnt (their minimum) and the bottom field's offset; for a field
    /// picture both are its own POC.
    pub(crate) fn frame_field_pocs(sps: &Sps, header: &SliceHeader, poc: i32) -> [i32; 2] {
        if header.field_pic_flag {
            return [poc, poc];
        }
        let bottom_delta = match sps.pic_order_cnt_type {
            0 => header.delta_pic_order_cnt_bottom,
            1 => sps
                .offset_for_top_to_bottom_field
                .wrapping_add(header.delta_pic_order_cnt[1]),
            _ => 0,
        };
        if bottom_delta >= 0 {
            [poc, poc.wrapping_add(bottom_delta)]
        } else {
            [poc.wrapping_sub(bottom_delta), poc]
        }
    }

    pub fn compute_poc(
        &mut self,
        sps: &Sps,
        header: &SliceHeader,
        nal_unit_type: NalUnitType,
        nal_ref_idc: u8,
    ) -> i32 {
        match sps.pic_order_cnt_type {
            0 => self.compute_poc_type0(sps, header, nal_unit_type, nal_ref_idc),
            1 => {
                let offset = self.frame_num_offset(sps, header, nal_unit_type);
                Self::compute_poc_type1(sps, header, offset, nal_ref_idc)
            }
            2 => {
                let offset = self.frame_num_offset(sps, header, nal_unit_type);
                Self::compute_poc_type2(header.frame_num, offset, nal_unit_type, nal_ref_idc)
            }
            _ => 0,
        }
    }

    /// FrameNumOffset of the current picture for POC types 1 and 2 (spec
    /// 8.2.1.2): grows by MaxFrameNum each time frame_num wraps. Records the
    /// current frame_num and offset as the previous picture's (repeated
    /// calls for further slices of the picture give the same result).
    fn frame_num_offset(
        &mut self,
        sps: &Sps,
        header: &SliceHeader,
        nal_unit_type: NalUnitType,
    ) -> i32 {
        let max_frame_num = 1i32 << (sps.log2_max_frame_num_minus4 + 4).min(16);
        let offset = if nal_unit_type == NalUnitType::SliceIdr {
            0
        } else if self.prev_frame_num > header.frame_num {
            self.prev_frame_num_offset.wrapping_add(max_frame_num)
        } else {
            self.prev_frame_num_offset
        };
        self.prev_frame_num = header.frame_num;
        self.prev_frame_num_offset = offset;
        offset
    }

    /// POC type 0 (spec 8.2.1.1) — uses pic_order_cnt_lsb with MSB wrapping.
    fn compute_poc_type0(
        &mut self,
        sps: &Sps,
        header: &SliceHeader,
        nal_unit_type: NalUnitType,
        nal_ref_idc: u8,
    ) -> i32 {
        if nal_unit_type == NalUnitType::SliceIdr {
            self.prev_poc_msb = 0;
            self.prev_poc_lsb = 0;
        }

        let shift = (sps.log2_max_pic_order_cnt_lsb_minus4 + 4).min(31);
        let max_poc_lsb = 1u32 << shift;
        let poc_lsb = header.pic_order_cnt_lsb;

        let poc_msb = if poc_lsb < self.prev_poc_lsb
            && (self.prev_poc_lsb - poc_lsb) >= max_poc_lsb / 2
        {
            self.prev_poc_msb.wrapping_add(max_poc_lsb as i32)
        } else if poc_lsb > self.prev_poc_lsb && (poc_lsb - self.prev_poc_lsb) > max_poc_lsb / 2 {
            self.prev_poc_msb.wrapping_sub(max_poc_lsb as i32)
        } else {
            self.prev_poc_msb
        };

        let top_field_order_cnt = poc_msb.wrapping_add(poc_lsb as i32);
        let poc = if header.field_pic_flag {
            // Field picture: POC is just this field's order count
            if header.bottom_field_flag {
                top_field_order_cnt.wrapping_add(header.delta_pic_order_cnt_bottom)
            } else {
                top_field_order_cnt
            }
        } else {
            // Frame: PicOrderCnt = min(TopFieldOrderCnt, BottomFieldOrderCnt)
            let bottom_field_order_cnt =
                top_field_order_cnt.wrapping_add(header.delta_pic_order_cnt_bottom);
            top_field_order_cnt.min(bottom_field_order_cnt)
        };

        if nal_ref_idc > 0 {
            self.prev_poc_msb = poc_msb;
            self.prev_poc_lsb = poc_lsb;
        }

        poc
    }

    /// POC type 1 (spec 8.2.1.2) — uses delta_pic_order_cnt with cycle offsets.
    /// POC type 1 (spec 8.2.1.2): expected order from the frame_num cycle
    /// in the SPS, plus the coded deltas.
    fn compute_poc_type1(
        sps: &Sps,
        header: &SliceHeader,
        frame_num_offset: i32,
        nal_ref_idc: u8,
    ) -> i32 {
        let expected_poc =
            Self::expected_poc_type1(sps, header.frame_num, frame_num_offset, nal_ref_idc);
        let top_field_order_cnt = expected_poc.wrapping_add(header.delta_pic_order_cnt[0]);
        let bottom_from_top = |top: i32| {
            top.wrapping_add(sps.offset_for_top_to_bottom_field)
                .wrapping_add(header.delta_pic_order_cnt[1])
        };
        if !header.field_pic_flag {
            top_field_order_cnt.min(bottom_from_top(top_field_order_cnt))
        } else if header.bottom_field_flag {
            // A bottom field codes only delta_pic_order_cnt[0]
            expected_poc
                .wrapping_add(sps.offset_for_top_to_bottom_field)
                .wrapping_add(header.delta_pic_order_cnt[0])
        } else {
            top_field_order_cnt
        }
    }

    /// expectedPicOrderCnt of type 1.
    fn expected_poc_type1(
        sps: &Sps,
        frame_num: u32,
        frame_num_offset: i32,
        nal_ref_idc: u8,
    ) -> i32 {
        let cycle_len = sps.num_ref_frames_in_pic_order_cnt_cycle as i32;
        let mut abs_frame_num = if cycle_len != 0 {
            frame_num_offset.wrapping_add(frame_num as i32)
        } else {
            0
        };
        if nal_ref_idc == 0 && abs_frame_num > 0 {
            abs_frame_num -= 1;
        }
        let mut expected_poc = 0i32;
        if abs_frame_num > 0 {
            let delta_per_cycle = sps
                .offset_for_ref_frame
                .iter()
                .fold(0i32, |a, &b| a.wrapping_add(b));
            let cycle = (abs_frame_num - 1) / cycle_len;
            let in_cycle = ((abs_frame_num - 1) % cycle_len) as usize;
            expected_poc = cycle.wrapping_mul(delta_per_cycle);
            for &o in sps.offset_for_ref_frame.iter().take(in_cycle + 1) {
                expected_poc = expected_poc.wrapping_add(o);
            }
        }
        if nal_ref_idc == 0 {
            expected_poc = expected_poc.wrapping_add(sps.offset_for_non_ref_pic);
        }
        expected_poc
    }

    /// POC type 2 (spec 8.2.1.3): output order is decoding order.
    fn compute_poc_type2(
        frame_num: u32,
        frame_num_offset: i32,
        nal_unit_type: NalUnitType,
        nal_ref_idc: u8,
    ) -> i32 {
        if nal_unit_type == NalUnitType::SliceIdr {
            return 0;
        }
        let abs = frame_num_offset.wrapping_add(frame_num as i32);
        if nal_ref_idc > 0 {
            abs.wrapping_mul(2)
        } else {
            abs.wrapping_mul(2).wrapping_sub(1)
        }
    }

    /// Sliding window reference marking (spec 8.2.5.3).
    /// While short-term ref count >= max_ref_frames, mark the oldest as unused.
    fn sliding_window_mark(&mut self) {
        self.drop_oldest_down_to(self.max_ref_frames.max(1) - 1, false);
    }

    /// Adaptive marking must leave no more references than the SPS allows (spec 8.2.5.4), but a
    /// damaged stream may not see to it. Called when a picture is marked.
    pub(crate) fn limit_references(&mut self) {
        self.drop_oldest_down_to(self.max_ref_frames.max(1), true);
        self.remove_unused();
        if self.may_hold_more() {
            let known: Vec<_> = self.entries.iter().filter(|e| !e.doubt.unsure).collect();
            if Self::count_frames(&known, true) >= self.max_ref_frames {
                // There is no room for any other.
                self.entries.retain(|e| !e.doubt.unsure);
                self.unseen = self.unseen.map(|unseen| Unseen {
                    short: false,
                    ..unseen
                });
            }
        }
    }

    /// Marks the oldest short-term references as unused until at most `count` frames are held.
    /// `once` as for `count_frames`: the sliding window adds up both kinds, and the limit on what
    /// marking leaves doesn't.
    fn drop_oldest_down_to(&mut self, count: usize, once: bool) {
        loop {
            let all: Vec<_> = self.entries.iter().collect();
            if Self::count_frames(&all, once) <= count {
                break;
            }
            // Evict the oldest short-term reference (first in insertion order).
            // Using insertion order handles frame_num wraparound correctly
            // (spec 8.2.5.3: evict smallest FrameNumWrap, which is the oldest).
            if let Some(idx) = self
                .entries
                .iter()
                .position(|e| e.reference == ReferenceStatus::ShortTerm)
            {
                // Evict both fields of this frame_num (if any)
                let evict_fn = self.entries[idx].pic.frame_num;
                for e in &mut self.entries {
                    if e.reference == ReferenceStatus::ShortTerm && e.pic.frame_num == evict_fn {
                        e.reference = ReferenceStatus::Unused;
                    }
                }
            } else {
                break;
            }
        }
    }

    /// Total ref count includes both short-term and long-term (spec 8.2.5.3).
    /// For field pictures, two fields of a frame count as ONE toward
    /// the limit: count distinct short-term frame_nums and long-term
    /// frame indices (a long-term frame may share its frame_num with
    /// a later short-term one once frame_num wraps). A frame with one field
    /// held for short and the other for long counts as two, or with `once`
    /// as one.
    fn count_frames(entries: &[&DpbEntry], once: bool) -> usize {
        let mut seen_frames = BTreeSet::new();
        for e in entries {
            match e.reference {
                ReferenceStatus::ShortTerm => seen_frames.insert((false, e.pic.frame_num)),
                ReferenceStatus::LongTerm(idx) => seen_frames.insert((true, idx)),
                ReferenceStatus::Unused => false,
            };
        }
        if once {
            let is_short = |e: &DpbEntry| e.reference == ReferenceStatus::ShortTerm;
            let is_long = |e: &DpbEntry| matches!(e.reference, ReferenceStatus::LongTerm(_));
            for e in entries.iter().filter(|e| is_short(e)) {
                let other = |is: &dyn Fn(&DpbEntry) -> bool| {
                    let mut others = entries.iter();
                    others.any(|o| is(o) && Self::is_pair_field(&e.pic, &o.pic))
                };
                if other(&is_long) && !other(&is_short) {
                    seen_frames.remove(&(false, e.pic.frame_num));
                }
            }
        }
        seen_frames.len()
    }

    /// The frame_num of the frame a PicNum names (spec 8.2.4.1). PicNum counts back
    /// from the current frame_num, so it's negative for frames from before frame_num
    /// last wrapped, whose frame_num is it plus MaxFrameNum.
    pub fn frame_num_for_pic_num(pic_num: i32, max_frame_num: u32) -> u32 {
        pic_num.rem_euclid(max_frame_num.max(1) as i32) as u32
    }

    /// Whether `pic` is the picture an MMCO names: the frame `frame_num`,
    /// or with `field` set, that field of it (a frame entry stands for
    /// both its fields).
    fn names(pic: &DecodedPicture, frame_num: u32, field: Option<PictureStructure>) -> bool {
        pic.frame_num == frame_num
            && field.is_none_or(|f| pic.structure == f || pic.structure == PictureStructure::Frame)
    }

    /// The other field of the pair `pic` (a field) belongs to, if `other`
    /// is it: a long-term index shared with it is kept (spec 8.2.5.4.3).
    fn is_pair_field(pic: &DecodedPicture, other: &DecodedPicture) -> bool {
        pic.structure != PictureStructure::Frame
            && other.structure != PictureStructure::Frame
            && other.structure != pic.structure
            && other.frame_num == pic.frame_num
    }

    /// Mark a short-term reference as unused by frame_num, or one field of
    /// it with `field` set (MMCO op=1).
    pub fn mark_short_term_unused(&mut self, frame_num: u32, field: Option<PictureStructure>) {
        let mut held = false;
        for entry in &mut self.entries {
            if entry.reference == ReferenceStatus::ShortTerm
                && Self::names(&entry.pic, frame_num, field)
            {
                // Both fields of a frame stored as a field pair
                entry.drop_field(field);
                held = true;
            }
        }
        if !held && !self.knows_all() && !self.may_hold_more() {
            self.doubt_all();
        }
        self.remove_unused();
    }

    /// Mark a long-term reference as unused by LongTermFrameIdx, or one
    /// field of it with `field` set (MMCO op=2).
    pub fn mark_long_term_unused(
        &mut self,
        long_term_frame_idx: u32,
        field: Option<PictureStructure>,
    ) {
        let mut held = false;
        for entry in &mut self.entries {
            if entry.reference == ReferenceStatus::LongTerm(long_term_frame_idx)
                && field.is_none_or(|f| {
                    entry.pic.structure == f || entry.pic.structure == PictureStructure::Frame
                })
            {
                entry.drop_field(field);
                held = true;
            }
        }
        if !held && !self.knows_all() && !self.unseen.is_some_and(|unseen| unseen.long) {
            self.doubt_all();
        }
        self.remove_unused();
    }

    /// Assign a short-term reference to long-term with given index (MMCO op=3).
    /// First marks any existing long-term with the same index as unused.
    pub fn assign_long_term(
        &mut self,
        frame_num: u32,
        field: Option<PictureStructure>,
        long_term_frame_idx: u32,
        current: &DecodedPicture,
    ) {
        // The named frame (both fields, when stored as a field pair) or field
        let targets: Vec<usize> = (0..self.entries.len())
            .filter(|&i| {
                let e = &self.entries[i];
                e.reference == ReferenceStatus::ShortTerm && Self::names(&e.pic, frame_num, field)
            })
            .collect();
        let Some(&first) = targets.first() else {
            // A frame becomes one with its first field that is named.
            let is_done = |e: &DpbEntry| {
                e.reference == ReferenceStatus::LongTerm(long_term_frame_idx)
                    && e.pic.structure == PictureStructure::Frame
                    && e.pic.frame_num == frame_num
            };
            if field.is_some() && self.entries.iter().any(is_done) {
                return;
            }
            self.assign_unheld(frame_num, field, long_term_frame_idx, current);
            return;
        };
        // Remove any other long-term with this index, except the other
        // field of the same frame
        let pic = Arc::clone(&self.entries[first].pic);
        for entry in &mut self.entries {
            if entry.reference == ReferenceStatus::LongTerm(long_term_frame_idx)
                && !Self::is_pair_field(&pic, &entry.pic)
            {
                entry.reference = ReferenceStatus::Unused;
            }
        }
        for i in targets {
            self.entries[i].reference = ReferenceStatus::LongTerm(long_term_frame_idx);
        }
        self.remove_unused();
    }

    /// The same for one that isn't held. It takes its place, so that the others keep theirs.
    /// `current` has the size and format.
    fn assign_unheld(
        &mut self,
        frame_num: u32,
        field: Option<PictureStructure>,
        long_term_frame_idx: u32,
        current: &DecodedPicture,
    ) {
        if self.knows_all() {
            return;
        }
        if !self.may_hold_more() {
            self.doubt_all();
        }
        let meta = PictureMeta {
            frame_num,
            structure: field.unwrap_or(PictureStructure::Frame),
            ..current.meta()
        };
        let pic = DecodedPicture::stand_in(meta, Arc::clone(&current.planes), current.flaws);
        let reference = ReferenceStatus::LongTerm(long_term_frame_idx);
        self.entries
            .retain(|e| e.reference != reference || Self::is_pair_field(&pic, &e.pic));
        let doubt = Doubt {
            missing: true,
            ..Doubt::default()
        };
        self.push(Arc::new(pic), reference, doubt);
    }

    /// Set max long-term frame index (MMCO op=4).
    /// All long-term refs with index > max are marked unused.
    /// max_long_term_frame_idx_plus1 = 0 means no long-term refs allowed.
    pub fn set_max_long_term_frame_idx(&mut self, max_long_term_frame_idx_plus1: u32) {
        if max_long_term_frame_idx_plus1 == 0 {
            if let Some(unseen) = &mut self.unseen {
                unseen.long = false;
            }
            // Mark ALL long-term refs as unused
            for entry in &mut self.entries {
                if matches!(entry.reference, ReferenceStatus::LongTerm(_)) {
                    entry.reference = ReferenceStatus::Unused;
                }
            }
        } else {
            let max_idx = max_long_term_frame_idx_plus1 - 1;
            for entry in &mut self.entries {
                if let ReferenceStatus::LongTerm(idx) = entry.reference {
                    if idx > max_idx {
                        entry.reference = ReferenceStatus::Unused;
                    }
                }
            }
        }
        self.remove_unused();
    }

    /// Clear all reference pictures (MMCO op=5).
    /// Marks all refs as unused and resets POC state.
    pub fn clear_all_refs(&mut self) {
        for entry in &mut self.entries {
            entry.reference = ReferenceStatus::Unused;
        }
        self.remove_unused();
        self.unseen = None;
        self.has_left_out = false;
        self.prev_poc_msb = 0;
        self.prev_poc_lsb = 0;
        // A picture with MMCO 5 counts as frame_num 0 and resets the offset
        self.prev_frame_num = 0;
        self.prev_frame_num_offset = 0;
    }

    /// Insert current picture as long-term reference with given index (MMCO op=6).
    /// Called after the picture is decoded and inserted into DPB.
    /// The picture must already be in the DPB as ShortTerm.
    pub fn mark_current_as_long_term(&mut self, long_term_frame_idx: u32, frame_num: u32) {
        // Remove any existing long-term with this index, except the first
        // field of the current picture's frame
        let current = self.entries.last().map(|e| Arc::clone(&e.pic));
        for entry in &mut self.entries {
            if entry.reference == ReferenceStatus::LongTerm(long_term_frame_idx)
                && !current
                    .as_ref()
                    .is_some_and(|c| Self::is_pair_field(c, &entry.pic))
            {
                entry.reference = ReferenceStatus::Unused;
            }
        }
        // Find the just-inserted picture and change to long-term
        for entry in self.entries.iter_mut().rev() {
            if entry.reference == ReferenceStatus::ShortTerm && entry.pic.frame_num == frame_num {
                entry.reference = ReferenceStatus::LongTerm(long_term_frame_idx);
                break;
            }
        }
        self.remove_unused();
    }

    /// Get list of long-term reference pictures, sorted by ascending long_term_frame_idx.
    /// Used to append to reference lists after short-term refs (spec 8.2.4.2.1, 8.2.4.2.3).
    fn long_term_ref_list(&self) -> Vec<Listed> {
        let mut refs = self.long_term_refs(false);
        sort_few(&mut refs, |p| p.long_term_frame_idx);
        refs
    }

    /// Remove entries that are unused for reference (freeing memory).
    fn remove_unused(&mut self) {
        self.entries
            .retain(|e| e.reference != ReferenceStatus::Unused);
    }
}

/// `sort_by_key` for lists of pictures, which hold no more than 32 frames or 64 fields. Equal keys
/// keep their order, as there.
///
/// Written by hand for the size of the WebAssembly module: the standard library's sort is made for
/// long lists, and its code comes again with each use. These ten took 20 KB of the compressed module.
fn sort_few<T, K: Ord>(list: &mut [T], key: impl Fn(&T) -> K) {
    for end in 1..list.len() {
        let mut at = end;
        while at > 0 && key(&list[at]) < key(&list[at - 1]) {
            list.swap(at, at - 1);
            at -= 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sort_for_short_lists_is_that_of_the_standard_library() {
        for seed in 0..500u32 {
            let next = |n: &mut u32| {
                *n = n.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                *n >> 16
            };
            let mut n = seed;
            // Few different keys, so that many are equal.
            let mut list: Vec<(u32, u32)> =
                (0..seed % 33).map(|at| (next(&mut n) % 9, at)).collect();
            let mut expected = list.clone();
            expected.sort_by_key(|item| core::cmp::Reverse(item.0));
            sort_few(&mut list, |item| core::cmp::Reverse(item.0));
            assert_eq!(list, expected);
        }
    }

    /// Damaged or hostile streams mark pictures in ways that the standard forbids. Whatever they
    /// do, no more than 16 frames are kept.
    #[test]
    fn references_stay_bounded_whatever_a_stream_says() {
        let insert = |dpb: &mut Dpb, pic, sliding_window| {
            dpb.insert_marked(pic, ReferenceStatus::ShortTerm, sliding_window);
            dpb.limit_references();
        };
        for sliding_window in [false, true] {
            // Adaptive marking that never drops one; no references allowed; the same frame_num
            // in every frame and every field.
            let mut dpb = Dpb::new(4);
            (0..99).for_each(|n| insert(&mut dpb, make_pic(n, 0), sliding_window));
            assert_eq!(dpb.entries.len(), 4);
            let mut dpb = Dpb::new(0);
            (0..99).for_each(|n| insert(&mut dpb, make_pic(n, 0), sliding_window));
            assert_eq!(dpb.entries.len(), 1);
            let mut dpb = Dpb::new(4);
            (0..99).for_each(|_| insert(&mut dpb, make_pic(5, 0), sliding_window));
            assert_eq!(dpb.entries.len(), 1);
            let mut dpb = Dpb::new(4);
            (0..99).for_each(|n| insert(&mut dpb, make_field(5, 0, n % 2 == 1), sliding_window));
            assert_eq!(dpb.entries.len(), 2);
        }
    }

    /// The count that -2^30 frames give is the lowest there is.
    #[test]
    fn order_count_type2_does_not_overflow() {
        let poc = Dpb::compute_poc_type2(0, 1 << 30, NalUnitType::Slice, 0);
        assert_eq!(poc, i32::MAX);
    }

    fn make_pic(frame_num: u32, poc: i32) -> Arc<DecodedPicture> {
        Arc::new(DecodedPicture::new_complete(
            PictureMeta {
                width: 16,
                height: 16,
                frame_num,
                pic_order_cnt: poc,
                field_poc: [poc, poc],
                mb_width: 1,
                is_intra: false,
                structure: crate::h264::decode::dpb::PictureStructure::Frame,
                chroma_422: false,
                sample_bytes: 1,
            },
            vec![],
            vec![],
            vec![],
            Motion::default(),
        ))
    }

    fn listed(frame_num: u32, poc: i32) -> Listed {
        Listed {
            pic: make_pic(frame_num, poc),
            long_term_frame_idx: None,
            doubt: Doubt::default(),
            unseen: None,
        }
    }

    #[test]
    fn test_dpb_insert_and_clear() {
        let mut dpb = Dpb::new(4);
        dpb.insert(make_pic(0, 0), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(1, 2), ReferenceStatus::ShortTerm);
        assert_eq!(dpb.short_term_ref_list(15, 16, false, false).len(), 2);
        dpb.clear();
        assert_eq!(dpb.short_term_ref_list(15, 16, false, false).len(), 0);
    }

    #[test]
    fn test_sliding_window() {
        let mut dpb = Dpb::new(2);
        dpb.insert(make_pic(0, 0), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(1, 2), ReferenceStatus::ShortTerm);
        assert_eq!(dpb.short_term_ref_list(15, 16, false, false).len(), 2);

        // Third insert triggers sliding window — oldest (frame_num=0) gets evicted
        dpb.insert(make_pic(2, 4), ReferenceStatus::ShortTerm);
        let refs = dpb.short_term_ref_list(15, 16, false, false);
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0].frame_num, 2); // newest first (descending)
        assert_eq!(refs[1].frame_num, 1);
    }

    #[test]
    fn test_poc_type2() {
        assert_eq!(Dpb::compute_poc_type2(0, 0, NalUnitType::SliceIdr, 3), 0);
        assert_eq!(Dpb::compute_poc_type2(1, 0, NalUnitType::Slice, 3), 2);
        assert_eq!(Dpb::compute_poc_type2(1, 0, NalUnitType::Slice, 0), 1);
        assert_eq!(Dpb::compute_poc_type2(5, 0, NalUnitType::Slice, 1), 10);
        // After frame_num wraps (MaxFrameNum 256) the offset keeps POC rising
        assert_eq!(Dpb::compute_poc_type2(2, 256, NalUnitType::Slice, 1), 516);
    }

    #[test]
    fn test_ref_list_sorted_descending() {
        let mut dpb = Dpb::new(4);
        dpb.insert(make_pic(3, 6), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(1, 2), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(5, 10), ReferenceStatus::ShortTerm);

        let refs = dpb.short_term_ref_list(15, 16, false, false);
        assert_eq!(refs[0].frame_num, 5);
        assert_eq!(refs[1].frame_num, 3);
        assert_eq!(refs[2].frame_num, 1);
    }

    fn make_field(frame_num: u32, poc: i32, bottom: bool) -> Arc<DecodedPicture> {
        let pic = make_pic(frame_num, poc);
        let mut field = Arc::try_unwrap(pic).unwrap();
        field.structure = if bottom {
            PictureStructure::BottomField
        } else {
            PictureStructure::TopField
        };
        Arc::new(field)
    }

    #[test]
    fn test_ref_list_in_decoding_order_not_display_order() {
        // I0, then P4, then a reference B2 shown before it: the B was decoded
        // last, so it has the highest PicNum and leads the P-slice list
        // (spec 8.2.4.2.1), although P4 comes later in display order
        let mut dpb = Dpb::new(4);
        dpb.insert(make_pic(0, 0), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(1, 8), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(2, 4), ReferenceStatus::ShortTerm);
        let refs = dpb.short_term_ref_list(3, 16, false, false);
        let nums: Vec<u32> = refs.iter().map(|p| p.frame_num).collect();
        assert_eq!(nums, [2, 1, 0]);
    }

    #[test]
    fn test_ref_list_after_frame_num_wraps() {
        // FrameNumWrap counts frame_nums above the current one as before the
        // wrap (spec 8.2.4.1), so 0 is newer than 15 when the current is 1
        let mut dpb = Dpb::new(4);
        dpb.insert(make_pic(14, 28), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(15, 30), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(0, 32), ReferenceStatus::ShortTerm);
        let refs = dpb.short_term_ref_list(1, 16, false, false);
        let nums: Vec<u32> = refs.iter().map(|p| p.frame_num).collect();
        assert_eq!(nums, [0, 15, 14]);
    }

    #[test]
    fn test_field_ref_list_in_decoding_order_not_display_order() {
        // Field pairs I0, P1 and a reference B-pair 2 shown between them: the
        // frames go by FrameNumWrap too (spec 8.2.4.2.2), same parity first
        let mut dpb = Dpb::new(4);
        for (frame_num, poc) in [(0, 0), (1, 16), (2, 8)] {
            dpb.insert(
                make_field(frame_num, poc, false),
                ReferenceStatus::ShortTerm,
            );
            dpb.insert(
                make_field(frame_num, poc + 1, true),
                ReferenceStatus::ShortTerm,
            );
        }
        let refs = dpb.short_term_ref_list(3, 16, true, true);
        let order: Vec<(u32, bool)> = refs
            .iter()
            .map(|p| (p.frame_num, p.structure == PictureStructure::BottomField))
            .collect();
        assert_eq!(
            order,
            [
                (2, true),
                (2, false),
                (1, true),
                (1, false),
                (0, true),
                (0, false)
            ]
        );
    }

    #[test]
    fn test_mmco_after_frame_num_wraps_names_a_frame_from_before() {
        // x264's B-pyramid: the reference B-frame with frame_num 1 marks the one
        // two before it unused, PicNum -2, which is frame_num 14 (MaxFrameNum 16)
        let mut dpb = Dpb::new(5);
        for (frame_num, poc) in [(13, 48), (14, 44), (15, 50), (0, 58)] {
            dpb.insert(make_pic(frame_num, poc), ReferenceStatus::ShortTerm);
        }
        assert_eq!(Dpb::frame_num_for_pic_num(1 - 3, 16), 14);
        dpb.mark_short_term_unused(Dpb::frame_num_for_pic_num(1 - 3, 16), None);
        let mut left: Vec<u32> = dpb
            .short_term_refs(false)
            .iter()
            .map(|p| p.frame_num)
            .collect();
        left.sort_unstable();
        assert_eq!(left, [0, 13, 15]);
        assert_eq!(Dpb::frame_num_for_pic_num(3, 16), 3);
        assert_eq!(Dpb::frame_num_for_pic_num(-16, 16), 0);
    }

    fn long_term_set(dpb: &Dpb, is_field_pic: bool) -> Vec<(i32, u32)> {
        let mut v: Vec<(i32, u32)> = dpb
            .long_term_refs(is_field_pic)
            .iter()
            .map(|p| (p.pic_order_cnt, p.long_term_frame_idx.unwrap()))
            .collect();
        v.sort_unstable();
        v
    }

    #[test]
    fn test_field_mmco3_gives_both_fields_one_long_term_index() {
        // MR6_BT_B: an I field marks both fields of the previous frame
        // long-term with the same LongTermFrameIdx, one command per field
        let mut dpb = Dpb::new(5);
        dpb.insert(make_field(4, 8, false), ReferenceStatus::ShortTerm);
        dpb.insert(make_field(4, 9, true), ReferenceStatus::ShortTerm);
        dpb.assign_long_term(4, Some(PictureStructure::TopField), 0, &make_pic(0, 0));
        dpb.assign_long_term(4, Some(PictureStructure::BottomField), 0, &make_pic(0, 0));
        assert_eq!(long_term_set(&dpb, true), [(8, 0), (9, 0)]);
        assert!(dpb.short_term_refs(true).is_empty());
    }

    #[test]
    fn test_frame_mmco_names_both_fields_of_a_pair() {
        // MR7_BT_B: a frame picture marks a frame decoded as two fields
        let mut dpb = Dpb::new(5);
        dpb.insert(make_field(3, 6, false), ReferenceStatus::ShortTerm);
        dpb.insert(make_field(3, 7, true), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(4, 8), ReferenceStatus::ShortTerm);
        dpb.assign_long_term(3, None, 1, &make_pic(0, 0));
        assert_eq!(long_term_set(&dpb, true), [(6, 1), (7, 1)]);
        dpb.mark_long_term_unused(1, None);
        assert!(dpb.long_term_refs(true).is_empty());
        dpb.mark_short_term_unused(4, None);
        assert!(dpb.short_term_refs(true).is_empty());
    }

    #[test]
    fn test_sliding_window_counts_long_term_frames_by_index() {
        // A long-term frame keeps its frame_num, which a short-term frame
        // reuses once frame_num wraps; they are still two frames
        let mut dpb = Dpb::new(3);
        dpb.insert(make_pic(6, 12), ReferenceStatus::LongTerm(0));
        dpb.insert(make_pic(5, 42), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(6, 44), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(7, 46), ReferenceStatus::ShortTerm);
        let mut left: Vec<u32> = dpb
            .short_term_refs(false)
            .iter()
            .map(|p| p.frame_num)
            .collect();
        left.sort_unstable();
        assert_eq!(left, [6, 7]);
        assert_eq!(long_term_set(&dpb, false), [(12, 0)]);
    }

    /// A frame with a long-term and a short-term field is one frame to the limit behind adaptive
    /// marking, though the sliding window counts it as two.
    #[test]
    fn a_frame_with_fields_of_both_kinds_counts_once() {
        let mut dpb = Dpb::new(2);
        for n in 0..4 {
            dpb.insert(
                make_field(n / 2, n as i32, n % 2 == 1),
                ReferenceStatus::ShortTerm,
            );
        }
        // The first field of frame 2 drops frame 0 and keeps the top field of frame 1 for long.
        dpb.mark_short_term_unused(0, None);
        dpb.assign_long_term(1, Some(PictureStructure::TopField), 0, &make_pic(0, 0));
        dpb.insert_marked(make_field(2, 4, false), ReferenceStatus::ShortTerm, false);
        dpb.limit_references();
        let short: Vec<_> = dpb.short_term_refs(true);
        let short: Vec<_> = short.iter().map(|p| p.pic_order_cnt).collect();
        assert_eq!(
            (short, long_term_set(&dpb, true)),
            (vec![3, 4], vec![(2, 0)])
        );

        // A short-term pair that has the same frame_num again is another frame.
        dpb.mark_short_term_unused(1, None);
        dpb.insert_marked(make_field(1, 34, false), ReferenceStatus::ShortTerm, false);
        dpb.insert_marked(make_field(1, 35, true), ReferenceStatus::ShortTerm, false);
        dpb.limit_references();
        let short: Vec<_> = dpb.short_term_refs(true);
        let short: Vec<_> = short.iter().map(|p| p.pic_order_cnt).collect();
        assert_eq!(
            (short, long_term_set(&dpb, true)),
            (vec![34, 35], vec![(2, 0)])
        );
    }

    #[test]
    fn test_unused_not_in_ref_list() {
        let mut dpb = Dpb::new(4);
        dpb.insert(make_pic(0, 0), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(1, 2), ReferenceStatus::Unused); // non-reference
        assert_eq!(dpb.short_term_ref_list(15, 16, false, false).len(), 1);
    }

    #[test]
    fn test_ref_list_l0_b() {
        let mut dpb = Dpb::new(5);
        // POCs: 0, 2, 4, 6, 8 — current POC is 5
        dpb.insert(make_pic(0, 0), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(1, 2), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(2, 4), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(3, 6), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(4, 8), ReferenceStatus::ShortTerm);

        let l0 = dpb.ref_list_l0_b(5, false, false);
        // Before (POC <= 5): 4, 2, 0 (descending POC)
        // After (POC > 5): 6, 8 (ascending POC)
        assert_eq!(l0.len(), 5);
        assert_eq!(l0[0].pic_order_cnt, 4);
        assert_eq!(l0[1].pic_order_cnt, 2);
        assert_eq!(l0[2].pic_order_cnt, 0);
        assert_eq!(l0[3].pic_order_cnt, 6);
        assert_eq!(l0[4].pic_order_cnt, 8);
    }

    #[test]
    fn test_ref_list_l1_b() {
        let mut dpb = Dpb::new(5);
        dpb.insert(make_pic(0, 0), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(1, 2), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(2, 4), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(3, 6), ReferenceStatus::ShortTerm);
        dpb.insert(make_pic(4, 8), ReferenceStatus::ShortTerm);

        let l1 = dpb.ref_list_l1_b(5, false, false);
        // After (POC > 5): 6, 8 (ascending POC)
        // Before (POC <= 5): 4, 2, 0 (descending POC)
        assert_eq!(l1.len(), 5);
        assert_eq!(l1[0].pic_order_cnt, 6);
        assert_eq!(l1[1].pic_order_cnt, 8);
        assert_eq!(l1[2].pic_order_cnt, 4);
        assert_eq!(l1[3].pic_order_cnt, 2);
        assert_eq!(l1[4].pic_order_cnt, 0);
    }

    /// Regression test for a fuzz-discovered panic.
    ///
    /// `apply_ref_list_modification` panicked with "index out of bounds"
    /// when a malformed bitstream contained more RPLM commands than there
    /// were active reference slots. `ref_idx_lx` grew past `num_active`,
    /// causing an out-of-bounds index after the shift-right + push.
    ///
    /// Fix: bail out of the loop when `ref_idx_lx >= num_active`.
    #[test]
    fn test_fuzz_regression_rplm_too_many_ops_no_panic() {
        // Build a ref list with 2 entries
        let mut ref_list = vec![listed(0, 0), listed(1, 2)];
        // Feed 10 RPLM ops (far more than the 2 active slots)
        // idc=0 means "subtract abs_diff_pic_num from pred_pic_num"
        // With val=0 → abs_diff=1 → pic_num = pred - 1
        let ops: Vec<(u32, u32)> = (0..10).map(|_| (0u32, 0u32)).collect();
        // This must not panic
        let short_term = ref_list.clone();
        let result = Dpb::apply_ref_list_modification(
            &mut ref_list,
            &ops,
            5,
            16,
            false,
            false,
            &short_term,
            &[],
        );
        assert!(result.is_err());
    }

    #[test]
    fn test_rplm_finds_a_reference_pushed_out_of_the_list() {
        // x264's weightp puts the same reference at indices 0 and 1 (with
        // different weights). With four references and four active entries,
        // the duplicate pushes the last of the initial list out, and the
        // final command then names it: it has to come from the DPB, not the
        // list. frame_num has wrapped at 16; the current picture's is 2.
        let short_term = [listed(1, 62), listed(0, 66), listed(15, 54), listed(14, 58)];
        // The initial list, by descending FrameNumWrap: 1, 0, 15, 14
        let mut ref_list = short_term.to_vec();
        let ops = [(0, 1), (0, 15), (1, 0), (0, 2)];
        Dpb::apply_ref_list_modification(
            &mut ref_list,
            &ops,
            2,
            16,
            false,
            false,
            &short_term,
            &[],
        )
        .unwrap();
        let nums: Vec<u32> = ref_list.iter().map(|p| p.frame_num).collect();
        assert_eq!(nums, [0, 0, 1, 14]);
    }
}
