//! Top-level HEVC decoder: takes NAL units one at a time, activates parameter
//! sets, parses slice headers, keeps the reference pictures and runs the CTB
//! loop, then finishes each picture (deblocking, SAO) when the next one
//! starts.

use std::sync::Arc;

use crate::hevc::decode::cabac::{CabacContexts, CabacReader};
use crate::hevc::decode::coding_tree::decode_coding_quadtree;
use crate::hevc::decode::damage::{Damage, Flaw};
use crate::hevc::decode::dpb::{
    apply_ref_pic_list_modification, build_ref_pic_list_temp0, build_ref_pic_list_temp1,
    resolve_ref_pics, DecodedPicture, DecodedPictureBuffer, PictureRefLists,
    PictureReferenceStatus, ReferencePictureSets, SliceRefLists,
};
use crate::hevc::decode::error::DecodeError;
use crate::hevc::decode::motion::MotionField;
use crate::hevc::decode::nal::{NalUnit, NalUnitType};
use crate::hevc::decode::output::{OutputLimits, OutputQueue};
use crate::hevc::decode::picture_state::{PictureState, RecycledBuffers, SliceParams};
use crate::hevc::decode::pixel::{Pixel, PixelData};
use crate::hevc::decode::pps::{parse_pps, Pps};
use crate::hevc::decode::sequence::{mark_references, missing_references, Sequence, Start};
use crate::hevc::decode::slice::{parse_slice_segment_header, SliceHeader, SliceType};
use crate::hevc::decode::sps::{parse_sps, ShortTermRps, Sps};
use crate::Limits;

/// Reference picture lists L0 and L1 of one slice.
type RefPicLists = (Vec<Arc<DecodedPicture>>, Vec<Arc<DecodedPicture>>);

/// A decoded picture, cropped to the conformance window.
#[derive(Debug, Clone)]
pub struct Picture {
    /// Luma plane, `width * height` samples in raster order.
    pub y: PixelData,
    /// Cb plane. Half the luma width and height for 4:2:0, full size for
    /// 4:4:4 (see `chroma_format_idc`).
    pub u: PixelData,
    /// Cr plane, the same size as `u`.
    pub v: PixelData,
    pub width: u32,
    pub height: u32,
    /// Picture order count: the picture's position in display order within
    /// its coded video sequence. It restarts at every IDR or BLA picture.
    pub pic_order_cnt: i32,
    /// Bit depth of the luma samples: 8 to 12. Chroma samples normally have
    /// the same depth; a stream may code them at a different one (BitDepthC),
    /// and they are stored at that depth.
    pub bit_depth: u8,
    /// `chroma_format_idc`: 1 = 4:2:0, 3 = 4:4:4.
    pub chroma_format_idc: u32,
    /// What is wrong with the picture: lost or undecodable slices, or a
    /// reference that was missing or damaged itself.
    pub damage: Option<String>,
}

/// Picture state that holds either 8-bit or 16-bit samples.
enum PictureStateEnum {
    U8(PictureState<u8>),
    U16(PictureState<u16>),
}

/// Helper macro to dispatch on a `PictureStateEnum`, binding the inner
/// `PictureState<P>` to `$state` and executing `$body` in a context where
/// `P: Pixel` is known at compile time.
macro_rules! with_picture_state {
    ($pic:expr, |$state:ident| $body:expr) => {
        match $pic {
            &mut PictureStateEnum::U8(ref mut $state) => $body,
            &mut PictureStateEnum::U16(ref mut $state) => $body,
        }
    };
}

/// The picture being decoded, with what must last from one of its slice
/// segments to the next.
struct PictureInProgress {
    state: PictureStateEnum,
    /// CABAC context state at the end of the most recently decoded slice
    /// segment, for a following dependent slice segment.
    saved_cabac_state: Option<CabacContexts>,
    /// WPP context state saved after the second CTB of the latest CTB row,
    /// for a dependent slice segment that starts a row.
    saved_wpp_cabac_state: Option<CabacContexts>,
    /// Header of the most recent slice segment.
    last_slice_header: SliceHeader,
    /// Header of the most recent *independent* slice segment, from which
    /// dependent ones inherit the fields that they don't have themselves.
    last_independent_slice_header: SliceHeader,
    /// Total CTBs in the picture = `pic_width_in_ctbs * pic_height_in_ctbs`.
    total_ctbs: u32,
    /// Reference POC lists of each independent slice, keyed by its slice
    /// address (the value `ctb_slice_addr` holds for its CTBs). Stored in
    /// the decoded picture for temporal MV prediction by later pictures.
    slice_ref_pocs: Arc<PictureRefLists>,
    /// Tile-scan address after the last CTB of the previous slice segment,
    /// when that decoded whole. A dependent slice segment goes on from it.
    segment_end_ts: Option<u32>,
    damage: Damage,
}

/// One slice segment, parsed and set up, with everything its CTB decode needs.
struct SliceJob<'a> {
    rbsp: &'a [u8],
    epb_positions: &'a [u32],
    sh: &'a SliceHeader,
    sps: &'a Sps,
    pps: &'a Pps,
    tile_tables: &'a TileScanTables,
    slice_params: SliceParams,
    /// The slice address CTBs record: that of the independent slice
    /// segment (the segment's own when it is independent).
    recorded_slice_addr: i32,
    slice_start_ts: u32,
    /// The segment starts a QP prediction chain (spec 8.6.1).
    segment_starts_qp_chain: bool,
    /// RBSP byte offset of the slice data.
    cabac_byte_offset: usize,
    /// NAL-unit byte offset of the slice data (entry points count EPBs).
    nal_slice_data_start: u32,
    /// See [`Decoder::decode_slice_data`].
    last: bool,
}

impl PictureInProgress {
    /// The end of the picture's decode: grey out CTBs no slice decoded and
    /// run the loop filters. False if there are none, and so nothing to filter.
    fn finish(&mut self, sps: &Sps, pps: &Pps) -> bool {
        let all = self.total_ctbs as usize;
        with_picture_state!(&mut self.state, |state| {
            let undecoded = state.ctb_slice_addr.iter().filter(|&&a| a == -1);
            let missing = undecoded.count();
            if missing > 0 {
                self.damage
                    .note(|| format!("{missing} of {all} blocks are missing"));
            }
            if missing == all {
                return false;
            }
            fill_undecoded_ctbs(state);
            // Per-slice: CUs of slices with deblocking disabled have no
            // boundary strengths, so this only filters enabled slices.
            crate::hevc::decode::deblock::deblock_picture(state, sps, pps);
            crate::hevc::decode::sao::apply_sao_picture(state, sps);
        });
        true
    }

    /// CTB decode of one slice segment (spec 7.3.8): CABAC set-up, then the
    /// CTB loop.
    fn decode_slice(&mut self, job: &SliceJob) -> Result<(), DecodeError> {
        let (sps, pps, sh) = (job.sps, job.pps, job.sh);
        let tile_tables = job.tile_tables;
        let pic_width_in_ctbs_for_init = sps.pic_width_in_ctbs_y();
        let wpp_for_init = pps.entropy_coding_sync_enabled_flag;
        let slice_start_ts = job.slice_start_ts;
        let cabac_byte_offset = job.cabac_byte_offset;
        let nal_slice_data_start = job.nal_slice_data_start;
        let epb_positions: &[u32] = job.epb_positions;
        let recorded_slice_addr = job.recorded_slice_addr;
        let pic_width_in_ctbs = sps.pic_width_in_ctbs_y();
        let total_ctbs = pic_width_in_ctbs * sps.pic_height_in_ctbs_y();

        let mut contexts =
            if sh.dependent_slice_segment_flag && tile_tables.starts_tile(slice_start_ts) {
                // The first CTB of a tile always starts from initialised contexts
                // (spec 9.3.1), even in a dependent slice segment.
                CabacContexts::init(sh.slice_qp_y, sh.slice_type, sh.cabac_init_flag)
            } else if sh.dependent_slice_segment_flag {
                // Does the dependent slice's first CTB start a CTB row of its
                // tile? Then WPP synchronises from the row above when the CTB
                // above-right is available (same tile and slice), and
                // initialises otherwise (spec 9.3.1).
                let w = pic_width_in_ctbs_for_init;
                let addr = sh.slice_segment_address;
                let col = addr % w;
                if wpp_for_init && tile_tables.starts_row_of_tile(addr) {
                    let parent_addr = job.recorded_slice_addr;
                    let tr_available = addr >= w && col + 1 < w && {
                        let tr = (addr - w + 1) as usize;
                        let tr_slice = match &self.state {
                            PictureStateEnum::U8(st) => st.ctb_slice_addr[tr],
                            PictureStateEnum::U16(st) => st.ctb_slice_addr[tr],
                        };
                        tile_tables.tile_id[tr] == tile_tables.tile_id[addr as usize]
                            && tr_slice == parent_addr
                    };
                    if tr_available {
                        self.saved_wpp_cabac_state
                            .ok_or(DecodeError::InvalidSyntax(
                            "dependent WPP slice at row start without a saved WPP context state",
                        ))?
                    } else {
                        CabacContexts::init(sh.slice_qp_y, sh.slice_type, sh.cabac_init_flag)
                    }
                } else {
                    self.saved_cabac_state.ok_or(DecodeError::InvalidSyntax(
                        "dependent slice segment without a saved CABAC state",
                    ))?
                }
            } else {
                CabacContexts::init(sh.slice_qp_y, sh.slice_type, sh.cabac_init_flag)
            };

        with_picture_state!(&mut self.state, |state| {
            if job.segment_starts_qp_chain {
                state.qp.start_chain(sh.slice_qp_y);
            }
            // CuQpOffsetCb / Cr start at 0 in every slice segment.
            state.cu_qp_offset_cb = 0;
            state.cu_qp_offset_cr = 0;
        });

        let wpp = pps.entropy_coding_sync_enabled_flag;

        let mut saved_state: Option<CabacContexts> = if sh.dependent_slice_segment_flag {
            self.saved_wpp_cabac_state
        } else {
            None
        };

        let mut cabac = CabacReader::new(job.rbsp, cabac_byte_offset)?;

        let end_ts = with_picture_state!(&mut self.state, |state| {
            let mut more_data = true;
            let mut ctb_addr_ts: u32 = slice_start_ts;
            let mut substream_idx: u32 = 0;

            while more_data && ctb_addr_ts < total_ctbs {
                let ctb_addr_rs = tile_tables.ctb_addr_ts_to_rs[ctb_addr_ts as usize];
                let col = ctb_addr_rs % pic_width_in_ctbs;
                let is_first_ctb_of_slice = ctb_addr_ts == slice_start_ts;

                if !is_first_ctb_of_slice && tile_tables.starts_substream(ctb_addr_ts, wpp) {
                    substream_idx += 1;
                    let ep_idx = substream_idx as usize;
                    if ep_idx == 0 || ep_idx > sh.entry_point_offsets.len() {
                        return Err(DecodeError::InvalidSyntax(
                            "slice missing entry_point_offset for substream",
                        ));
                    }
                    let nal_offset_from_start = sh.entry_point_offsets[ep_idx - 1];
                    // end_of_subset_one_bit (7.3.8.1): the substream before
                    // ended here, or something in it was wrong.
                    cabac.check()?;
                    let ends = cabac.decode_terminate() != 0;
                    let end = cabac.end_of_data().filter(|_| ends);
                    // Saturating: a damaged offset fails in reinit_at.
                    let nal_target = nal_slice_data_start.saturating_add(nal_offset_from_start);
                    let before = |at: u32| epb_positions.partition_point(|&p| p < at);
                    let epbs_in_data_prefix =
                        (before(nal_target) - before(nal_slice_data_start)) as u32;
                    let rbsp_offset_from_start = nal_offset_from_start - epbs_in_data_prefix;
                    let byte_offset = cabac_byte_offset + rbsp_offset_from_start as usize;
                    if end != Some(byte_offset) {
                        return Err(DecodeError::InvalidSyntax(
                            "substream does not end with its last block",
                        ));
                    }
                    cabac.reinit_at(byte_offset)?;

                    // WPP synchronisation (spec 9.3.1): from the state saved
                    // after the second CTB of the row above when the CTB
                    // above-right is available (same tile and slice);
                    // otherwise, and at every tile start, initialise.
                    let tr_available =
                        wpp && ctb_addr_rs >= pic_width_in_ctbs && col + 1 < pic_width_in_ctbs && {
                            let tr = (ctb_addr_rs - pic_width_in_ctbs + 1) as usize;
                            tile_tables.tile_id[tr] == tile_tables.tile_id[ctb_addr_rs as usize]
                                && state.ctb_slice_addr[tr] == recorded_slice_addr
                        };
                    if tr_available {
                        contexts = *saved_state.as_ref().ok_or(DecodeError::InvalidSyntax(
                            "WPP row start without a saved context state",
                        ))?;
                    } else {
                        contexts =
                            CabacContexts::init(sh.slice_qp_y, sh.slice_type, sh.cabac_init_flag);
                    }
                    state.qp.start_chain(sh.slice_qp_y);
                }

                if state.ctb_slice_addr[ctb_addr_rs as usize] != -1 {
                    return Err(DecodeError::InvalidSyntax(
                        "slice segment overlaps CTBs already decoded",
                    ));
                }
                more_data = decode_ctb(
                    &mut cabac,
                    &mut contexts,
                    state,
                    job,
                    ctb_addr_rs,
                    ctb_addr_ts,
                )?;
                ctb_addr_ts += 1;

                // Storage for WPP (spec 9.3.2.4): after the second CTB of a
                // CTB row within its tile.
                if wpp && tile_tables.is_second_of_row_of_tile(ctb_addr_rs) {
                    saved_state = Some(contexts);
                }
            }

            if more_data {
                return Err(DecodeError::InvalidSyntax(
                    "slice did not end on terminate bin",
                ));
            }
            // If bits are wrong, decoding usually goes on as if nothing had
            // happened, until it thinks that the slice ends: too early.
            let trailer = job.last && ctb_addr_ts == total_ctbs && cabac.ends_cleanly();
            if !(cabac.is_at_end() || trailer)
                || substream_idx as usize != sh.entry_point_offsets.len()
            {
                return Err(DecodeError::InvalidSyntax(
                    "data is left behind the last block of the slice",
                ));
            }
            ctb_addr_ts
        });

        self.saved_cabac_state = Some(contexts);
        self.saved_wpp_cabac_state = saved_state;
        self.segment_end_ts = Some(end_ts);
        Ok(())
    }
}

/// Decode CTB `ctb_addr_rs` (tile-scan position `ctb_addr_ts`): record its
/// slice-level tables, then parse SAO parameters and the coding quadtree.
/// Returns whether the slice segment continues (`end_of_slice_segment_flag
/// == 0`). A CTB that fails is left marked undecoded (grey-filled at the
/// picture's end).
fn decode_ctb<P: Pixel>(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    state: &mut PictureState<P>,
    job: &SliceJob,
    ctb_addr_rs: u32,
    ctb_addr_ts: u32,
) -> Result<bool, DecodeError> {
    let (sps, sh) = (job.sps, job.sh);
    let w = sps.pic_width_in_ctbs_y();
    let ctb_size = 1u32 << sps.ctb_log2_size_y;
    let (col, row) = (ctb_addr_rs % w, ctb_addr_rs / w);
    let rs = ctb_addr_rs as usize;
    state.ctb_slice_addr[rs] = job.recorded_slice_addr;
    state.ctb_addr_ts[rs] = ctb_addr_ts;
    state.ctb_deblock_offsets[rs] = (
        (sh.slice_beta_offset_div2 * 2) as i8,
        (sh.slice_tc_offset_div2 * 2) as i8,
    );
    state.ctb_filter_across_slices[rs] = sh.slice_loop_filter_across_slices_enabled_flag;
    crate::hevc::decode::sao::decode_sao(
        cabac,
        contexts,
        state,
        sps,
        job.pps,
        sh,
        col as usize,
        row as usize,
    );
    let result = decode_coding_quadtree(
        cabac,
        contexts,
        state,
        sps,
        job.pps,
        &job.slice_params,
        col * ctb_size,
        row * ctb_size,
        sps.ctb_log2_size_y,
        0,
    );
    // end_of_slice_segment_flag (7.3.8.1).
    let result = result.map(|()| cabac.decode_terminate() == 0);
    let result = cabac.check().and(result);
    if result.is_err() {
        // A CTB that fails part-way is treated as never decoded: its samples
        // are partly whatever its (recycled) plane held before.
        state.forget_ctb(rs);
    }
    result
}

/// Whether DiffPicOrderCnt of any two of these pictures is in -2^15..=2^15 - 1 (8.3.1), in the one order
/// or the other. `references` are the short-term ones. Nothing is computed from the distance of a
/// long-term one, and one that is kept for minutes is further away.
fn orders_are_close(current: i32, references: impl Iterator<Item = i32>) -> bool {
    let range = |(low, high): (i32, i32), poc: i32| (low.min(poc), high.max(poc));
    let (low, high) = references.fold((current, current), range);
    high.abs_diff(low) <= 1 << 15
}

/// Tile scan derivation tables for a given (SPS, PPS) pair (spec 6.5.1).
///
/// `ctb_addr_rs_to_ts[rs]` = tile-scan address for a CTB at raster address
/// `rs`. `ctb_addr_ts_to_rs[ts]` is the inverse. `tile_id[rs]` gives the
/// 0-based tile index of the CTB at raster address `rs`.
///
/// Without tiles these are identity tables and `tile_id` is 0 everywhere.
#[derive(Debug, Clone)]
struct TileScanTables {
    /// Raster → tile-scan; converts `slice_segment_address` to the
    /// tile-scan position decoding starts at.
    ctb_addr_rs_to_ts: Vec<u32>,
    ctb_addr_ts_to_rs: Vec<u32>,
    tile_id: Vec<u32>,
    /// PicWidthInCtbsY
    width: u32,
}

impl TileScanTables {
    /// Derive the scan tables from an SPS and a PPS whose
    /// `resolve_tile_geometry` has already been called: `pps.column_widths_in_ctbs`
    /// and `pps.row_heights_in_ctbs` are there, also without tiles, and add up to
    /// the size of the picture.
    ///
    /// 6.5.1: CtbAddrRsToTs, CtbAddrTsToRs and
    /// TileId, the latter by raster address here. Each has PicSizeInCtbsY entries.
    fn build(sps: &Sps, pps: &Pps) -> Self {
        let width = sps.pic_width_in_ctbs_y() as usize;
        let ctbs = width * sps.pic_height_in_ctbs_y() as usize;
        // Going through the tiles in order and through the CTBs of each one in raster order is
        // tile scan itself, so that the three tables follow from one walk instead of the sums
        // of (6-5) to (6-7).
        let mut tables = Self {
            ctb_addr_rs_to_ts: vec![0; ctbs],
            ctb_addr_ts_to_rs: Vec::with_capacity(ctbs),
            tile_id: vec![0; ctbs],
            width: width as u32,
        };
        let mut tile = 0;
        let mut top = 0;
        for &height in &pps.row_heights_in_ctbs {
            let bottom = top + height as usize;
            let mut left = 0;
            for &columns in &pps.column_widths_in_ctbs {
                let right = left + columns as usize;
                for row in top..bottom {
                    for rs in row * width + left..row * width + right {
                        tables.ctb_addr_rs_to_ts[rs] = tables.ctb_addr_ts_to_rs.len() as u32;
                        tables.ctb_addr_ts_to_rs.push(rs as u32);
                        tables.tile_id[rs] = tile;
                    }
                }
                tile += 1;
                left = right;
            }
            top = bottom;
        }
        tables
    }

    /// Whether the CTB at tile-scan address `ts` is the first of a tile.
    fn starts_tile(&self, ts: u32) -> bool {
        let tile = |ts: u32| self.tile_id[self.ctb_addr_ts_to_rs[ts as usize] as usize];
        ts == 0 || tile(ts) != tile(ts - 1)
    }

    /// Whether the CTB at raster address `rs` is the first of a CTB row of its tile, as 7.3.8.1 and
    /// 9.3.2.1 ask it: at the left border of the picture, or with another tile to its left.
    fn starts_row_of_tile(&self, rs: u32) -> bool {
        let rs = rs as usize;
        rs.is_multiple_of(self.width as usize) || self.tile_id[rs] != self.tile_id[rs - 1]
    }

    /// Whether the CTB at raster address `rs` is the second of a CTB row of its tile. Context variables
    /// are stored behind it (9.3.1). The condition there also holds for the first one of a row, but
    /// what is stored then is only used if a second one follows, and replaces it.
    fn is_second_of_row_of_tile(&self, rs: u32) -> bool {
        !self.starts_row_of_tile(rs) && self.starts_row_of_tile(rs - 1)
    }

    /// Whether a new substream starts with the CTB at tile-scan address `ts`: in front of it stands
    /// end_of_subset_one_bit, if no slice segment ends there (7.3.8.1), contexts are initialised or
    /// synchronised (9.3.1), and qPY_PREV is SliceQpY (8.6.1). `wpp` is
    /// entropy_coding_sync_enabled_flag.
    fn starts_substream(&self, ts: u32, wpp: bool) -> bool {
        self.starts_tile(ts) || wpp && self.starts_row_of_tile(self.ctb_addr_ts_to_rs[ts as usize])
    }
}

/// Streaming HEVC decoder.
///
/// Feed NAL units in bitstream order with [`decode_nal`](Self::decode_nal),
/// take the pictures with [`next_output`](Self::next_output), and end with
/// [`finish`](Self::finish). Parameter sets are stored as they arrive and
/// activated by the slices that use them. Pictures come in display order, as
/// the spec's output process releases them (C.5.2, "bumping"), which drops
/// those that the spec does not output: pictures with `pic_output_flag` 0,
/// RASL pictures without their references, and pictures still waiting when an
/// IRAP picture with `NoOutputOfPriorPicsFlag` 1 starts a new sequence.
///
/// # Errors and damaged streams
///
/// An error from `decode_nal` concerns that NAL unit only; keep feeding the
/// stream. A picture that loses slices (failed or missing) is still finished
/// when the next picture starts, with the CTBs no slice decoded filled
/// mid-grey, and is output and used as a reference. A reference picture that
/// is missing altogether is replaced by a mid-grey stand-in (spec 8.3.3).
/// Pictures predicted from damaged ones show the damage until the next IRAP
/// picture. A picture whose first slice segment is lost is dropped.
pub struct Decoder {
    limits: Limits,
    sps: Option<Arc<Sps>>,
    pps: Option<Arc<Pps>>,
    /// Cached tile-scan tables for the active (SPS, PPS) pair.
    tile_tables: Option<Arc<TileScanTables>>,
    /// The picture currently being assembled from one or more slice segments.
    current_picture: Option<PictureInProgress>,
    /// Decoded pictures kept for reference.
    dpb: DecodedPictureBuffer,
    pub(crate) sequence: Sequence,
    /// Reference picture sets of the current picture.
    current_rps: ReferencePictureSets,
    /// RefPicList0 of the current P or B slice. Empty for I slices.
    current_ref_list_l0: Vec<Arc<DecodedPicture>>,
    /// RefPicList1 of the current B slice. Empty for P and I slices.
    current_ref_list_l1: Vec<Arc<DecodedPicture>>,

    /// Parameter sets received so far, indexed by their IDs (up to 16 SPSs
    /// and 64 PPSs). `sps` / `pps` hold the active pair, activated from
    /// these tables at the first slice of each picture.
    /// A set that failed to parse (e.g. it enables an unsupported coding
    /// tool) is kept as its error, so slices using that ID report it
    /// instead of decoding with an older set of the same ID.
    sps_table: Vec<Option<Result<Sps, DecodeError>>>,
    pps_table: Vec<Option<Result<Pps, DecodeError>>>,
    /// ID of the active PPS, and whether a parameter set arrived since it
    /// was activated.
    active_pps_id: Option<u32>,
    parameter_sets_changed: bool,

    output_queue: OutputQueue<Picture>,
    /// What stands in for pictures without samples, of the active SPS.
    grey: Option<DecodedPicture>,
    /// Buffers reused from earlier pictures.
    pool: PicturePool,
}

/// Fill every CTB that no slice decoded (`ctb_slice_addr == -1`) with
/// mid-grey, the value the spec uses for generated unavailable pictures
/// (8.3.3.2). Such CTBs come from lost or failed slices; without this they
/// would hold zeros, which show as saturated green and spread through
/// motion compensation.
fn fill_undecoded_ctbs<P: Pixel>(state: &mut PictureState<P>) {
    let ctb = 1usize << state.log2_ctb_size;
    let (w, h) = (state.width as usize, state.height as usize);
    let ctb_w = w.div_ceil(ctb);
    let mid = |bd: u8| P::from_i32_clamped(1 << (bd - 1), bd);
    let (mid_y, mid_c) = (mid(state.bit_depth), mid(state.bit_depth_c));
    let (sw, sh) = (state.chroma_shift_w, state.chroma_shift_h);
    for rs in 0..state.ctb_slice_addr.len() {
        if state.ctb_slice_addr[rs] != -1 {
            continue;
        }
        let (x0, y0) = ((rs % ctb_w) * ctb, (rs / ctb_w) * ctb);
        let (x1, y1) = ((x0 + ctb).min(w), (y0 + ctb).min(h));
        let ys = state.y_stride;
        for y in y0..y1 {
            state.y_plane[y * ys + x0..y * ys + x1].fill(mid_y);
        }
        if state.chroma_array_type != 0 {
            let cs = state.uv_stride;
            let (cx0, cx1) = (x0 >> sw, x1.div_ceil(1 << sw));
            for y in (y0 >> sh)..y1.div_ceil(1 << sh) {
                state.u_plane[y * cs + cx0..y * cs + cx1].fill(mid_c);
                state.v_plane[y * cs + cx0..y * cs + cx1].fill(mid_c);
            }
        }
    }
}

/// Buffers kept from earlier pictures so that a new picture does not
/// allocate (and fault in, and zero) its planes and tables from scratch.
#[derive(Default)]
struct PicturePool {
    /// State of the last finished picture, per sample type.
    state_u8: Option<PictureState<u8>>,
    state_u16: Option<PictureState<u16>>,
    /// Planes and motion fields of pictures that left the DPB.
    planes_u8: Vec<([Vec<u8>; 3], MotionField)>,
    planes_u16: Vec<([Vec<u16>; 3], MotionField)>,
}

/// Plane sets kept per sample type; about one picture leaves the DPB per
/// picture decoded, so two is enough.
const POOLED_PLANE_SETS: usize = 2;

impl PicturePool {
    /// A picture state for `sps`, built from pooled buffers when available.
    fn new_state(&mut self, sps: &Sps) -> PictureStateEnum {
        if sps.needs_u16_samples() {
            let (planes, motion) = self
                .planes_u16
                .pop()
                .map_or((None, None), |(p, m)| (Some(p), Some(m)));
            let recycled = RecycledBuffers {
                state: self.state_u16.take(),
                planes,
                motion,
            };
            PictureStateEnum::U16(PictureState::new_recycled(sps, recycled))
        } else {
            let (planes, motion) = self
                .planes_u8
                .pop()
                .map_or((None, None), |(p, m)| (Some(p), Some(m)));
            let recycled = RecycledBuffers {
                state: self.state_u8.take(),
                planes,
                motion,
            };
            PictureStateEnum::U8(PictureState::new_recycled(sps, recycled))
        }
    }

    /// Keep a finished picture's state (its planes were moved out).
    fn recycle_state(&mut self, state: PictureStateEnum) {
        match state {
            PictureStateEnum::U8(s) => self.state_u8 = Some(s),
            PictureStateEnum::U16(s) => self.state_u16 = Some(s),
        }
    }

    /// Take back the planes and motion field of a picture that left the
    /// DPB, unless something else (a reference list) still holds it.
    fn recycle_picture(&mut self, pic: Arc<DecodedPicture>) {
        let Ok(pic) = Arc::try_unwrap(pic) else {
            return;
        };
        let motion = pic.motion;
        let Ok(planes) = Arc::try_unwrap(pic.planes) else {
            return;
        };
        match planes {
            crate::hevc::decode::dpb::PicturePlanes::U8(p)
                if self.planes_u8.len() < POOLED_PLANE_SETS =>
            {
                self.planes_u8.push((p, motion));
            }
            crate::hevc::decode::dpb::PicturePlanes::U16(p)
                if self.planes_u16.len() < POOLED_PLANE_SETS =>
            {
                self.planes_u16.push((p, motion));
            }
            _ => {}
        }
    }
}

/// A fresh picture state with the sample type the SPS needs.
fn new_picture_state(sps: &Sps) -> PictureStateEnum {
    if sps.needs_u16_samples() {
        PictureStateEnum::U16(PictureState::<u16>::new_recycled(
            sps,
            RecycledBuffers::default(),
        ))
    } else {
        PictureStateEnum::U8(PictureState::<u8>::new_recycled(
            sps,
            RecycledBuffers::default(),
        ))
    }
}

/// A mid-grey picture without motion (spec 8.3.3.2).
fn grey_picture(sps: &Sps) -> DecodedPicture {
    let mut state = new_picture_state(sps);
    with_picture_state!(&mut state, |state| {
        fill_undecoded_ctbs(state);
        state.take_picture(0, Arc::default())
    })
}

/// The decoded picture without what lies outside the conformance window.
fn crop_picture<P: Pixel>(picture: &DecodedPicture, sps: &Sps) -> Result<Picture, DecodeError> {
    let (width, height) = (sps.cropped_width(), sps.cropped_height());
    // The window's offsets count chroma samples.
    let crop = |plane: &[P], stride: usize, shift_w: u32, shift_h: u32| {
        let left = (sps.conf_win_left_offset as usize) << (picture.chroma_shift_w - shift_w);
        let top = (sps.conf_win_top_offset as usize) << (picture.chroma_shift_h - shift_h);
        let (w, h) = ((width >> shift_w) as usize, (height >> shift_h) as usize);
        let mut cropped = Vec::with_capacity(w * h);
        for row in top..top + h {
            let start = row * stride + left;
            cropped.extend_from_slice(plane.get(start..start + w)?);
        }
        Some(P::wrap_vec(cropped))
    };
    let (sw, sh) = (picture.chroma_shift_w, picture.chroma_shift_h);
    let [y, u, v] = P::picture_planes(&picture.planes);
    let planes = (
        crop(y, picture.y_stride, 0, 0),
        crop(u, picture.uv_stride, sw, sh),
        crop(v, picture.uv_stride, sw, sh),
    );
    let (Some(y), Some(u), Some(v)) = planes else {
        return Err(DecodeError::InvalidSyntax(
            "conformance window exceeds picture dimensions",
        ));
    };
    Ok(Picture {
        y,
        u,
        v,
        width,
        height,
        pic_order_cnt: picture.poc,
        bit_depth: sps.bit_depth_luma,
        chroma_format_idc: sps.chroma_format_idc,
        damage: None,
    })
}

impl Decoder {
    /// A decoder that refuses pictures larger than `limits`.
    pub fn new(limits: Limits) -> Self {
        Decoder {
            limits,
            sps: None,
            pps: None,
            tile_tables: None,
            current_picture: None,
            dpb: DecodedPictureBuffer::new(),
            sequence: Sequence::default(),
            current_rps: ReferencePictureSets::default(),
            current_ref_list_l0: Vec::new(),
            current_ref_list_l1: Vec::new(),
            sps_table: Vec::new(),
            pps_table: Vec::new(),
            active_pps_id: None,
            parameter_sets_changed: false,
            output_queue: OutputQueue::default(),
            grey: None,
            pool: PicturePool::default(),
        }
    }

    /// The next picture released for display.
    pub fn next_output(&mut self) -> Option<Picture> {
        self.output_queue.pop()
    }

    /// The end of the stream: finishes the picture in progress and releases
    /// every picture still waiting.
    pub fn finish(&mut self) -> Result<(), DecodeError> {
        let result = self.end_picture();
        self.output_queue.output_all();
        result
    }

    /// Feed one NAL unit.
    pub fn decode_nal(&mut self, nal: &NalUnit<'_>) -> Result<(), DecodeError> {
        // Spec 7.4.2.2: a decoder of the base layer ignores NAL units with
        // nuh_layer_id > 0 (the layers of SHVC / MV-HEVC streams, such as
        // the second view of stereo video), parameter sets included.
        if nal.nuh_layer_id > 0 {
            return Ok(());
        }
        match nal.nal_unit_type {
            NalUnitType::Sps => {
                let parsed = parse_sps(&nal.rbsp).and_then(|sps| {
                    sps.check_size(&self.limits)?;
                    Ok(sps)
                });
                let id = match &parsed {
                    Ok(sps) => Some(sps.sps_seq_parameter_set_id),
                    Err(_) => crate::hevc::decode::sps::peek_sps_id(&nal.rbsp),
                };
                let err = parsed.as_ref().err().cloned();
                let id = match id {
                    Some(id) if id <= 15 => id as usize,
                    _ => {
                        return Err(err.unwrap_or(DecodeError::InvalidSyntax(
                            "sps_seq_parameter_set_id > 15",
                        )));
                    }
                };
                if self.sps_table.len() <= id {
                    self.sps_table.resize(id + 1, None);
                }
                // A rejected SPS replaces any earlier one with its ID.
                self.sps_table[id] = Some(parsed);
                self.parameter_sets_changed = true;
                err.map_or(Ok(()), Err)
            }
            NalUnitType::Pps => {
                let parsed = parse_pps(&nal.rbsp);
                let id = match &parsed {
                    Ok(pps) => Some(pps.pps_pic_parameter_set_id),
                    Err(_) => crate::hevc::decode::pps::peek_pps_id(&nal.rbsp),
                };
                let err = parsed.as_ref().err().cloned();
                let id = match id {
                    Some(id) if id <= 63 => id as usize,
                    _ => {
                        return Err(err.unwrap_or(DecodeError::InvalidSyntax(
                            "pps_pic_parameter_set_id > 63",
                        )));
                    }
                };
                if self.pps_table.len() <= id {
                    self.pps_table.resize(id + 1, None);
                }
                // A rejected PPS replaces any earlier one with its ID.
                self.pps_table[id] = Some(parsed);
                self.parameter_sets_changed = true;
                err.map_or(Ok(()), Err)
            }
            NalUnitType::Eos | NalUnitType::Eob => {
                let result = self.end_picture();
                self.end_sequence();
                result
            }
            // An access unit delimiter also ends the picture before it, so
            // its frame need not wait for the next picture.
            NalUnitType::Aud => self.end_picture(),
            t if t.is_vcl() => self.decode_slice(nal, t),
            _ => Ok(()),
        }
    }

    /// End the picture in progress, if any (it is finished as it is, with
    /// any CTBs no slice decoded filled mid-grey), and hand it to the output
    /// process.
    fn end_picture(&mut self) -> Result<(), DecodeError> {
        let Some(pic) = &self.current_picture else {
            return Ok(());
        };
        // PicOutputFlag (spec 8.1.3): a picture with pic_output_flag = 0 is
        // decoded and kept for reference but never output. (Skipped RASL
        // pictures never reach this point.)
        let shown = pic.last_slice_header.pic_output_flag;
        let picture = self.close(None, true, shown)?;
        let sps = self.sps.as_deref();
        let sps = sps.ok_or(DecodeError::InvalidSyntax("picture without active SPS"))?;
        // Output process once the picture is decoded (C.5.2.3).
        let shown = picture.map(|picture| (picture.pic_order_cnt, picture));
        self.output_queue
            .after_picture(&OutputLimits::from_sps(sps), shown);
        Ok(())
    }

    /// Decodes a slice of a stream whose pictures nobody has told apart yet.
    fn decode_slice(&mut self, nal: &NalUnit<'_>, nut: NalUnitType) -> Result<(), DecodeError> {
        // first_slice_segment_in_pic_flag is the slice header's first bit.
        if nal.rbsp.first().is_some_and(|b| b & 0x80 != 0) {
            // The previous picture never completed: slices were lost or
            // failed to decode. Finish it as it is (with the parameter sets
            // it was decoded with), so it can still be output and used as a
            // reference, and start the new picture.
            self.end_picture()?;
            self.activate_parameter_sets(nal, nut)?;
        }
        let mut sh = self.read_slice(nal, nut)?;

        // Compute POC from the slice header's pic_order_cnt_lsb.
        // IDR pictures always get POC = 0 (and the spec says prev_tid0_poc
        // is reset too). For non-IDR pictures we use the `compute_poc`
        // helper with the current `prev_tid0_poc` seed. Dependent slice
        // segments inherit the POC from the parent independent segment
        // (populated above) — we only compute it once per picture (on the
        // first, independent slice).
        let mut start = None;
        if sh.first_slice_segment_in_pic_flag {
            let relation = self.sequence.start_picture(nut);
            if self.sequence.skips(nut) {
                return Ok(());
            }
            sh.poc = self
                .sequence
                .order_count(&sh, self.active_sets()?.0, relation)?;
            if self.sequence.contradicts(nut, sh.poc, false) {
                self.forget_references();
            }
            start = Some(relation);
        } else if self.sequence.skips(nut) {
            // Remaining slice segments of a skipped RASL picture.
            return Ok(());
        } else if !sh.dependent_slice_segment_flag {
            // A non-first independent slice segment must have the same POC
            // as the rest of the picture; just take it from the current
            // picture in progress.
            if !self.joins_picture(&mut sh) {
                // The start of its own picture was lost, and what follows
                // belongs to that too.
                self.end_picture()?;
                return Err(DecodeError::InvalidSyntax("slice of another picture"));
            }
        }

        if let Some(start) = start {
            self.mark_references(&sh, start)?;
            // Output process before decoding the picture (C.5.2.2).
            if start.ends_another {
                self.output_queue
                    .start_new_sequence(sh.discards_prior_pictures());
            } else {
                let limits = OutputLimits::from_sps(self.active_sets()?.0);
                let refs = self.dpb.pictures().iter().filter(|p| p.is_reference());
                let refs: Vec<i32> = refs.map(|p| p.poc).collect();
                self.output_queue
                    .before_picture(&limits, refs.len(), |poc| refs.contains(&poc));
            }
            self.generate_missing_refs()?;
            self.open(&sh)?;
        }
        self.decode_slice_data(nal, sh, false)
    }

    /// Enters the next picture, whose first slice has the header `sh`, which
    /// gets its POC. Without `decode`, it only does what it means for the
    /// pictures behind it.
    pub(crate) fn enter(
        &mut self,
        sh: &mut SliceHeader,
        start: Start,
        decode: bool,
    ) -> Result<(), DecodeError> {
        sh.poc = self
            .sequence
            .order_count(sh, self.active_sets()?.0, start)?;
        self.mark_references(sh, start)?;
        self.generate_missing_refs()?;
        if decode {
            return self.open(sh);
        }
        self.sequence
            .end_picture(sh.nal_unit_type, sh.temporal_id, sh.poc);
        self.drop_unused();
        Ok(())
    }

    /// The active SPS.
    pub(crate) fn sps(&self) -> Option<&Sps> {
        self.sps.as_deref()
    }

    /// The SPS and the PPS of the current picture.
    fn active_sets(&self) -> Result<(&Arc<Sps>, &Arc<Pps>), DecodeError> {
        match (&self.sps, &self.pps) {
            (Some(sps), Some(pps)) => Ok((sps, pps)),
            _ => Err(DecodeError::InvalidSyntax("slice without parameter sets")),
        }
    }

    /// Reads the header of a slice segment with the active parameter sets. A
    /// dependent one gets what it inherits; its picture must be in progress.
    pub(crate) fn read_slice(
        &self,
        nal: &NalUnit<'_>,
        nut: NalUnitType,
    ) -> Result<SliceHeader, DecodeError> {
        let (sps, pps) = self.active_sets()?;
        let mut sh = parse_slice_segment_header(&nal.rbsp, nut, sps, pps)?;
        sh.temporal_id = nal.temporal_id;

        // A dependent slice segment inherits the slice-header
        // fields that the parser deliberately left at their defaults —
        // slice_type, slice_qp_y, slice_sao_*, deblock override, ... —
        // from the most recent independent slice segment in this picture.
        // The entry_point_offsets / slice_segment_address / header_size_bits
        // are independently signaled in the dependent slice's own header
        // and must NOT be overwritten.
        if sh.dependent_slice_segment_flag {
            let pic = self
                .current_picture
                .as_ref()
                .ok_or(DecodeError::InvalidSyntax(
                    "dependent slice segment without an active picture",
                ))?;
            let parent = &pic.last_independent_slice_header;
            sh.slice_type = parent.slice_type;
            sh.pic_output_flag = parent.pic_output_flag;
            sh.slice_pic_order_cnt_lsb = parent.slice_pic_order_cnt_lsb;
            sh.slice_sao_luma_flag = parent.slice_sao_luma_flag;
            sh.slice_sao_chroma_flag = parent.slice_sao_chroma_flag;
            sh.slice_qp_delta = parent.slice_qp_delta;
            sh.slice_qp_y = parent.slice_qp_y;
            sh.slice_cb_qp_offset = parent.slice_cb_qp_offset;
            sh.slice_cr_qp_offset = parent.slice_cr_qp_offset;
            sh.cu_chroma_qp_offset_enabled_flag = parent.cu_chroma_qp_offset_enabled_flag;
            sh.slice_deblocking_filter_disabled_flag = parent.slice_deblocking_filter_disabled_flag;
            sh.slice_beta_offset_div2 = parent.slice_beta_offset_div2;
            sh.slice_tc_offset_div2 = parent.slice_tc_offset_div2;
            // Inherit inter bitstream fields too, since a dependent slice
            // segment shares the logical slice of its parent.
            sh.short_term_ref_pic_set_sps_flag = parent.short_term_ref_pic_set_sps_flag;
            sh.short_term_ref_pic_set_idx = parent.short_term_ref_pic_set_idx;
            sh.short_term_rps = parent.short_term_rps.clone();
            sh.long_term_rps = parent.long_term_rps.clone();
            sh.slice_temporal_mvp_enabled_flag = parent.slice_temporal_mvp_enabled_flag;
            sh.num_ref_idx_l0_active_minus1 = parent.num_ref_idx_l0_active_minus1;
            sh.num_ref_idx_l1_active_minus1 = parent.num_ref_idx_l1_active_minus1;
            sh.mvd_l1_zero_flag = parent.mvd_l1_zero_flag;
            sh.cabac_init_flag = parent.cabac_init_flag;
            sh.collocated_from_l0_flag = parent.collocated_from_l0_flag;
            sh.collocated_ref_idx = parent.collocated_ref_idx;
            sh.max_num_merge_cand = parent.max_num_merge_cand;
            sh.ref_pic_list_modification = parent.ref_pic_list_modification.clone();
            sh.pred_weight_table = parent.pred_weight_table.clone();
            sh.slice_loop_filter_across_slices_enabled_flag =
                parent.slice_loop_filter_across_slices_enabled_flag;
            sh.poc = parent.poc;
        }
        Ok(sh)
    }

    /// Whether the slice with the header `sh` can belong to the picture in
    /// progress; if so it gets the picture's POC.
    pub(crate) fn joins_picture(&self, sh: &mut SliceHeader) -> bool {
        let Some(pic) = &self.current_picture else {
            return false;
        };
        let first = &pic.last_independent_slice_header;
        sh.poc = first.poc;
        sh.is_of_picture(first)
    }

    /// The reference picture set of the next picture, whose POC is in `sh`,
    /// and the marking by it (spec 8.3.2): once per picture, before decoding
    /// it, whatever the first slice's type. An intra first slice can be
    /// followed by P/B slices, and an intra picture's RPS still decides which
    /// pictures stay referenced.
    pub(crate) fn mark_references(
        &mut self,
        sh: &SliceHeader,
        start: Start,
    ) -> Result<(), DecodeError> {
        let (sps, _) = self.active_sets()?;
        self.current_rps = mark_references(sh, sps, start, &self.dpb)?;
        Ok(())
    }

    /// Starts the picture whose first slice has the header `sh`. Slices
    /// before that one may be lost.
    pub(crate) fn open(&mut self, sh: &SliceHeader) -> Result<(), DecodeError> {
        let (Some(sps), Some(pps), Some(tile_tables)) = (&self.sps, &self.pps, &self.tile_tables)
        else {
            return Err(DecodeError::InvalidSyntax("slice without parameter sets"));
        };
        // Populate `ctb_tile_id` on the fresh picture state so intra
        // availability checks can see it.
        let mut ps_enum = self.pool.new_state(sps);
        with_picture_state!(&mut ps_enum, |ps| {
            let n = ps.ctb_tile_id.len();
            ps.ctb_tile_id.copy_from_slice(&tile_tables.tile_id[..n]);
            ps.filter_across_tiles = pps.loop_filter_across_tiles_enabled_flag;
        });
        // The lists that 7.4.5 gives to this picture. Its slices can be decoded with any.
        let scaling_lists = match pps.pps_scaling_list_data_present_flag {
            _ if !sps.scaling_list_enabled_flag => None,
            true => pps.scaling_list.as_ref(),
            false => sps.scaling_list.as_ref(),
        };
        let mut damage = Damage::default();
        if let Some(flaw) = scaling_lists.and_then(|lists| lists.flaw) {
            damage.note(|| flaw.into());
        }
        self.current_picture = Some(PictureInProgress {
            state: ps_enum,
            saved_cabac_state: None,
            saved_wpp_cabac_state: None,
            last_slice_header: sh.clone(),
            last_independent_slice_header: sh.clone(),
            total_ctbs: sps.pic_width_in_ctbs_y() * sps.pic_height_in_ctbs_y(),
            slice_ref_pocs: Arc::default(),
            segment_end_ts: None,
            damage,
        });
        Ok(())
    }

    /// Damage in the data of the picture in progress.
    pub(crate) fn note_damage(&mut self, reason: impl FnOnce() -> String) {
        if let Some(pic) = &mut self.current_picture {
            pic.damage.note(reason);
        }
    }

    /// Decodes a slice of the picture in progress. If that fails, the picture
    /// is damaged. What comes behind its end is damage, too, unless it is the
    /// `last` one of the stream and ends with the picture: real files have
    /// stray bytes there.
    pub(crate) fn decode_slice_data(
        &mut self,
        nal: &NalUnit<'_>,
        sh: SliceHeader,
        last: bool,
    ) -> Result<(), DecodeError> {
        let address = sh.slice_segment_address;
        let result = self.decode_slice_blocks(nal, sh, last);
        if let Err(error) = &result {
            self.note_damage(|| format!("the slice at block {address}: {error}"));
        }
        result
    }

    fn decode_slice_blocks(
        &mut self,
        nal: &NalUnit<'_>,
        sh: SliceHeader,
        last: bool,
    ) -> Result<(), DecodeError> {
        let (Some(sps), Some(pps), Some(tile_tables)) = (&self.sps, &self.pps, &self.tile_tables)
        else {
            return Err(DecodeError::InvalidSyntax("slice without parameter sets"));
        };

        // CABAC context setup.
        //
        // - Independent slice segment: initialised from the slice QP and slice
        //   type.
        // - Dependent slice segment: as they were at the end of the previous
        //   slice segment (spec 9.3.1). But at the start of a tile they are
        //   initialised, and at the start of a CTB row with WPP they come from
        //   the row above, or are initialised if there is nothing to take.
        //
        // The CABAC byte stream is freshly opened on the new NAL's RBSP
        // either way — the dependent slice has its own bitstream bytes,
        // only the context state is inherited.
        let pic = self.current_picture.as_mut();
        let decoded = pic.is_some_and(|pic| {
            let address = sh.slice_segment_address as usize;
            with_picture_state!(&mut pic.state, |state| {
                let slice = state.ctb_slice_addr.get(address);
                slice.is_some_and(|&slice| slice != -1)
            })
        });
        // Before any work: a small stream can have very many of them.
        if decoded {
            return Err(DecodeError::InvalidSyntax(
                "slice segment overlaps CTBs already decoded",
            ));
        }
        // slice_segment_address is a CTB address in raster scan (spec
        // 7.4.7.1); CTBs are decoded in tile scan, so convert it.
        let slice_start_ts = *tile_tables
            .ctb_addr_rs_to_ts
            .get(sh.slice_segment_address as usize)
            .ok_or(DecodeError::InvalidSyntax(
                "slice_segment_address out of range",
            ))?;
        let cabac_byte_offset = sh.header_size_bits / 8;
        // Spec 7.4.7.1: `entry_point_offset_minus1[i]` values are in NAL-unit
        // byte-space (they count the emulation-prevention bytes 0x03 present
        // in the raw NAL). To index into our RBSP (where EPBs have been
        // stripped), we subtract the EPBs that fall inside each NAL-space
        // target. Pre-compute the NAL-space position of the slice_segment_data
        // start — this is the RBSP cabac_byte_offset plus the count of EPBs
        // that fall inside the slice header.
        let nal_slice_data_start = {
            let mut nss = cabac_byte_offset as u32;
            for &p in &nal.epb_positions {
                if p < nss {
                    nss += 1;
                } else {
                    break;
                }
            }
            nss
        };
        let pic_width_in_ctbs = sps.pic_width_in_ctbs_y();
        let pic_height_in_ctbs = sps.pic_height_in_ctbs_y();
        let total_ctbs = pic_width_in_ctbs * pic_height_in_ctbs;

        let pic = self.current_picture.as_mut();
        let pic = pic.ok_or(DecodeError::InvalidSyntax(
            "non-first slice segment without an active picture",
        ))?;
        if pic.total_ctbs != total_ctbs {
            return Err(DecodeError::InvalidSyntax(
                "slice SPS dimensions changed within picture",
            ));
        }
        // A gap before an independent slice leaves blocks that `finish`
        // finds. A dependent one inherits from the segment before it, so
        // it cannot do without that.
        if sh.dependent_slice_segment_flag && pic.segment_end_ts != Some(slice_start_ts) {
            return Err(DecodeError::InvalidSyntax(
                "dependent slice segment without the one before it",
            ));
        }

        // Reference picture lists are per slice (spec 8.3.4): every
        // independent slice segment builds its own from its header; a
        // dependent segment keeps its parent's.
        if !sh.dependent_slice_segment_flag {
            self.current_ref_list_l0.clear();
            self.current_ref_list_l1.clear();
            if sh.slice_type != SliceType::I {
                let (l0, l1) = Self::build_ref_pic_lists(&self.current_rps, &self.dpb, &sh)?;
                // The DPB is cleared when the picture geometry changes, and
                // missing references are generated with the current SPS.
                debug_assert!(l0.iter().chain(&l1).all(|p| {
                    (p.width, p.height, p.log2_ctb_size)
                        == (
                            sps.pic_width_in_luma_samples,
                            sps.pic_height_in_luma_samples,
                            sps.ctb_log2_size_y,
                        )
                }));
                // 8.3.1: no two of these are further apart than 16 bits can say. The vectors that
                // are scaled by the distance are wrong then, but blocks can be decoded.
                let is_short_term = |p: &&Arc<DecodedPicture>| {
                    p.reference_status() != PictureReferenceStatus::LongTerm
                };
                let short_term = l0.iter().chain(&l1).filter(is_short_term);
                if !orders_are_close(sh.poc, short_term.map(|p| p.poc)) {
                    pic.damage
                        .note(|| "a reference picture is too far away in order".into());
                }
                self.current_ref_list_l0 = l0;
                self.current_ref_list_l1 = l1;
            }
            // Nobody else holds them now, so they aren't copied.
            Arc::make_mut(&mut pic.slice_ref_pocs).insert(
                sh.slice_segment_address as i32,
                Self::slice_ref_lists(&self.current_ref_list_l0, &self.current_ref_list_l1),
            );
        }

        // qPY_PREV is SliceQpY for the first quantization group of a slice, of a
        // tile and with WPP of a CTB row of a tile (8.6.1). So a dependent
        // segment only goes on with the QP before it where no substream starts.
        let segment_starts_qp_chain = !sh.dependent_slice_segment_flag
            || tile_tables.starts_substream(slice_start_ts, pps.entropy_coding_sync_enabled_flag);

        // The POCs let the AMVP candidate list builder check for the same
        // reference and scale motion vectors.
        let ref_list_l0_pocs: Vec<i32> = self.current_ref_list_l0.iter().map(|p| p.poc).collect();
        let ref_list_l1_pocs: Vec<i32> = self.current_ref_list_l1.iter().map(|p| p.poc).collect();
        // Derive the collocated reference picture for temporal MVP.
        let collocated_ref = if sh.slice_temporal_mvp_enabled_flag && sh.slice_type != SliceType::I
        {
            let col_list = if sh.collocated_from_l0_flag {
                &self.current_ref_list_l0
            } else {
                &self.current_ref_list_l1
            };
            let col_idx = sh.collocated_ref_idx as usize;
            col_list.get(col_idx).cloned()
        } else {
            None
        };
        let slice_params = SliceParams {
            slice_type: sh.slice_type,
            max_num_merge_cand: sh.max_num_merge_cand,
            num_ref_idx_l0_active: sh.num_ref_idx_l0_active_minus1 + 1,
            num_ref_idx_l1_active: if sh.slice_type == SliceType::B {
                sh.num_ref_idx_l1_active_minus1 + 1
            } else {
                0
            },
            mvd_l1_zero_flag: sh.mvd_l1_zero_flag,
            log2_parallel_merge_level: (pps.log2_parallel_merge_level_minus2 + 2) as u8,
            poc: sh.poc,
            ref_pic_list_pocs: [ref_list_l0_pocs, ref_list_l1_pocs],
            ref_pic_list_is_lt: Self::slice_ref_lists(
                &self.current_ref_list_l0,
                &self.current_ref_list_l1,
            )
            .is_long_term,
            picture_slice_ref_lists: Arc::clone(&pic.slice_ref_pocs),
            ref_frames_l0: self.current_ref_list_l0.clone(),
            ref_frames_l1: self.current_ref_list_l1.clone(),
            collocated_ref,
            slice_temporal_mvp_enabled_flag: sh.slice_temporal_mvp_enabled_flag,
            collocated_from_l0_flag: sh.collocated_from_l0_flag,
            deblocking_disabled: sh.slice_deblocking_filter_disabled_flag,
            slice_cb_qp_offset: sh.slice_cb_qp_offset,
            slice_cr_qp_offset: sh.slice_cr_qp_offset,
            cu_chroma_qp_offset_enabled_flag: sh.cu_chroma_qp_offset_enabled_flag,
            weighted_pred_flag: (pps.weighted_pred_flag && sh.slice_type == SliceType::P)
                || (pps.weighted_bipred_flag && sh.slice_type == SliceType::B),
            pred_weight_table: sh.pred_weight_table.clone(),
        };

        let recorded_slice_addr = if sh.dependent_slice_segment_flag {
            pic.last_independent_slice_header.slice_segment_address as i32
        } else {
            sh.slice_segment_address as i32
        };
        let job = SliceJob {
            rbsp: &nal.rbsp,
            epb_positions: &nal.epb_positions,
            sps,
            pps,
            tile_tables,
            slice_params,
            recorded_slice_addr,
            slice_start_ts,
            segment_starts_qp_chain,
            cabac_byte_offset,
            nal_slice_data_start,
            last,
            sh: &sh,
        };
        pic.segment_end_ts = None;
        let result = pic.decode_slice(&job);
        let (used, collocated) = with_picture_state!(&mut pic.state, |state| (
            std::mem::take(&mut state.used_references),
            state.used_collocated.take()
        ));
        let params = &job.slice_params;
        let collocated = params.collocated_ref.iter().filter(|_| collocated);
        let lists = [&params.ref_frames_l0, &params.ref_frames_l1];
        let predicted = lists.into_iter().zip(used).flat_map(|(list, used)| {
            let used = move |(i, _): &(usize, _)| used >> i & 1 == 1;
            list.iter().enumerate().filter(used).map(|(_, p)| p)
        });
        for flaw in predicted.chain(collocated).filter_map(|p| p.flaw) {
            pic.damage.inherit(flaw);
        }
        // Whether or not the segment's data decodes, it is the one that
        // dependent segments inherit from.
        if !sh.dependent_slice_segment_flag {
            pic.last_independent_slice_header = sh.clone();
        }
        pic.last_slice_header = sh;
        result
    }

    /// Ends the picture in progress: fills CTBs that were never decoded (slices
    /// lost or failed), runs the in-loop filters and stores it in the DPB if it
    /// is a `reference`. `number` is that of the frame it shows as, for those
    /// that are predicted from it. Returns it if it is `shown`.
    pub(crate) fn close(
        &mut self,
        number: Option<u32>,
        reference: bool,
        shown: bool,
    ) -> Result<Option<Picture>, DecodeError> {
        let Some(mut pic) = self.current_picture.take() else {
            return Ok(None);
        };
        let (Some(sps), Some(pps)) = (self.sps.clone(), self.pps.clone()) else {
            return Err(DecodeError::InvalidSyntax("picture without parameter sets"));
        };
        let last_sh = &pic.last_slice_header;
        self.sequence
            .end_picture(last_sh.nal_unit_type, last_sh.temporal_id, last_sh.poc);
        let poc = last_sh.poc;
        let has_samples = pic.finish(&sps, &pps);
        let slice_ref_pocs = std::mem::take(&mut pic.slice_ref_pocs);
        let mut decoded = with_picture_state!(&mut pic.state, |state| {
            state.take_picture(poc, slice_ref_pocs)
        });
        self.pool.recycle_state(pic.state);
        if !has_samples {
            self.pool.recycle_picture(Arc::new(decoded));
            decoded = self.stand_in(&sps, poc);
        }
        decoded.flaw = pic.damage.is_some().then_some(Flaw::Damaged(number));
        let picture = shown.then(|| {
            let picture = if sps.needs_u16_samples() {
                crop_picture::<u16>(&decoded, &sps)?
            } else {
                crop_picture::<u8>(&decoded, &sps)?
            };
            Ok(Picture {
                damage: pic.damage.into_reason(),
                ..picture
            })
        });
        decoded.mark(if reference {
            PictureReferenceStatus::ShortTerm
        } else {
            PictureReferenceStatus::UnusedForReference
        });
        self.dpb.insert(Arc::new(decoded));
        self.drop_unused();
        picture.transpose()
    }

    /// Drops the pictures that nothing is predicted from any more.
    pub(crate) fn drop_unused(&mut self) {
        for retired in self.dpb.cleanup_unused() {
            self.pool.recycle_picture(retired);
        }
    }

    /// An end of sequence NAL unit, or one that ends the stream.
    pub(crate) fn end_sequence(&mut self) {
        self.sequence.end();
        self.forget_references();
    }

    /// At a start of a sequence that is lost: no picture behind it may use one
    /// from before it.
    pub(crate) fn forget_references(&mut self) {
        self.dpb.unmark_all_references();
        self.drop_unused();
    }

    /// Spec 8.3.3: generate the reference pictures the current picture uses
    /// (RefPicSetStCurrBefore, StCurrAfter, LtCurr) that are not in the
    /// DPB. In a conformant stream this only happens after an error: the
    /// reference was lost or failed to decode. The stand-in is mid-grey with
    /// no motion, so the current picture still decodes, and it is damaged if
    /// one of its blocks uses it.
    pub(crate) fn generate_missing_refs(&mut self) -> Result<(), DecodeError> {
        let (sps, _) = self.active_sets()?;
        let sps = Arc::clone(sps);
        for (poc, status) in missing_references(&self.current_rps, &self.dpb) {
            let mut pic = self.stand_in(&sps, poc);
            pic.flaw = Some(Flaw::Missing);
            pic.mark(status);
            self.dpb.insert(Arc::new(pic));
        }
        Ok(())
    }

    /// A grey picture without motion. They all share their samples: a small
    /// stream can name many that aren't there.
    fn stand_in(&mut self, sps: &Sps, poc: i32) -> DecodedPicture {
        let grey = self.grey.get_or_insert_with(|| grey_picture(sps));
        let empty = || PixelData::U8(Vec::new());
        let mut picture =
            DecodedPicture::new(empty(), empty(), empty(), grey.width, grey.height, poc);
        picture.planes = Arc::clone(&grey.planes);
        picture.log2_ctb_size = grey.log2_ctb_size;
        picture.y_stride = grey.y_stride;
        picture.uv_stride = grey.uv_stride;
        picture.chroma_shift_w = grey.chroma_shift_w;
        picture.chroma_shift_h = grey.chroma_shift_h;
        picture
    }

    /// PicOrderCntVal (8.3.1).
    ///
    /// `prev_tid0_poc`: PicOrderCntVal of prevTid0Pic. `irap_no_rasl_output`: the
    /// picture is an IRAP picture with NoRaslOutputFlag 1, whose
    /// PicOrderCntMsb is 0. `log2_max_pic_order_cnt_lsb` is at most 16.
    ///
    /// `None` if the result is beyond 32 bits, which the standard excludes. A
    /// damaged stream can get there, so no step may overflow.
    pub(crate) fn compute_poc(
        prev_tid0_poc: i32,
        slice_pic_order_cnt_lsb: u32,
        log2_max_pic_order_cnt_lsb: u8,
        irap_no_rasl_output: bool,
    ) -> Option<i32> {
        let lsb = i64::from(slice_pic_order_cnt_lsb);
        let msb = if irap_no_rasl_output {
            0
        } else {
            let max_lsb = 1i64 << log2_max_pic_order_cnt_lsb;
            let prev = i64::from(prev_tid0_poc);
            let prev_lsb = prev & (max_lsb - 1);
            let prev_msb = prev - prev_lsb;
            // (8-1): the MSBs that put the picture closest to the previous one.
            if lsb < prev_lsb && prev_lsb - lsb >= max_lsb / 2 {
                prev_msb + max_lsb
            } else if lsb > prev_lsb && lsb - prev_lsb > max_lsb / 2 {
                prev_msb - max_lsb
            } else {
                prev_msb
            }
        };
        i32::try_from(msb + lsb).ok()
    }

    /// The reference picture set of the current picture, as the POCs of its
    /// five lists (8.3.2). Which of them are in the DPB is found out later, by
    /// `mark_references` and `apply_rps_marking`.
    ///
    /// 8.3.2 (derivation of the POC lists) and
    /// 7.4.7.1 (DeltaPocMsbCycleLt, pocLt):
    /// - IDR pictures have empty sets.
    /// - The short-term set is `sh.short_term_rps`, or with
    ///   `short_term_ref_pic_set_sps_flag` one of `sps_st_ref_pic_sets`.
    /// - `sh.poc` is PicOrderCntVal.
    /// - `sh.long_term_rps` has the long-term entries of the slice header in order,
    ///   those from the SPS first (`num_long_term_sps` of them).
    ///   `delta_poc_msb_cycle_lt` is as coded, and 0 where it isn't present.
    ///   An entry without MSBs goes into the list with its LSBs only.
    /// - `lt_poc_msb_present` says for every entry of `lt_curr`, then for every one
    ///   of `lt_foll`, whether it is a whole POC. That isn't the order of the
    ///   slice header.
    ///
    /// Damaged data: a POC beyond 32 bits is `DecodeError::InvalidSyntax("reference
    /// POC out of range")`. Compute with more than 32 bits, the MSB cycles have up
    /// to 32 themselves. No list may be taken to be as long as another: a missing
    /// flag counts as 0. Likewise a missing short-term set counts as empty.
    pub(crate) fn derive_rps_from_slice_header_parts(
        sh: &SliceHeader,
        sps_st_ref_pic_sets: &[ShortTermRps],
        log2_max_pic_order_cnt_lsb: u8,
    ) -> Result<ReferencePictureSets, DecodeError> {
        let mut rps = ReferencePictureSets::default();
        if sh.nal_unit_type.is_idr() {
            return Ok(rps);
        }
        let poc = i64::from(sh.poc);
        let in_range = |poc: i64| {
            i32::try_from(poc).map_err(|_| DecodeError::InvalidSyntax("reference POC out of range"))
        };

        let short_term = if sh.short_term_ref_pic_set_sps_flag {
            sps_st_ref_pic_sets.get(sh.short_term_ref_pic_set_idx as usize)
        } else {
            sh.short_term_rps.as_ref()
        };
        if let Some(set) = short_term {
            let before = (&set.delta_poc_s0, &set.used_by_curr_pic_s0_flag);
            let after = (&set.delta_poc_s1, &set.used_by_curr_pic_s1_flag);
            for ((deltas, used), curr) in [
                (before, &mut rps.st_curr_before),
                (after, &mut rps.st_curr_after),
            ] {
                for (i, &delta) in deltas.iter().enumerate() {
                    let list = if used.get(i) == Some(&true) {
                        &mut *curr
                    } else {
                        &mut rps.st_foll
                    };
                    list.push(in_range(poc + i64::from(delta))?);
                }
            }
        }

        let long_term = &sh.long_term_rps;
        let flag = |flags: &[bool], i: usize| flags.get(i) == Some(&true);
        let max_lsb = 1i64 << log2_max_pic_order_cnt_lsb;
        // The flags of the entries in `lt_foll`, which come behind all those in `lt_curr`.
        let mut foll_msb_present = Vec::new();
        // DeltaPocMsbCycleLt (7-52). At most 64 entries of 32 bits each: it can't overflow.
        let mut msb_cycles = 0i64;
        for (i, &lsb) in long_term.poc_lsb_lt.iter().enumerate() {
            if i == long_term.num_long_term_sps {
                msb_cycles = 0;
            }
            let coded = long_term.delta_poc_msb_cycle_lt.get(i);
            msb_cycles += coded.map_or(0, |&cycles| i64::from(cycles));
            let msb_present = flag(&long_term.delta_poc_msb_present_flag, i);
            let mut poc_lt = i64::from(lsb);
            if msb_present {
                // (8-5)
                poc_lt += poc - msb_cycles * max_lsb - (poc & (max_lsb - 1));
            }
            let poc_lt = in_range(poc_lt)?;
            if flag(&long_term.used_by_curr_pic_lt_flag, i) {
                rps.lt_curr.push(poc_lt);
                rps.lt_poc_msb_present.push(msb_present);
            } else {
                rps.lt_foll.push(poc_lt);
                foll_msb_present.push(msb_present);
            }
        }
        rps.lt_poc_msb_present.append(&mut foll_msb_present);
        Ok(rps)
    }

    /// Activate the PPS named by a picture's first slice header, and the SPS
    /// it refers to (spec 7.4.2.4.2). Only does work when the IDs changed or
    /// a parameter set arrived since the last activation.
    fn activate_parameter_sets(
        &mut self,
        nal: &NalUnit<'_>,
        nut: NalUnitType,
    ) -> Result<(), DecodeError> {
        // Slice header prefix: first_slice_segment_in_pic_flag,
        // [no_output_of_prior_pics_flag for IRAP], slice_pic_parameter_set_id.
        let mut r = crate::hevc::decode::bitstream::BitstreamReader::new(&nal.rbsp);
        r.read_bit()?;
        if nut.is_irap() {
            r.read_bit()?;
        }
        let pps_id = r.read_ue()?;
        if !self.parameter_sets_changed && self.active_pps_id == Some(pps_id) {
            return Ok(());
        }
        let pps = match self.pps_table.get(pps_id as usize).and_then(Option::as_ref) {
            Some(Ok(pps)) => pps.clone(),
            Some(Err(e)) => return Err(e.clone()),
            None => return Err(DecodeError::InvalidSyntax("slice refers to a missing PPS")),
        };
        let sps_id = pps.pps_seq_parameter_set_id;
        let sps = match self.sps_table.get(sps_id as usize).and_then(Option::as_ref) {
            Some(Ok(sps)) => sps.clone(),
            Some(Err(e)) => return Err(e.clone()),
            None => return Err(DecodeError::InvalidSyntax("PPS refers to a missing SPS")),
        };
        self.active_pps_id = None;
        self.use_sets(Arc::new(sps), Arc::new(pps))?;
        self.active_pps_id = Some(pps_id);
        self.parameter_sets_changed = false;
        Ok(())
    }

    /// Makes these the parameter sets of the next picture.
    pub(crate) fn use_sets(&mut self, sps: Arc<Sps>, mut pps: Arc<Pps>) -> Result<(), DecodeError> {
        (self.pps, self.tile_tables) = (None, None);
        // A change of picture format or geometry invalidates every picture
        // in the DPB (in a conforming stream a new SPS starts a CVS
        // anyway). References
        // must share the sample type and chroma geometry of the pictures
        // predicted from them (motion compensation reads them with the
        // current picture's chroma subsampling), and temporal MV
        // prediction indexes the collocated motion field and slice map
        // with the current picture's coordinates and CTB size.
        let format = |s: &Sps| {
            (
                (s.bit_depth_luma, s.bit_depth_chroma, s.chroma_format_idc),
                (s.pic_width_in_luma_samples, s.pic_height_in_luma_samples),
                (s.ctb_log2_size_y, s.min_cb_log2_size_y),
            )
        };
        let old_format = self.sps.as_deref().map(format);
        if old_format.is_some() && old_format != Some(format(&sps)) {
            self.dpb.clear();
            self.current_picture = None;
        }
        if old_format != Some(format(&sps)) {
            self.grey = None;
        }
        // The tile geometry of a PPS as parsed depends on the SPS.
        Arc::make_mut(&mut pps).resolve_tile_geometry(&sps)?;
        self.tile_tables = Some(Arc::new(TileScanTables::build(&sps, &pps)));
        self.sps = Some(sps);
        self.pps = Some(pps);
        Ok(())
    }

    /// POCs and long-term flags of the current slice's reference lists.
    fn slice_ref_lists(l0: &[Arc<DecodedPicture>], l1: &[Arc<DecodedPicture>]) -> SliceRefLists {
        let pocs = |l: &[Arc<DecodedPicture>]| l.iter().map(|p| p.poc).collect::<Vec<i32>>();
        let lt = |l: &[Arc<DecodedPicture>]| {
            l.iter()
                .map(|p| p.reference_status() == PictureReferenceStatus::LongTerm)
                .collect::<Vec<bool>>()
        };
        SliceRefLists {
            pocs: [pocs(l0), pocs(l1)],
            is_long_term: [lt(l0), lt(l1)],
        }
    }

    /// Build `RefPicList0` / `RefPicList1` for a P or B slice
    /// per HEVC spec 8.3.4. Caller must ensure the slice is P or B (I
    /// slices get empty lists).
    ///
    /// Returns `(L0, L1)` where L1 is empty for P slices. Each list has
    /// exactly `num_ref_idx_l{0,1}_active_minus1 + 1` entries and every
    /// entry points to a picture already in the DPB.
    fn build_ref_pic_lists(
        rps: &ReferencePictureSets,
        dpb: &DecodedPictureBuffer,
        sh: &SliceHeader,
    ) -> Result<RefPicLists, DecodeError> {
        let num_poc_total_curr = rps.num_poc_total_curr();
        let active_l0 = sh.num_ref_idx_l0_active_minus1 as usize + 1;
        let num_rps_curr_temp_list0 = active_l0.max(num_poc_total_curr);
        let temp0 = build_ref_pic_list_temp0(rps, num_rps_curr_temp_list0);
        let l0_pocs = apply_ref_pic_list_modification(
            &temp0,
            sh.ref_pic_list_modification
                .ref_pic_list_modification_flag_l0,
            &sh.ref_pic_list_modification.list_entry_l0,
            active_l0,
        )?;
        let l0 = resolve_ref_pics(dpb, &l0_pocs)?;

        let l1 = if sh.slice_type == SliceType::B {
            let active_l1 = sh.num_ref_idx_l1_active_minus1 as usize + 1;
            let num_rps_curr_temp_list1 = active_l1.max(num_poc_total_curr);
            let temp1 = build_ref_pic_list_temp1(rps, num_rps_curr_temp_list1);
            let l1_pocs = apply_ref_pic_list_modification(
                &temp1,
                sh.ref_pic_list_modification
                    .ref_pic_list_modification_flag_l1,
                &sh.ref_pic_list_modification.list_entry_l1,
                active_l1,
            )?;
            resolve_ref_pics(dpb, &l1_pocs)?
        } else {
            Vec::new()
        };

        Ok((l0, l1))
    }

    /// Walk the RPS and mark each referenced picture in the DPB
    /// (spec 8.3.2). Pictures referenced by the RPS become ShortTerm or
    /// LongTerm; everything else is flipped to UnusedForReference.
    ///
    /// Iterates the RPS entries (not the DPB) so that missing-reference
    /// cases are detected; `generate_missing_refs` takes care of those.
    pub(crate) fn apply_rps_marking(
        rps: &mut ReferencePictureSets,
        dpb: &DecodedPictureBuffer,
        log2_max_pic_order_cnt_lsb: u8,
    ) {
        let max_poc_lsb = 1i32 << log2_max_pic_order_cnt_lsb;

        // Step 1: unmark everything. One that was not a reference any more
        // can't become one again: if the RPS names it, then another picture
        // with this POC is meant, which is lost.
        let held: Vec<Arc<DecodedPicture>> = dpb
            .pictures()
            .iter()
            .filter(|p| p.is_reference())
            .cloned()
            .collect();
        dpb.unmark_all_references();

        // Step 2: mark short-term references by full POC.
        let st_pocs = rps
            .st_curr_before
            .iter()
            .chain(&rps.st_curr_after)
            .chain(&rps.st_foll);
        for &poc in st_pocs {
            if let Some(pic) = held.iter().find(|p| p.poc == poc) {
                pic.mark(PictureReferenceStatus::ShortTerm);
            }
        }

        // Step 3: mark long-term references. When `poc_msb_present` is true
        // for an entry, match by full POC (the entry already contains the
        // resolved absolute POC). When false, match by POC LSB (spec 8.3.2).
        // A matched LSB-only entry is rewritten to the picture's full POC, so
        // that reference list construction (which looks pictures up by POC)
        // resolves it.
        let n_curr = rps.lt_curr.len();
        let lt_all: Vec<i32> = rps.lt_curr.iter().chain(&rps.lt_foll).copied().collect();
        for (idx, &poc_or_lsb) in lt_all.iter().enumerate() {
            let use_msb = rps.lt_poc_msb_present.get(idx).copied().unwrap_or(false);
            for pic in &held {
                if pic.reference_status() == PictureReferenceStatus::ShortTerm {
                    continue; // ST takes priority
                }
                let matches = if use_msb {
                    pic.poc == poc_or_lsb
                } else {
                    pic.poc.rem_euclid(max_poc_lsb) == poc_or_lsb
                };
                if matches {
                    pic.mark(PictureReferenceStatus::LongTerm);
                    if idx < n_curr {
                        rps.lt_curr[idx] = pic.poc;
                    } else {
                        rps.lt_foll[idx - n_curr] = pic.poc;
                    }
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// The POC computation for representative cases, worked out by hand.
    #[test]
    fn poc_compute_monotonic_lsb_no_wrap() {
        // MaxPicOrderCntLsb = 16, prevTid0Pic has POC 4, the LSBs are 5.
        assert_eq!(Decoder::compute_poc(4, 5, 4, false), Some(5));
    }

    #[test]
    fn poc_compute_wraps_forward_across_msb() {
        // MaxPicOrderCntLsb = 16, prevTid0Pic has POC 15 and the LSBs are 1:
        // the closest POC is 17.
        assert_eq!(Decoder::compute_poc(15, 1, 4, false), Some(17));
    }

    #[test]
    fn poc_compute_wraps_backward_across_msb() {
        // MaxPicOrderCntLsb = 16, prevTid0Pic has POC 17 and the LSBs are 15:
        // the closest POC is 15, before it.
        assert_eq!(Decoder::compute_poc(17, 15, 4, false), Some(15));
    }

    #[test]
    fn poc_compute_bla_forces_msb_zero() {
        // BLA picture: POC MSB is explicitly reset to 0 regardless of
        // `prev_tid0_poc`. With prev = 20 (MSB=16, LSB=4) and cur LSB=5,
        // a non-BLA picture would give poc = 16 + 5 = 21, but a
        // BLA_W_LP explicitly sets poc_msb to 0 → poc = 5.
        assert_eq!(Decoder::compute_poc(20, 5, 4, true), Some(5));
        // For TrailR the normal path returns 21.
        assert_eq!(Decoder::compute_poc(20, 5, 4, false), Some(21));
    }

    #[test]
    fn poc_compute_equal_lsb_passes_through() {
        assert_eq!(Decoder::compute_poc(32, 0, 4, false), Some(32));
    }

    /// Spec 8.3.1: an IRAP picture with NoRaslOutputFlag = 1 (first picture
    /// in the bitstream, first after EOS, or any BLA) has POC MSB = 0. A
    /// CRA that starts decoding with a large LSB must not be wrapped to a
    /// negative POC just because `prev_tid0_poc` is still at its initial 0.
    #[test]
    fn test_compute_poc_cra_starting_sequence_has_zero_msb() {
        // max_poc_lsb = 16, prev = 0, cur LSB = 13: diff 13 > 8 would wrap
        // MSB to -16 (POC -3) for an ordinary picture...
        assert_eq!(Decoder::compute_poc(0, 13, 4, false), Some(-3));
        // ...but a sequence-starting IRAP keeps MSB = 0 → POC = 13.
        assert_eq!(Decoder::compute_poc(0, 13, 4, true), Some(13));
    }

    /// Spec 8.3.1: after a mid-stream CRA (NoRaslOutputFlag = 0, open GOP),
    /// prevTid0Pic is the CRA itself with its real POC. The old code reset
    /// `prev_tid0_poc` to 0 after every IRAP, which wrapped the MSB of the
    /// pictures that follow. Simulate: CRA at POC 150 (log2_max_lsb = 8),
    /// next trailing picture has LSB 151.
    #[test]
    fn test_compute_poc_after_mid_stream_cra_keeps_msb() {
        // Correct seed (CRA's own POC) → 151.
        assert_eq!(Decoder::compute_poc(150, 151, 8, false), Some(151));
        // The buggy seed of 0 would have produced 151 - 256 = -105.
        assert_eq!(Decoder::compute_poc(0, 151, 8, false), Some(-105));
    }

    // ----- RefPicList0 / RefPicList1 construction tests -----

    use crate::hevc::decode::slice::{LongTermRefPicSet, RefPicListModification};

    /// Build a minimal `SliceHeader` for tests that only exercise the
    /// `build_ref_pic_lists` path. Only the fields the function reads
    /// need to be valid; the rest take default / placeholder values.
    pub(crate) fn test_slice_header_for_ref_lists(
        slice_type: SliceType,
        num_ref_idx_l0_active_minus1: u32,
        num_ref_idx_l1_active_minus1: u32,
        ref_pic_list_modification: RefPicListModification,
    ) -> SliceHeader {
        SliceHeader {
            first_slice_segment_in_pic_flag: true,
            no_output_of_prior_pics_flag: false,
            slice_pic_parameter_set_id: 0,
            dependent_slice_segment_flag: false,
            slice_segment_address: 0,
            slice_type,
            pic_output_flag: true,
            slice_pic_order_cnt_lsb: 0,
            slice_sao_luma_flag: false,
            slice_sao_chroma_flag: false,
            slice_qp_delta: 0,
            slice_qp_y: 26,
            slice_cb_qp_offset: 0,
            slice_cr_qp_offset: 0,
            cu_chroma_qp_offset_enabled_flag: false,
            slice_deblocking_filter_disabled_flag: true,
            slice_beta_offset_div2: 0,
            slice_tc_offset_div2: 0,
            entry_point_offsets: Vec::new(),
            header_size_bits: 0,
            short_term_ref_pic_set_sps_flag: false,
            short_term_ref_pic_set_idx: 0,
            short_term_rps: None,
            long_term_rps: LongTermRefPicSet::default(),
            slice_temporal_mvp_enabled_flag: false,
            num_ref_idx_l0_active_minus1,
            num_ref_idx_l1_active_minus1,
            mvd_l1_zero_flag: false,
            cabac_init_flag: false,
            collocated_from_l0_flag: true,
            collocated_ref_idx: 0,
            max_num_merge_cand: 5,
            ref_pic_list_modification,
            pred_weight_table: crate::hevc::decode::slice::PredWeightTable::default(),
            slice_loop_filter_across_slices_enabled_flag: true,
            nal_unit_type: NalUnitType::TrailR,
            temporal_id: 0,
            poc: 10,
        }
    }

    /// DeltaPocMsbCycleLt (eq. 7-52) accumulates within the SPS-candidate
    /// entries and within the slice-coded ones, restarting at the first
    /// slice-coded entry. POC 100, MaxPicOrderCntLsb 16 (LSB 4): one SPS
    /// entry with cycle 1 (POC 84), then slice entries with cycles 2 and 1
    /// (2 and 2 + 1 = 3 cycles back: POCs 68 and 52).
    #[test]
    fn long_term_msb_cycles_restart_at_slice_entries() {
        let mut sh =
            test_slice_header_for_ref_lists(SliceType::P, 0, 0, RefPicListModification::default());
        sh.poc = 100;
        sh.slice_pic_order_cnt_lsb = 4;
        sh.long_term_rps = LongTermRefPicSet {
            poc_lsb_lt: vec![4, 4, 4],
            used_by_curr_pic_lt_flag: vec![true; 3],
            delta_poc_msb_present_flag: vec![true; 3],
            delta_poc_msb_cycle_lt: vec![1, 2, 1],
            num_long_term_sps: 1,
        };
        let rps = Decoder::derive_rps_from_slice_header_parts(&sh, &[], 4).unwrap();
        assert_eq!(rps.lt_curr, vec![84, 68, 52]);
    }

    /// Entries that the picture uses and others alternate, with and without MSBs. The flags must
    /// follow the two lists, not the slice header. POC 100, MaxPicOrderCntLsb 16.
    #[test]
    fn long_term_msb_flags_follow_the_lists() {
        let mut sh =
            test_slice_header_for_ref_lists(SliceType::P, 0, 0, RefPicListModification::default());
        sh.poc = 100;
        sh.long_term_rps = LongTermRefPicSet {
            poc_lsb_lt: vec![1, 2, 3, 5, 6, 7],
            used_by_curr_pic_lt_flag: vec![false, true, false, true, true, false],
            delta_poc_msb_present_flag: vec![true, false, false, true, false, true],
            delta_poc_msb_cycle_lt: vec![1, 0, 0, 2, 0, 1],
            num_long_term_sps: 2,
        };
        let rps = Decoder::derive_rps_from_slice_header_parts(&sh, &[], 4).unwrap();
        // 96 is the POC without its LSBs. Cycles so far: 1, 1 | 0, 2, 2, 3.
        assert_eq!(rps.lt_curr, [2, 96 - 32 + 5, 6]);
        assert_eq!(rps.lt_foll, [96 - 16 + 1, 3, 96 - 48 + 7]);
        assert_eq!(
            rps.lt_poc_msb_present,
            [false, true, false, true, false, true]
        );
    }

    /// Short-term entries go before, after or to those kept for later, S0 ahead of S1 there.
    #[test]
    fn short_term_sets_are_split_by_use() {
        let set = ShortTermRps {
            num_negative_pics: 3,
            num_positive_pics: 2,
            delta_poc_s0: vec![-1, -2, -8],
            delta_poc_s1: vec![4, 6],
            used_by_curr_pic_s0_flag: vec![true, false, true],
            used_by_curr_pic_s1_flag: vec![false, true],
        };
        let mut sh =
            test_slice_header_for_ref_lists(SliceType::B, 0, 0, RefPicListModification::default());
        sh.short_term_rps = Some(set.clone());
        let coded = Decoder::derive_rps_from_slice_header_parts(&sh, &[], 4).unwrap();
        assert_eq!(coded.st_curr_before, [9, 2]);
        assert_eq!(coded.st_curr_after, [16]);
        assert_eq!(coded.st_foll, [8, 14]);

        sh.short_term_rps = None;
        sh.short_term_ref_pic_set_sps_flag = true;
        sh.short_term_ref_pic_set_idx = 1;
        let sets = [ShortTermRps::default(), set];
        let of_sps = Decoder::derive_rps_from_slice_header_parts(&sh, &sets, 4).unwrap();
        assert_eq!(of_sps.st_curr_before, coded.st_curr_before);
        assert_eq!(of_sps.st_foll, coded.st_foll);

        // A set that isn't there is empty, and IDR pictures have none.
        sh.short_term_ref_pic_set_idx = 2;
        let none = Decoder::derive_rps_from_slice_header_parts(&sh, &sets, 4).unwrap();
        assert!(none.st_curr_before.is_empty() && none.st_foll.is_empty());
        sh.short_term_ref_pic_set_idx = 1;
        sh.nal_unit_type = NalUnitType::IdrNLp;
        let idr = Decoder::derive_rps_from_slice_header_parts(&sh, &sets, 4).unwrap();
        assert!(idr.st_curr_before.is_empty() && idr.st_foll.is_empty());
    }

    /// Reference POCs beyond 32 bits are damage, lists that are too short aren't a panic.
    #[test]
    fn damaged_reference_sets() {
        let err = DecodeError::InvalidSyntax("reference POC out of range");
        let mut sh =
            test_slice_header_for_ref_lists(SliceType::P, 0, 0, RefPicListModification::default());
        sh.poc = i32::MIN + 1;
        sh.short_term_rps = Some(ShortTermRps {
            num_negative_pics: 1,
            delta_poc_s0: vec![-2],
            ..Default::default()
        });
        let rps = Decoder::derive_rps_from_slice_header_parts(&sh, &[], 4);
        assert_eq!(rps.unwrap_err(), err);

        sh.poc = 10;
        let rps = Decoder::derive_rps_from_slice_header_parts(&sh, &[], 4).unwrap();
        assert_eq!(rps.st_foll, [8]);

        sh.short_term_rps = None;
        sh.long_term_rps = LongTermRefPicSet {
            poc_lsb_lt: vec![3; 64],
            used_by_curr_pic_lt_flag: Vec::new(),
            delta_poc_msb_present_flag: vec![true; 64],
            delta_poc_msb_cycle_lt: vec![u32::MAX; 64],
            num_long_term_sps: 0,
        };
        let rps = Decoder::derive_rps_from_slice_header_parts(&sh, &[], 16);
        assert_eq!(rps.unwrap_err(), err);
        sh.long_term_rps.delta_poc_msb_present_flag.clear();
        let rps = Decoder::derive_rps_from_slice_header_parts(&sh, &[], 16).unwrap();
        assert_eq!(rps.lt_foll, [3; 64]);
        assert_eq!(rps.lt_poc_msb_present, [false; 64]);
    }

    /// PicOrderCntVal is the number with the coded LSBs that is closest to the
    /// previous one; of two at the same distance it is the later one.
    #[test]
    fn poc_is_the_closest_with_its_lsb() {
        for prev in -40..40i32 {
            for lsb in 0..16 {
                let poc = Decoder::compute_poc(prev, lsb, 4, false).unwrap();
                assert_eq!(poc.rem_euclid(16), lsb as i32);
                // Half of 16 apart: ahead either way. With a smaller LSB (8-1) adds at >= 8, with
                // a greater one it takes away only at > 8.
                assert!((-7..=8).contains(&(poc - prev)), "{prev} {lsb} {poc}");
            }
        }
        assert_eq!(Decoder::compute_poc(i32::MAX, 0, 16, false), None);
        assert_eq!(Decoder::compute_poc(i32::MIN, 0xffff, 16, false), None);
        assert_eq!(Decoder::compute_poc(i32::MAX, 5, 16, true), Some(5));
    }

    #[test]
    fn distances_of_references_have_16_bits() {
        let close = |current, others: &[i32]| orders_are_close(current, others.iter().copied());
        assert!(close(5, &[]));
        assert!(close(0, &[-32768, 0]));
        assert!(!close(0, &[-32769]));
        assert!(!close(0, &[32769]));
        // Each is close to the current picture, but not to the other one.
        assert!(!close(0, &[20_000, -20_000]));
        assert!(!close(i32::MIN, &[i32::MAX]));
    }

    /// The tables against the sums of 6.5.1, for uneven tiles and without tiles.
    #[test]
    fn tile_scan_follows_the_formulas() {
        use crate::hevc::decode::slice::tests::{minimal_pps, minimal_sps};
        let tilings: [(&[u32], &[u32]); 5] = [
            (&[7], &[5]),
            (&[1, 4, 2], &[5]),
            (&[7], &[2, 2, 1]),
            (&[3, 1, 3], &[1, 3, 1]),
            (&[1; 7], &[1; 5]),
        ];
        let mut sps = minimal_sps();
        // 7x5 CTBs of 16, the last ones cut off.
        sps.pic_width_in_luma_samples = 104;
        sps.pic_height_in_luma_samples = 72;
        for (widths, heights) in tilings {
            let mut pps = minimal_pps();
            pps.column_widths_in_ctbs = widths.to_vec();
            pps.row_heights_in_ctbs = heights.to_vec();
            let tables = TileScanTables::build(&sps, &pps);
            assert_eq!(tables.ctb_addr_rs_to_ts.len(), 35);
            assert_eq!(tables.ctb_addr_ts_to_rs.len(), 35);
            assert_eq!(tables.tile_id.len(), 35);
            let bounds = |sizes: &[u32]| -> Vec<u32> {
                (0..=sizes.len()).map(|i| sizes[..i].iter().sum()).collect()
            };
            let (col_bd, row_bd) = (bounds(widths), bounds(heights));
            for rs in 0..35u32 {
                let (tb_x, tb_y) = (rs % 7, rs / 7);
                let tile_x = (0..widths.len()).rfind(|&i| tb_x >= col_bd[i]).unwrap();
                let tile_y = (0..heights.len()).rfind(|&i| tb_y >= row_bd[i]).unwrap();
                // (6-7)
                let mut ts = 0;
                for width in &widths[..tile_x] {
                    ts += heights[tile_y] * width;
                }
                for height in &heights[..tile_y] {
                    ts += 7 * height;
                }
                ts += (tb_y - row_bd[tile_y]) * widths[tile_x] + tb_x - col_bd[tile_x];
                assert_eq!(tables.ctb_addr_rs_to_ts[rs as usize], ts);
                assert_eq!(tables.ctb_addr_ts_to_rs[ts as usize], rs);
                let tile = tile_y * widths.len() + tile_x;
                assert_eq!(tables.tile_id[rs as usize], tile as u32);
            }

            // Where tiles, their rows and substreams start, from the same sums.
            for rs in 0..35u32 {
                let (tb_x, tb_y) = (rs % 7, rs / 7);
                let ts = tables.ctb_addr_rs_to_ts[rs as usize];
                let first_column = col_bd.contains(&tb_x);
                let tile = first_column && row_bd.contains(&tb_y);
                assert_eq!(tables.starts_tile(ts), tile, "{rs}");
                assert_eq!(tables.starts_row_of_tile(rs), first_column, "{rs}");
                assert_eq!(tables.starts_substream(ts, false), tile, "{rs}");
                assert_eq!(tables.starts_substream(ts, true), first_column, "{rs}");
                let second = !first_column && col_bd.contains(&(tb_x - 1));
                assert_eq!(tables.is_second_of_row_of_tile(rs), second, "{rs}");
                // The condition of 9.3.1 as it is written there, without the first CTBs of rows.
                let at = |rs: u32| tables.tile_id[rs as usize];
                let stored = rs % 7 == 1 || rs > 1 && at(rs) != at(rs - 2);
                assert_eq!(second, stored && !first_column, "{rs}");
            }
        }
    }

    /// Two tiles side by side, 3 and 4 of 7 columns wide, and CTB 10, which starts the second row of the
    /// right one: not at the border of the picture, and no tile starts there.
    #[test]
    fn a_row_of_a_tile_starts_inside_the_picture() {
        use crate::hevc::decode::slice::tests::{minimal_pps, minimal_sps};
        let mut sps = minimal_sps();
        sps.pic_width_in_luma_samples = 7 * sps.ctb_size_y;
        sps.pic_height_in_luma_samples = 2 * sps.ctb_size_y;
        let mut pps = minimal_pps();
        pps.column_widths_in_ctbs = vec![3, 4];
        pps.row_heights_in_ctbs = vec![2];
        let tables = TileScanTables::build(&sps, &pps);
        let starts = |wpp| {
            let all = (0..14).filter(|&ts| tables.starts_substream(ts, wpp));
            all.map(|ts| tables.ctb_addr_ts_to_rs[ts as usize])
                .collect::<Vec<_>>()
        };
        assert_eq!(starts(false), [0, 3]);
        assert_eq!(starts(true), [0, 7, 3, 10]);
    }

    fn test_decoded_picture(poc: i32) -> Arc<DecodedPicture> {
        Arc::new(DecodedPicture::new(
            PixelData::U8(vec![]),
            PixelData::U8(vec![]),
            PixelData::U8(vec![]),
            16,
            16,
            poc,
        ))
    }

    #[test]
    fn build_ref_pic_lists_p_slice_without_modification() {
        // RPS: st_curr_before = [8, 6], st_curr_after = [], lt_curr = [].
        // Current POC = 10, 2 L0 refs → L0 = [pic@8, pic@6].
        let rps = ReferencePictureSets {
            st_curr_before: vec![8, 6],
            st_curr_after: vec![],
            st_foll: vec![],
            lt_curr: vec![],
            lt_foll: vec![],
            lt_poc_msb_present: vec![],
        };
        let mut dpb = DecodedPictureBuffer::new();
        dpb.insert(test_decoded_picture(8));
        dpb.insert(test_decoded_picture(6));

        let sh = test_slice_header_for_ref_lists(
            SliceType::P,
            1, // num_ref_idx_l0_active_minus1 = 1 → 2 active refs
            0,
            RefPicListModification::default(),
        );

        let (l0, l1) = Decoder::build_ref_pic_lists(&rps, &dpb, &sh).expect("build lists");
        assert_eq!(l0.len(), 2);
        assert_eq!(l0[0].poc, 8);
        assert_eq!(l0[1].poc, 6);
        assert!(l1.is_empty(), "P slice has no L1");
    }

    #[test]
    fn build_ref_pic_lists_b_slice_l1_uses_after_before_order() {
        // RPS: before = [8], after = [12]. For L0 the temp order is
        // [before, after] → [8, 12]; for L1 it's [after, before] → [12, 8].
        let rps = ReferencePictureSets {
            st_curr_before: vec![8],
            st_curr_after: vec![12],
            st_foll: vec![],
            lt_curr: vec![],
            lt_foll: vec![],
            lt_poc_msb_present: vec![],
        };
        let mut dpb = DecodedPictureBuffer::new();
        dpb.insert(test_decoded_picture(8));
        dpb.insert(test_decoded_picture(12));

        let sh = test_slice_header_for_ref_lists(
            SliceType::B,
            1, // 2 L0 refs
            1, // 2 L1 refs
            RefPicListModification::default(),
        );

        let (l0, l1) = Decoder::build_ref_pic_lists(&rps, &dpb, &sh).expect("build lists");
        assert_eq!(l0.len(), 2);
        assert_eq!(l0[0].poc, 8);
        assert_eq!(l0[1].poc, 12);
        assert_eq!(l1.len(), 2);
        assert_eq!(l1[0].poc, 12);
        assert_eq!(l1[1].poc, 8);
    }

    #[test]
    fn build_ref_pic_lists_applies_modification() {
        let rps = ReferencePictureSets {
            st_curr_before: vec![8, 6],
            st_curr_after: vec![],
            st_foll: vec![],
            lt_curr: vec![],
            lt_foll: vec![],
            lt_poc_msb_present: vec![],
        };
        let mut dpb = DecodedPictureBuffer::new();
        dpb.insert(test_decoded_picture(8));
        dpb.insert(test_decoded_picture(6));

        // list_entry_l0 = [1, 0] → swap: result = [pic@6, pic@8].
        let modif = RefPicListModification {
            ref_pic_list_modification_flag_l0: true,
            list_entry_l0: vec![1, 0],
            ..Default::default()
        };

        let sh = test_slice_header_for_ref_lists(SliceType::P, 1, 0, modif);
        let (l0, _l1) = Decoder::build_ref_pic_lists(&rps, &dpb, &sh).expect("build lists");
        assert_eq!(l0.len(), 2);
        assert_eq!(l0[0].poc, 6);
        assert_eq!(l0[1].poc, 8);
    }

    #[test]
    fn build_ref_pic_lists_temp_list_wraps_for_high_active_count() {
        // RPS has only 2 pictures but num_ref_idx_l0_active = 5 → the temp
        // list wraps: [8, 6, 8, 6, 8], then first 5 are taken as-is.
        let rps = ReferencePictureSets {
            st_curr_before: vec![8, 6],
            st_curr_after: vec![],
            st_foll: vec![],
            lt_curr: vec![],
            lt_foll: vec![],
            lt_poc_msb_present: vec![],
        };
        let mut dpb = DecodedPictureBuffer::new();
        dpb.insert(test_decoded_picture(8));
        dpb.insert(test_decoded_picture(6));

        let sh = test_slice_header_for_ref_lists(
            SliceType::P,
            4, // 5 active L0 refs
            0,
            RefPicListModification::default(),
        );
        let (l0, _l1) = Decoder::build_ref_pic_lists(&rps, &dpb, &sh).expect("build lists");
        assert_eq!(l0.len(), 5);
        let pocs: Vec<i32> = l0.iter().map(|p| p.poc).collect();
        assert_eq!(pocs, vec![8, 6, 8, 6, 8]);
    }

    #[test]
    fn build_ref_pic_lists_errors_when_poc_missing_from_dpb() {
        let rps = ReferencePictureSets {
            st_curr_before: vec![8],
            st_curr_after: vec![],
            st_foll: vec![],
            lt_curr: vec![],
            lt_foll: vec![],
            lt_poc_msb_present: vec![],
        };
        // DPB is empty → the POC=8 lookup fails.
        let dpb = DecodedPictureBuffer::new();
        let sh =
            test_slice_header_for_ref_lists(SliceType::P, 0, 0, RefPicListModification::default());
        assert!(Decoder::build_ref_pic_lists(&rps, &dpb, &sh).is_err());
    }
}
