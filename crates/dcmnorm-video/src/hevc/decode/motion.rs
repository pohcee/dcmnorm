//! Motion of prediction blocks: `prediction_unit( )` (7.3.8.6) and the derivation of motion vectors
//! and reference indices (8.5.3.2).

use crate::hevc::decode::cabac::{CabacContexts, CabacReader};
use crate::hevc::decode::dpb::DecodedPicture;
use crate::hevc::decode::error::DecodeError;
use crate::hevc::decode::picture_state::{
    refill, InterPredIdc, PartMode, PictureState, SliceParams,
};
use crate::hevc::decode::pixel::Pixel;
use crate::hevc::decode::slice::SliceType;
use crate::hevc::decode::sps::Sps;
use crate::hevc::decode::syntax_elements::{
    inter_pred_idc, merge_flag, merge_idx, mvd_coding, mvp_flag, ref_idx,
};

/// Motion vector (quarter-pel precision).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Mv {
    pub x: i16,
    pub y: i16,
}

/// The motion of a prediction block: predFlagLX, mvLX and refIdxLX for X = 0
/// and 1 (8.5.3.2.1). Without any predFlagLX it isn't inter predicted, or not
/// decoded.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Motion {
    pub pred_flag: [bool; 2],
    pub mv: [Mv; 2],
    pub ref_idx: [i8; 2],
}

impl Motion {
    pub fn is_inter(&self) -> bool {
        self.pred_flag[0] || self.pred_flag[1]
    }
}

/// The motion of every block of a picture. It stays with the decoded picture,
/// for the temporal vector prediction of later ones (8.5.3.2.8). There it is
/// read on a grid of 16x16 samples only, in the current picture on one of 4x4.
///
/// The default is a field without any motion, as a picture has that stands in
/// for a missing one. It takes no memory.
///
/// It has an entry for every 4x4 block: the smallest prediction blocks are 8x4 and 4x8.
#[derive(Debug, Default)]
pub struct MotionField {
    blocks: Vec<Motion>,
    blocks_per_row: usize,
    /// Size of the picture in luma samples.
    width: u32,
    height: u32,
}

impl MotionField {
    /// For a new picture: no block is inter predicted. Blocks that are never
    /// decoded, and intra blocks, stay so; `decode_prediction_unit` relies on
    /// that. Coding units lie inside the picture. `recycled` is the field of an
    /// earlier picture, perhaps of another size, whose memory can be used again.
    pub fn new(sps: &Sps, recycled: Option<Self>) -> Self {
        let width = sps.pic_width_in_luma_samples;
        let height = sps.pic_height_in_luma_samples;
        let blocks_per_row = width.div_ceil(4) as usize;
        let blocks = blocks_per_row * height.div_ceil(4) as usize;
        Self {
            blocks: refill(recycled.map(|old| old.blocks), blocks, Motion::default()),
            blocks_per_row,
            width,
            height,
        }
    }

    /// The motion at luma sample (`x`, `y`), or `None` outside the picture.
    #[inline]
    pub fn at(&self, x: u32, y: u32) -> Option<Motion> {
        if x >= self.width || y >= self.height {
            return None;
        }
        let block = (y / 4) as usize * self.blocks_per_row + (x / 4) as usize;
        self.blocks.get(block).copied()
    }

    /// Sets the motion of the prediction block of `w` x `h` samples at (`x`, `y`).
    pub(crate) fn set(&mut self, (x, y): (u32, u32), (w, h): (u32, u32), motion: Motion) {
        let left = (x / 4) as usize;
        let right = (left + (w / 4) as usize).min(self.blocks_per_row);
        let rows = self.blocks.chunks_mut(self.blocks_per_row.max(1));
        for row in rows.skip((y / 4) as usize).take((h / 4) as usize) {
            if let Some(blocks) = row.get_mut(left..right) {
                blocks.fill(motion);
            }
        }
    }
}

/// The motion of the neighbour at `(x_n, y_n)`, if it can give a candidate to the prediction block at
/// `(x0, y0)`: it is inside the picture, in the same slice and the same tile, already decoded and inter
/// predicted (6.4.2). What isn't decoded yet has no motion in the field. That goes for the third block of an
/// NxN coding unit as well, which the second one has below and to the left, so that it needs no rule of its
/// own here.
fn neighbour_motion<P: Pixel>(
    state: &PictureState<P>,
    x0: i32,
    y0: i32,
    x_n: i32,
    y_n: i32,
) -> Option<Motion> {
    // Out of picture bounds?
    if x_n < 0 || y_n < 0 || x_n >= state.width as i32 || y_n >= state.height as i32 {
        return None;
    }
    let log2_ctb = state.log2_ctb_size;
    let ctb_w = state.width_in_ctbs;
    let curr_ctb_rs = (y0 as usize >> log2_ctb) * ctb_w + (x0 as usize >> log2_ctb);
    let n_ctb_rs = (y_n as usize >> log2_ctb) * ctb_w + (x_n as usize >> log2_ctb);
    if n_ctb_rs != curr_ctb_rs
        && (state.ctb_slice_addr[n_ctb_rs] != state.ctb_slice_addr[curr_ctb_rs]
            || state.ctb_tile_id[n_ctb_rs] != state.ctb_tile_id[curr_ctb_rs])
    {
        return None;
    }
    let motion = state.motion.at(x_n as u32, y_n as u32);
    motion.filter(Motion::is_inter)
}

/// `prediction_unit( )` number `part_idx` of the coding unit at (`x_cb`, `y_cb`),
/// and its motion, which goes into `state.motion`. Returns `merge_flag`, which
/// the caller needs for `rqt_root_cbf`. The samples are predicted afterwards, by
/// `inter_pred::motion_compensation_cu` for the whole coding unit.
///
/// `(x_pb, y_pb)` and `(n_pb_w, n_pb_h)`: the prediction block in luma samples.
/// `ct_depth`: CtDepth. `skipped`: `cu_skip_flag`; then `merge_flag` isn't in the
/// data and is 1.
///
/// What is where:
/// - the syntax, 7.3.8.6 and 7.4.9.6, with the elements of
///   `syntax_elements.rs` in the order of the table there. With
///   `mvd_l1_zero_flag` MvdL1 of a bi-predicted block is 0 and not coded.
/// - 8.5.3.2.1 and 8.5.3.2.2: vectors are uLX of 16 bits, they wrap around.
///   Blocks of 8x4 and 4x8 get no bi-prediction from merging.
/// - merging, 8.5.3.2.2 to 8.5.3.2.5: spatial, temporal, combined and zero
///   candidates up to MaxNumMergeCand; the parallel merge level, and the
///   single list for coding units of 8x8 that comes with it. The second block
///   of a coding unit may not merge with the first where that would make one.
/// - vector prediction, 8.5.3.2.6 and 8.5.3.2.7, with scaling by POC distances
/// - the temporal candidate, 8.5.3.2.8 and 8.5.3.2.9, in `slice_params.
///   collocated_ref` (ColPic): motion from its `motion`, reference POCs and
///   long-term marks from `DecodedPicture::ref_lists_at`, which has the lists of
///   the slice that the collocated block is in. `slice_params` has them for the
///   current slice.
/// - the availability of neighbours, 6.4.2. `neighbour_motion` has them.
///
/// "The same reference picture" (8.5.3.2.2 and following) is the same POC here:
/// no two pictures in the decoded picture buffer have the same one.
///
/// What must hold for damaged data, which can have any indices and POCs:
/// - Whenever motion of the collocated picture is asked for, call
///   `state.used_collocated.set(true)`, also if it has none. If that picture is
///   damaged or missing, the current one counts as damaged, too.
/// - A reference index beyond its list, in the current or the collocated
///   picture, must not panic: such a candidate isn't available. `ref_idx` that
///   goes into `state.motion` may lie beyond the list. Motion compensation copes
///   with that, deblocking must as well.
/// - ColPic may be missing, have no motion, no lists at that place
///   (`ref_lists_at` is `None`), or in theory another size: no candidate then.
///   Don't read its field at a position outside of it.
/// - POC differences can exceed 32 bits: saturate (they are clipped to
///   -128..=127 for scaling anyway). A difference of 0 must not be divided by.
/// - `merge_idx` is less than MaxNumMergeCand, and the list must be that long.
#[allow(clippy::too_many_arguments)]
pub fn decode_prediction_unit<P: Pixel>(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    state: &mut PictureState<P>,
    slice_params: &SliceParams,
    (x_cb, y_cb): (u32, u32),
    log2_cb_size: u8,
    ct_depth: u8,
    skipped: bool,
    part_mode: PartMode,
    part_idx: u8,
    (x_pb, y_pb): (u32, u32),
    (n_pb_w, n_pb_h): (u32, u32),
) -> Result<bool, DecodeError> {
    let block = PredictionBlock {
        x: x_pb as i32,
        y: y_pb as i32,
        w: n_pb_w as i32,
        h: n_pb_h as i32,
    };
    let merge_flag = skipped || merge_flag(cabac, contexts);
    let motion = if merge_flag {
        let merge_idx = merge_idx(cabac, contexts, slice_params.max_num_merge_cand);
        let coding_block = CodingBlock {
            x: x_cb as i32,
            y: y_cb as i32,
            log2_size: log2_cb_size,
            part_mode,
            part_idx,
        };
        merge_motion(state, slice_params, &coding_block, &block, merge_idx)
    } else {
        let inter_pred_idc = match slice_params.slice_type {
            SliceType::B => inter_pred_idc(cabac, contexts, n_pb_w, n_pb_h, ct_depth),
            _ => InterPredIdc::PredL0,
        };
        let bi = inter_pred_idc == InterPredIdc::PredBi;
        let mut motion = Motion::default();
        for (x, uses_list, active) in [
            (
                0,
                inter_pred_idc != InterPredIdc::PredL1,
                slice_params.num_ref_idx_l0_active,
            ),
            (
                1,
                inter_pred_idc != InterPredIdc::PredL0,
                slice_params.num_ref_idx_l1_active,
            ),
        ] {
            if !uses_list {
                continue;
            }
            let ref_idx = ref_idx(cabac, contexts, active) as i8;
            let mvd = if x == 1 && bi && slice_params.mvd_l1_zero_flag {
                Mv::default()
            } else {
                mvd_coding(cabac, contexts)
            };
            let mvp_flag = mvp_flag(cabac, contexts);
            let mvp = predicted_vector(state, slice_params, &block, x, ref_idx, mvp_flag);
            motion.pred_flag[x] = true;
            motion.ref_idx[x] = ref_idx;
            // (8-94) to (8-97): modulo 2^16.
            motion.mv[x] = Mv {
                x: mvp.x.wrapping_add(mvd.x),
                y: mvp.y.wrapping_add(mvd.y),
            };
        }
        motion
    };
    state.motion.set((x_pb, y_pb), (n_pb_w, n_pb_h), motion);
    Ok(merge_flag)
}

/// A prediction block, in luma samples. Signed, because neighbours can lie outside of the picture.
#[derive(Debug, Clone, Copy)]
struct PredictionBlock {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

/// The coding block that a prediction block is part of.
#[derive(Debug, Clone, Copy)]
struct CodingBlock {
    x: i32,
    y: i32,
    log2_size: u8,
    part_mode: PartMode,
    part_idx: u8,
}

/// PicOrderCntVal and long-term mark of entry `ref_idx` of list `x`, if there is one.
#[inline]
fn reference(slice: &SliceParams, x: usize, ref_idx: i8) -> Option<(i32, bool)> {
    let i = usize::try_from(ref_idx).ok()?;
    let poc = *slice.ref_pic_list_pocs[x].get(i)?;
    Some((poc, *slice.ref_pic_list_is_lt[x].get(i)?))
}

/// `mv`, which spans the POC distance `td`, made to span `tb` ((8-179) to (8-183) and the same formulas
/// elsewhere). `None` for a distance of 0, which no reference picture has.
fn scale(mv: Mv, td: i32, tb: i32) -> Option<Mv> {
    if td == 0 {
        return None;
    }
    let (td, tb) = (td.clamp(-128, 127), tb.clamp(-128, 127));
    let tx = (16384 + (td.abs() >> 1)) / td;
    let factor = ((tb * tx + 32) >> 6).clamp(-4096, 4095);
    let component = |v: i16| {
        let product = factor * i32::from(v);
        let scaled = product.signum() * ((product.abs() + 127) >> 8);
        scaled.clamp(-32768, 32767) as i16
    };
    Some(Mv {
        x: component(mv.x),
        y: component(mv.y),
    })
}

/// The motion that the block takes over with `merge_idx` (8.5.3.2.2).
///
/// The candidates come in the order of mergeCandList, and those before `merge_idx` don't depend on later
/// ones. So the list only grows until it has that entry.
fn merge_motion<P: Pixel>(
    state: &PictureState<P>,
    slice: &SliceParams,
    cb: &CodingBlock,
    pb: &PredictionBlock,
    merge_idx: u32,
) -> Motion {
    let size = 1 << cb.log2_size;
    let mut motion = if slice.log2_parallel_merge_level > 2 && size == 8 {
        // All blocks of the coding unit have the candidates of the undivided one.
        let whole = PredictionBlock {
            x: cb.x,
            y: cb.y,
            w: size,
            h: size,
        };
        merge_candidate(state, slice, &whole, None, merge_idx as usize)
    } else {
        let second_of = (cb.part_idx == 1).then_some(cb.part_mode);
        merge_candidate(state, slice, pb, second_of, merge_idx as usize)
    };
    if motion.pred_flag == [true; 2] && pb.w + pb.h == 12 {
        motion.pred_flag[1] = false;
        motion.mv[1] = Mv::default();
        motion.ref_idx[1] = 0;
    }
    motion
}

/// Entry `merge_idx` of mergeCandList. `second_of`: the block is the second one of a coding unit divided
/// like this.
fn merge_candidate<P: Pixel>(
    state: &PictureState<P>,
    slice: &SliceParams,
    pb: &PredictionBlock,
    second_of: Option<PartMode>,
    merge_idx: usize,
) -> Motion {
    // Four spatial candidates at most, and the temporal one.
    let mut list = [Motion::default(); 5];
    let mut len = 0;
    for candidate in spatial_merge_candidates(state, slice, pb, second_of)
        .into_iter()
        .flatten()
    {
        list[len] = candidate;
        len += 1;
    }
    if merge_idx < len {
        return list[merge_idx];
    }

    let is_b = slice.slice_type == SliceType::B;
    let mut temporal = Motion::default();
    for x in 0..=usize::from(is_b) {
        if let Some(mv) = temporal_vector(state, slice, pb, x, 0) {
            temporal.pred_flag[x] = true;
            temporal.mv[x] = mv;
        }
    }
    if temporal.is_inter() {
        list[len] = temporal;
        len += 1;
        if merge_idx < len {
            return temporal;
        }
    }

    // Combined candidates (8.5.3.2.4): L0 of one and L1 of another one, by table 8-7. The list isn't full,
    // as merge_idx is less than MaxNumMergeCand.
    if is_b {
        const PAIRS: [(usize, usize); 12] = [
            (0, 1),
            (1, 0),
            (0, 2),
            (2, 0),
            (1, 2),
            (2, 1),
            (0, 3),
            (3, 0),
            (1, 3),
            (3, 1),
            (2, 3),
            (3, 2),
        ];
        let pairs = len * len.saturating_sub(1);
        for &(c0, c1) in PAIRS.iter().take(pairs) {
            let (c0, c1) = (&list[c0], &list[c1]);
            if !c0.pred_flag[0] || !c1.pred_flag[1] {
                continue;
            }
            let references = (
                reference(slice, 0, c0.ref_idx[0]),
                reference(slice, 1, c1.ref_idx[1]),
            );
            let (Some((poc0, _)), Some((poc1, _))) = references else {
                continue;
            };
            if poc0 == poc1 && c0.mv[0] == c1.mv[1] {
                continue;
            }
            if len == merge_idx {
                return Motion {
                    pred_flag: [true; 2],
                    mv: [c0.mv[0], c1.mv[1]],
                    ref_idx: [c0.ref_idx[0], c1.ref_idx[1]],
                };
            }
            len += 1;
        }
    }

    // Zero vectors (8.5.3.2.5), with the reference indices one after another and then 0.
    let num_ref_idx = if is_b {
        slice.num_ref_idx_l0_active.min(slice.num_ref_idx_l1_active)
    } else {
        slice.num_ref_idx_l0_active
    };
    let zero_idx = merge_idx - len;
    let ref_idx = if zero_idx < num_ref_idx as usize {
        zero_idx as i8
    } else {
        0
    };
    Motion {
        pred_flag: [true, is_b],
        mv: [Mv::default(); 2],
        ref_idx: [ref_idx, if is_b { ref_idx } else { 0 }],
    }
}

/// The spatial candidates in the order of mergeCandList: A1, B1, B0, A0 and B2 (8.5.3.2.3).
fn spatial_merge_candidates<P: Pixel>(
    state: &PictureState<P>,
    slice: &SliceParams,
    pb: &PredictionBlock,
    second_of: Option<PartMode>,
) -> [Option<Motion>; 5] {
    use PartMode::*;
    let level = slice.log2_parallel_merge_level;
    let candidate = |x: i32, y: i32| {
        // Blocks of the same merge estimation region are found at the same time.
        if pb.x >> level == x >> level && pb.y >> level == y >> level {
            return None;
        }
        neighbour_motion(state, pb.x, pb.y, x, y)
    };
    let (left, above) = (pb.x - 1, pb.y - 1);
    let (right, below) = (pb.x + pb.w, pb.y + pb.h);
    // Merged with the first block, the second one would make the undivided unit.
    let a1 = match second_of {
        Some(PartNx2N | PartnLx2N | PartnRx2N) => None,
        _ => candidate(left, below - 1),
    };
    let b1 = match second_of {
        Some(Part2NxN | Part2NxnU | Part2NxnD) => None,
        _ => candidate(right - 1, above),
    };
    let b0 = candidate(right, above);
    let a0 = candidate(left, below);

    // A candidate is left out if one of these, which is available, has the same motion. They count even
    // if they were left out themselves.
    let differing = |candidate: Option<Motion>, others: &[Option<Motion>]| {
        candidate.filter(|_| !others.contains(&candidate))
    };
    let list = [
        a1,
        differing(b1, &[a1]),
        differing(b0, &[b1]),
        differing(a0, &[a1]),
    ];
    let b2 = if list.iter().all(Option::is_some) {
        None
    } else {
        differing(candidate(left, above), &[a1, b1])
    };
    let [a1, b1, b0, a0] = list;
    [a1, b1, b0, a0, b2]
}

/// mvpLX for the reference picture `ref_idx` of list `x` (8.5.3.2.6).
fn predicted_vector<P: Pixel>(
    state: &PictureState<P>,
    slice: &SliceParams,
    pb: &PredictionBlock,
    x: usize,
    ref_idx: i8,
    mvp_flag: bool,
) -> Mv {
    let Some(target) = reference(slice, x, ref_idx) else {
        return Mv::default();
    };
    let [a, b] = spatial_vectors(state, slice, pb, x, target);
    // mvpListLX without the candidates that aren't there.
    let mut list = a.into_iter().chain(b.filter(|_| a != b));
    let wanted = usize::from(mvp_flag);
    let spatial = usize::from(a.is_some()) + usize::from(b.is_some() && a != b);
    if let Some(mv) = list.nth(wanted) {
        return mv;
    }
    if wanted == spatial {
        return temporal_vector(state, slice, pb, x, ref_idx).unwrap_or_default();
    }
    Mv::default()
}

/// mvLXA and mvLXB (8.5.3.2.7), for a reference picture with this POC and long-term mark.
fn spatial_vectors<P: Pixel>(
    state: &PictureState<P>,
    slice: &SliceParams,
    pb: &PredictionBlock,
    x: usize,
    target: (i32, bool),
) -> [Option<Mv>; 2] {
    let (target_poc, target_is_long_term) = target;
    // The lists of a neighbour in the order in which they are looked at, with its vector and the
    // reference picture that this is for.
    let vectors = |motion: &Motion| {
        let (motion, y) = (*motion, 1 - x);
        [x, y].into_iter().filter_map(move |list| {
            if !motion.pred_flag[list] {
                return None;
            }
            let (poc, is_long_term) = reference(slice, list, motion.ref_idx[list])?;
            Some((motion.mv[list], poc, is_long_term))
        })
    };
    // A vector to the same picture.
    let same_picture = |neighbours: &[Option<Motion>]| {
        let mut all = neighbours.iter().flatten().flat_map(vectors);
        all.find_map(|(mv, poc, _)| (poc == target_poc).then_some(mv))
    };
    // A vector to any picture that has the same mark. Distances only count between short-term ones.
    let any_picture = |neighbours: &[Option<Motion>]| {
        let mut all = neighbours.iter().flatten().flat_map(vectors);
        let (mv, poc, _) = all.find(|&(_, _, lt)| lt == target_is_long_term)?;
        if target_is_long_term || poc == target_poc {
            return Some(mv);
        }
        let td = slice.poc.saturating_sub(poc);
        scale(mv, td, slice.poc.saturating_sub(target_poc))
    };
    let neighbour = |x, y| neighbour_motion(state, pb.x, pb.y, x, y);
    let (left, above) = (pb.x - 1, pb.y - 1);
    let (right, below) = (pb.x + pb.w, pb.y + pb.h);

    let neighbours_a = [neighbour(left, below), neighbour(left, below - 1)];
    // isScaledFlagLX: then only A can have been scaled. Otherwise B takes that part, too.
    let has_a = neighbours_a.iter().any(Option::is_some);
    let a = same_picture(&neighbours_a).or_else(|| any_picture(&neighbours_a));

    let neighbours_b = [
        neighbour(right, above),
        neighbour(right - 1, above),
        neighbour(left, above),
    ];
    let b = same_picture(&neighbours_b);
    if has_a {
        [a, b]
    } else {
        [b, any_picture(&neighbours_b)]
    }
}

/// mvLXCol, the candidate from the collocated picture for reference picture `ref_idx` of list `x`
/// (8.5.3.2.8).
fn temporal_vector<P: Pixel>(
    state: &PictureState<P>,
    slice: &SliceParams,
    pb: &PredictionBlock,
    x: usize,
    ref_idx: i8,
) -> Option<Mv> {
    if !slice.slice_temporal_mvp_enabled_flag {
        return None;
    }
    state.used_collocated.set(true);
    let col_pic = slice.collocated_ref.as_deref()?;
    if (col_pic.width, col_pic.height) != (state.width, state.height) {
        return None;
    }
    let target = reference(slice, x, ref_idx)?;
    let (right, below) = (pb.x + pb.w, pb.y + pb.h);
    let same_ctb_row = pb.y >> state.log2_ctb_size == below >> state.log2_ctb_size;
    // Positions beyond the picture have no motion.
    same_ctb_row
        .then(|| collocated_vector(slice, col_pic, right, below, x, target))
        .flatten()
        .or_else(|| {
            let centre = (pb.x + (pb.w >> 1), pb.y + (pb.h >> 1));
            collocated_vector(slice, col_pic, centre.0, centre.1, x, target)
        })
}

/// mvLXCol from the block of ColPic that covers this position on its grid of 16x16 (8.5.3.2.9).
fn collocated_vector(
    slice: &SliceParams,
    col_pic: &DecodedPicture,
    x_col: i32,
    y_col: i32,
    x: usize,
    (target_poc, target_is_long_term): (i32, bool),
) -> Option<Mv> {
    if x_col >= col_pic.width as i32 || y_col >= col_pic.height as i32 {
        return None;
    }
    let (x_col, y_col) = (x_col as u32 & !15, y_col as u32 & !15);
    let col = col_pic.motion.at(x_col, y_col)?;
    let list = match col.pred_flag {
        [false, false] => return None,
        [false, true] => 1,
        [true, false] => 0,
        [true, true] => {
            // NoBackwardPredFlag: no reference picture comes later than the current one.
            let mut pocs = slice.ref_pic_list_pocs.iter().flatten();
            if pocs.all(|&poc| poc <= slice.poc) {
                x
            } else {
                usize::from(slice.collocated_from_l0_flag)
            }
        }
    };
    let lists = col_pic.ref_lists_at(x_col, y_col)?;
    let i = usize::try_from(col.ref_idx[list]).ok()?;
    let col_poc = *lists.pocs[list].get(i)?;
    if *lists.is_long_term[list].get(i)? != target_is_long_term {
        return None;
    }
    let mv = col.mv[list];
    let td = col_pic.poc.saturating_sub(col_poc);
    let tb = slice.poc.saturating_sub(target_poc);
    if target_is_long_term || td == tb {
        return Some(mv);
    }
    scale(mv, td, tb)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::dpb::SliceRefLists;
    use crate::hevc::decode::pixel::PixelData;
    use crate::hevc::decode::test_support::{self, partitions, Layout, Random};
    use std::sync::Arc;

    fn mv(x: i16, y: i16) -> Mv {
        Mv { x, y }
    }

    /// (8-179) to (8-183) by hand. td 2, tb 1: tx 8192, factor 128, half of it rounded away from 0
    /// only beyond 127/256.
    #[test]
    fn scaling() {
        assert_eq!(scale(mv(10, -10), 2, 1), Some(mv(5, -5)));
        assert_eq!(scale(mv(11, -11), 2, 1), Some(mv(5, -5)));
        // td 3, tb -2: tx = 16385 / 3 = 5461, factor = (-10922 + 32) >> 6 = -171.
        assert_eq!(scale(mv(100, -7), 3, -2), Some(mv(-67, 5)));
        // The factor ends at 4095 and -4096, the vector at 16 bits.
        assert_eq!(scale(mv(16, 32767), 1, 127), Some(mv(256, 32767)));
        assert_eq!(scale(mv(16, 32767), -1, 127), Some(mv(-256, -32768)));
        // Distances are cut to -128..=127.
        assert_eq!(scale(mv(64, 0), 1000, 127), Some(mv(64, 0)));
        assert_eq!(scale(mv(64, 0), i32::MIN, -128), Some(mv(64, 0)));
        assert_eq!(scale(mv(64, 0), 0, 5), None);
    }

    #[test]
    fn field_positions() {
        let sps = test_support::sps(24, 16, 4);
        let mut field = MotionField::new(&sps, None);
        let motion = Motion {
            pred_flag: [true, false],
            mv: [mv(1, 2), mv(0, 0)],
            ref_idx: [1, 0],
        };
        field.set((16, 4), (8, 12), motion);
        for y in 0..16 {
            for x in 0..24 {
                let expected = if x >= 16 && y >= 4 {
                    motion
                } else {
                    Motion::default()
                };
                assert_eq!(field.at(x, y), Some(expected), "{x},{y}");
            }
        }
        assert_eq!(field.at(24, 0), None);
        assert_eq!(field.at(0, 16), None);
        assert_eq!(field.at(u32::MAX, u32::MAX), None);
        // A block that reaches beyond the picture, and a smaller picture in the same memory.
        field.set((16, 8), (64, 64), motion);
        let field = MotionField::new(&test_support::sps(8, 8, 4), Some(field));
        assert_eq!(field.at(7, 7), Some(Motion::default()));
        assert_eq!(field.at(8, 0), None);
        assert_eq!(MotionField::default().at(0, 0), None);
    }

    // A transcription of 8.5.3.2 as it is written there, with its names. It keeps its own record of the
    // picture and builds every list to its end.

    #[derive(Clone, Copy, Default, PartialEq, Debug)]
    struct Cand {
        available: bool,
        pred_flag: [bool; 2],
        mv: [[i32; 2]; 2],
        ref_idx: [i32; 2],
    }

    struct Spec<'a> {
        pic_w: i32,
        pic_h: i32,
        ctb_log2: i32,
        layout: &'a Layout,
        /// By 4x4 block: CuPredMode is MODE_INTER, and the motion.
        motion: Vec<Cand>,
        slice: &'a SliceParams,
        col: &'a DecodedPicture,
    }

    /// xCb, yCb, nCbS, xPb, yPb, nPbW, nPbH, partIdx and PartMode.
    #[derive(Clone, Copy, Debug)]
    struct Pu {
        x_cb: i32,
        y_cb: i32,
        n_cbs: i32,
        x_pb: i32,
        y_pb: i32,
        w: i32,
        h: i32,
        part_idx: i32,
        part_mode: PartMode,
    }

    impl Spec<'_> {
        /// 6.4.2, and the motion there.
        fn pb_available(&self, p: &Pu, x: i32, y: i32) -> Cand {
            let same_cb =
                p.x_cb <= x && p.y_cb <= y && p.x_cb + p.n_cbs > x && p.y_cb + p.n_cbs > y;
            let available = if !same_cb {
                self.layout.available(p.x_pb, p.y_pb, x, y)
            } else {
                !(p.w << 1 == p.n_cbs
                    && p.h << 1 == p.n_cbs
                    && p.part_idx == 1
                    && p.y_cb + p.h <= y
                    && p.x_cb + p.w > x)
            };
            if !available {
                return Cand::default();
            }
            let cand = self.motion[((y >> 2) * ((self.pic_w + 3) >> 2) + (x >> 2)) as usize];
            Cand {
                available: cand.pred_flag != [false; 2],
                ..cand
            }
        }

        fn poc(&self, list: usize, ref_idx: i32) -> i32 {
            self.slice.ref_pic_list_pocs[list][ref_idx as usize]
        }

        fn is_lt(&self, list: usize, ref_idx: i32) -> bool {
            self.slice.ref_pic_list_is_lt[list][ref_idx as usize]
        }

        fn scaled(mv: [i32; 2], td: i32, tb: i32) -> [i32; 2] {
            let td = td.clamp(-128, 127);
            let tb = tb.clamp(-128, 127);
            let tx = (16384 + (td.abs() >> 1)) / td;
            let dist_scale_factor = ((tb * tx + 32) >> 6).clamp(-4096, 4095);
            mv.map(|v| {
                let product = dist_scale_factor * v;
                (product.signum() * ((product.abs() + 127) >> 8)).clamp(-32768, 32767)
            })
        }

        /// 8.5.3.2.9
        fn collocated(&self, x: i32, y: i32, ref_idx: i32, list: usize) -> Option<[i32; 2]> {
            let (x, y) = (((x >> 4) << 4) as u32, ((y >> 4) << 4) as u32);
            let col = self.col.motion.at(x, y).unwrap();
            if !col.is_inter() {
                return None;
            }
            let no_backward_pred = (0..2).all(|l| {
                let pocs = &self.slice.ref_pic_list_pocs[l];
                pocs.iter().all(|&poc| poc - self.slice.poc <= 0)
            });
            let list_col = if !col.pred_flag[0] {
                1
            } else if !col.pred_flag[1] {
                0
            } else if no_backward_pred {
                list
            } else {
                self.slice.collocated_from_l0_flag as usize
            };
            let ctb_w = self.col.width.div_ceil(1 << self.col.log2_ctb_size);
            let ctb = (y >> self.col.log2_ctb_size) * ctb_w + (x >> self.col.log2_ctb_size);
            let addr = self.col.ctb_slice_addr[ctb as usize];
            let lists = &self.col.slice_ref_pic_list_pocs[&addr];
            let ref_idx_col = col.ref_idx[list_col] as usize;
            if self.is_lt(list, ref_idx) != lists.is_long_term[list_col][ref_idx_col] {
                return None;
            }
            let mv_col = [col.mv[list_col].x as i32, col.mv[list_col].y as i32];
            let col_poc_diff = self.col.poc - lists.pocs[list_col][ref_idx_col];
            let curr_poc_diff = self.slice.poc - self.poc(list, ref_idx);
            if self.is_lt(list, ref_idx) || col_poc_diff == curr_poc_diff {
                Some(mv_col)
            } else {
                Some(Self::scaled(mv_col, col_poc_diff, curr_poc_diff))
            }
        }

        /// 8.5.3.2.8
        fn temporal(&self, p: &Pu, ref_idx: i32, list: usize) -> Option<[i32; 2]> {
            if !self.slice.slice_temporal_mvp_enabled_flag {
                return None;
            }
            let (x_br, y_br) = (p.x_pb + p.w, p.y_pb + p.h);
            let mut mv = None;
            if p.y_pb >> self.ctb_log2 == y_br >> self.ctb_log2
                && y_br < self.pic_h
                && x_br < self.pic_w
            {
                mv = self.collocated(x_br, y_br, ref_idx, list);
            }
            if mv.is_none() {
                let (x_ctr, y_ctr) = (p.x_pb + (p.w >> 1), p.y_pb + (p.h >> 1));
                mv = self.collocated(x_ctr, y_ctr, ref_idx, list);
            }
            mv
        }

        /// 8.5.3.2.2 to 8.5.3.2.5: the whole mergeCandList for `orig`, after step 10.
        fn merge_list(&self, orig: &Pu) -> Vec<Cand> {
            use PartMode::*;
            let lvl = self.slice.log2_parallel_merge_level as i32;
            let mut p = *orig;
            if lvl > 2 && p.n_cbs == 8 {
                (p.x_pb, p.y_pb, p.w, p.h, p.part_idx) = (p.x_cb, p.y_cb, 8, 8, 0);
            }
            let available = |x: i32, y: i32| {
                let c = self.pb_available(&p, x, y);
                if p.x_pb >> lvl == x >> lvl && p.y_pb >> lvl == y >> lvl {
                    Cand::default()
                } else {
                    c
                }
            };
            let none = Cand::default();
            let mut a1 = available(p.x_pb - 1, p.y_pb + p.h - 1);
            if p.part_idx == 1 && matches!(p.part_mode, PartNx2N | PartnLx2N | PartnRx2N) {
                a1 = none;
            }
            let mut b1 = available(p.x_pb + p.w - 1, p.y_pb - 1);
            if p.part_idx == 1 && matches!(p.part_mode, Part2NxN | Part2NxnU | Part2NxnD) {
                b1 = none;
            }
            let b0 = available(p.x_pb + p.w, p.y_pb - 1);
            let a0 = available(p.x_pb - 1, p.y_pb + p.h);
            let b2 = available(p.x_pb - 1, p.y_pb - 1);
            let same = |a: &Cand, b: &Cand| a.available && a == b;
            let flag_a1 = a1.available;
            let flag_b1 = b1.available && !same(&a1, &b1);
            let flag_b0 = b0.available && !same(&b1, &b0);
            let flag_a0 = a0.available && !same(&a1, &a0);
            let four = flag_a0 as i32 + flag_a1 as i32 + flag_b0 as i32 + flag_b1 as i32 == 4;
            let flag_b2 = b2.available && !same(&a1, &b2) && !same(&b1, &b2) && !four;

            let is_b = self.slice.slice_type == SliceType::B;
            let mut col = none;
            for list in 0..if is_b { 2 } else { 1 } {
                if let Some(mv) = self.temporal(&p, 0, list) {
                    col.available = true;
                    col.pred_flag[list] = true;
                    col.mv[list] = mv;
                }
            }
            let mut list = Vec::new();
            for (flag, cand) in [
                (flag_a1, a1),
                (flag_b1, b1),
                (flag_b0, b0),
                (flag_a0, a0),
                (flag_b2, b2),
                (col.available, col),
            ] {
                if flag {
                    list.push(cand);
                }
            }
            let max = self.slice.max_num_merge_cand as usize;
            let num_orig = list.len();
            if is_b && num_orig > 1 && num_orig < max {
                let l0 = [0, 1, 0, 2, 1, 2, 0, 3, 1, 3, 2, 3];
                let l1 = [1, 0, 2, 0, 2, 1, 3, 0, 3, 1, 3, 2];
                let mut comb_idx = 0;
                loop {
                    let (c0, c1) = (list[l0[comb_idx]], list[l1[comb_idx]]);
                    if c0.pred_flag[0]
                        && c1.pred_flag[1]
                        && (self.poc(0, c0.ref_idx[0]) != self.poc(1, c1.ref_idx[1])
                            || c0.mv[0] != c1.mv[1])
                    {
                        list.push(Cand {
                            available: true,
                            pred_flag: [true, true],
                            mv: [c0.mv[0], c1.mv[1]],
                            ref_idx: [c0.ref_idx[0], c1.ref_idx[1]],
                        });
                    }
                    comb_idx += 1;
                    if comb_idx == num_orig * (num_orig - 1) || list.len() == max {
                        break;
                    }
                }
            }
            let active = [0, 1].map(|l| self.slice.ref_pic_list_pocs[l].len() as i32);
            let num_ref_idx = if is_b {
                active[0].min(active[1])
            } else {
                active[0]
            };
            let mut zero_idx = 0;
            while list.len() < max {
                let ref_idx = if zero_idx < num_ref_idx { zero_idx } else { 0 };
                list.push(Cand {
                    available: true,
                    pred_flag: [true, is_b],
                    mv: [[0; 2]; 2],
                    ref_idx: [ref_idx, if is_b { ref_idx } else { 0 }],
                });
                zero_idx += 1;
            }
            for cand in &mut list {
                if cand.pred_flag == [true, true] && orig.w + orig.h == 12 {
                    cand.pred_flag[1] = false;
                    cand.mv[1] = [0; 2];
                    cand.ref_idx[1] = 0;
                }
            }
            list
        }

        /// 8.5.3.2.6 and 8.5.3.2.7: mvpListLX.
        fn mvp_list(&self, p: &Pu, ref_idx: i32, x: usize) -> [[i32; 2]; 2] {
            let y = 1 - x;
            let target = self.poc(x, ref_idx);
            // Steps 6 of A and 3 of B; then 7 of A and 5 of B.
            let unscaled = |cands: &[Cand]| {
                let mut found = None;
                for c in cands {
                    if c.available && found.is_none() {
                        if c.pred_flag[x] && self.poc(x, c.ref_idx[x]) == target {
                            found = Some(c.mv[x]);
                        } else if c.pred_flag[y] && self.poc(y, c.ref_idx[y]) == target {
                            found = Some(c.mv[y]);
                        }
                    }
                }
                found
            };
            let with_scaling = |cands: &[Cand]| {
                let mut found = None;
                for c in cands {
                    if c.available && found.is_none() {
                        let lt = self.is_lt(x, ref_idx);
                        if c.pred_flag[x] && lt == self.is_lt(x, c.ref_idx[x]) {
                            found = Some((c.mv[x], x, c.ref_idx[x]));
                        } else if c.pred_flag[y] && lt == self.is_lt(y, c.ref_idx[y]) {
                            found = Some((c.mv[y], y, c.ref_idx[y]));
                        }
                    }
                }
                found.map(|(mv, list, idx)| {
                    let both_short = !self.is_lt(list, idx) && !self.is_lt(x, ref_idx);
                    if self.poc(list, idx) != target && both_short {
                        let curr = self.slice.poc;
                        Self::scaled(mv, curr - self.poc(list, idx), curr - target)
                    } else {
                        mv
                    }
                })
            };
            let a = [(p.x_pb - 1, p.y_pb + p.h), (p.x_pb - 1, p.y_pb + p.h - 1)]
                .map(|(x, y)| self.pb_available(p, x, y));
            let is_scaled_flag = a[0].available || a[1].available;
            let mut mv_a = unscaled(&a);
            if mv_a.is_none() {
                mv_a = with_scaling(&a);
            }
            let b = [
                (p.x_pb + p.w, p.y_pb - 1),
                (p.x_pb + p.w - 1, p.y_pb - 1),
                (p.x_pb - 1, p.y_pb - 1),
            ]
            .map(|(x, y)| self.pb_available(p, x, y));
            let mut mv_b = unscaled(&b);
            if !is_scaled_flag && mv_b.is_some() {
                mv_a = mv_b;
            }
            if !is_scaled_flag {
                mv_b = with_scaling(&b);
            }
            let mut list = Vec::new();
            let col = if mv_a.is_some() && mv_b.is_some() && mv_a != mv_b {
                None
            } else {
                self.temporal(p, ref_idx, x)
            };
            if let Some(a) = mv_a {
                list.push(a);
                if let Some(b) = mv_b.filter(|&b| b != a) {
                    list.push(b);
                }
            } else if let Some(b) = mv_b {
                list.push(b);
            }
            if list.len() < 2 {
                list.extend(col);
            }
            list.resize(2, [0; 2]);
            [list[0], list[1]]
        }
    }

    fn random_motion(random: &mut Random, active: [usize; 2]) -> Motion {
        let mut motion = Motion::default();
        let lists = if active[1] == 0 {
            [true, false]
        } else {
            [[true, false], [false, true], [true, true]][random.below(3) as usize]
        };
        // Few different vectors, so that candidates are often the same.
        for (x, uses_list) in lists.into_iter().enumerate() {
            if uses_list {
                motion.pred_flag[x] = true;
                motion.ref_idx[x] = random.below(active[x] as u32) as i8;
                motion.mv[x] = match random.below(8) {
                    0 => mv(
                        random.between(-32768, 32767) as i16,
                        random.between(-32768, 32767) as i16,
                    ),
                    i => mv(i as i16 % 3 * 20, -7),
                };
            }
        }
        motion
    }

    fn random_lists(random: &mut Random, poc: i32, b: bool) -> SliceRefLists {
        // Different pictures have different POCs, and each one mark.
        let later = random.flag();
        let pictures: Vec<(i32, bool)> = (1..6)
            .map(|i| {
                let most = if random.below(4) == 0 { 60 } else { 3 };
                let distance = i * random.between(1, most);
                let sign = if later && i % 2 == 0 { 1 } else { -1 };
                (poc + sign * distance, random.below(4) == 0)
            })
            .collect();
        let mark = |poc: i32| pictures.iter().find(|p| p.0 == poc).unwrap().1;
        let mut list = |entries: u32| -> Vec<i32> {
            let mut entry = |_| pictures[random.below(5) as usize].0;
            (0..entries).map(&mut entry).collect()
        };
        let pocs = [list(1 + poc as u32 % 4), list(if b { 3 } else { 0 })];
        SliceRefLists {
            is_long_term: [0, 1].map(|x: usize| pocs[x].iter().map(|&p| mark(p)).collect()),
            pocs,
        }
    }

    /// Every merge candidate and every vector predictor of random pictures against the
    /// transcription: with slices, tiles, all partitions, parallel merge levels, long-term
    /// pictures, scaling, and the edges of the picture.
    #[test]
    fn motion_candidates_follow_the_standard() {
        let mut random = Random::new(1);
        let mut compared = 0;
        for round in 0..300 {
            let ctb_log2 = 4 + round % 3;
            let (w, h) = (
                8 * random.between(3, 17) as u32,
                8 * random.between(3, 17) as u32,
            );
            let sps = test_support::sps(w, h, ctb_log2 as u8);
            let mut state = test_support::picture::<u8>(&sps);
            let (ctbs_w, ctbs_h) = (sps.pic_width_in_ctbs_y(), sps.pic_height_in_ctbs_y());

            let layout = Layout::random(&mut random, &sps);
            state.ctb_tile_id.clone_from(&layout.tile_id);
            state.ctb_slice_addr.clone_from(&layout.slice_addr);

            let b = random.below(4) > 0;
            let poc = random.between(50, 60);
            let lists = random_lists(&mut random, poc, b);
            let slice_type = if b { SliceType::B } else { SliceType::P };
            let mut slice =
                test_support::slice_params(slice_type, poc, [&lists.pocs[0], &lists.pocs[1]]);
            slice.ref_pic_list_is_lt = lists.is_long_term;
            slice.max_num_merge_cand = 1 + random.below(5);
            slice.log2_parallel_merge_level = random.between(2, ctb_log2) as u8;
            slice.slice_temporal_mvp_enabled_flag = random.below(4) > 0;
            slice.collocated_from_l0_flag = random.flag();

            let col_poc = poc + random.between(1, 4) * if random.flag() { 1 } else { -1 };
            let empty = || PixelData::U8(Vec::new());
            let mut col = DecodedPicture::new(empty(), empty(), empty(), w, h, col_poc);
            col.log2_ctb_size = ctb_log2 as u8;
            col.motion = MotionField::new(&sps, None);
            col.ctb_slice_addr = (0..ctbs_w * ctbs_h).map(|rs| rs as i32 / 3 * 3).collect();
            let mut col_lists = std::collections::BTreeMap::new();
            for &addr in &col.ctb_slice_addr {
                let lists = random_lists(&mut random, col_poc, true);
                col_lists.entry(addr).or_insert(lists);
            }
            for y in (0..h).step_by(16) {
                for x in (0..w).step_by(16) {
                    if random.below(4) > 0 {
                        let rs = (y >> ctb_log2) * ctbs_w + (x >> ctb_log2);
                        let lists = &col_lists[&col.ctb_slice_addr[rs as usize]];
                        let motion =
                            random_motion(&mut random, [lists.pocs[0].len(), lists.pocs[1].len()]);
                        col.motion.set((x, y), (16, 16), motion);
                    }
                }
            }
            col.slice_ref_pic_list_pocs = Arc::new(col_lists);
            let col = Arc::new(col);
            slice.collocated_ref = Some(Arc::clone(&col));

            let mut spec = Spec {
                pic_w: w as i32,
                pic_h: h as i32,
                ctb_log2,
                layout: &layout,
                motion: vec![Cand::default(); (w.div_ceil(4) * h.div_ceil(4)) as usize],
                slice: &slice,
                col: &col,
            };

            // The coding units in decoding order, by a stack of nodes.
            for &rs in &layout.order {
                let (x, y) = ((rs % ctbs_w) << ctb_log2, (rs / ctbs_w) << ctb_log2);
                let mut nodes = vec![(x as i32, y as i32, ctb_log2)];
                while let Some((x_cb, y_cb, log2)) = nodes.pop() {
                    let n_cbs = 1 << log2;
                    if x_cb >= w as i32 || y_cb >= h as i32 {
                        continue;
                    }
                    let outside = x_cb + n_cbs > w as i32 || y_cb + n_cbs > h as i32;
                    if outside || log2 > 3 && random.below(5) < 3 {
                        let half = n_cbs / 2;
                        for (dx, dy) in [(half, half), (0, half), (half, 0), (0, 0)] {
                            nodes.push((x_cb + dx, y_cb + dy, log2 - 1));
                        }
                        continue;
                    }
                    if random.below(6) == 0 {
                        continue; // intra
                    }
                    use PartMode::*;
                    let modes = [
                        Part2Nx2N, Part2NxN, PartNx2N, Part2NxnU, Part2NxnD, PartnLx2N, PartnRx2N,
                        PartNxN,
                    ];
                    let part_mode = modes[random.below(if log2 == 3 { 3 } else { 8 }) as usize];
                    for (i, (dx, dy, pw, ph)) in partitions(part_mode, n_cbs).iter().enumerate() {
                        let pu = Pu {
                            x_cb,
                            y_cb,
                            n_cbs,
                            x_pb: x_cb + dx,
                            y_pb: y_cb + dy,
                            w: *pw,
                            h: *ph,
                            part_idx: i as i32,
                            part_mode,
                        };
                        let cb = CodingBlock {
                            x: x_cb,
                            y: y_cb,
                            log2_size: log2 as u8,
                            part_mode,
                            part_idx: i as u8,
                        };
                        let pb = PredictionBlock {
                            x: pu.x_pb,
                            y: pu.y_pb,
                            w: pu.w,
                            h: pu.h,
                        };
                        let active = [0, 1].map(|x| slice.ref_pic_list_pocs[x].len());
                        let mut chosen = random_motion(&mut random, active);
                        let expected = spec.merge_list(&pu);
                        let wanted = random.below(2 * slice.max_num_merge_cand);
                        for idx in 0..slice.max_num_merge_cand {
                            let motion = merge_motion(&state, &slice, &cb, &pb, idx);
                            assert_eq!(
                                to_cand(&motion),
                                expected[idx as usize],
                                "round {round}, {pu:?}, merge_idx {idx}"
                            );
                            if idx == wanted {
                                chosen = motion;
                            }
                            compared += 1;
                        }
                        for (x, active) in active.into_iter().enumerate() {
                            for ref_idx in 0..active {
                                let expected = spec.mvp_list(&pu, ref_idx as i32, x);
                                for flag in [false, true] {
                                    let mvp = predicted_vector(
                                        &state,
                                        &slice,
                                        &pb,
                                        x,
                                        ref_idx as i8,
                                        flag,
                                    );
                                    assert_eq!(
                                        [i32::from(mvp.x), i32::from(mvp.y)],
                                        expected[usize::from(flag)],
                                        "round {round}, {pu:?}, list {x}, {ref_idx}, {flag}"
                                    );
                                    compared += 1;
                                }
                            }
                        }
                        state.motion.set(
                            (pu.x_pb as u32, pu.y_pb as u32),
                            (pu.w as u32, pu.h as u32),
                            chosen,
                        );
                        for y in (pu.y_pb..pu.y_pb + pu.h).step_by(4) {
                            for x in (pu.x_pb..pu.x_pb + pu.w).step_by(4) {
                                let block = (y >> 2) * ((w as i32 + 3) >> 2) + (x >> 2);
                                spec.motion[block as usize] = to_cand(&chosen);
                            }
                        }
                    }
                }
            }
        }
        assert!(compared > 100_000, "{compared}");
    }

    fn to_cand(motion: &Motion) -> Cand {
        Cand {
            available: true,
            pred_flag: motion.pred_flag,
            mv: motion.mv.map(|mv| [i32::from(mv.x), i32::from(mv.y)]),
            ref_idx: motion.ref_idx.map(i32::from),
        }
    }

    /// Any indices and POCs, a collocated picture without lists or of another size: no panic.
    #[test]
    fn damaged_motion() {
        let mut random = Random::new(2);
        let sps = test_support::sps(64, 64, 4);
        for round in 0..400 {
            let mut state = test_support::picture::<u8>(&sps);
            let any_poc =
                |random: &mut Random| [i32::MIN, i32::MAX, 0, 7, -7][random.below(5) as usize];
            let lists = [0, 1].map(|_| [any_poc(&mut random), any_poc(&mut random)]);
            let poc = any_poc(&mut random);
            let mut slice =
                test_support::slice_params(SliceType::B, poc, [&lists[0], &lists[1][..1]]);
            slice.num_ref_idx_l1_active = 16;
            slice.slice_temporal_mvp_enabled_flag = true;
            slice.ref_pic_list_is_lt = [0, 1].map(|x| vec![round & 2 << x == 0; 2 - x]);
            let fill = |random: &mut Random, field: &mut MotionField| {
                for y in (0..64).step_by(8) {
                    for x in (0..64).step_by(8) {
                        let ref_idx = [-128, -1, 0, 1, 15, 127];
                        let motion = Motion {
                            pred_flag: [random.flag(), random.flag()],
                            mv: [mv(-32768, 32767), mv(random.below(9) as i16, 0)],
                            ref_idx: [0; 2].map(|_: i8| ref_idx[random.below(6) as usize]),
                        };
                        field.set((x, y), (8, 8), motion);
                    }
                }
            };
            fill(&mut random, &mut state.motion);
            let empty = || PixelData::U8(Vec::new());
            let col_poc = any_poc(&mut random);
            let size = [64, 64, 32, 128][round % 4];
            let mut col = DecodedPicture::new(empty(), empty(), empty(), size, 64, col_poc);
            col.log2_ctb_size = 4;
            if round % 3 > 0 {
                col.motion = MotionField::new(&sps, None);
                fill(&mut random, &mut col.motion);
            }
            if round % 5 > 0 {
                col.ctb_slice_addr = vec![0; 16 / (1 + round % 2)];
                let lists = SliceRefLists {
                    pocs: [vec![any_poc(&mut random); 2], vec![]],
                    is_long_term: [vec![round % 7 == 0; 1], vec![]],
                };
                col.slice_ref_pic_list_pocs = Arc::new([(0, lists)].into_iter().collect());
            }
            slice.collocated_ref = (round % 11 > 0).then(|| Arc::new(col));
            for (x, y) in [(0, 0), (56, 56), (24, 32), (48, 0)] {
                let pb = PredictionBlock { x, y, w: 8, h: 8 };
                let cb = CodingBlock {
                    x,
                    y,
                    log2_size: 3,
                    part_mode: PartMode::Part2Nx2N,
                    part_idx: 0,
                };
                state.used_collocated.set(false);
                for idx in 0..5 {
                    merge_motion(&state, &slice, &cb, &pb, idx);
                }
                assert!(state.used_collocated.get());
                for x in 0..2 {
                    for ref_idx in [-1, 0, 1, 15, 127] {
                        predicted_vector(&state, &slice, &pb, x, ref_idx, false);
                        predicted_vector(&state, &slice, &pb, x, ref_idx, true);
                    }
                }
            }
        }
    }

    /// The second block of an NxN coding unit doesn't see the third one, which lies below and to the
    /// left of it but comes later.
    #[test]
    fn third_block_is_not_available_to_the_second() {
        let sps = test_support::sps(32, 32, 5);
        let mut state = test_support::picture::<u8>(&sps);
        let motion = |x| Motion {
            pred_flag: [true, false],
            mv: [mv(x, 0), mv(0, 0)],
            ref_idx: [0, 0],
        };
        state.motion.set((0, 0), (8, 8), motion(1));
        assert_eq!(neighbour_motion(&state, 8, 0, 7, 8), None);
        assert_eq!(neighbour_motion(&state, 8, 0, 7, 7), Some(motion(1)));
    }

    /// 7.3.8.6 read element by element, beside the motion that 8.5.3.2.1 and 8.5.3.2.2 make of it. The
    /// candidates have a test of their own.
    #[test]
    fn prediction_units_follow_the_syntax() {
        let mut random = Random::new(3);
        let sps = test_support::sps(64, 64, 4);
        // How often a block was merged, and predicted from L0, L1 and both.
        let mut seen = [0; 4];
        for round in 0..4000 {
            let b = random.flag();
            let poc = 100;
            let lists = random_lists(&mut random, poc, b);
            let slice_type = if b { SliceType::B } else { SliceType::P };
            let mut slice =
                test_support::slice_params(slice_type, poc, [&lists.pocs[0], &lists.pocs[1]]);
            slice.ref_pic_list_is_lt = lists.is_long_term;
            slice.max_num_merge_cand = 1 + random.below(5);
            slice.mvd_l1_zero_flag = random.flag();
            let active = [0, 1].map(|x| slice.ref_pic_list_pocs[x].len());
            let mut state = test_support::picture::<u8>(&sps);
            for at in (0..64).step_by(8) {
                let motion = random_motion(&mut random, active);
                state.motion.set((at, 16), (8, 8), motion);
                state.motion.set((16, at), (8, 8), motion);
            }
            let (part_mode, part_idx, at, size) = [
                (PartMode::Part2Nx2N, 0, (24, 24), (8, 8)),
                (PartMode::Part2NxN, 1, (24, 28), (8, 4)),
                (PartMode::PartNx2N, 0, (24, 24), (4, 8)),
            ][random.below(3) as usize];
            let pb = PredictionBlock {
                x: at.0 as i32,
                y: at.1 as i32,
                w: size.0 as i32,
                h: size.1 as i32,
            };
            let skipped = random.below(4) == 0;
            let ct_depth = random.below(3) as u8;

            let data = test_support::slice_data(&mut random, 64);
            let mut contexts = CabacContexts::init(30, slice_type, false);
            let mut plain_contexts = contexts;
            let c = &mut plain_contexts;
            let mut cabac = CabacReader::new(&data, 0).unwrap();
            let mut plain = CabacReader::new(&data, 0).unwrap();

            let merged = skipped || merge_flag(&mut plain, c);
            let expected = if merged {
                seen[0] += 1;
                let mut idx = 0;
                if slice.max_num_merge_cand > 1 {
                    idx = merge_idx(&mut plain, c, slice.max_num_merge_cand);
                }
                let cb = CodingBlock {
                    x: 24,
                    y: 24,
                    log2_size: 3,
                    part_mode,
                    part_idx,
                };
                merge_motion(&state, &slice, &cb, &pb, idx)
            } else {
                let mut idc = InterPredIdc::PredL0;
                if b {
                    idc = inter_pred_idc(&mut plain, c, size.0, size.1, ct_depth);
                }
                let mut motion = Motion::default();
                let mut predict = |x: usize, mvd: Option<Mv>, plain: &mut CabacReader| {
                    let mut idx = 0;
                    if active[x] > 1 {
                        idx = ref_idx(plain, c, active[x] as u32) as i8;
                    }
                    let mvd = mvd.unwrap_or_else(|| mvd_coding(plain, c));
                    let flag = mvp_flag(plain, c);
                    let mvp = predicted_vector(&state, &slice, &pb, x, idx, flag);
                    // (8-94) to (8-97)
                    let sum = |mvp: i16, mvd: i16| {
                        let u = (i32::from(mvp) + i32::from(mvd) + (1 << 16)) % (1 << 16);
                        (if u >= 1 << 15 { u - (1 << 16) } else { u }) as i16
                    };
                    motion.pred_flag[x] = true;
                    motion.ref_idx[x] = idx;
                    motion.mv[x] = mv(sum(mvp.x, mvd.x), sum(mvp.y, mvd.y));
                };
                if idc != InterPredIdc::PredL1 {
                    predict(0, None, &mut plain);
                }
                if idc != InterPredIdc::PredL0 {
                    let zero = slice.mvd_l1_zero_flag && idc == InterPredIdc::PredBi;
                    predict(1, zero.then(Mv::default), &mut plain);
                }
                seen[match idc {
                    InterPredIdc::PredL0 => 1,
                    InterPredIdc::PredL1 => 2,
                    InterPredIdc::PredBi => 3,
                }] += 1;
                motion
            };
            let result = decode_prediction_unit(
                &mut cabac,
                &mut contexts,
                &mut state,
                &slice,
                (24, 24),
                3,
                ct_depth,
                skipped,
                part_mode,
                part_idx,
                at,
                size,
            );
            assert_eq!(result, Ok(merged), "round {round}");
            // What is wrong with the data is known to the reader.
            assert_eq!(cabac.check(), plain.check(), "round {round}");
            let rest = |cabac: &mut CabacReader| cabac.decode_bypass_bits(32);
            assert_eq!(rest(&mut cabac), rest(&mut plain), "round {round}");
            for (x, y) in [at, (at.0 + size.0 - 1, at.1 + size.1 - 1)] {
                assert_eq!(state.motion.at(x, y), Some(expected), "round {round}");
            }
            // Nothing beside the block.
            assert_eq!(
                state.motion.at(at.0 + size.0, at.1),
                Some(Motion::default())
            );
        }
        assert!(seen.iter().all(|&n| n > 100), "{seen:?}");
    }
}
