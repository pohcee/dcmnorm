//! From the residual to the samples: adding it to the prediction, cross-component prediction (7.3.8.12,
//! 8.6.6), and PCM blocks. Called by the coding tree.

use crate::hevc::decode::cabac::{CabacContexts, CabacReader};
use crate::hevc::decode::error::DecodeError;
use crate::hevc::decode::intra_pred::add_residual;
use crate::hevc::decode::inverse_transform::{apply_inverse_transform, inverse_transform_ext};
use crate::hevc::decode::picture_state::{block_mut, PictureState};
use crate::hevc::decode::pixel::Pixel;
use crate::hevc::decode::pps::Pps;
use crate::hevc::decode::qp::chroma_qp;
use crate::hevc::decode::residual_coding::{
    decode_residual_coding, ResidualBlock, ResidualPlane, ScanOrder,
};
use crate::hevc::decode::sps::Sps;
use crate::hevc::decode::syntax_elements;

/// 8.6.6 wants its input, of luma and of chroma, in CoeffMin..CoeffMax.
pub const BEYOND_16_BITS: &str = "a residual for cross-component prediction out of range";

/// `pcm_sample( )` (spec 7.3.8.7, 8.4.4.1): the samples of the coding unit at
/// (`x0`, `y0`), after `pcm_flag`. They are bit-packed in the order Y, Cb, Cr,
/// and scaled by `1 << (BitDepth - PcmBitDepth)`. CABAC decoding starts
/// again at the next byte after them.
pub fn decode_pcm_block<P: Pixel>(
    cabac: &mut CabacReader,
    state: &mut PictureState<P>,
    sps: &Sps,
    x0: u32,
    y0: u32,
    log2_cb_size: u8,
) -> Result<(), DecodeError> {
    let cb_size = 1usize << log2_cb_size;
    let pcm_bd_luma: u8 = sps.pcm_sample_bit_depth_luma;
    let pcm_bd_chroma: u8 = sps.pcm_sample_bit_depth_chroma;
    // `pcm_bit_depth` is guaranteed <= `bit_depth_luma/chroma` by sps.rs, so
    // these shifts are in [0, 7] for 8-bit reconstruction.
    let luma_shift: u8 = sps.bit_depth_luma - pcm_bd_luma;
    let chroma_shift: u8 = sps.bit_depth_chroma - pcm_bd_chroma;

    // Byte offset where the raw PCM bytes live.
    let pcm_start = cabac.pcm_byte_position();

    // Total payload length in bits (spec 7.3.8.7). The chroma block is
    // `cb_size / SubWidthC` × `cb_size / SubHeightC`: half-size for 4:2:0,
    // full-size for 4:4:4.
    let cb_chroma_w = cb_size >> state.chroma_shift_w;
    let cb_chroma_h = cb_size >> state.chroma_shift_h;
    let length_bits = cb_size * cb_size * pcm_bd_luma as usize
        + 2 * cb_chroma_w * cb_chroma_h * pcm_bd_chroma as usize;
    let length_bytes = length_bits.div_ceil(8);

    // Bounds check against the RBSP buffer.
    if pcm_start + length_bytes > cabac.rbsp().len() {
        return Err(DecodeError::UnexpectedEof);
    }
    // Borrow once so we don't alias `cabac` across the read loop.
    let pcm_bytes: Vec<u8> = cabac.rbsp()[pcm_start..pcm_start + length_bytes].to_vec();

    let mut reader = PcmBitReader::new(&pcm_bytes);

    // Luma plane write.
    {
        let stride = state.y_stride;
        let dst_off = (y0 as usize) * stride + (x0 as usize);
        for j in 0..cb_size {
            for i in 0..cb_size {
                let sample = reader.read_bits(pcm_bd_luma);
                state.y_plane[dst_off + j * stride + i] =
                    P::from_i32_clamped((sample << luma_shift) as i32, state.bit_depth);
            }
        }
    }

    // Chroma planes (Cb, Cr). Both planes are `cb_chroma_w` × `cb_chroma_h`
    // and share the same bit depth.
    {
        let stride = state.uv_stride;
        let x_c = (x0 as usize) >> state.chroma_shift_w;
        let y_c = (y0 as usize) >> state.chroma_shift_h;
        let dst_off = y_c * stride + x_c;
        for plane_idx in 0..2 {
            let plane = if plane_idx == 0 {
                &mut state.u_plane
            } else {
                &mut state.v_plane
            };
            for j in 0..cb_chroma_h {
                for i in 0..cb_chroma_w {
                    let sample = reader.read_bits(pcm_bd_chroma);
                    plane[dst_off + j * stride + i] =
                        P::from_i32_clamped((sample << chroma_shift) as i32, state.bit_depth_c);
                }
            }
        }
    }

    // Reinit CABAC at the byte boundary immediately after the PCM payload.
    cabac.reinit_at(pcm_start + length_bytes)?;

    Ok(())
}

/// Minimal bit-packed reader for PCM samples (MSB-first within each byte).
struct PcmBitReader<'a> {
    data: &'a [u8],
    bit_pos: usize,
}

impl<'a> PcmBitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit_pos: 0 }
    }

    fn read_bits(&mut self, n: u8) -> u32 {
        // Fast path for 8-bit byte-aligned reads (the common case).
        if n == 8 && self.bit_pos.is_multiple_of(8) {
            let b = self.data[self.bit_pos / 8] as u32;
            self.bit_pos += 8;
            return b;
        }
        let mut val: u32 = 0;
        for _ in 0..n {
            let byte = self.data[self.bit_pos / 8] as u32;
            let bit = (byte >> (7 - (self.bit_pos & 7))) & 1;
            val = (val << 1) | bit;
            self.bit_pos += 1;
        }
        val
    }
}

/// The residuals of Cb and Cr of a transform unit: cross_comp_pred( ) and
/// residual_coding( ) of each, in the order of 7.3.8.10, added to the
/// prediction, which is in the planes already.
///
/// - (`x0`, `y0`): the luma position of the chroma blocks. That of the parent
///   node for the 4x4 chroma blocks that belong to four luma blocks of 4x4.
/// - `log2_trafo_size_c`, `log2_trafo_size_luma`: the size of the chroma blocks, and
///   of the luma area they cover
/// - `qp_y`: QpY. The offsets of PPS, slice and coding unit are added here.
/// - `intra_mode`: IntraPredModeC, if `is_intra`
/// - `ccp`: cross_comp_pred( ) is in the data. `state.ccp_luma_residual` then has
///   the luma residual (see `apply_residual_to_luma`).
#[allow(clippy::too_many_arguments)]
pub fn decode_chroma_residuals<P: Pixel>(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    state: &mut PictureState<P>,
    sps: &Sps,
    pps: &Pps,
    x0: u32,
    y0: u32,
    log2_trafo_size_c: u8,
    log2_trafo_size_luma: u8,
    qp_y: i32,
    cbf_cb: bool,
    cbf_cr: bool,
    is_intra: bool,
    intra_mode: u8,
    cu_transquant_bypass: bool,
    slice_cb_qp_offset: i32,
    slice_cr_qp_offset: i32,
    ccp: bool,
) -> Result<(), DecodeError> {
    let x_c = (x0 >> state.chroma_shift_w) as usize;
    let y_c = (y0 >> state.chroma_shift_h) as usize;

    for c_idx in 1..=2u8 {
        let cbf = if c_idx == 1 { cbf_cb } else { cbf_cr };
        // cross_comp_pred(x0, y0, c) precedes the component's residual
        // (spec 7.3.8.12): ResScaleVal for this chroma component.
        let res_scale_val = if ccp {
            syntax_elements::cross_comp_pred(cabac, contexts, (c_idx - 1) as usize)
        } else {
            0
        };
        if !cbf && res_scale_val == 0 {
            continue;
        }
        // Derive chroma QP per spec 8.6.1.
        // Sum PPS-level, slice-level, and CU-level chroma QP offsets.
        let qp_offset = if c_idx == 1 {
            pps.pps_cb_qp_offset + slice_cb_qp_offset + state.cu_qp_offset_cb
        } else {
            pps.pps_cr_qp_offset + slice_cr_qp_offset + state.cu_qp_offset_cr
        };
        // qPiCb/Cr = Clip3(-QpBdOffsetC, 57, QpY + offsets) (spec 8.6.1).
        let qp_i = (qp_y + qp_offset).clamp(-6 * (sps.bit_depth_chroma as i32 - 8), 57);
        let qp_c = chroma_qp(qp_i, state.chroma_array_type);

        let plane = if c_idx == 1 {
            ResidualPlane::Cb
        } else {
            ResidualPlane::Cr
        };
        // scanIdx (spec 7.4.9.11): only the chroma blocks of luma ones of 4x4
        // and 8x8 have another scan than the diagonal one.
        let scan_idx = if is_intra && log2_trafo_size_luma < 4 {
            pick_scan_order(log2_trafo_size_c, intra_mode)
        } else {
            ScanOrder::Diag
        };
        let size_c = 1usize << log2_trafo_size_c;
        let mut residual = if cbf {
            let block = decode_residual_coding(
                cabac,
                contexts,
                sps,
                pps,
                log2_trafo_size_c,
                plane,
                qp_c,
                scan_idx,
                is_intra,
                intra_mode,
                cu_transquant_bypass,
                std::mem::take(&mut state.coeff_buf),
            )?;
            if ccp && block.cut {
                cabac.set_fault(BEYOND_16_BITS);
            }
            // Apply inverse transform + add to chroma plane.
            if let Some(wide) = &block.coeffs_wide {
                inverse_transform_ext(
                    wide,
                    log2_trafo_size_c,
                    sps.bit_depth_chroma as u32,
                    block.log2_range,
                    false,
                )
            } else {
                let mut residual = block.coeffs;
                if !block.transform_skip && !block.cu_transquant_bypass {
                    apply_inverse_transform(
                        &mut residual,
                        log2_trafo_size_c,
                        block.last_sig_x,
                        block.last_sig_y,
                        (block.nz_cols, block.nz_rows),
                        sps.bit_depth_chroma as u32,
                        false, // chroma never uses DST
                    );
                }
                residual
            }
        } else {
            let mut zeros = std::mem::take(&mut state.coeff_buf);
            zeros.clear();
            zeros.resize(size_c * size_c, 0);
            zeros
        };
        // Cross-component prediction (spec 8.6.6): add the scaled luma
        // residual. Only in 4:4:4, where the blocks are the same size.
        if res_scale_val != 0 && state.ccp_luma_residual.len() == residual.len() {
            let (bd_y, bd_c) = (sps.bit_depth_luma as i32, sps.bit_depth_chroma as i32);
            for (r, &y) in residual.iter_mut().zip(&state.ccp_luma_residual) {
                let scaled = (res_scale_val * (((y as i32) << bd_c) >> bd_y)) >> 3;
                // The sum may be beyond 16 bits. Cut to them, it still takes the sample to the
                // same end of its range.
                *r = (*r as i32 + scaled).clamp(i16::MIN.into(), i16::MAX.into()) as i16;
            }
        }
        let dst_stride = state.uv_stride;
        let bit_depth_c = state.bit_depth_c;
        let dst_plane = if c_idx == 1 {
            &mut state.u_plane
        } else {
            &mut state.v_plane
        };
        let dst_offset = y_c * dst_stride + x_c;
        let dst = block_mut(dst_plane, dst_offset, dst_stride, (size_c, size_c));
        add_residual(dst, dst_stride, &residual, log2_trafo_size_c, bit_depth_c);
        state.coeff_buf = residual;
    }
    Ok(())
}

/// Apply the inverse transform to a luma residual block and add it to the
/// already-predicted luma plane at `(x0, y0)`, with clipping.
/// `keep_for_ccp`: leave the residual in `state.ccp_luma_residual`.
pub fn apply_residual_to_luma<P: Pixel>(
    state: &mut PictureState<P>,
    x0: u32,
    y0: u32,
    log2_size: u8,
    block: &mut ResidualBlock,
    is_intra: bool,
    keep_for_ccp: bool,
) {
    let size = 1usize << log2_size;
    if let Some(wide) = &block.coeffs_wide {
        // Extended precision with coefficients beyond 16 bits.
        let residual_pixels = inverse_transform_ext(
            wide,
            log2_size,
            state.bit_depth as u32,
            block.log2_range,
            log2_size == 2 && is_intra,
        );
        let dst_stride = state.y_stride;
        let dst_offset = (y0 as usize) * dst_stride + (x0 as usize);
        let bit_depth = state.bit_depth;
        let dst = block_mut(&mut state.y_plane, dst_offset, dst_stride, (size, size));
        add_residual(dst, dst_stride, &residual_pixels, log2_size, bit_depth);
        if keep_for_ccp {
            state.ccp_luma_residual = residual_pixels;
        }
        return;
    }
    // The inverse transform runs in place on the block's buffer.
    let residual_pixels = &mut block.coeffs;
    // The DST is for intra blocks only (8.6.4.2).
    if !block.transform_skip && !block.cu_transquant_bypass {
        let is_luma_intra_4x4 = log2_size == 2 && is_intra;
        apply_inverse_transform(
            residual_pixels,
            log2_size,
            block.last_sig_x,
            block.last_sig_y,
            (block.nz_cols, block.nz_rows),
            state.bit_depth as u32,
            is_luma_intra_4x4,
        );
    }
    // Without a transform the block is the residual already.
    let dst_stride = state.y_stride;
    let dst_offset = (y0 as usize) * dst_stride + (x0 as usize);
    let bit_depth = state.bit_depth;
    let dst = block_mut(&mut state.y_plane, dst_offset, dst_stride, (size, size));
    add_residual(dst, dst_stride, residual_pixels, log2_size, bit_depth);
    if keep_for_ccp {
        // Copy into the persistent buffer, which keeps its allocation.
        state.ccp_luma_residual.clear();
        state.ccp_luma_residual.extend_from_slice(residual_pixels);
    }
}

/// Pick `scan_idx` for residual_coding (spec 7.4.9.11). For intra TUs at
/// 4×4 / 8×8, certain mode ranges select horizontal or vertical scans. All
/// other cases use diagonal.
pub fn pick_scan_order(log2_trafo_size: u8, intra_pred_mode: u8) -> ScanOrder {
    if log2_trafo_size > 3 {
        return ScanOrder::Diag;
    }
    // log2_trafo_size in {2, 3}: intra TU. Spec ranges per intra_pred_mode.
    if (6..=14).contains(&intra_pred_mode) {
        ScanOrder::Vert
    } else if (22..=30).contains(&intra_pred_mode) {
        ScanOrder::Horiz
    } else {
        ScanOrder::Diag
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::slice::tests::minimal_pps;
    use crate::hevc::decode::slice::SliceType;
    use crate::hevc::decode::test_support::{self, Random};

    /// PCM bit reader: 8-bit byte-aligned reads return the raw bytes.
    #[test]
    fn test_pcm_bit_reader_byte_aligned() {
        let data = [0x12, 0x34, 0x56, 0x78];
        let mut r = PcmBitReader::new(&data);
        assert_eq!(r.read_bits(8), 0x12);
        assert_eq!(r.read_bits(8), 0x34);
        assert_eq!(r.read_bits(8), 0x56);
        assert_eq!(r.read_bits(8), 0x78);
    }

    /// PCM bit reader: sub-byte reads pack MSB-first.
    #[test]
    fn test_pcm_bit_reader_bit_packed() {
        // 0b1010_1100 0b0011_1001 = read four 4-bit samples: A, C, 3, 9
        let data = [0xAC, 0x39];
        let mut r = PcmBitReader::new(&data);
        assert_eq!(r.read_bits(4), 0xA);
        assert_eq!(r.read_bits(4), 0xC);
        assert_eq!(r.read_bits(4), 0x3);
        assert_eq!(r.read_bits(4), 0x9);
    }

    /// `PcmBitReader` on a non-trivial alignment: read a 5-bit sample then
    /// a 3-bit sample, spanning the first byte's boundary.
    #[test]
    fn test_pcm_bit_reader_unaligned() {
        // 0b1_0110_101 | 0b_1011_0001 ...
        // First read 5 bits (MSB first): 0b10110 = 0x16
        // Then 3 bits: 0b101 = 0x5
        let data = [0b1011_0101, 0b1011_0001];
        let mut r = PcmBitReader::new(&data);
        assert_eq!(r.read_bits(5), 0b10110);
        assert_eq!(r.read_bits(3), 0b101);
        assert_eq!(r.read_bits(8), 0b1011_0001);
    }

    /// (8-324) with exact numbers, then the clipping of 8.6.7, for chroma blocks without a residual of
    /// their own and luma residuals up to the ends of their range.
    #[test]
    fn cross_component_prediction_is_exact() {
        let mut random = Random::new(6);
        // How often ResScaleVal is below 0, 0 and above.
        let mut scales = [0; 3];
        for round in 0..500 {
            let mut sps = test_support::sps(16, 16, 4);
            sps.chroma_format_idc = 3;
            sps.bit_depth_luma = 8 + 2 * random.below(3) as u8;
            sps.bit_depth_chroma = 8 + 2 * random.below(3) as u8;
            let mut state = test_support::picture::<u16>(&sps);
            let max = (1 << sps.bit_depth_chroma) - 1;
            for plane in [&mut state.u_plane, &mut state.v_plane] {
                plane.fill_with(|| random.below(max as u32 + 1) as u16);
            }
            let limit = [32767, 4000, 100][random.below(3) as usize];
            let residual = |_| random.between(-limit - 1, limit) as i16;
            state.ccp_luma_residual = (0..16).map(residual).collect();
            let before = [state.u_plane.clone(), state.v_plane.clone()];

            let data = test_support::slice_data(&mut random, 16);
            let mut contexts = CabacContexts::init(30, SliceType::I, false);
            let mut plain_contexts = contexts;
            let mut cabac = CabacReader::new(&data, 0).unwrap();
            let mut plain = CabacReader::new(&data, 0).unwrap();
            let scale = [0, 1]
                .map(|c| syntax_elements::cross_comp_pred(&mut plain, &mut plain_contexts, c));
            decode_chroma_residuals(
                &mut cabac,
                &mut contexts,
                &mut state,
                &sps,
                &minimal_pps(),
                4,
                8,
                2,
                2,
                30,
                false,
                false,
                false,
                1,
                false,
                0,
                0,
                true,
            )
            .unwrap();
            for (c, after) in [&state.u_plane, &state.v_plane].into_iter().enumerate() {
                scales[(scale[c].signum() + 1) as usize] += 1;
                for y in 0..16 {
                    for x in 0..16 {
                        let mut sample = i64::from(before[c][y * state.uv_stride + x]);
                        if (4..8).contains(&x) && (8..12).contains(&y) {
                            let r_y = i64::from(state.ccp_luma_residual[(y - 8) * 4 + x - 4]);
                            let r = (r_y << sps.bit_depth_chroma) >> sps.bit_depth_luma;
                            sample += (i64::from(scale[c]) * r) >> 3;
                            sample = sample.clamp(0, max);
                        }
                        let decoded = i64::from(after[y * state.uv_stride + x]);
                        assert_eq!(decoded, sample, "round {round}, {x},{y} of {c}");
                    }
                }
            }
        }
        assert!(scales.iter().all(|&n| n > 50), "{scales:?}");
    }
}
