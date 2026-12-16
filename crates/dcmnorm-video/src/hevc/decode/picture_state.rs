//! The picture being decoded: its planes, and what its blocks leave behind for later blocks, for the
//! loop filters and for later pictures.
//!
//! What belongs to one process of the standard is a type of its own in the module of that process
//! (`CodingTreeState`, `IntraModes`, `MotionField`, `QpState`, `EdgeStrengths`). Nobody else knows
//! how it is stored.

use std::cell::Cell;
use std::sync::Arc;

use crate::hevc::decode::boundary_strength::EdgeStrengths;
use crate::hevc::decode::coding_tree::CodingTreeState;
use crate::hevc::decode::dpb::{DecodedPicture, PictureRefLists};
use crate::hevc::decode::intra::IntraModes;
use crate::hevc::decode::motion::{Motion, MotionField};
use crate::hevc::decode::pixel::Pixel;
use crate::hevc::decode::qp::QpState;
use crate::hevc::decode::slice::SliceType;
use crate::hevc::decode::sps::Sps;

/// CuPredMode (7.4.9.5), and whether the coding unit is skipped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PredMode {
    Intra,
    Inter,
    Skip,
}

/// PartMode (7.4.9.5, table of `part_mode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PartMode {
    Part2Nx2N,
    PartNxN,
    Part2NxN,
    PartNx2N,
    Part2NxnU,
    Part2NxnD,
    PartnLx2N,
    PartnRx2N,
}

/// `inter_pred_idc` (7.4.9.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InterPredIdc {
    PredL0,
    PredL1,
    PredBi,
}

/// What slice decoding needs to know of the slice.
#[derive(Debug, Clone)]
pub struct SliceParams {
    pub slice_type: SliceType,
    /// MaxNumMergeCand.
    pub max_num_merge_cand: u32,
    pub num_ref_idx_l0_active: u32,
    /// 0 unless it is a B slice.
    pub num_ref_idx_l1_active: u32,
    pub mvd_l1_zero_flag: bool,
    /// Log2ParMrgLevel.
    pub log2_parallel_merge_level: u8,
    /// PicOrderCntVal of the current picture.
    pub poc: i32,
    /// PicOrderCntVal of the pictures in RefPicList0 and RefPicList1.
    pub ref_pic_list_pocs: [Vec<i32>; 2],
    /// Which of them are long-term reference pictures.
    pub ref_pic_list_is_lt: [Vec<bool>; 2],
    /// The same for every slice of the current picture so far, by its slice
    /// address (SliceAddrRs). Deblocking compares the reference pictures of
    /// a block in an earlier slice through that slice's lists, not the
    /// current slice's.
    pub picture_slice_ref_lists: Arc<PictureRefLists>,
    /// The pictures of RefPicList0 and RefPicList1.
    pub ref_frames_l0: Vec<Arc<DecodedPicture>>,
    pub ref_frames_l1: Vec<Arc<DecodedPicture>>,
    /// ColPic, if `slice_temporal_mvp_enabled_flag` is set and there is one.
    pub collocated_ref: Option<Arc<DecodedPicture>>,
    pub slice_temporal_mvp_enabled_flag: bool,
    pub collocated_from_l0_flag: bool,
    /// slice_deblocking_filter_disabled_flag: no boundary strengths (and so
    /// no deblocking) for the coding units of this slice.
    pub deblocking_disabled: bool,
    /// Slice-level chroma QP offsets (summed with PPS offsets in chroma
    /// QP derivation per spec 8.6.1).
    pub slice_cb_qp_offset: i32,
    pub slice_cr_qp_offset: i32,
    /// Whether per-CU chroma QP offset signaling is enabled for this slice.
    pub cu_chroma_qp_offset_enabled_flag: bool,
    /// Whether weighted prediction is active for this slice.
    pub weighted_pred_flag: bool,
    /// Prediction weight table (only meaningful when `weighted_pred_flag`).
    pub pred_weight_table: crate::hevc::decode::slice::PredWeightTable,
}

/// The picture being decoded.
pub struct PictureState<P: Pixel> {
    pub width: u32,
    pub height: u32,
    pub bit_depth: u8,
    /// Chroma sample bit depth (BitDepthC); may differ from luma.
    pub bit_depth_c: u8,
    pub log2_ctb_size: u8,
    /// PicWidthInCtbsY, for raster CTB addresses without a division.
    pub width_in_ctbs: usize,
    pub y_plane: Vec<P>,
    pub u_plane: Vec<P>,
    pub v_plane: Vec<P>,
    pub y_stride: usize,
    pub uv_stride: usize,
    /// `ChromaArrayType` (1 = 4:2:0, 2 = 4:2:2, 3 = 4:4:4). Selects the chroma
    /// geometry used across prediction, residual, and loop filters.
    pub chroma_array_type: u32,
    /// `log2(SubWidthC)` / `log2(SubHeightC)`: 1 for a subsampled chroma
    /// dimension (4:2:0 both; 4:2:2 width only), 0 for a full-resolution one
    /// (4:4:4 both; 4:2:2 height). Used to map luma coordinates to chroma.
    pub chroma_shift_w: u32,
    pub chroma_shift_h: u32,

    /// What the coding quadtree remembers of earlier coding units.
    pub coding_tree: CodingTreeState,
    /// Luma QPs and their prediction.
    pub qp: QpState,
    /// IntraPredModeY and IntraPredModeC.
    pub intra_modes: IntraModes,
    /// Vectors and reference indices.
    pub motion: MotionField,
    /// Boundary strengths for the deblocking filter.
    pub edges: EdgeStrengths,

    /// IsCuChromaQpOffsetCoded: `cu_chroma_qp_offset_flag` was decoded in
    /// the current chroma quantization group (7.3.8.4).
    pub is_cu_chroma_qp_offset_coded: bool,
    /// CuQpOffsetCb and CuQpOffsetCr (7.4.9.15). `decoder.rs` sets them to 0
    /// where a slice segment starts.
    pub cu_qp_offset_cb: i32,
    pub cu_qp_offset_cr: i32,
    /// Luma residual of the current transform unit after the inverse
    /// transform, kept for cross-component prediction (spec 8.6.6).
    pub ccp_luma_residual: Vec<i16>,
    /// Coefficient / residual buffer lent to each transform block in turn,
    /// so residual decoding does not allocate per block.
    pub coeff_buf: Vec<i16>,
    /// Deblocked Y / Cb / Cr copy that SAO reads from (reused per picture).
    pub sao_snapshot: [Vec<P>; 3],

    /// SAO parameters of every CTB, by its raster address.
    pub sao_params: Vec<crate::hevc::decode::sao::SaoParams>,
    /// SliceAddrRs of the slice that every CTB belongs to, by its raster
    /// address. -1 as long as the CTB isn't decoded.
    pub ctb_slice_addr: Vec<i32>,
    /// `slice_loop_filter_across_slices_enabled_flag` of the slice of every
    /// CTB. When false for the side that decides, deblocking/SAO across that
    /// slice boundary is suppressed. Indexed by CTB raster address.
    pub ctb_filter_across_slices: Vec<bool>,
    /// TileId of every CTB, by its raster address (6.5.1; there it is by
    /// address in tile scan). All 0 without tiles.
    pub ctb_tile_id: Vec<u32>,
    /// CtbAddrRsToTs of the CTBs decoded so far: the position in decoding
    /// order. SAO uses it to tell which of two slices is later.
    pub ctb_addr_ts: Vec<u32>,
    /// Per CTB: the deblocking (beta_offset, tc_offset) of the slice that
    /// contains it, i.e. slice_beta_offset_div2 * 2 and slice_tc_offset_div2
    /// * 2. Edges use the values of the slice containing their Q side.
    pub ctb_deblock_offsets: Vec<(i8, i8)>,
    /// Per 4x4 luma block: 1 where deblocking and SAO must leave samples
    /// unchanged (a cu_transquant_bypass CU, or a PCM CU when
    /// pcm_loop_filter_disabled_flag is set; spec 8.7.2.5.7, 8.7.3).
    pub no_filter: Vec<u8>,
    /// Entries of `no_filter` per row.
    pub no_filter_width: usize,
    /// True once any block of this picture is marked in `no_filter`, so
    /// the loop filters can skip the lookups for ordinary pictures.
    pub any_no_filter: bool,
    /// PPS `loop_filter_across_tiles_enabled_flag`: when false, deblocking
    /// and SAO must not use samples across a tile boundary.
    pub filter_across_tiles: bool,

    /// Bit `i` of number `l`: a block was predicted from entry `i` of list
    /// `l` since the decoder last cleared it.
    pub used_references: [u16; 2],
    /// The same for the motion of the collocated picture.
    pub used_collocated: Cell<bool>,
    /// Motion compensation scratch buffers, reused by every inter block of
    /// this picture (see `inter_pred::McScratch`).
    pub mc_scratch: crate::hevc::decode::inter_pred::McScratch<P>,
}

/// Buffers of earlier pictures that `PictureState::new_recycled` reuses.
pub struct RecycledBuffers<P: Pixel> {
    /// A finished picture's state: its tables and scratch buffers (planes,
    /// motion field and slice map were moved into the decoded picture).
    pub state: Option<PictureState<P>>,
    /// Luma, Cb and Cr planes of a picture that left the DPB.
    pub planes: Option<[Vec<P>; 3]>,
    /// Motion field of a picture that left the DPB.
    pub motion: Option<MotionField>,
}

impl<P: Pixel> Default for RecycledBuffers<P> {
    fn default() -> Self {
        Self {
            state: None,
            planes: None,
            motion: None,
        }
    }
}

/// The samples of `plane` from the first to the last of the `w` x `h` block
/// at `off`, rows `stride` apart.
pub(crate) fn block_mut<P: Pixel>(
    plane: &mut [P],
    off: usize,
    stride: usize,
    (w, h): (usize, usize),
) -> &mut [P] {
    if w == 0 || h == 0 {
        return &mut [];
    }
    &mut plane[off..off + (h - 1) * stride + w]
}

/// `buf` (or a new buffer) holding `n` copies of `value`.
pub(crate) fn refill<T: Clone>(buf: Option<Vec<T>>, n: usize, value: T) -> Vec<T> {
    match buf {
        Some(mut v) => {
            v.clear();
            v.resize(n, value);
            v
        }
        None => vec![value; n],
    }
}

/// A sample plane of `n` samples: `buf` as it is when it has that size,
/// otherwise zero-filled.
fn plane_buf<P: Pixel>(buf: Option<Vec<P>>, n: usize) -> Vec<P> {
    match buf {
        Some(v) if v.len() == n => v,
        other => refill(other, n, P::zero()),
    }
}

impl<P: Pixel> PictureState<P> {
    /// Reusing buffers of earlier pictures instead of
    /// allocating: the tables of a finished picture state (refilled with
    /// their initial values) and the sample planes / motion field of a
    /// picture that left the DPB. Planes are reused as they are, without
    /// clearing: decoding writes every sample inside the picture, and no
    /// process reads the CTU-alignment padding.
    pub fn new_recycled(sps: &Sps, mut recycled: RecycledBuffers<P>) -> Self {
        let old = recycled.state.as_mut();
        let old = old.map(|state| std::mem::take(&mut state.coding_tree));
        Self::with_coding_tree(sps, recycled, CodingTreeState::new(sps, old))
    }

    /// The same, with what the coding quadtree remembers made by the caller.
    /// Tests of the other processes need nothing of it.
    pub(crate) fn with_coding_tree(
        sps: &Sps,
        recycled: RecycledBuffers<P>,
        coding_tree: CodingTreeState,
    ) -> Self {
        let mut old = recycled.state;
        // Take field `$f` of the recycled state, if any.
        macro_rules! reuse {
            ($f:ident) => {
                old.as_mut().map(|o| std::mem::take(&mut o.$f))
            };
        }
        let [y_old, u_old, v_old] = match recycled.planes {
            Some([y, u, v]) => [Some(y), Some(u), Some(v)],
            None => [None, None, None],
        };
        let log2_ctb_size = sps.ctb_log2_size_y;
        let w = sps.pic_width_in_luma_samples;
        let h = sps.pic_height_in_luma_samples;
        // Planes and `no_filter` have CTU-aligned dimensions, so that blocks
        // of the last CTB row and column, which may extend past the picture
        // boundary, don't write out of bounds.
        let ctb_size = 1u32 << log2_ctb_size;
        let (width_in_ctbs, height_in_ctbs) = (w.div_ceil(ctb_size), h.div_ceil(ctb_size));
        let ctbs = (width_in_ctbs * height_in_ctbs) as usize;
        let w_aligned = width_in_ctbs * ctb_size;
        let h_aligned = height_in_ctbs * ctb_size;
        // Chroma geometry (spec table 6-1). `chroma_shift_*` is `log2` of the
        // subsampling factor, so `luma >> shift` yields the chroma coordinate
        // and `w_aligned >> shift` the chroma plane extent.
        let chroma_shift_w = if sps.sub_width_c() == 2 { 1 } else { 0 };
        let chroma_shift_h = if sps.sub_height_c() == 2 { 1 } else { 0 };
        let chroma_size = ((w_aligned >> chroma_shift_w) * (h_aligned >> chroma_shift_h)) as usize;
        let no_filter_width = (w_aligned / 4) as usize;
        Self {
            width: w,
            height: h,
            bit_depth: sps.bit_depth_luma,
            bit_depth_c: sps.bit_depth_chroma,
            log2_ctb_size,
            width_in_ctbs: width_in_ctbs as usize,
            y_plane: plane_buf(y_old, (w_aligned * h_aligned) as usize),
            u_plane: plane_buf(u_old, chroma_size),
            v_plane: plane_buf(v_old, chroma_size),
            y_stride: w_aligned as usize,
            uv_stride: (w_aligned >> chroma_shift_w) as usize,
            chroma_array_type: sps.chroma_array_type(),
            chroma_shift_w,
            chroma_shift_h,
            coding_tree,
            qp: QpState::new(sps, reuse!(qp)),
            intra_modes: IntraModes::new(sps, reuse!(intra_modes)),
            motion: MotionField::new(sps, recycled.motion.or_else(|| reuse!(motion))),
            edges: EdgeStrengths::new(sps, reuse!(edges)),
            is_cu_chroma_qp_offset_coded: false,
            cu_qp_offset_cb: 0,
            cu_qp_offset_cr: 0,
            ccp_luma_residual: reuse!(ccp_luma_residual).unwrap_or_default(),
            coeff_buf: reuse!(coeff_buf).unwrap_or_default(),
            sao_snapshot: reuse!(sao_snapshot).unwrap_or_default(),
            sao_params: refill(reuse!(sao_params), ctbs, Default::default()),
            ctb_slice_addr: refill(reuse!(ctb_slice_addr), ctbs, -1),
            ctb_filter_across_slices: refill(reuse!(ctb_filter_across_slices), ctbs, true),
            ctb_tile_id: refill(reuse!(ctb_tile_id), ctbs, 0),
            filter_across_tiles: true,
            ctb_addr_ts: refill(reuse!(ctb_addr_ts), ctbs, 0),
            ctb_deblock_offsets: refill(reuse!(ctb_deblock_offsets), ctbs, (0, 0)),
            no_filter: refill(
                reuse!(no_filter),
                no_filter_width * (h_aligned / 4) as usize,
                0,
            ),
            no_filter_width,
            any_no_filter: false,
            used_references: [0; 2],
            used_collocated: Cell::new(false),
            mc_scratch: match reuse!(mc_scratch) {
                Some(scratch) => scratch,
                None => crate::hevc::decode::inter_pred::McScratch::new(),
            },
        }
    }

    /// Mark a CU's 4x4 blocks as protected from deblocking and SAO: one with
    /// `cu_transquant_bypass_flag`, or a PCM one if
    /// `pcm_loop_filter_disabled_flag` is set.
    pub(crate) fn protect_from_filters(&mut self, x0: u32, y0: u32, log2_size: u8) {
        let n = ((1usize << log2_size) >> 2).max(1);
        let (bx, by) = ((x0 >> 2) as usize, (y0 >> 2) as usize);
        for j in 0..n {
            for i in 0..n {
                let idx = (by + j) * self.no_filter_width + bx + i;
                if let Some(v) = self.no_filter.get_mut(idx) {
                    *v = 1;
                }
            }
        }
        self.any_no_filter = true;
    }

    /// Forgets what a CTB that couldn't be decoded to its end has left behind for
    /// later blocks and for the loop filters. A repeated slice can decode
    /// it again, and doesn't set everything: an intra block has no motion, a slice
    /// without deblocking no edges.
    pub(crate) fn forget_ctb(&mut self, ctb_addr_rs: usize) {
        self.ctb_slice_addr[ctb_addr_rs] = -1;
        self.sao_params[ctb_addr_rs] = Default::default();
        let size = 1u32 << self.log2_ctb_size;
        let column = (ctb_addr_rs % self.width_in_ctbs) as u32;
        let row = (ctb_addr_rs / self.width_in_ctbs) as u32;
        let at = (column * size, row * size);
        self.motion.set(at, (size, size), Motion::default());
        self.edges.forget(at, size);
        let blocks = (size / 4) as usize;
        let rows = self.no_filter.chunks_mut(self.no_filter_width);
        for line in rows.skip((at.1 / 4) as usize).take(blocks) {
            line[(at.0 / 4) as usize..][..blocks].fill(0);
        }
    }

    /// Take the sample planes out, for a filter that writes them while it
    /// reads the rest of the state. `put_planes` puts them back.
    pub(crate) fn take_planes(&mut self) -> [Vec<P>; 3] {
        [
            std::mem::take(&mut self.y_plane),
            std::mem::take(&mut self.u_plane),
            std::mem::take(&mut self.v_plane),
        ]
    }

    pub(crate) fn put_planes(&mut self, [y, u, v]: [Vec<P>; 3]) {
        self.y_plane = y;
        self.u_plane = u;
        self.v_plane = v;
    }

    /// Move the finished picture out: its planes, motion field and slice
    /// map. What is left is only good for `new_recycled`.
    pub(crate) fn take_picture(
        &mut self,
        poc: i32,
        slice_ref_pic_list_pocs: Arc<PictureRefLists>,
    ) -> DecodedPicture {
        let [y, u, v] = self.take_planes().map(P::wrap_vec);
        let mut picture = DecodedPicture::new(y, u, v, self.width, self.height, poc);
        picture.motion = std::mem::take(&mut self.motion);
        picture.log2_ctb_size = self.log2_ctb_size;
        picture.y_stride = self.y_stride;
        picture.uv_stride = self.uv_stride;
        picture.chroma_shift_w = self.chroma_shift_w;
        picture.chroma_shift_h = self.chroma_shift_h;
        picture.slice_ref_pic_list_pocs = slice_ref_pic_list_pocs;
        picture.ctb_slice_addr = std::mem::take(&mut self.ctb_slice_addr);
        picture
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::motion::Mv;
    use crate::hevc::decode::sao::SaoType;
    use crate::hevc::decode::test_support;

    /// Nothing is left of the CTB, also where it reaches beyond the picture, and all of the others.
    #[test]
    fn a_forgotten_ctb() {
        // 3x2 CTBs. The last column has 8 samples in the picture, the last row as well.
        let sps = test_support::sps(40, 24, 4);
        let vector = Motion {
            pred_flag: [true, false],
            mv: [Mv { x: 4, y: 5 }, Mv::default()],
            ref_idx: [1, 0],
        };
        for forgotten in 0..6usize {
            let mut state = test_support::picture::<u8>(&sps);
            state.motion.set((0, 0), (40, 24), vector);
            state.edges.vertical.fill(1);
            state.edges.horizontal.fill(2);
            state.no_filter.fill(1);
            for params in &mut state.sao_params {
                params.type_idx = [SaoType::Band; 3];
            }
            state.forget_ctb(forgotten);
            for y in (0..24).step_by(4) {
                for x in (0..40).step_by(4) {
                    let kept = (y / 16 * 3 + x / 16) as usize != forgotten;
                    let block = (y / 4 * 10 + x / 4) as usize;
                    let what = format!("{x},{y} without {forgotten}");
                    assert_eq!(state.motion.at(x, y).unwrap().is_inter(), kept, "{what}");
                    assert_eq!(state.edges.vertical[block] > 0, kept, "{what}");
                    assert_eq!(state.edges.horizontal[block] > 0, kept, "{what}");
                    let block = (y / 4) as usize * state.no_filter_width + (x / 4) as usize;
                    assert_eq!(state.no_filter[block] > 0, kept, "{what}");
                }
            }
            for rs in 0..6 {
                let kept = rs != forgotten;
                assert_eq!(state.ctb_slice_addr[rs] != -1, kept);
                assert_eq!(state.sao_params[rs].type_idx[0] == SaoType::Band, kept);
            }
        }
    }
}
