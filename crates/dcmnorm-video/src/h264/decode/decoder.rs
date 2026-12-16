use std::sync::Arc;

use crate::h264::decode::bitstream::BitstreamReader;
use crate::h264::decode::deblock::{self, MbInfo, MbType};
use crate::h264::decode::decode_cabac::CabacMbResult;
use crate::h264::decode::dpb::{
    DecodedPicture, Dpb, Flaws, Listed, Motion, PictureMeta, PictureStructure, ReferenceStatus,
};
use crate::h264::decode::error::DecodeError;
use crate::h264::decode::mv_pred::{implicit_weight_l0, WeightContext};
use crate::h264::decode::nal::NalUnitType;
use crate::h264::decode::pixel::Pixel;
use crate::h264::decode::pps::Pps;
use crate::h264::decode::slice::{SliceHeader, SliceType, MMCO_DIFF_BITS};
use crate::h264::decode::slice_context::{CodedBlocks, SliceContext, SliceParams};
use crate::h264::decode::sps::Sps;

/// Chroma sampling of a [`Picture`]'s U and V planes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ChromaFormat {
    /// 4:2:0: chroma planes are half width and half height. Monochrome
    /// (4:0:0) streams also decode to this, with U and V filled with 128.
    #[default]
    Yuv420,
    /// 4:2:2: chroma planes are half width and full height.
    Yuv422,
}

impl ChromaFormat {
    /// Format of the chroma planes for `chroma_format_idc` (4:0:0 outputs
    /// mid-grey 4:2:0 planes).
    pub(crate) fn from_idc(chroma_format_idc: u32) -> Self {
        if chroma_format_idc == 2 {
            ChromaFormat::Yuv422
        } else {
            ChromaFormat::Yuv420
        }
    }

    /// log2 of the luma rows per chroma row: 1 for 4:2:0, 0 for 4:2:2.
    pub(crate) fn shift_y(self) -> u32 {
        match self {
            ChromaFormat::Yuv420 => 1,
            ChromaFormat::Yuv422 => 0,
        }
    }
}

/// The samples of a picture that is being decoded, 4:2:0 or 4:2:2, at its
/// coded size: whole macroblocks, without padding between rows. Monochrome
/// (4:0:0) streams have the 4:2:0 layout with U and V filled with mid-grey.
#[derive(Debug, Clone)]
pub struct Picture {
    /// Luma plane, row-major.
    pub y: Vec<u8>,
    /// Cb chroma plane, row-major.
    pub u: Vec<u8>,
    /// Cr chroma plane, row-major.
    pub v: Vec<u8>,
    /// Chroma sampling of `u` and `v`.
    pub chroma_format: ChromaFormat,
    /// Bits per sample, luma and chroma: 8, or 10. At 10 bits each
    /// sample takes two bytes of `y`/`u`/`v`, little-endian.
    pub bit_depth: u8,
}

/// The slice of a macroblock that none has covered yet.
pub(crate) const NO_SLICE: u32 = u32::MAX;

/// In-progress picture state shared across slices within the same frame.
pub(crate) struct PictureState {
    pub(crate) frame: Picture,
    /// Frame number, order counts and size of the picture as later ones refer
    /// to it. `is_intra` holds while all its slices are I slices.
    pub(crate) meta: PictureMeta,
    // Per-MB arrays that persist across slices
    pub(crate) nc_luma: Vec<u8>,
    pub(crate) nc_cb: Vec<u8>,
    pub(crate) nc_cr: Vec<u8>,
    pub(crate) mv_store_l0: Vec<[i16; 2]>,
    pub(crate) mv_store_l1: Vec<[i16; 2]>,
    pub(crate) ref_idx_store_l0: Vec<i8>,
    pub(crate) ref_poc_store_l0: Vec<i32>,
    pub(crate) ref_poc_store_l1: Vec<i32>,
    pub(crate) ref_idx_store_l1: Vec<i8>,
    pub(crate) mvd_store: Vec<[i16; 2]>,
    pub(crate) mvd_store_l1: Vec<[i16; 2]>,
    pub(crate) mb_info: Vec<deblock::MbInfo>,
    pub(crate) i4x4_modes: Vec<u8>,
    // CABAC neighbor context state
    pub(crate) coded_blocks: Vec<CodedBlocks>,
    pub(crate) mb_chroma_pred: Vec<u8>,
    pub(crate) mb_transform_8x8: Vec<bool>,
    pub(crate) mb_skip: Vec<bool>,
    pub(crate) mb_is_direct: Vec<bool>,
    pub(crate) blk_is_direct: Vec<bool>,
    pub(crate) is_i16x16: Vec<bool>,
    /// Per-MB slice ID for slice boundary detection, an index into
    /// `slice_deblock`, or `NO_SLICE`. MBs from different slices are treated
    /// as unavailable for CABAC context and MV prediction.
    pub(crate) mb_slice_id: Vec<u32>,
    /// Deblocking settings of each slice so far, indexed by slice ID
    /// (each MB is filtered as its own slice says, spec 8.7).
    pub(crate) slice_deblock: Vec<deblock::SliceDeblock>,
    pub(crate) chroma_qp_index_offset: i32,
    pub(crate) second_chroma_qp_index_offset: i32,
    pub(crate) mb_width: u32,
    pub(crate) mb_height: u32,
    /// Per-MB-pair field decoding flag (MBAFF only). Indexed by pair address.
    pub(crate) mb_field_decoding: Vec<bool>,
    /// True if this picture uses MBAFF (mb_adaptive_frame_field_flag && !field_pic_flag).
    pub(crate) mbaff_frame_flag: bool,
    /// True if this picture is a field picture (field_pic_flag=1).
    pub(crate) field_pic_flag: bool,
}

impl PictureState {
    /// A picture of which nothing is decoded yet. `meta` is its own, so
    /// `is_intra` starts out true.
    pub(crate) fn new(sps: &Sps, pps: &Pps, header: &SliceHeader, meta: PictureMeta) -> Self {
        let (mb_width, mb_height) = (meta.mb_width, meta.height / 16);
        let total_mbs = mb_width as usize * mb_height as usize;
        let chroma_format = ChromaFormat::from_idc(sps.chroma_format_idc);
        let bytes = usize::from(meta.sample_bytes);
        let luma = total_mbs * 256 * bytes;
        let chroma = (luma / 2) >> chroma_format.shift_y();
        PictureState {
            frame: Picture {
                y: vec![0u8; luma],
                u: vec![0u8; chroma],
                v: vec![0u8; chroma],
                chroma_format,
                bit_depth: 8 + sps.bit_depth_luma_minus8 as u8,
            },
            meta: PictureMeta {
                is_intra: true,
                ..meta
            },
            nc_luma: vec![0u8; total_mbs * 16],
            nc_cb: vec![0u8; total_mbs * 8],
            nc_cr: vec![0u8; total_mbs * 8],
            mv_store_l0: vec![[0i16; 2]; total_mbs * 16],
            mv_store_l1: vec![[0i16; 2]; total_mbs * 16],
            ref_idx_store_l0: vec![-1i8; total_mbs * 16],
            ref_poc_store_l0: vec![-1i32; total_mbs * 16],
            ref_poc_store_l1: vec![-1i32; total_mbs * 16],
            ref_idx_store_l1: vec![-1i8; total_mbs * 16],
            mvd_store: vec![[0i16; 2]; total_mbs * 16],
            mvd_store_l1: vec![[0i16; 2]; total_mbs * 16],
            mb_info: vec![deblock::MbInfo::default(); total_mbs],
            i4x4_modes: vec![2u8; total_mbs * 16],
            coded_blocks: vec![CodedBlocks::default(); total_mbs],
            mb_chroma_pred: vec![0u8; total_mbs],
            mb_transform_8x8: vec![false; total_mbs],
            mb_skip: vec![false; total_mbs],
            mb_is_direct: vec![false; total_mbs],
            blk_is_direct: vec![false; total_mbs * 16],
            is_i16x16: vec![false; total_mbs],
            mb_slice_id: vec![NO_SLICE; total_mbs],
            slice_deblock: Vec::new(),
            chroma_qp_index_offset: pps.chroma_qp_index_offset,
            second_chroma_qp_index_offset: pps.second_chroma_qp_index_offset,
            mb_width,
            mb_height,
            mb_field_decoding: vec![false; total_mbs.div_ceil(2)],
            mbaff_frame_flag: header.mbaff_frame_flag,
            field_pic_flag: header.field_pic_flag,
        }
    }

    /// How many of its macroblocks no slice has covered, and how many it has.
    pub(crate) fn missing_mbs(&self) -> (usize, usize) {
        let covered = self.mb_slice_id.iter();
        let missing = covered.filter(|&&slice| slice == NO_SLICE).count();
        (missing, self.mb_slice_id.len())
    }

    /// Whether the first macroblock of this slice has been decoded already.
    pub(crate) fn is_taken(&self, header: &SliceHeader) -> bool {
        let pair = if header.mbaff_frame_flag { 2 } else { 1 };
        let first = header.first_mb_in_slice as usize * pair;
        self.mb_slice_id
            .get(first)
            .is_some_and(|id| *id != NO_SLICE)
    }

    /// The picture as later ones refer to it: deblocked, with nothing copied.
    pub(crate) fn finish(mut self, flaws: Flaws) -> DecodedPicture {
        deblock_picture(&mut self);
        if self.missing_mbs().0 > 0 {
            self.blacken_missing();
        }
        let motion = Motion {
            mv_l0: self.mv_store_l0,
            ref_idx_l0: self.ref_idx_store_l0,
            ref_poc_l0: self.ref_poc_store_l0,
            ref_poc_l1: self.ref_poc_store_l1,
            mv_l1: self.mv_store_l1,
            ref_idx_l1: self.ref_idx_store_l1,
            mb_field: if self.mbaff_frame_flag {
                self.mb_field_decoding
            } else {
                Vec::new()
            },
        };
        let Picture { y, u, v, .. } = self.frame;
        let mut picture = DecodedPicture::new_complete(self.meta, y, u, v, motion);
        picture.flaws = flaws;
        picture
    }

    /// Makes the macroblocks black that were never decoded.
    fn blacken_missing(&mut self) {
        let bytes = usize::from(self.meta.sample_bytes);
        let width = self.mb_width as usize;
        let black = PictureMeta {
            width: 16,
            height: 1,
            ..self.meta
        };
        let [luma, mut chroma, _] = black.black();
        chroma.resize(8 * bytes, 0);
        let half = chroma[..2 * bytes].repeat(4);
        let shift = self.frame.chroma_format.shift_y() as usize;
        for mb in 0..self.mb_slice_id.len() {
            if self.mb_slice_id[mb] != NO_SLICE {
                continue;
            }
            // The first line, and the distance to the next one.
            let (column, first, step) = if !self.mbaff_frame_flag {
                (mb % width, mb / width * 16, 1)
            } else {
                let (pair, bottom) = (mb / 2, mb % 2);
                let top = pair / width * 32;
                if self.mb_field_decoding[pair] {
                    (pair % width, top + bottom, 2)
                } else {
                    (pair % width, top + 16 * bottom, 1)
                }
            };
            for line in 0..16 {
                let at = ((first + line * step) * width + column) * 16 * bytes;
                self.frame.y[at..at + 16 * bytes].copy_from_slice(&luma);
            }
            // Of a field macroblock the lines alternate in the chroma planes as well.
            let first = if step == 2 {
                (first & !1) >> shift | first & 1
            } else {
                first >> shift
            };
            for line in 0..16 >> shift {
                let at = ((first + line * step) * width + column) * 8 * bytes;
                self.frame.u[at..at + 8 * bytes].copy_from_slice(&half);
                self.frame.v[at..at + 8 * bytes].copy_from_slice(&half);
            }
        }
    }
}

/// Reject sequences this decoder cannot decode correctly. Only 8- and
/// 10-bit 4:2:0, 4:2:2 and 4:0:0 with the normal transform path are
/// implemented; anything else would decode
/// to wrong pictures instead of failing. Checked when a slice activates its
/// SPS (not when the SPS is parsed), so streams that merely carry such an
/// SPS still decode, and [`parse_sps_info`](crate::h264::decode::nal::parse_sps_info)
/// can still describe it.
pub(crate) fn check_supported(sps: &Sps) -> Result<(), DecodeError> {
    match sps.chroma_format_idc {
        0..=2 => {}
        3 => return Err(DecodeError::Unsupported("4:4:4 chroma")),
        _ => return Err(DecodeError::InvalidSyntax("chroma_format_idc out of range")),
    }
    // 8 and 10 bits; chroma (when present) at the luma depth, as FFmpeg
    if !matches!(sps.bit_depth_luma_minus8, 0 | 2) {
        return Err(DecodeError::Unsupported("bit depth other than 8 or 10"));
    }
    if sps.chroma_format_idc != 0 && sps.bit_depth_chroma_minus8 != sps.bit_depth_luma_minus8 {
        return Err(DecodeError::Unsupported(
            "different luma and chroma bit depths",
        ));
    }
    if sps.qpprime_y_zero_transform_bypass_flag {
        return Err(DecodeError::Unsupported(
            "lossless (transform bypass) coding",
        ));
    }
    Ok(())
}

/// Everything about one slice that can be decided from its header and the
/// DPB state alone: the parsed header, parameter sets, reference lists and
/// weights, and the slice data to decode.
pub(crate) struct SlicePlan<'a> {
    pub(crate) sps: &'a Sps,
    pub(crate) pps: &'a Pps,
    pub(crate) header: &'a SliceHeader,
    /// Slice RBSP (header + data); the MB loop resumes at `header_end`.
    pub(crate) rbsp: &'a [u8],
    pub(crate) header_end: (usize, u8),
    /// Something that is no slice data may follow behind the picture's last macroblock.
    pub(crate) may_trail: bool,
    pub(crate) current_poc: i32,
    pub(crate) ref_pic_list: Vec<Arc<DecodedPicture>>,
    pub(crate) ref_pic_list_l0: Vec<Arc<DecodedPicture>>,
    pub(crate) ref_pic_list_l1: Vec<Arc<DecodedPicture>>,
    /// What is wrong with the entries of the first list, of whichever type, and of the second.
    pub(crate) flaws: [Vec<Flaws>; 2],
    /// Which entries of the B-slice lists are long-term references
    pub(crate) long_term_l0: Vec<bool>,
    pub(crate) long_term_l1: Vec<bool>,
    pub(crate) weighting: u8,
    pub(crate) implicit_weights: Vec<Vec<i32>>,
    /// MBAFF implicit weights for field MBs, per MB parity (0 = top), indexed
    /// by field ref_idx: `[parity][l0][l1]` = L0 weight
    pub(crate) implicit_weights_field: [Vec<Vec<i32>>; 2],
    /// Top and bottom field POCs of the current picture
    pub(crate) field_poc: [i32; 2],
    pub(crate) slice_qp: i32,
}

/// Header-level half of slice decoding (see [`SlicePlan`]). `current_poc` and
/// `field_poc` are the picture's, worked out once for all its slices, and
/// `frame` has the size and the format of a frame.
pub(crate) fn prepare_slice<'a>(
    (sps, pps): (&'a Sps, &'a Pps),
    dpb: &Dpb,
    header: &'a SliceHeader,
    (rbsp, header_end, may_trail): (&'a [u8], (usize, u8), bool),
    (current_poc, field_poc): (i32, [i32; 2]),
    frame: &PictureMeta,
) -> Result<SlicePlan<'a>, DecodeError> {
    let is_field_pic = header.field_pic_flag;
    let is_p_slice = header.slice_type == SliceType::P;
    let is_b_slice = header.slice_type == SliceType::B;

    // Build reference picture lists
    // For field pictures: MaxPicNum = 2*MaxFrameNum, CurrPicNum = 2*frame_num+1
    let max_frame_num = 1u32 << (sps.log2_max_frame_num_minus4 + 4).min(16);
    let (max_pic_num, curr_pic_num) = if is_field_pic {
        (2 * max_frame_num, 2 * header.frame_num + 1)
    } else {
        (max_frame_num, header.frame_num)
    };
    // A command may name any reference, not only one in the list.
    let short_term = dpb.short_term_refs(is_field_pic);
    let long_term = dpb.long_term_refs(is_field_pic);
    let finish = |mut list: Vec<Listed>, active, ops: &[(u32, u32)]| {
        let b_order = is_b_slice.then_some(current_poc);
        dpb.finish_initial_list(&mut list, b_order, active, frame, is_field_pic);
        Dpb::apply_ref_list_modification(
            &mut list,
            ops,
            curr_pic_num,
            max_pic_num,
            is_field_pic,
            header.bottom_field_flag,
            &short_term,
            &long_term,
        )?;
        Ok::<_, &'static str>(list)
    };
    let (active_l0, active_l1) = (header.num_ref_idx_l0_active, header.num_ref_idx_l1_active);
    let (ops_l0, ops_l1) = (&header.ref_list_mod_l0, &header.ref_list_mod_l1);
    let mut lists: [Vec<Listed>; 2] = Default::default();
    if is_p_slice {
        let list = dpb.short_term_ref_list(
            header.frame_num,
            max_frame_num,
            is_field_pic,
            header.bottom_field_flag,
        );
        lists[0] = finish(list, active_l0, ops_l0)?;
    } else if is_b_slice {
        let bottom = header.bottom_field_flag;
        let list = dpb.ref_list_l0_b(current_poc, is_field_pic, bottom);
        lists[0] = finish(list, active_l0, ops_l0)?;
        let list = dpb.ref_list_l1_b(current_poc, is_field_pic, bottom);
        lists[1] = finish(list, active_l1, ops_l1)?;
    }
    let flaws = [0, 1].map(|l: usize| lists[l].iter().map(Listed::flaws).collect());
    let [long_term_l0, long_term_l1] = [0, 1].map(|l: usize| {
        lists[l]
            .iter()
            .map(Listed::is_long_term)
            .collect::<Vec<bool>>()
    });
    let [first, _ref_pic_list_l1] = lists.map(|list| {
        let pics = list.into_iter().map(|listed| listed.pic);
        pics.collect::<Vec<_>>()
    });
    let (ref_pic_list, _ref_pic_list_l0) = if is_p_slice {
        (first, Vec::new())
    } else {
        (Vec::new(), first)
    };

    // Weighted prediction mode:
    // 0 = no weighting (default)
    // 1 = explicit weights (P-slice weighted_pred_flag=1, or B-slice weighted_bipred_idc=1)
    // 2 = implicit weights (B-slice weighted_bipred_idc=2)
    let weighting =
        if (is_p_slice && pps.weighted_pred_flag) || (is_b_slice && pps.weighted_bipred_idc == 1) {
            1
        } else if is_b_slice && pps.weighted_bipred_idc == 2 {
            2
        } else {
            0
        };

    // implicit_weights[refIdxL0][refIdxL1] is the weight of the L0 sample; that of L1 is 64 minus
    // it (spec 8.4.3).
    let implicit_weights: Vec<Vec<i32>> = if weighting == 2 {
        // A long-term reference gets the default weight (spec 8.4.3)
        _ref_pic_list_l0
            .iter()
            .zip(&long_term_l0)
            .map(|(ref_l0, &lt0)| {
                _ref_pic_list_l1
                    .iter()
                    .zip(&long_term_l1)
                    .map(|(ref_l1, &lt1)| {
                        if lt0 || lt1 {
                            32
                        } else {
                            implicit_weight_l0(
                                current_poc,
                                ref_l0.pic_order_cnt,
                                ref_l1.pic_order_cnt,
                            )
                        }
                    })
                    .collect()
            })
            .collect()
    } else {
        vec![]
    };
    // MBAFF field MBs predict from fields: field ref_idx k of an MB of parity
    // p is the field of parity p ^ (k & 1) of frame entry k / 2, and the
    // implicit weights use field POCs (spec 8.4.3).
    let implicit_weights_field: [Vec<Vec<i32>>; 2] = if weighting == 2 && header.mbaff_frame_flag {
        let field_ref_poc =
            |list: &[Arc<DecodedPicture>], p: usize, k: usize| list[k / 2].field_poc[p ^ (k & 1)];
        [0, 1].map(|p| {
            (0.._ref_pic_list_l0.len() * 2)
                .map(|k0| {
                    (0.._ref_pic_list_l1.len() * 2)
                        .map(|k1| {
                            if long_term_l0[k0 / 2] || long_term_l1[k1 / 2] {
                                return 32;
                            }
                            implicit_weight_l0(
                                field_poc[p],
                                field_ref_poc(&_ref_pic_list_l0, p, k0),
                                field_ref_poc(&_ref_pic_list_l1, p, k1),
                            )
                        })
                        .collect()
                })
                .collect()
        })
    } else {
        [vec![], vec![]]
    };

    let slice_qp = header.qp_y(pps);

    Ok(SlicePlan {
        sps,
        pps,
        header,
        rbsp,
        header_end,
        may_trail,
        current_poc,
        ref_pic_list,
        ref_pic_list_l0: _ref_pic_list_l0,
        ref_pic_list_l1: _ref_pic_list_l1,
        flaws,
        long_term_l0,
        long_term_l1,
        weighting,
        implicit_weights,
        implicit_weights_field,
        field_poc,
        slice_qp,
    })
}

/// Which references a slice was predicted from.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Uses {
    /// A bit for each entry of the two lists of which samples were taken.
    pub(crate) entries: [u32; 2],
    /// The motion of the first entry of the second list was.
    pub(crate) colocated: bool,
    /// What in the slice the standard doesn't allow, if anything.
    pub(crate) forbidden: Option<&'static str>,
}

impl Uses {
    pub(crate) fn forbid(&mut self, what: &'static str) {
        self.forbidden.get_or_insert(what);
    }

    /// Notes if an intra prediction mode needs samples that aren't available:
    /// those above, on the left and at the corner between.
    pub(crate) fn need_intra(
        &mut self,
        needs: Option<(bool, bool, bool)>,
        above: bool,
        left: bool,
        corner: bool,
    ) {
        match needs {
            None => self.forbid("no such intra prediction mode"),
            Some((a, l, c)) if a && !above || l && !left || c && !corner => {
                self.forbid("intra prediction from samples that are not available");
            }
            Some(_) => {}
        }
    }
}

/// Macroblock-decode half of slice decoding: decodes all macroblocks of the
/// slice into `picture`. What was decoded before an error stays.
pub(crate) fn run_slice(
    plan: &SlicePlan,
    picture: &mut PictureState,
) -> (Uses, Result<(), DecodeError>) {
    // The slice decoder is compiled once per sample type
    if plan.sps.bit_depth_luma_minus8 == 2 {
        run_slice_px::<u16>(plan, picture)
    } else {
        run_slice_px::<u8>(plan, picture)
    }
}

/// [`run_slice`] for samples of type `P`.
fn run_slice_px<P: Pixel>(
    plan: &SlicePlan,
    picture: &mut PictureState,
) -> (Uses, Result<(), DecodeError>) {
    let mut uses = Uses::default();
    let header = plan.header;
    let sps: &Sps = plan.sps;
    let pps: &Pps = plan.pps;
    let rbsp: &[u8] = plan.rbsp;
    let mut reader = BitstreamReader::new(rbsp);
    reader.set_position(plan.header_end);
    let is_field_pic = header.field_pic_flag;
    let is_p_slice = header.slice_type == SliceType::P;
    let is_b_slice = header.slice_type == SliceType::B;
    let current_poc = plan.current_poc;
    let ref_pic_list: &[Arc<DecodedPicture>] = &plan.ref_pic_list;
    let _ref_pic_list_l0: &[Arc<DecodedPicture>] = &plan.ref_pic_list_l0;
    let _ref_pic_list_l1: &[Arc<DecodedPicture>] = &plan.ref_pic_list_l1;
    let weighting = plan.weighting;
    let implicit_weights = &plan.implicit_weights;
    let implicit_weights_field = &plan.implicit_weights_field;
    let slice_qp = plan.slice_qp;
    let wctx = WeightContext {
        weighting,
        wt: header.weight_table.as_ref(),
        implicit_weights,
        implicit_weights_field,
    };

    let PictureState {
        frame,
        meta,
        nc_luma,
        nc_cb,
        nc_cr,
        mv_store_l0,
        mv_store_l1,
        ref_idx_store_l0,
        ref_poc_store_l0,
        ref_poc_store_l1,
        ref_idx_store_l1,
        mvd_store,
        mvd_store_l1,
        mb_info,
        i4x4_modes,
        coded_blocks,
        mb_chroma_pred,
        mb_transform_8x8,
        mb_skip,
        mb_is_direct,
        blk_is_direct,
        is_i16x16,
        mb_slice_id,
        slice_deblock,
        mb_width,
        mb_height,
        mb_field_decoding: _mb_field_decoding,
        ..
    } = picture;
    let (mb_width, mb_height) = (*mb_width, *mb_height);
    let (coded_width, coded_height) = (mb_width * 16, mb_height * 16);
    let total_mbs = mb_slice_id.len();
    meta.is_intra &= header.slice_type == SliceType::I;

    // This slice's deblocking settings, at its ID
    let this_slice_id = slice_deblock.len() as u32;
    slice_deblock.push(deblock::SliceDeblock {
        disable_deblocking_filter_idc: header.disable_deblocking_filter_idc,
        slice_alpha_c0_offset_div2: header.slice_alpha_c0_offset_div2,
        slice_beta_offset_div2: header.slice_beta_offset_div2,
    });

    // Each slice reinitializes its own QP from the slice header
    let mut prev_mb_qp = slice_qp;
    let mut last_qp_delta_nonzero = false;

    // CABAC or CAVLC?
    let use_cabac = pps.entropy_coding_mode_flag;

    let mut cabac_reader = None;
    if use_cabac {
        match reader.cabac_start() {
            Ok(at) => cabac_reader = Some(crate::h264::decode::cabac::CabacReader::new(rbsp, at)),
            Err(error) => return (uses, Err(error.into())),
        }
    }
    let mut cabac_state = if use_cabac {
        crate::h264::decode::cabac::initial_contexts(
            slice_qp,
            header.slice_type == SliceType::I,
            header.cabac_init_idc,
        )
    } else {
        [crate::h264::decode::cabac::ContextVariable::default(); 1024]
    };

    let mut mb_skip_run: i32 = -1; // -1 = not initialized for P slices
    let mut mbaff_skip_lookahead: Option<bool> = None;

    let stride = coded_width as usize;
    let mbaff = header.mbaff_frame_flag;
    let mut mb_ly_stride = stride;
    let mut mb_ly_offset = 0usize;
    let mut mb_lc_stride = (coded_width / 2) as usize;
    let mut mb_lc_offset = 0usize;

    // Macro to construct a SliceContext from the local variables.
    // Used at each call site that delegates to a SliceContext method.
    macro_rules! make_ctx {
        () => {
            SliceContext {
                _pixel: core::marker::PhantomData::<P>,
                frame: &mut *frame,
                stride,
                width: coded_width,
                height: coded_height,
                mb_width,
                nc_luma: &mut *nc_luma,
                nc_cb: &mut *nc_cb,
                nc_cr: &mut *nc_cr,
                mv_store_l0: &mut *mv_store_l0,
                mv_store_l1: &mut *mv_store_l1,
                ref_idx_store_l0: &mut *ref_idx_store_l0,
                ref_poc_store_l0: &mut *ref_poc_store_l0,
                ref_poc_store_l1: &mut *ref_poc_store_l1,
                ref_idx_store_l1: &mut *ref_idx_store_l1,
                mvd_store: &mut *mvd_store,
                mvd_store_l1: &mut *mvd_store_l1,
                mb_info: &mut *mb_info,
                i4x4_modes: &mut *i4x4_modes,
                coded_blocks: &mut *coded_blocks,
                mb_chroma_pred: &mut *mb_chroma_pred,
                mb_transform_8x8: &mut *mb_transform_8x8,
                mb_skip: &mut *mb_skip,
                mbaff_skip_lookahead: &mut mbaff_skip_lookahead,
                mb_is_direct: &mut *mb_is_direct,
                blk_is_direct: &mut *blk_is_direct,
                is_i16x16: &mut *is_i16x16,
                mb_slice_id: &mut *mb_slice_id,
                this_slice_id,
                prev_mb_qp,
                last_qp_delta_nonzero,
                mbaff,
                mb_field_decoding: &mut *_mb_field_decoding,
                uses: &mut uses,
                ly_stride: mb_ly_stride,
                ly_offset: mb_ly_offset,
                lc_stride: mb_lc_stride,
                lc_offset: mb_lc_offset,
                field_pic_flag: is_field_pic,
                bottom_field_flag: header.bottom_field_flag,
            }
        };
    }

    let params = SliceParams {
        is_p_slice,
        is_b_slice,
        weighting,
        current_poc,
        current_field_poc: plan.field_poc,
        direct_spatial_mv_pred_flag: header.direct_spatial_mv_pred_flag,
        direct_8x8_inference_flag: sps.direct_8x8_inference_flag,
        transform_8x8_mode_flag: pps.transform_8x8_mode_flag,
        scaling_list_4x4: &pps.scaling_list_4x4,
        scaling_list_8x8: &pps.scaling_list_8x8,
        constrained_intra_pred_flag: pps.constrained_intra_pred_flag,
        chroma_qp_index_offset: pps.chroma_qp_index_offset,
        second_chroma_qp_index_offset: pps.second_chroma_qp_index_offset,
        monochrome: sps.chroma_format_idc == 0,
        ref_pic_list,
        ref_pic_list_l0: _ref_pic_list_l0,
        ref_pic_list_l1: _ref_pic_list_l1,
        long_term_l0: &plan.long_term_l0,
        long_term_l1: &plan.long_term_l1,
        num_ref_idx_l0_active: header.num_ref_idx_l0_active,
        num_ref_idx_l1_active: header.num_ref_idx_l1_active,
        wctx: &wctx,
        first_mb_in_slice: header.first_mb_in_slice,
        slice_qp,
        is_i_slice: header.slice_type == SliceType::I,
        cabac_init_idc: header.cabac_init_idc,
    };

    // In MBAFF, first_mb_in_slice is a pair address
    let mut mb_idx = if mbaff {
        (header.first_mb_in_slice as usize) * 2
    } else {
        header.first_mb_in_slice as usize
    };
    if mb_idx >= total_mbs {
        let error = DecodeError::InvalidSyntax("first_mb_in_slice out of range");
        return (uses, Err(error));
    }
    let slice_first_mb = mb_idx;
    let stop_bit = reader.stop_bit();
    // An error ends the slice, but what was decoded before it still needs the steps behind the loop.
    macro_rules! attempt {
        ($result:expr) => {
            match $result {
                Ok(value) => value,
                Err(error) => break Err(DecodeError::from(error)),
            }
        };
    }
    let result = loop {
        if mb_idx >= total_mbs {
            // Behind the picture's last macroblock the slice must end. (The
            // flag of an MBAFF slice has been read with the last pair.)
            let ends = match &mut cabac_reader {
                Some(cr) => !mbaff && cr.decode_terminate(),
                None => {
                    let ends = reader.position() >= stop_bit;
                    mb_skip_run <= 0 && (ends || plan.may_trail && reader.at_trailing_bits())
                }
            };
            if ends {
                break Ok(());
            }
            break Err(DecodeError::InvalidSyntax(
                "it goes on behind the last macroblock",
            ));
        }
        // CAVLC end-of-slice: check before reading any new syntax elements.
        // Skip this check when counting down a skip run (no reads needed).
        if !use_cabac && mb_skip_run <= 0 && reader.position() >= stop_bit {
            break Ok(());
        }
        if mb_slice_id[mb_idx] != NO_SLICE {
            break Err(DecodeError::InvalidSyntax(
                "it runs into macroblocks of another slice",
            ));
        }

        // Stamp this MB with the current slice ID for boundary detection
        mb_slice_id[mb_idx] = this_slice_id;
        // MBAFF: a pair's mb_field_decoding_flag defaults to the inferred
        // value (spec 7.4.4: left pair in the same slice, else the pair
        // above, else frame). It is used as is when neither MB of the pair
        // carries the flag, and for context derivation until it is decoded.
        if mbaff && mb_idx.is_multiple_of(2) {
            let pair = mb_idx / 2;
            let mbw = mb_width as usize;
            _mb_field_decoding[pair] =
                if !pair.is_multiple_of(mbw) && mb_slice_id[mb_idx - 2] == this_slice_id {
                    _mb_field_decoding[pair - 1]
                } else if pair >= mbw && mb_slice_id[mb_idx - 2 * mbw] == this_slice_id {
                    _mb_field_decoding[pair - mbw]
                } else {
                    false
                };
        }
        // Compute pixel position
        let (mb_x, mb_y) = if mbaff {
            let pair_addr = mb_idx / 2;
            let pair_col = pair_addr % mb_width as usize;
            let pair_row = pair_addr / mb_width as usize;
            let x = pair_col * 16;
            let y = pair_row * 32 + (mb_idx % 2) * 16;
            (x, y)
        } else {
            (
                (mb_idx % mb_width as usize) * 16,
                (mb_idx / mb_width as usize) * 16,
            )
        };

        // CABAC decode path
        if use_cabac {
            let cr = cabac_reader.as_mut().unwrap();
            let st = &mut cabac_state;

            // MBAFF: end_of_slice_flag and mb_field_decoding_flag are both
            // handled inside decode_cabac_mb (contexts 70-72 for field flag,
            // with MBAFF-adjusted first_mb comparison for terminate).
            {
                let mut ctx = make_ctx!();
                let result = ctx.decode_cabac_mb(cr, st, rbsp, mb_idx, mb_x, mb_y, &params);
                match attempt!(result) {
                    CabacMbResult::EndOfSlice => {
                        // It belongs to the next one.
                        ctx.mb_slice_id[mb_idx] = NO_SLICE;
                        break Ok(());
                    }
                    CabacMbResult::Decoded => {}
                }
                prev_mb_qp = ctx.prev_mb_qp;
                last_qp_delta_nonzero = ctx.last_qp_delta_nonzero;
            }
            attempt!(cr.check());
            attempt!(uses.forbidden.map_or(Ok(()), Err));
            if mbaff && mb_idx % 2 != 0 && cr.decode_terminate() {
                mb_idx += 1;
                break Ok(());
            }

            mb_idx += 1;
            continue;
        }

        // P/B-slice skip run handling
        if is_p_slice || is_b_slice {
            if mb_skip_run < 0 {
                mb_skip_run = attempt!(reader.read_ue()) as i32;
            }
            if mb_skip_run > 0 {
                mb_skip_run -= 1;
                mb_skip[mb_idx] = true; // Mark as skipped for MBAFF field flag inference
                                        // MBAFF: when a run ends on a skipped top MB, the bottom MB is
                                        // coded and its mb_field_decoding_flag (the next bit) applies
                                        // to the whole pair, so read it before decoding this MB.
                if mbaff && mb_idx.is_multiple_of(2) && mb_skip_run == 0 {
                    _mb_field_decoding[mb_idx / 2] = attempt!(reader.read_bit()) != 0;
                }
                // Set layout for skip MBs (field_flag already known)
                {
                    let mut ctx = make_ctx!();
                    ctx.set_mb_layout(mb_idx, mb_x, mb_y);
                    mb_ly_stride = ctx.ly_stride;
                    mb_ly_offset = ctx.ly_offset;
                    mb_lc_stride = ctx.lc_stride;
                    mb_lc_offset = ctx.lc_offset;
                }
                if is_p_slice {
                    // P_Skip: MV = median predictor, ref_idx = 0, no residual
                    make_ctx!().decode_p_skip_mb(mb_idx, mb_x, mb_y, &params);
                } else {
                    // B_Skip: spatial/temporal direct MV + MC, no residual
                    make_ctx!().decode_b_skip_mb(mb_idx, mb_x, mb_y, &params);
                }
                attempt!(uses.forbidden.map_or(Ok(()), Err));
                mb_info[mb_idx] = MbInfo {
                    mb_type: MbType::Inter,
                    qp_y: prev_mb_qp,
                    ..Default::default()
                };
                mb_idx += 1;
                continue;
            }
            // mb_skip_run == 0: parse the next MB normally
            mb_skip_run = -1; // reset for next iteration

            // MBAFF: read mb_field_decoding_flag for this pair
            // (spec 7.3.4: read before first non-skipped MB of pair)
            if mbaff {
                // A bottom MB after a skipped top MB had its flag read with
                // the top MB (above), so only top MBs read it here.
                if mb_idx.is_multiple_of(2) {
                    _mb_field_decoding[mb_idx / 2] = attempt!(reader.read_bit()) != 0;
                }
            }
        }

        // MBAFF I-slice: read mb_field_decoding_flag before MB decode
        if mbaff && !(is_p_slice || is_b_slice) {
            let is_top = mb_idx % 2 == 0;
            if is_top {
                _mb_field_decoding[mb_idx / 2] = attempt!(reader.read_bit()) != 0;
            }
        }

        {
            let mut ctx = make_ctx!();
            ctx.set_mb_layout(mb_idx, mb_x, mb_y);
            attempt!(ctx.decode_cavlc_mb(&mut reader, mb_idx, mb_x, mb_y, &params));
            prev_mb_qp = ctx.prev_mb_qp;
            last_qp_delta_nonzero = ctx.last_qp_delta_nonzero;
        }
        attempt!(uses.forbidden.map_or(Ok(()), Err));
        if reader.position() > stop_bit {
            break Err(DecodeError::InvalidSyntax(
                "its data ends inside a macroblock",
            ));
        }
        mb_idx += 1;
    };
    // The end must be at the end of the data, and of a pair of macroblocks.
    // Behind the last slice of a stream may be something else, if it ends with the picture.
    let may_trail = plan.may_trail && mb_idx >= total_mbs;
    let at_end = match &cabac_reader {
        Some(cr) => cr.at_stop_bit(may_trail),
        None => reader.position() == stop_bit || may_trail && reader.at_trailing_bits(),
    };
    let result = result.and(match at_end && !(mbaff && mb_idx % 2 != 0) {
        true => Ok(()),
        false => Err(DecodeError::InvalidSyntax("it ends before its data does")),
    });
    if result.is_err() && mb_idx < total_mbs && mb_slice_id[mb_idx] == this_slice_id {
        // It is decoded only in part, if at all.
        mb_slice_id[mb_idx] = NO_SLICE;
        let blocks = mb_idx * 16..(mb_idx + 1) * 16;
        ref_idx_store_l0[blocks.clone()].fill(-1);
        ref_idx_store_l1[blocks].fill(-1);
    }

    // Post-loop: fill deblock info and the ref POC table.
    let end_mb = mb_idx.min(total_mbs);
    {
        let mut ctx = make_ctx!();
        ctx.finalize_mb_info_range(slice_first_mb, end_mb, &params);
        ctx.fill_ref_poc_table(slice_first_mb, end_mb, &params);
    }
    let forbidden = uses.forbidden.map(DecodeError::InvalidSyntax);
    let result = result.and(forbidden.map_or(Ok(()), Err));
    (uses, result)
}

/// Apply the in-loop deblocking filter to a fully decoded picture.
fn deblock_picture(ps: &mut PictureState) {
    deblock::filter_frame_mbaff(
        &mut ps.frame,
        &ps.mb_info,
        ps.mb_width as usize,
        &ps.mb_slice_id,
        &ps.slice_deblock,
        ps.chroma_qp_index_offset,
        ps.second_chroma_qp_index_offset,
        deblock::Interlace {
            mbaff_field: ps.mbaff_frame_flag.then_some(&ps.mb_field_decoding[..]),
            field_pic: ps.field_pic_flag,
        },
    );
}

/// Decoded reference picture marking (spec 8.2.5) for a picture that has
/// just been decoded: IDR handling, MMCO operations, insertion with sliding
/// window marking, and MMCO 6 after insertion. `pic` only needs correct
/// metadata (frame_num, POC, structure) for the DPB bookkeeping itself.
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_reference_marking(
    dpb: &mut Dpb,
    pic: Arc<DecodedPicture>,
    nal_unit_type: NalUnitType,
    nal_ref_idc: u8,
    frame_num: u32,
    max_frame_num: u32,
    field_pic_flag: bool,
    mmco_ops: &[(u32, u32)],
    adaptive_ref_pic_marking: bool,
    long_term_reference_flag: bool,
) {
    if nal_unit_type == NalUnitType::SliceIdr {
        dpb.clear();
    }

    let reference = if nal_ref_idc > 0 {
        if nal_unit_type == NalUnitType::SliceIdr && long_term_reference_flag {
            ReferenceStatus::LongTerm(0) // IDR with long_term_reference_flag → LT idx 0
        } else {
            ReferenceStatus::ShortTerm
        }
    } else {
        ReferenceStatus::Unused
    };

    // For MMCO, use CurrPicNum (= 2*frame_num+1 for field pictures)
    let mmco_curr_pic_num = if field_pic_flag {
        (frame_num * 2 + 1) as i32
    } else {
        frame_num as i32
    };
    // A command names a picture by PicNum, counted back from CurrPicNum
    // (spec 8.2.5.4.1), negative for a frame once frame_num has wrapped. In
    // a field picture PicNum is 2 * FrameNumWrap + 1 for a field of the
    // current parity and 2 * FrameNumWrap for the other (spec 8.2.4.1);
    // LongTermPicNum likewise with LongTermFrameIdx.
    let current_parity = pic.structure;
    let field_of = |num: i32| -> Option<PictureStructure> {
        field_pic_flag.then(|| {
            if num & 1 == 1 {
                current_parity
            } else if current_parity == PictureStructure::TopField {
                PictureStructure::BottomField
            } else {
                PictureStructure::TopField
            }
        })
    };
    let frame_num_of = |pic_num: i32| -> u32 {
        let wrap = if field_pic_flag {
            pic_num.div_euclid(2)
        } else {
            pic_num
        };
        Dpb::frame_num_for_pic_num(wrap, max_frame_num)
    };
    for &(op, param) in mmco_ops {
        match op {
            1 => {
                let pic_num_to_remove = mmco_curr_pic_num - (param as i32 + 1);
                dpb.mark_short_term_unused(
                    frame_num_of(pic_num_to_remove),
                    field_of(pic_num_to_remove),
                );
            }
            2 => {
                let idx = if field_pic_flag { param / 2 } else { param };
                dpb.mark_long_term_unused(idx, field_of(param as i32));
            }
            3 => {
                let abs_diff_minus1 = param & ((1 << MMCO_DIFF_BITS) - 1);
                let long_term_frame_idx = param >> MMCO_DIFF_BITS;
                let pic_num = mmco_curr_pic_num - (abs_diff_minus1 as i32 + 1);
                dpb.assign_long_term(
                    frame_num_of(pic_num),
                    field_of(pic_num),
                    long_term_frame_idx,
                    &pic,
                );
            }
            4 => {
                dpb.set_max_long_term_frame_idx(param);
            }
            5 => {
                // After op=5 the current picture is treated as frame_num 0;
                // the encoder guarantees that, we only need the DPB cleared.
                dpb.clear_all_refs();
            }
            6 => {
                // Applied after insert (current pic must be in DPB first)
            }
            _ => {}
        }
    }

    // The sliding window applies only without adaptive marking (spec
    // 8.2.5.3); an IDR clears the DPB instead
    let sliding_window = !adaptive_ref_pic_marking && nal_unit_type != NalUnitType::SliceIdr;
    dpb.insert_marked(pic, reference, sliding_window);
    if nal_ref_idc > 0 {
        // A picture with MMCO 5 continues as frame_num 0
        dpb.set_prev_ref_frame_num(if has_mmco5(mmco_ops) { 0 } else { frame_num });
    }

    for &(op, param) in mmco_ops {
        if op == 6 {
            // A picture with MMCO 5 continues as frame_num 0
            let frame_num = if has_mmco5(mmco_ops) { 0 } else { frame_num };
            dpb.mark_current_as_long_term(param, frame_num);
        }
    }
    dpb.limit_references();
}

/// Whether `mmco_ops` holds memory_management_control_operation 5.
pub(crate) fn has_mmco5(mmco_ops: &[(u32, u32)]) -> bool {
    mmco_ops.iter().any(|&(op, _)| op == 5)
}
