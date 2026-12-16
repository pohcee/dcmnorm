//! What the tests of several modules need.

use crate::hevc::decode::coding_tree::CodingTreeState;
use crate::hevc::decode::picture_state::{PartMode, PictureState, RecycledBuffers, SliceParams};
use crate::hevc::decode::pixel::Pixel;
use crate::hevc::decode::slice::tests::minimal_sps;
use crate::hevc::decode::slice::{PredWeightTable, SliceType};
use crate::hevc::decode::sps::Sps;

/// Writes syntax elements of headers.
#[derive(Default)]
pub struct BitWriter {
    bits: Vec<bool>,
}

impl BitWriter {
    pub fn bits(&mut self, value: u32, n: u32) {
        self.bits.extend((0..n).rev().map(|i| value >> i & 1 == 1));
    }

    /// ue(v), 9.2. At most `u32::MAX - 1`.
    pub fn ue(&mut self, value: u32) {
        let code = value + 1;
        let len = 32 - code.leading_zeros();
        self.bits(0, len - 1);
        self.bits(code, len);
    }

    /// se(v), 9.2.2.
    pub fn se(&mut self, value: i32) {
        let twice = 2 * value.unsigned_abs();
        self.ue(if value > 0 { twice - 1 } else { twice });
    }

    /// The bytes, filled up with zeros.
    pub fn finish(self) -> Vec<u8> {
        let byte = |bits: &[bool]| {
            let bit = |(i, &b): (usize, &bool)| u8::from(b) << (7 - i);
            bits.iter().enumerate().map(bit).sum()
        };
        self.bits.chunks(8).map(byte).collect()
    }
}

/// Numbers without a pattern, the same ones in every run.
pub struct Random(u64);

impl Random {
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }

    /// 0 to `n` - 1.
    pub fn below(&mut self, n: u32) -> u32 {
        // The multiplier and increment of a full-period congruential generator.
        self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005);
        self.0 = self.0.wrapping_add(1_442_695_040_888_963_407);
        ((self.0 >> 33) % u64::from(n)) as u32
    }

    pub fn flag(&mut self) -> bool {
        self.below(2) == 1
    }

    /// `low` to `high`, both included.
    pub fn between(&mut self, low: i32, high: i32) -> i32 {
        low + self.below((high - low + 1) as u32) as i32
    }
}

/// Slice data of any bins. Every second call gives many ones, for long codes.
pub fn slice_data(random: &mut Random, len: usize) -> Vec<u8> {
    let ones = random.flag();
    let mut byte = || match ones {
        true => random.below(256) | random.below(256),
        false => random.below(256),
    };
    // ivlOffset of 510 and 511 is for no data.
    let first = byte().min(0xfe);
    let rest = (1..len).map(|_| byte());
    [first].into_iter().chain(rest).map(|b| b as u8).collect()
}

/// An SPS for pictures of this size, with 8x8 as the smallest coding block.
pub fn sps(width: u32, height: u32, log2_ctb_size: u8) -> Sps {
    Sps {
        pic_width_in_luma_samples: width,
        pic_height_in_luma_samples: height,
        ctb_log2_size_y: log2_ctb_size,
        ctb_size_y: 1 << log2_ctb_size,
        max_tb_log2_size_y: log2_ctb_size.min(5),
        ..minimal_sps()
    }
}

/// A picture of which nothing is decoded yet. All CTBs count as in slice and
/// tile 0, so that a test only has to set what differs.
pub fn picture<P: Pixel>(sps: &Sps) -> PictureState<P> {
    let recycled = RecycledBuffers::default();
    let mut state = PictureState::with_coding_tree(sps, recycled, CodingTreeState::default());
    state.ctb_slice_addr.fill(0);
    state
}

/// A slice with the given POC and those in its lists, all short-term.
pub fn slice_params(slice_type: SliceType, poc: i32, lists: [&[i32]; 2]) -> SliceParams {
    SliceParams {
        slice_type,
        max_num_merge_cand: 5,
        num_ref_idx_l0_active: lists[0].len() as u32,
        num_ref_idx_l1_active: lists[1].len() as u32,
        mvd_l1_zero_flag: false,
        log2_parallel_merge_level: 2,
        poc,
        ref_pic_list_pocs: lists.map(<[i32]>::to_vec),
        ref_pic_list_is_lt: lists.map(|list| vec![false; list.len()]),
        picture_slice_ref_lists: Default::default(),
        ref_frames_l0: Vec::new(),
        ref_frames_l1: Vec::new(),
        collocated_ref: None,
        slice_temporal_mvp_enabled_flag: false,
        collocated_from_l0_flag: true,
        deblocking_disabled: false,
        slice_cb_qp_offset: 0,
        slice_cr_qp_offset: 0,
        cu_chroma_qp_offset_enabled_flag: false,
        weighted_pred_flag: false,
        pred_weight_table: PredWeightTable::default(),
    }
}

/// How a picture is divided into slices and tiles, and 6.4.1 as it is written there.
pub struct Layout {
    pic_w: i32,
    pic_h: i32,
    ctb_log2: i32,
    /// CTBs in decoding order, by raster address.
    pub order: Vec<u32>,
    /// CtbAddrRsToTs, and slice and tile by raster address.
    pub rs_to_ts: Vec<i32>,
    pub slice_addr: Vec<i32>,
    pub tile_id: Vec<u32>,
}

impl Layout {
    /// One or two tile columns, and slices of any length.
    pub fn random(random: &mut Random, sps: &Sps) -> Self {
        let ctbs_w = sps.pic_width_in_ctbs_y();
        let ctbs = ctbs_w * sps.pic_height_in_ctbs_y();
        let split = random.below(ctbs_w);
        let tile = |rs: u32| u32::from(split > 0 && rs % ctbs_w >= split);
        let mut order: Vec<u32> = (0..ctbs).collect();
        order.sort_by_key(|&rs| (tile(rs), rs));
        let mut rs_to_ts = vec![0; order.len()];
        let mut slice_addr = vec![0; order.len()];
        let mut addr = 0;
        for (ts, &rs) in order.iter().enumerate() {
            if random.below(5) == 0 || rs == split {
                addr = rs as i32;
            }
            rs_to_ts[rs as usize] = ts as i32;
            slice_addr[rs as usize] = addr;
        }
        Self {
            pic_w: sps.pic_width_in_luma_samples as i32,
            pic_h: sps.pic_height_in_luma_samples as i32,
            ctb_log2: i32::from(sps.ctb_log2_size_y),
            order,
            rs_to_ts,
            slice_addr,
            tile_id: (0..ctbs).map(tile).collect(),
        }
    }

    fn ctb(&self, x: i32, y: i32) -> usize {
        let ctbs_w = (self.pic_w + (1 << self.ctb_log2) - 1) >> self.ctb_log2;
        ((y >> self.ctb_log2) * ctbs_w + (x >> self.ctb_log2)) as usize
    }

    /// MinTbAddrZs (6.5.2) for transform blocks of 4x4.
    fn min_tb_addr_zs(&self, x: i32, y: i32) -> i32 {
        let bits = self.ctb_log2 - 2;
        let mut addr = self.rs_to_ts[self.ctb(x, y)] << (bits * 2);
        for i in 0..bits {
            let m = 1 << i;
            addr += if m & (x >> 2) != 0 { m * m } else { 0 };
            addr += if m & (y >> 2) != 0 { 2 * m * m } else { 0 };
        }
        addr
    }

    /// availableN of 6.4.1 for (xNbY, yNbY), seen from (xCurr, yCurr).
    pub fn available(&self, x_curr: i32, y_curr: i32, x_nb: i32, y_nb: i32) -> bool {
        if x_nb < 0 || y_nb < 0 || x_nb >= self.pic_w || y_nb >= self.pic_h {
            return false;
        }
        if self.min_tb_addr_zs(x_nb, y_nb) > self.min_tb_addr_zs(x_curr, y_curr) {
            return false;
        }
        let (curr, nb) = (self.ctb(x_curr, y_curr), self.ctb(x_nb, y_nb));
        self.slice_addr[curr] == self.slice_addr[nb] && self.tile_id[curr] == self.tile_id[nb]
    }
}

/// (x, y, w, h) of the prediction blocks within a coding block of `n` (7.3.8.5).
pub fn partitions(mode: PartMode, n: i32) -> Vec<(i32, i32, i32, i32)> {
    use PartMode::*;
    let (h, q) = (n / 2, n / 4);
    match mode {
        Part2Nx2N => vec![(0, 0, n, n)],
        Part2NxN => vec![(0, 0, n, h), (0, h, n, h)],
        PartNx2N => vec![(0, 0, h, n), (h, 0, h, n)],
        Part2NxnU => vec![(0, 0, n, q), (0, q, n, n - q)],
        Part2NxnD => vec![(0, 0, n, n - q), (0, n - q, n, q)],
        PartnLx2N => vec![(0, 0, q, n), (q, 0, n - q, n)],
        PartnRx2N => vec![(0, 0, n - q, n), (n - q, 0, q, n)],
        PartNxN => vec![(0, 0, h, h), (h, 0, h, h), (0, h, h, h), (h, h, h, h)],
    }
}

/// A plane as the standard writes it, s[ x ][ y ], for the tests of the loop filters.
#[derive(Clone)]
pub struct Samples {
    pub width: usize,
    pub height: usize,
    values: Vec<i32>,
}

impl Samples {
    /// The part of a decoded plane that is inside the picture.
    pub fn of_plane<P: Pixel>(plane: &[P], stride: usize, width: usize, height: usize) -> Self {
        let rows = plane.chunks(stride).take(height);
        let values = rows.flat_map(|row| &row[..width]).map(|p| p.to_i32());
        Self {
            width,
            height,
            values: values.collect(),
        }
    }

    pub fn at(&self, x: usize, y: usize) -> i32 {
        self.values[y * self.width + x]
    }

    pub fn set(&mut self, x: usize, y: usize, value: i32) {
        self.values[y * self.width + x] = value;
    }

    #[track_caller]
    pub fn assert_same(&self, other: &Self, what: &str) {
        for (i, (a, b)) in self.values.iter().zip(&other.values).enumerate() {
            assert_eq!(a, b, "{what}, at {},{}", i % self.width, i / self.width);
        }
    }
}

/// The three planes of a picture.
pub fn planes_of<P: Pixel>(state: &PictureState<P>) -> [Samples; 3] {
    let (w, h) = (state.width as usize, state.height as usize);
    let (wc, hc) = (w >> state.chroma_shift_w, h >> state.chroma_shift_h);
    [
        Samples::of_plane(&state.y_plane, state.y_stride, w, h),
        Samples::of_plane(&state.u_plane, state.uv_stride, wc, hc),
        Samples::of_plane(&state.v_plane, state.uv_stride, wc, hc),
    ]
}

/// A picture of random size with random samples, divided into slices and tiles, as it is before the loop
/// filters. A part of its coding units is protected from them.
pub fn unfiltered_picture<P: Pixel>(
    random: &mut Random,
    bit_depth: u8,
    chroma_format_idc: u32,
) -> (Sps, Layout, PictureState<P>) {
    let log2_ctb_size = 4 + random.below(3) as u8;
    let (w, h) = (8 * random.between(1, 12), 8 * random.between(1, 12));
    let mut sps = sps(w as u32, h as u32, log2_ctb_size);
    sps.bit_depth_luma = bit_depth;
    sps.bit_depth_chroma = bit_depth;
    sps.chroma_format_idc = chroma_format_idc;
    sps.sample_adaptive_offset_enabled_flag = true;
    let layout = Layout::random(random, &sps);
    let mut state = picture::<P>(&sps);
    state.ctb_slice_addr.clone_from(&layout.slice_addr);
    state.ctb_tile_id.clone_from(&layout.tile_id);
    state.ctb_addr_ts = layout.rs_to_ts.iter().map(|&ts| ts as u32).collect();
    state.filter_across_tiles = random.flag();
    for &rs in &layout.order {
        let first = layout.slice_addr[rs as usize] as usize;
        state.ctb_filter_across_slices[rs as usize] = if first == rs as usize {
            random.flag()
        } else {
            state.ctb_filter_across_slices[first]
        };
    }
    // Steps of any size between smooth areas.
    let max = (1 << bit_depth) - 1;
    let start = random.between(0, max);
    for plane in [&mut state.y_plane, &mut state.u_plane, &mut state.v_plane] {
        let mut value = start;
        for (i, sample) in plane.iter_mut().enumerate() {
            let step = [0, 1, 2, 12][i / 8 % 4] << (bit_depth - 8);
            value = (value + random.between(-step, step)).clamp(0, max);
            if random.below(200) == 0 {
                value = [0, max, random.between(0, max)][random.below(3) as usize];
            }
            *sample = P::from_i32_clamped(value, bit_depth);
        }
    }
    if random.flag() {
        for y in (0..h as u32).step_by(8) {
            for x in (0..w as u32).step_by(8) {
                if random.below(6) == 0 {
                    state.protect_from_filters(x, y, 3);
                }
            }
        }
    }
    (sps, layout, state)
}
