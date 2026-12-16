//! The coding quadtree and what is in it: `coding_quadtree( )`, `coding_unit( )`, `transform_tree( )` and
//! `transform_unit( )`.
//!
//! 7.3.8.4, 7.3.8.5, 7.3.8.8, 7.3.8.10, 7.3.8.14 and 7.3.8.15 with their semantics in 7.4.9. Everything else
//! is called from here:
//!
//! | for | call |
//! |---|---|
//! | syntax elements, their contexts | `syntax_elements` |
//! | `pcm_flag` | `CabacReader::decode_terminate` |
//! | neighbours for the contexts of `split_cu_flag`, `cu_skip_flag` | `intra::neighbour_available`, `state.coding_tree` |
//! | `prediction_unit( )` and its motion | `motion::decode_prediction_unit` |
//! | samples of an inter coding unit | `inter_pred::motion_compensation_cu` |
//! | intra modes | `intra::decode_intra_prediction_modes`, `state.intra_modes` |
//! | samples of an intra block | `intra::predict_intra_luma`, `intra::predict_intra_chroma` |
//! | PCM samples | `reconstruction::decode_pcm_block` |
//! | a luma residual | `residual_coding::decode_residual_coding`, then `reconstruction::apply_residual_to_luma` |
//! | `cross_comp_pred( )` and chroma residuals | `reconstruction::decode_chroma_residuals` |
//! | scanIdx | `reconstruction::pick_scan_order` |
//! | QpY | `state.qp` |
//! | deblocking | `boundary_strength`, `PictureState::protect_from_filters` |
//!
//! # Every coding unit
//!
//! Whatever kind it is, these must hold behind it, for later blocks and for the loop filters:
//! - CtDepth and `cu_skip_flag` are known for the contexts of later ones, also in I slices.
//! - Its intra modes are set, or `state.intra_modes.set_none` was called: for inter, skipped and PCM units.
//! - `state.qp.finish_coding_unit` was called, for skipped and PCM units as well.
//! - Its transform block edges are set, at each leaf of the transform tree. Without a tree (skipped,
//!   `rqt_root_cbf` 0, PCM) the coding unit is one block without coefficients. Then, for inter units with more
//!   than one prediction block, `prediction_block_edges`.
//! - With `cu_transquant_bypass_flag`, or PCM with `pcm_loop_filter_disabled_flag`,
//!   `state.protect_from_filters` was called.
//! - Its samples are complete, because later blocks are predicted from them. Intra prediction is done
//!   for each transform block, right before its residual. Motion compensation is done for the whole coding
//!   unit before its transform tree.
//!
//! # Things to watch
//!
//! - All four parts of a split transform tree node see the `cbf_cb` and `cbf_cr` of that node.
//! - interSplitFlag (7.4.9.8) and MaxTrafoDepth with IntraSplitFlag.
//! - 4x4 luma blocks with 4:2:0: their common 4x4 chroma blocks come with the fourth (blkIdx 3), at the
//!   position of the parent, for intra and inter, and also if none of the four has a luma residual. Their
//!   `cbf_cb` and `cbf_cr` are the parent's, and count for the condition on `cu_qp_delta_abs`, `cbf_luma` and
//!   `cu_chroma_qp_offset_flag` in all four.
//! - With 4:4:4, chroma blocks are as large as luma ones, also 4x4, and each may have its own intra mode.
//!   4:2:2 and monochrome aren't supported (`Sps::chroma_array_type` is 1 or 3).
//! - Cross-component prediction can give a chroma block a residual though its cbf is 0: call
//!   `decode_chroma_residuals` with `ccp` whenever `cross_comp_pred( )` is in the data. `apply_residual_to_luma`
//!   must have kept the luma residual of the same transform unit.
//! - Quantization groups (7.3.8.4): `state.qp.start_quantization_group` where IsCuQpDeltaCoded is reset.
//!   CuQpDeltaVal holds from the transform unit that has it. Luma and chroma QPs of that unit follow
//!   from it.
//! - Chroma quantization groups: IsCuChromaQpOffsetCoded is reset in `coding_quadtree( )`, with
//!   `slice_params.cu_chroma_qp_offset_enabled_flag`. CuQpOffsetCb and CuQpOffsetCr (`state.cu_qp_offset_cb`,
//!   `_cr`) aren't: they hold until the next `cu_chroma_qp_offset_flag`. If that is 0, they are 0. Its values
//!   are in `pps.cb_qp_offset_list` and `pps.cr_qp_offset_list`.
//! - `state.coeff_buf` is an allocation to lend to `decode_residual_coding`; put the block's `coeffs` back
//!   afterwards. Nothing should be allocated for a block.
//!
//! # Damage
//!
//! - CuQpDeltaVal outside of its range (7.4.9.14: -( 26 + QpBdOffsetY / 2 ) to 25 + QpBdOffsetY / 2) is
//!   `DecodeError::InvalidSyntax("cu_qp_delta out of range")`, before it is used.
//! - Pass errors of the functions above on at once. `decoder.rs` marks the CTB as not decoded.
//! - Behind the end of the data the engine gives bins of some kind forever; `decoder.rs` calls
//!   `CabacReader::check` after each CTB. All recursion ends by block sizes, so nothing here needs to
//!   check it.
//! - Coding units lie inside the picture (it is a multiple of MinCbSizeY), as 7.3.8.4 makes sure of by
//!   splitting. Nodes outside of it aren't decoded.

use crate::hevc::decode::boundary_strength::{prediction_block_edges, transform_block_edges};
use crate::hevc::decode::cabac::{CabacContexts, CabacReader};
use crate::hevc::decode::error::DecodeError;
use crate::hevc::decode::inter_pred::motion_compensation_cu;
use crate::hevc::decode::intra::{
    decode_intra_prediction_modes, neighbour_available, predict_intra_chroma, predict_intra_luma,
};
use crate::hevc::decode::motion::decode_prediction_unit;
use crate::hevc::decode::picture_state::{refill, PartMode, PictureState, PredMode, SliceParams};
use crate::hevc::decode::pixel::Pixel;
use crate::hevc::decode::pps::Pps;
use crate::hevc::decode::reconstruction::{
    apply_residual_to_luma, decode_chroma_residuals, decode_pcm_block, pick_scan_order,
    BEYOND_16_BITS,
};
use crate::hevc::decode::residual_coding::{decode_residual_coding, ResidualPlane, ScanOrder};
use crate::hevc::decode::slice::SliceType;
use crate::hevc::decode::sps::Sps;
use crate::hevc::decode::syntax_elements;

/// What the contexts of `split_cu_flag` and `cu_skip_flag` need to know of
/// earlier coding units (9.3.4.2.2): CtDepth and `cu_skip_flag` by position.
///
/// Only the coding units right above and to the left are ever asked for. The last
/// ones to be decoded in a column of the picture, and in a row of the CTBs, are
/// those, if they are available at all.
#[derive(Default)]
pub struct CodingTreeState {
    log2_min_cb_size: u8,
    /// By x in units of the smallest coding block.
    above: Vec<CodedUnit>,
    /// By y inside the CTB, in units of 8, the smallest there is.
    left: [CodedUnit; 8],
}

#[derive(Clone, Copy, Default)]
struct CodedUnit {
    ct_depth: u8,
    skipped: bool,
}

impl CodingTreeState {
    /// For a new picture. `recycled` is that of an earlier one, perhaps of
    /// another size, whose memory can be used again.
    pub fn new(sps: &Sps, recycled: Option<Self>) -> Self {
        let log2_min_cb_size = sps.min_cb_log2_size_y;
        let width = sps.pic_width_in_luma_samples >> log2_min_cb_size;
        Self {
            log2_min_cb_size,
            above: refill(
                recycled.map(|state| state.above),
                width as usize,
                CodedUnit::default(),
            ),
            left: Default::default(),
        }
    }

    fn above(&self, x: u32) -> CodedUnit {
        let i = (x >> self.log2_min_cb_size) as usize;
        self.above.get(i).copied().unwrap_or_default()
    }

    fn left(&self, y: u32) -> CodedUnit {
        self.left[(y >> 3) as usize % 8]
    }

    /// A coding unit of `1 << log2_cb_size` samples at (`x0`, `y0`).
    fn set(&mut self, x0: u32, y0: u32, log2_cb_size: u8, unit: CodedUnit) {
        let start = (x0 >> self.log2_min_cb_size) as usize;
        let end = start + (1 << (log2_cb_size - self.log2_min_cb_size));
        if let Some(above) = self.above.get_mut(start..end) {
            above.fill(unit);
        }
        let start = (y0 >> 3) as usize % 8;
        let end = start + (1 << (log2_cb_size - 3));
        if let Some(left) = self.left.get_mut(start..end) {
            left.fill(unit);
        }
    }
}

/// What all functions here hand on.
struct Syntax<'a, 'd, P: Pixel> {
    cabac: &'a mut CabacReader<'d>,
    contexts: &'a mut CabacContexts,
    state: &'a mut PictureState<P>,
    sps: &'a Sps,
    pps: &'a Pps,
    slice_params: &'a SliceParams,
}

/// What a transform tree needs to know of its coding unit.
struct CodingUnit {
    intra: bool,
    cu_transquant_bypass: bool,
    /// Split without a flag at trafoDepth 0: IntraSplitFlag or interSplitFlag
    /// (7.4.9.8).
    split_at_root: bool,
    max_trafo_depth: u32,
}

/// A node of the transform tree.
#[derive(Clone, Copy)]
struct TransformNode {
    x0: u32,
    y0: u32,
    log2_trafo_size: u8,
    trafo_depth: u8,
    blk_idx: u32,
    /// `cbf_cb` and `cbf_cr` of this node. Before they are decoded, and for 4x4
    /// luma blocks with 4:2:0 for good, those of its parent.
    cbf_cb: bool,
    cbf_cr: bool,
}

/// `coding_quadtree( x0, y0, log2CbSize, cqtDepth )` with everything in it. After
/// it all samples of the area are decoded, but for the loop filters.
/// `end_of_slice_segment_flag` behind the CTB is the caller's.
#[allow(clippy::too_many_arguments)]
pub fn decode_coding_quadtree<P: Pixel>(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    state: &mut PictureState<P>,
    sps: &Sps,
    pps: &Pps,
    slice_params: &SliceParams,
    x0: u32,
    y0: u32,
    log2_cb_size: u8,
    cqt_depth: u8,
) -> Result<(), DecodeError> {
    let mut syntax = Syntax {
        cabac,
        contexts,
        state,
        sps,
        pps,
        slice_params,
    };
    syntax.coding_quadtree(x0, y0, log2_cb_size, cqt_depth)
}

impl<P: Pixel> Syntax<'_, '_, P> {
    /// 7.3.8.4
    fn coding_quadtree(
        &mut self,
        x0: u32,
        y0: u32,
        log2_cb_size: u8,
        cqt_depth: u8,
    ) -> Result<(), DecodeError> {
        let (sps, pps) = (self.sps, self.pps);
        let (width, height) = (
            sps.pic_width_in_luma_samples,
            sps.pic_height_in_luma_samples,
        );
        let size = 1 << log2_cb_size;
        // Without the flag, nodes are split as far as they can be (7.4.9.4).
        let mut split = log2_cb_size > sps.min_cb_log2_size_y;
        if split && x0 + size <= width && y0 + size <= height {
            let [left, above] = self.neighbours(x0, y0);
            split = syntax_elements::split_cu_flag(
                self.cabac,
                self.contexts,
                left.is_some_and(|unit| unit.ct_depth > cqt_depth),
                above.is_some_and(|unit| unit.ct_depth > cqt_depth),
            );
        }
        // Groups are as large as a CTB divided by 2 to the power of the depth, or
        // as one larger coding block.
        let starts_group = |depth| u32::from(log2_cb_size) + depth >= sps.ctb_log2_size_y.into();
        if pps.cu_qp_delta_enabled_flag && starts_group(pps.diff_cu_qp_delta_depth) {
            self.state.qp.start_quantization_group(x0, y0);
        }
        if self.slice_params.cu_chroma_qp_offset_enabled_flag
            && starts_group(pps.diff_cu_chroma_qp_offset_depth)
        {
            self.state.is_cu_chroma_qp_offset_coded = false;
        }
        if !split {
            return self.coding_unit(x0, y0, log2_cb_size, cqt_depth);
        }
        let half = size / 2;
        for (x, y) in [(0, 0), (half, 0), (0, half), (half, half)] {
            let (x, y) = (x0 + x, y0 + y);
            if x < width && y < height {
                self.coding_quadtree(x, y, log2_cb_size - 1, cqt_depth + 1)?;
            }
        }
        Ok(())
    }

    /// The coding units to the left and above, where they are available
    /// (9.3.4.2.2).
    fn neighbours(&self, x0: u32, y0: u32) -> [Option<CodedUnit>; 2] {
        let (x, y) = (i64::from(x0), i64::from(y0));
        let tree = &self.state.coding_tree;
        [
            neighbour_available(self.state, x0, y0, x - 1, y).then(|| tree.left(y0)),
            neighbour_available(self.state, x0, y0, x, y - 1).then(|| tree.above(x0)),
        ]
    }

    /// 7.3.8.5
    fn coding_unit(
        &mut self,
        x0: u32,
        y0: u32,
        log2_cb_size: u8,
        ct_depth: u8,
    ) -> Result<(), DecodeError> {
        let (sps, pps) = (self.sps, self.pps);
        let cu_transquant_bypass = pps.transquant_bypass_enabled_flag
            && syntax_elements::cu_transquant_bypass_flag(self.cabac, self.contexts);
        if cu_transquant_bypass {
            self.state.protect_from_filters(x0, y0, log2_cb_size);
        }
        let inter_slice = self.slice_params.slice_type != SliceType::I;
        let skipped = inter_slice && {
            let [left, above] = self.neighbours(x0, y0);
            syntax_elements::cu_skip_flag(
                self.cabac,
                self.contexts,
                left.is_some_and(|unit| unit.skipped),
                above.is_some_and(|unit| unit.skipped),
            )
        };
        let unit = CodedUnit { ct_depth, skipped };
        self.state.coding_tree.set(x0, y0, log2_cb_size, unit);

        let pred_mode = match inter_slice {
            true if skipped => PredMode::Skip,
            true if !syntax_elements::pred_mode_flag(self.cabac, self.contexts) => PredMode::Inter,
            _ => PredMode::Intra,
        };
        let intra = pred_mode == PredMode::Intra;
        let at_smallest = log2_cb_size == sps.min_cb_log2_size_y;
        let part_mode = if skipped || (intra && !at_smallest) {
            PartMode::Part2Nx2N
        } else {
            syntax_elements::part_mode(
                self.cabac,
                self.contexts,
                pred_mode,
                log2_cb_size,
                sps.min_cb_log2_size_y,
                sps.amp_enabled_flag,
            )
        };

        let has_tree = if intra {
            let pcm_flag = part_mode == PartMode::Part2Nx2N
                && sps.pcm_enabled_flag
                && (sps.log2_min_pcm_cb_size..=sps.log2_max_pcm_cb_size).contains(&log2_cb_size)
                && self.cabac.decode_terminate() == 1;
            if pcm_flag {
                self.state.intra_modes.set_none(x0, y0, log2_cb_size);
                decode_pcm_block(self.cabac, self.state, sps, x0, y0, log2_cb_size)?;
                if sps.pcm_loop_filter_disabled_flag {
                    self.state.protect_from_filters(x0, y0, log2_cb_size);
                }
            } else {
                decode_intra_prediction_modes(
                    self.cabac,
                    self.contexts,
                    self.state,
                    x0,
                    y0,
                    log2_cb_size,
                    part_mode,
                );
            }
            !pcm_flag
        } else {
            self.state.intra_modes.set_none(x0, y0, log2_cb_size);
            self.inter_prediction(x0, y0, log2_cb_size, ct_depth, skipped, part_mode)?
        };

        if has_tree {
            let one_part = part_mode == PartMode::Part2Nx2N;
            let max_depth_inter = sps.max_transform_hierarchy_depth_inter;
            let cu = CodingUnit {
                intra,
                cu_transquant_bypass,
                split_at_root: !one_part && (intra || max_depth_inter == 0),
                max_trafo_depth: match intra {
                    true => sps.max_transform_hierarchy_depth_intra + u32::from(!one_part),
                    false => max_depth_inter,
                },
            };
            let root = TransformNode {
                x0,
                y0,
                log2_trafo_size: log2_cb_size,
                trafo_depth: 0,
                blk_idx: 0,
                // At trafoDepth 0 both flags are in the data whatever is above.
                cbf_cb: true,
                cbf_cr: true,
            };
            self.transform_tree(&cu, root)?;
        } else {
            transform_block_edges(self.state, self.slice_params, x0, y0, log2_cb_size, false);
        }
        if !intra && part_mode != PartMode::Part2Nx2N {
            let params = self.slice_params;
            prediction_block_edges(self.state, params, x0, y0, log2_cb_size, part_mode);
        }
        self.state.qp.finish_coding_unit(x0, y0, log2_cb_size);
        Ok(())
    }

    /// The prediction units of an inter coding unit, `rqt_root_cbf`, and the
    /// predicted samples. Returns whether there is a transform tree.
    fn inter_prediction(
        &mut self,
        x0: u32,
        y0: u32,
        log2_cb_size: u8,
        ct_depth: u8,
        skipped: bool,
        part_mode: PartMode,
    ) -> Result<bool, DecodeError> {
        let mut merge_flag = false;
        let blocks = prediction_blocks(part_mode, 1 << log2_cb_size);
        for (part_idx, &(x, y, width, height)) in blocks.iter().enumerate() {
            if width == 0 {
                break;
            }
            merge_flag = decode_prediction_unit(
                self.cabac,
                self.contexts,
                self.state,
                self.slice_params,
                (x0, y0),
                log2_cb_size,
                ct_depth,
                skipped,
                part_mode,
                part_idx as u8,
                (x0 + x, y0 + y),
                (width, height),
            )?;
        }
        // A merged coding unit without a residual would have been skipped.
        let merged = part_mode == PartMode::Part2Nx2N && merge_flag;
        let rqt_root_cbf =
            !skipped && (merged || syntax_elements::rqt_root_cbf(self.cabac, self.contexts));
        let params = self.slice_params;
        motion_compensation_cu(
            self.state,
            &params.ref_frames_l0,
            &params.ref_frames_l1,
            x0,
            y0,
            1 << log2_cb_size,
            part_mode,
            params.weighted_pred_flag,
            &params.pred_weight_table,
        );
        Ok(rqt_root_cbf)
    }

    /// 7.3.8.8. `node` comes with the chroma flags of its parent.
    fn transform_tree(
        &mut self,
        cu: &CodingUnit,
        mut node: TransformNode,
    ) -> Result<(), DecodeError> {
        let TransformNode {
            x0,
            y0,
            log2_trafo_size,
            trafo_depth,
            ..
        } = node;
        let sps = self.sps;
        // Where the flag isn't present, 7.4.9.8 says what it is.
        let must_split = log2_trafo_size > sps.max_tb_log2_size_y
            || (cu.split_at_root && trafo_depth == 0 && log2_trafo_size > 2);
        let may_split =
            log2_trafo_size > sps.min_tb_log2_size_y && u32::from(trafo_depth) < cu.max_trafo_depth;
        let split = must_split
            || (may_split
                && syntax_elements::split_transform_flag(
                    self.cabac,
                    self.contexts,
                    log2_trafo_size,
                ));

        let full_chroma = self.state.chroma_array_type == 3;
        if log2_trafo_size > 2 || full_chroma {
            let mut cbf = |parent: bool| {
                parent && syntax_elements::cbf_chroma(self.cabac, self.contexts, trafo_depth)
            };
            node.cbf_cb = cbf(node.cbf_cb);
            node.cbf_cr = cbf(node.cbf_cr);
        }
        if split {
            let half = 1 << (log2_trafo_size - 1);
            for (blk_idx, (x, y)) in (0..).zip([(0, 0), (half, 0), (0, half), (half, half)]) {
                let part = TransformNode {
                    x0: x0 + x,
                    y0: y0 + y,
                    log2_trafo_size: log2_trafo_size - 1,
                    trafo_depth: trafo_depth + 1,
                    blk_idx,
                    ..node
                };
                self.transform_tree(cu, part)?;
            }
            return Ok(());
        }
        let cbf_luma = if cu.intra || trafo_depth != 0 || node.cbf_cb || node.cbf_cr {
            syntax_elements::cbf_luma(self.cabac, self.contexts, trafo_depth)
        } else {
            true
        };
        self.transform_unit(cu, node, cbf_luma)?;
        let params = self.slice_params;
        transform_block_edges(self.state, params, x0, y0, log2_trafo_size, cbf_luma);
        Ok(())
    }

    /// 7.3.8.10, with the prediction of intra blocks, each right before its
    /// residual.
    fn transform_unit(
        &mut self,
        cu: &CodingUnit,
        node: TransformNode,
        cbf_luma: bool,
    ) -> Result<(), DecodeError> {
        let TransformNode {
            x0,
            y0,
            log2_trafo_size,
            blk_idx,
            cbf_cb,
            cbf_cr,
            ..
        } = node;
        let (sps, pps, params) = (self.sps, self.pps, self.slice_params);
        let bypass = cu.cu_transquant_bypass;
        let cbf_chroma = cbf_cb || cbf_cr;
        if cbf_luma || cbf_chroma {
            self.delta_qp()?;
            if cbf_chroma && !bypass {
                self.chroma_qp_offset();
            }
        }

        let luma_mode = self.state.intra_modes.luma_at(x0, y0);
        if cu.intra {
            predict_intra_luma(
                self.state,
                sps,
                x0,
                y0,
                log2_trafo_size,
                luma_mode,
                pps.constrained_intra_pred_flag,
                bypass,
            )?;
        }
        let full_chroma = self.state.chroma_array_type == 3;
        // `intra_chroma_pred_mode` is 4 where the chroma mode is the one of luma:
        // the others never give that one in 4:4:4 (table 8-2).
        let ccp = full_chroma
            && pps.cross_component_prediction_enabled_flag
            && cbf_luma
            && (!cu.intra || self.state.intra_modes.chroma_at(x0, y0) == luma_mode);
        if cbf_luma {
            let scan_idx = match cu.intra {
                true => pick_scan_order(log2_trafo_size, luma_mode),
                false => ScanOrder::Diag,
            };
            let mut block = decode_residual_coding(
                self.cabac,
                self.contexts,
                sps,
                pps,
                log2_trafo_size,
                ResidualPlane::Luma,
                self.state.qp.qp_y(),
                scan_idx,
                cu.intra,
                luma_mode,
                bypass,
                std::mem::take(&mut self.state.coeff_buf),
            )?;
            if ccp && block.cut {
                self.cabac.set_fault(BEYOND_16_BITS);
            }
            apply_residual_to_luma(
                self.state,
                x0,
                y0,
                log2_trafo_size,
                &mut block,
                cu.intra,
                ccp,
            );
            self.state.coeff_buf = block.coeffs;
        }

        // The chroma blocks of four 4x4 luma blocks come with the last of them.
        let (x0, y0, log2_luma_area, log2_trafo_size_c) = match (full_chroma, log2_trafo_size) {
            (true, _) => (x0, y0, log2_trafo_size, log2_trafo_size),
            (false, 3..) => (x0, y0, log2_trafo_size, log2_trafo_size - 1),
            (false, _) if blk_idx == 3 => (x0 - 4, y0 - 4, 3, 2),
            (false, _) => return Ok(()),
        };
        let chroma_mode = self.state.intra_modes.chroma_at(x0, y0);
        if cu.intra {
            predict_intra_chroma(
                self.state,
                sps,
                x0,
                y0,
                log2_trafo_size_c,
                chroma_mode,
                pps.constrained_intra_pred_flag,
            )?;
        }
        if !cbf_chroma && !ccp {
            return Ok(());
        }
        let qp_y = self.state.qp.qp_y();
        // scanIdx depends on the size of the chroma block (7.4.9.11): for 4x4 ones
        // of 4:2:0 it is enough that their luma area is 8x8.
        decode_chroma_residuals(
            self.cabac,
            self.contexts,
            self.state,
            sps,
            pps,
            x0,
            y0,
            log2_trafo_size_c,
            log2_luma_area,
            qp_y,
            cbf_cb,
            cbf_cr,
            cu.intra,
            chroma_mode,
            bypass,
            params.slice_cb_qp_offset,
            params.slice_cr_qp_offset,
            ccp,
        )
    }

    /// 7.3.8.14
    fn delta_qp(&mut self) -> Result<(), DecodeError> {
        if !self.pps.cu_qp_delta_enabled_flag || self.state.qp.is_cu_qp_delta_coded() {
            return Ok(());
        }
        let cu_qp_delta_val = syntax_elements::cu_qp_delta(self.cabac, self.contexts);
        // 7.4.9.14
        let half_offset = 3 * (i32::from(self.sps.bit_depth_luma) - 8);
        if !(-26 - half_offset..=25 + half_offset).contains(&cu_qp_delta_val) {
            return Err(DecodeError::InvalidSyntax("cu_qp_delta out of range"));
        }
        self.state.qp.set_cu_qp_delta(cu_qp_delta_val);
        Ok(())
    }

    /// 7.3.8.15, 7.4.9.15
    fn chroma_qp_offset(&mut self) {
        let coded = self.state.is_cu_chroma_qp_offset_coded;
        if !self.slice_params.cu_chroma_qp_offset_enabled_flag || coded {
            return;
        }
        let pps = self.pps;
        self.state.is_cu_chroma_qp_offset_coded = true;
        (self.state.cu_qp_offset_cb, self.state.cu_qp_offset_cr) =
            if syntax_elements::cu_chroma_qp_offset_flag(self.cabac, self.contexts) {
                let len_minus1 = pps.chroma_qp_offset_list_len_minus1.min(5);
                let idx = match len_minus1 {
                    0 => 0,
                    _ => syntax_elements::cu_chroma_qp_offset_idx(
                        self.cabac,
                        self.contexts,
                        len_minus1,
                    ) as usize,
                };
                (pps.cb_qp_offset_list[idx], pps.cr_qp_offset_list[idx])
            } else {
                (0, 0)
            };
    }
}

/// The prediction blocks of a coding unit of `size` samples a side (7.3.8.5): x
/// and y inside of it, width and height. Unused ones have a width of 0.
fn prediction_blocks(part_mode: PartMode, size: u32) -> [(u32, u32, u32, u32); 4] {
    let (half, quarter) = (size / 2, size / 4);
    const NONE: (u32, u32, u32, u32) = (0, 0, 0, 0);
    let rows = |upper| {
        [
            (0, 0, size, upper),
            (0, upper, size, size - upper),
            NONE,
            NONE,
        ]
    };
    let columns = |left| [(0, 0, left, size), (left, 0, size - left, size), NONE, NONE];
    match part_mode {
        PartMode::Part2Nx2N => [(0, 0, size, size), NONE, NONE, NONE],
        PartMode::Part2NxN => rows(half),
        PartMode::Part2NxnU => rows(quarter),
        PartMode::Part2NxnD => rows(size - quarter),
        PartMode::PartNx2N => columns(half),
        PartMode::PartnLx2N => columns(quarter),
        PartMode::PartnRx2N => columns(size - quarter),
        PartMode::PartNxN => [
            (0, 0, half, half),
            (half, 0, half, half),
            (0, half, half, half),
            (half, half, half, half),
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The blocks of every partition cover the coding unit once.
    #[test]
    fn prediction_blocks_cover_the_coding_unit() {
        use PartMode::*;
        for (part_mode, parts) in [
            (Part2Nx2N, 1),
            (Part2NxN, 2),
            (PartNx2N, 2),
            (Part2NxnU, 2),
            (Part2NxnD, 2),
            (PartnLx2N, 2),
            (PartnRx2N, 2),
            (PartNxN, 4),
        ] {
            let mut covered = [[0; 16]; 16];
            let blocks = prediction_blocks(part_mode, 16);
            assert_eq!(blocks.iter().filter(|block| block.2 > 0).count(), parts);
            for (x, y, w, h) in blocks {
                for row in &mut covered[y as usize..(y + h) as usize] {
                    row[x as usize..(x + w) as usize]
                        .iter_mut()
                        .for_each(|n| *n += 1);
                }
            }
            assert_eq!(covered, [[1; 16]; 16], "{part_mode:?}");
        }
        // 7.3.8.5: 2NxnD has its smaller block below, nLx2N to the left.
        assert_eq!(prediction_blocks(Part2NxnD, 32)[1], (0, 24, 32, 8));
        assert_eq!(prediction_blocks(PartnLx2N, 32)[0], (0, 0, 8, 32));
    }
}
