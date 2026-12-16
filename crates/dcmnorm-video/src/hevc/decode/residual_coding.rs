//! `residual_coding( )` (7.3.8.11) and the scaling of its levels (8.6.3), up to the coefficients that
//! go into the inverse transform, or to the residual where there is no transform.

use crate::hevc::decode::cabac::{CabacContexts, CabacReader, ContextVariable};
use crate::hevc::decode::error::DecodeError;
use crate::hevc::decode::pps::Pps;
use crate::hevc::decode::sps::Sps;

/// Component index passed into `decode_residual_coding`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResidualPlane {
    Luma,
    Cb,
    Cr,
}

impl ResidualPlane {
    fn c_idx(self) -> usize {
        match self {
            ResidualPlane::Luma => 0,
            ResidualPlane::Cb => 1,
            ResidualPlane::Cr => 2,
        }
    }
}

/// scanIdx (7.4.9.11): which of the scans of 6.5.3 to 6.5.5 a block has. Only
/// some intra blocks have another one than the up-right diagonal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanOrder {
    Diag,
    Horiz,
    Vert,
}

/// ScanOrder[ log2BlockSize ][ scanIdx ] (6.5.3 to 6.5.5) for blocks of 1x1 to
/// 8x8, by scanIdx first: x + 8 * y of each scan position.
const SCAN_ORDER: [[[u8; 64]; 4]; 3] = {
    let mut tables = [[[0; 64]; 4]; 3];
    let mut log2_size = 0;
    while log2_size < 4 {
        let size = 1 << log2_size;
        tables[ScanOrder::Diag as usize][log2_size] = up_right_diagonal(size);
        let mut i = 0;
        while i < size * size {
            let (across, down) = (i % size, i / size);
            tables[ScanOrder::Horiz as usize][log2_size][i] = (across + 8 * down) as u8;
            tables[ScanOrder::Vert as usize][log2_size][i] = (down + 8 * across) as u8;
            i += 1;
        }
        log2_size += 1;
    }
    tables
};

/// The up-right diagonal scan (6.5.3): each diagonal from its lower left end.
const fn up_right_diagonal(size: usize) -> [u8; 64] {
    let mut table = [0; 64];
    let mut i = 0;
    let mut diagonal = 0;
    while diagonal < 2 * size - 1 {
        let mut x = 0;
        while x <= diagonal {
            let y = diagonal - x;
            if x < size && y < size {
                table[i] = (x + 8 * y) as u8;
                i += 1;
            }
            x += 1;
        }
        diagonal += 1;
    }
    table
}

/// Where scan position `i` of a block of `1 << log2_size` (at most 8) a side is:
/// (x, y).
pub fn scan_position(log2_size: usize, scan: ScanOrder, i: usize) -> (usize, usize) {
    let position = usize::from(SCAN_ORDER[scan as usize][log2_size][i]);
    (position % 8, position / 8)
}

/// What sigCtx (9.3.4.2.5) takes from the place of a coefficient, for each
/// scanIdx and scan position in a sub-block. Four sorts for larger blocks, by
/// prevCsbf (equations 9-45 to 9-48), and one for 4x4 blocks (table 9-50).
const SIG_CTX_BY_PLACE: [[[u8; 16]; 5]; 3] = {
    // Table 9-50. The last place has no entry: if it is significant, it is the last
    // one, which has no flag.
    const CTX_IDX_MAP: [u8; 16] = [0, 1, 4, 5, 2, 3, 4, 5, 6, 6, 8, 8, 7, 7, 8, 0];
    let mut tables = [[[0; 16]; 5]; 3];
    let mut scan = 0;
    while scan < 3 {
        let mut n = 0;
        while n < 16 {
            let place = SCAN_ORDER[scan][2][n] as usize;
            let (x, y) = (place % 8, place / 8);
            tables[scan][0][n] = match x + y {
                0 => 2,
                1 | 2 => 1,
                _ => 0,
            };
            tables[scan][1][n] = if y < 2 { 2 - y as u8 } else { 0 };
            tables[scan][2][n] = if x < 2 { 2 - x as u8 } else { 0 };
            tables[scan][3][n] = 2;
            tables[scan][4][n] = CTX_IDX_MAP[4 * y + x];
            n += 1;
        }
        scan += 1;
    }
    tables
};

/// levelScale[ ] (8.6.3).
const LEVEL_SCALE: [u32; 6] = [40, 45, 51, 57, 64, 72];

const TOO_LARGE: &str = "a coefficient out of range";

/// Result of decoding a single TU's residual_coding: dequantized 16-bit
/// coefficients (in raster order), the size of the block, and the position
/// of the last significant coefficient.
#[derive(Clone)]
pub struct ResidualBlock {
    pub coeffs: Vec<i16>,
    pub last_sig_x: u32,
    pub last_sig_y: u32,
    /// Coefficients lie in the top-left `nz_cols` x `nz_rows` (multiples of
    /// 4, from the coded coefficient groups); everything outside is zero.
    /// `last_sig_x` / `last_sig_y` alone do not bound this: with horizontal
    /// or vertical scans earlier coefficients can lie further out.
    pub nz_cols: u8,
    pub nz_rows: u8,
    /// When true, the inverse transform is bypassed — the dequantized
    /// coefficients ARE the spatial-domain residual (8.6.2).
    pub transform_skip: bool,
    /// When true, both dequantization and inverse transform are bypassed —
    /// the raw decoded coefficient levels are the spatial-domain residual.
    /// Also disables deblocking on this CU's boundaries (HEVC spec 8.7.2).
    pub cu_transquant_bypass: bool,
    /// With extended precision and a coefficient range above 16 bits, the
    /// dequantized coefficients are here (and `coeffs` is unused); the
    /// inverse transform then takes the `i32` path.
    pub coeffs_wide: Option<Vec<i32>>,
    /// log2TransformRange: 15, or Max(15, BitDepth + 6) with extended
    /// precision.
    pub log2_range: u32,
    /// A residual without a transform was beyond 16 bits, and is cut to them.
    /// That is too much for cross-component prediction only.
    pub cut: bool,
}

/// The direction in which residual DPCM accumulates (8.6.5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Rdpcm {
    Horizontal,
    Vertical,
}

/// `residual_coding( x0, y0, log2TrafoSize, cIdx )` of one transform block: 7.3.8.11 and
/// 7.4.9.11, the contexts of 9.3.4.2.3 to 9.3.4.2.7, the binarization of
/// `coeff_abs_level_remaining` in 9.3.3.11 (its Rice parameter too), and the
/// scaling of 8.6.2 and 8.6.3 with the scans of 6.5.3 to 6.5.5.
///
/// - `qp`: Qp′ without its bit depth offset, that is qP = `qp` + QpBdOffsetY
///   or QpBdOffsetC (8.6.1). The result is not negative for a sound stream;
///   don't index tables with a negative one.
/// - `scan_idx`: scanIdx, derived by the caller.
/// - `is_intra`, `intra_mode`: CuPredMode is MODE_INTRA, and predModeIntra of
///   this component. They decide on implicit residual DPCM, on the rotation
///   and on the scaling list.
/// - `cu_transquant_bypass`: the levels are the residual.
/// - `buffer`: an old allocation with any contents. Use it for
///   `ResidualBlock::coeffs`.
///
/// What it returns is in `ResidualBlock`, the coefficients d[ x ][ y ] in
/// raster order, `1 << log2_trafo_size` per row. `nz_cols` and `nz_rows` let the
/// inverse transform leave out zeros, which matters for speed.
///
/// Tools of the range extensions (`sps.range`, `pps`) that belong here:
/// - `transform_skip_flag` for blocks up to
///   `pps.log2_max_transform_skip_block_size`
/// - `explicit_rdpcm_flag` and its direction, implicit residual DPCM. For the
///   end of it there is `residual_without_transform`. It also decides whether
///   signs are hidden.
/// - `transform_skip_context_enabled_flag`: contexts of `sig_coeff_flag`
/// - `persistent_rice_adaptation_enabled_flag`: StatCoeff, also the first Rice
///   parameter of a sub-block, and no limit of 4 for it
/// - `cabac_bypass_alignment_enabled_flag`: where escapeDataPresent asks for it,
///   `CabacReader::align_bypass` before the signs
/// - `extended_precision_processing_flag`: CoeffMinY..CoeffMaxY and
///   log2TransformRange (7.4.3.2.2), the limited prefix of
///   `coeff_abs_level_remaining` with log2TransformRange (9.3.3.11), bdShift of
///   8.6.3. If log2TransformRange is greater than 15 and the block isn't
///   transquant bypass, coefficients go into `coeffs_wide`.
///
/// The scaling factor m is 16 without `scaling_list_enabled_flag`, and for
/// blocks with `transform_skip_flag` larger than 4x4. Otherwise it comes from the
/// PPS's lists if `pps_scaling_list_data_present_flag` is set, and from the
/// SPS's if not.
///
/// Damage to report, and what must hold for any bits:
/// - A level beyond CoeffMinY..CoeffMaxY (or C): `cabac.set_fault(TOO_LARGE)`, and
///   go on with any value. Sums of base level and remaining part must not
///   overflow before that check, nor products after it (use 64 bits). The
///   scaled coefficient is clipped as 8.6.3 has it.
/// - The prefix of `coeff_abs_level_remaining` has no end in the data. Limit
///   it, and the length of the suffix, so that no shift is as wide as its type.
/// - With persistent Rice adaptation, sound streams keep the Rice parameter far
///   below 31; limit it there. StatCoeff must not overflow.
/// - `log2_trafo_size` outside 2..=5: `DecodeError::InvalidSyntax("invalid
///   trafo_size")`.
/// - Past the end of the data all bins are read from zeros; nothing needs to be
///   checked here.
#[allow(clippy::too_many_arguments)]
pub fn decode_residual_coding(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    sps: &Sps,
    pps: &Pps,
    log2_trafo_size: u8,
    plane: ResidualPlane,
    qp: i32,
    scan_idx: ScanOrder,
    is_intra: bool,
    intra_mode: u8,
    cu_transquant_bypass: bool,
    buffer: Vec<i16>,
) -> Result<ResidualBlock, DecodeError> {
    if !(2..=5).contains(&log2_trafo_size) {
        return Err(DecodeError::InvalidSyntax("invalid trafo_size"));
    }
    let log2_size = usize::from(log2_trafo_size);
    let c_idx = plane.c_idx();
    // Most elements have separate contexts for luma and for both chroma
    // components.
    let chroma = usize::from(c_idx > 0);
    let bit_depth = u32::from(match plane {
        ResidualPlane::Luma => sps.bit_depth_luma,
        _ => sps.bit_depth_chroma,
    });
    let extended_precision = sps.range.extended_precision_processing_flag;
    let log2_range = match extended_precision {
        true => (bit_depth + 6).max(15),
        false => 15,
    };

    let transform_skip = pps.transform_skip_enabled_flag
        && !cu_transquant_bypass
        && log2_trafo_size <= pps.log2_max_transform_skip_block_size
        && cabac.decode_bin(&mut contexts.transform_skip_flag[chroma]) == 1;
    let no_transform = transform_skip || cu_transquant_bypass;
    let rdpcm = if !no_transform {
        None
    } else if is_intra {
        // residualDpcm and mDir of 8.4.4.1.
        match intra_mode {
            10 if sps.range.implicit_rdpcm_enabled_flag => Some(Rdpcm::Horizontal),
            26 if sps.range.implicit_rdpcm_enabled_flag => Some(Rdpcm::Vertical),
            _ => None,
        }
    } else if sps.range.explicit_rdpcm_enabled_flag
        && cabac.decode_bin(&mut contexts.explicit_rdpcm_flag[chroma]) == 1
    {
        match cabac.decode_bin(&mut contexts.explicit_rdpcm_dir_flag[chroma]) {
            0 => Some(Rdpcm::Horizontal),
            _ => Some(Rdpcm::Vertical),
        }
    } else {
        None
    };

    let (last_x, last_y) = last_significant_position(cabac, contexts, log2_size, chroma, scan_idx);

    let mut coeffs = buffer;
    coeffs.clear();
    coeffs.resize(1 << (2 * log2_size), 0);
    let mut block = Coefficients {
        narrow: &mut coeffs,
        wide: (log2_range > 15 && !cu_transquant_bypass).then(|| vec![0; 1 << (2 * log2_size)]),
        log2_range,
        scaling: (!cu_transquant_bypass).then(|| Scaling {
            level_scale: {
                let qp_bd_offset = 6 * (bit_depth as i32 - 8);
                let qp = (qp + qp_bd_offset).clamp(0, 51 + 6 * 8) as usize;
                i64::from(LEVEL_SCALE[qp % 6]) << (qp / 6)
            },
            matrix: {
                let lists = match pps.pps_scaling_list_data_present_flag {
                    true => &pps.scaling_list,
                    false => &sps.scaling_list,
                };
                let matrix_id = c_idx + if is_intra { 0 } else { 3 };
                let flat = !sps.scaling_list_enabled_flag || (transform_skip && log2_size > 2);
                let lists = lists.as_ref().filter(|_| !flat);
                lists.map(|lists| lists.factors(log2_size - 2, matrix_id))
            },
            bd_shift: bit_depth + log2_size as u32 + 10 - log2_range,
        }),
    };

    let coding = LevelCoding {
        log2_size,
        chroma,
        scan_idx: scan_idx as usize,
        one_sig_ctx: no_transform && sps.range.transform_skip_context_enabled_flag,
        // signHidden is 0 wherever residuals are accumulated, and without
        // quantization.
        sign_hiding: pps.sign_data_hiding_enabled_flag && !cu_transquant_bypass && rdpcm.is_none(),
        align_bypass: sps.range.cabac_bypass_alignment_enabled_flag,
        // sbType (9.3.3.11).
        rice_statistics: sps
            .range
            .persistent_rice_adaptation_enabled_flag
            .then_some(2 * (1 - chroma) + usize::from(no_transform)),
        limited_prefix: extended_precision.then_some(log2_range),
    };
    let (nz_cols, nz_rows) = decode_levels(cabac, contexts, &coding, (last_x, last_y), &mut block);

    let mut coeffs_wide = block.wide;
    let mut cut = false;
    if no_transform {
        let ts_shift = transform_skip.then(|| {
            let shift = log2_range as i32 - bit_depth as i32 - log2_size as i32;
            if extended_precision {
                shift.max(0)
            } else {
                shift
            }
        });
        let rotate = sps.range.transform_skip_rotation_enabled_flag && log2_size == 2 && is_intra;
        let wide = coeffs_wide.take();
        cut =
            residual_without_transform(&mut coeffs, wide, 1 << log2_size, ts_shift, rotate, rdpcm);
    }
    Ok(ResidualBlock {
        cut,
        coeffs,
        last_sig_x: last_x as u32,
        last_sig_y: last_y as u32,
        nz_cols,
        nz_rows,
        transform_skip,
        cu_transquant_bypass,
        coeffs_wide,
        log2_range,
    })
}

/// LastSignificantCoeffX and LastSignificantCoeffY (7.4.9.11) from their four
/// elements.
fn last_significant_position(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    log2_size: usize,
    chroma: usize,
    scan_idx: ScanOrder,
) -> (usize, usize) {
    // 9.3.4.2.3
    let (ctx_offset, ctx_shift) = match chroma {
        0 => (
            3 * (log2_size - 2) + ((log2_size - 1) >> 2),
            (log2_size + 1) >> 2,
        ),
        _ => (15, log2_size - 2),
    };
    let c_max = 2 * log2_size - 1;
    let mut prefix = |ctx: &mut [ContextVariable; 18]| {
        (0..c_max)
            .find(|bin_idx| cabac.decode_bin(&mut ctx[ctx_offset + (bin_idx >> ctx_shift)]) == 0)
            .unwrap_or(c_max)
    };
    let x_prefix = prefix(&mut contexts.last_sig_coeff_x_prefix);
    let y_prefix = prefix(&mut contexts.last_sig_coeff_y_prefix);
    let mut position = |prefix: usize| {
        if prefix < 4 {
            return prefix;
        }
        // Equations 7-75 and 7-77.
        let suffix_bits = prefix / 2 - 1;
        let suffix = cabac.decode_bypass_bits(suffix_bits as u8) as usize;
        ((2 + prefix % 2) << suffix_bits) + suffix
    };
    let x = position(x_prefix);
    let y = position(y_prefix);
    match scan_idx {
        ScanOrder::Vert => (y, x),
        _ => (x, y),
    }
}

/// How the levels of a block are coded.
struct LevelCoding {
    log2_size: usize,
    /// 0 for luma, 1 for chroma.
    chroma: usize,
    scan_idx: usize,
    /// All `sig_coeff_flag` have the same context
    /// (transform_skip_context_enabled_flag).
    one_sig_ctx: bool,
    sign_hiding: bool,
    align_bypass: bool,
    /// sbType, if persistent_rice_adaptation_enabled_flag is set.
    rice_statistics: Option<usize>,
    /// log2TransformRange for the limited binarization of 9.3.3.4, with
    /// extended_precision_processing_flag.
    limited_prefix: Option<u32>,
}

/// The scaling of 8.6.3.
struct Scaling<'a> {
    /// levelScale[ qP % 6 ] << ( qP / 6 )
    level_scale: i64,
    /// m, in raster order. 16 everywhere if there is none.
    matrix: Option<&'a [u8]>,
    bd_shift: u32,
}

/// Where the levels go.
struct Coefficients<'a> {
    narrow: &'a mut [i16],
    wide: Option<Vec<i32>>,
    log2_range: u32,
    /// `None`: the levels are the residual.
    scaling: Option<Scaling<'a>>,
}

impl Coefficients<'_> {
    /// Scales TransCoeffLevel (8.6.3), and puts it at `at`. False if it is beyond
    /// CoeffMin..CoeffMax.
    #[inline(always)]
    fn put(&mut self, at: usize, level: i64) -> bool {
        let (min, max) = (-(1i64 << self.log2_range), (1i64 << self.log2_range) - 1);
        if level < min || level > max {
            return false;
        }
        let Some(scaling) = &self.scaling else {
            // No residual of a sound stream needs more bits than this.
            let residual = i16::try_from(level);
            self.narrow[at] = residual.unwrap_or_default();
            return residual.is_ok();
        };
        let m = scaling.matrix.map_or(16, |matrix| i64::from(matrix[at]));
        let product = level * m * scaling.level_scale;
        let scaled = (product + (1 << (scaling.bd_shift - 1))) >> scaling.bd_shift;
        let scaled = scaled.clamp(min, max);
        match &mut self.wide {
            None => self.narrow[at] = scaled as i16,
            Some(wide) => wide[at] = scaled as i32,
        }
        true
    }
}

/// The sub-blocks of `residual_coding( )`, from the one with the last significant
/// coefficient at (`last_x`, `last_y`) to the first. Returns how many columns and
/// rows the coded ones take.
fn decode_levels(
    cabac: &mut CabacReader,
    contexts: &mut CabacContexts,
    coding: &LevelCoding,
    (last_x, last_y): (usize, usize),
    block: &mut Coefficients,
) -> (u8, u8) {
    let LevelCoding {
        log2_size,
        chroma,
        scan_idx,
        ..
    } = *coding;
    let sub_block_scan = &SCAN_ORDER[scan_idx][log2_size - 2];
    let scan = &SCAN_ORDER[scan_idx][2];
    // The loop of 7.3.8.11 that looks for the last position ends at this one.
    let find = |scan: &[u8; 64], x, y| scan.iter().position(|&p| usize::from(p) == x + 8 * y);
    let last_sub_block = find(sub_block_scan, last_x / 4, last_y / 4).unwrap_or(0);
    let last_scan_pos = find(scan, last_x % 4, last_y % 4).unwrap_or(0);

    // coded_sub_block_flag: bit xS of row yS, with a row of zeros below.
    let mut coded = [0u32; 9];
    let (mut nz_cols, mut nz_rows) = (0, 0);
    // Whether lastGreater1Ctx (9.3.4.2.6) becomes 0 for the next sub-block: a
    // coeff_abs_level_greater1_flag was 1 in the last one that had any.
    let mut had_greater1 = false;

    for i in (0..=last_sub_block).rev() {
        let sub_block = usize::from(sub_block_scan[i]);
        let (x_s, y_s) = (sub_block % 8, sub_block / 8);
        // prevCsbf: 1 for the one to the right, 2 for the one below.
        let prev_csbf = (coded[y_s] >> (x_s + 1) & 1 | (coded[y_s + 1] >> x_s & 1) << 1) as usize;
        let infer_dc = i < last_sub_block && i > 0;
        if infer_dc {
            let ctx_inc = 2 * chroma + prev_csbf.min(1);
            if cabac.decode_bin(&mut contexts.coded_sub_block_flag[ctx_inc]) == 0 {
                continue;
            }
        }
        coded[y_s] |= 1 << x_s;
        nz_cols = nz_cols.max(4 * x_s + 4);
        nz_rows = nz_rows.max(4 * y_s + 4);

        // sig_coeff_flag: the scan positions of significant coefficients.
        let mut positions = [0u8; 16];
        let mut count = 0;
        let mut coded_below = 16;
        if i == last_sub_block {
            positions[0] = last_scan_pos as u8;
            count = 1;
            coded_below = last_scan_pos;
        }
        if coded_below > 0 {
            let (sort, offset, dc_ctx) = if coding.one_sig_ctx {
                // ctxIdx 126 and following of table 9-29: 42 and 27 + 16 here.
                (&[0; 16], 42 + chroma, 42 + chroma)
            } else {
                let sort = if log2_size == 2 { 4 } else { prev_csbf };
                let offset = match (chroma, log2_size) {
                    (_, 2) => 0,
                    (0, 3) if scan_idx == 0 => 9,
                    (0, 3) => 15,
                    (0, _) => 21,
                    (_, 3) => 9,
                    _ => 12,
                };
                // Luma has three more for the sub-blocks behind the first.
                let offset = match chroma {
                    0 if log2_size > 2 && i > 0 => offset + 3,
                    _ => offset + 27 * chroma,
                };
                let sort = &SIG_CTX_BY_PLACE[scan_idx][sort];
                let dc_ctx = match i {
                    0 => 27 * chroma,
                    _ => offset + usize::from(sort[0]),
                };
                (sort, offset, dc_ctx)
            };
            let ctx = &mut contexts.sig_coeff_flag;
            for n in (1..coded_below).rev() {
                let ctx_inc = offset + usize::from(sort[n]);
                if cabac.decode_bin(&mut ctx[ctx_inc]) == 1 {
                    positions[count & 15] = n as u8;
                    count += 1;
                }
            }
            // The flag of position 0 isn't coded if it must be 1: the sub-block is
            // coded, and nothing else in it is significant.
            if (infer_dc && count == 0) || cabac.decode_bin(&mut ctx[dc_ctx]) == 1 {
                positions[count & 15] = 0;
                count += 1;
            }
        }
        let positions = &positions[..count];
        let (Some(&last), Some(&first)) = (positions.first(), positions.last()) else {
            continue;
        };

        // coeff_abs_level_greater1_flag for the first eight, then
        // coeff_abs_level_greater2_flag for the first one of those above 1.
        let ctx_set = if i == 0 || chroma == 1 { 0 } else { 2 } + usize::from(had_greater1);
        let mut greater1_ctx = 1;
        let mut base_levels = [1u8; 16];
        let mut first_greater1 = None;
        let mut escape_data_present = count > 8;
        for (k, base_level) in base_levels[..count.min(8)].iter_mut().enumerate() {
            let ctx_inc = 16 * chroma + 4 * ctx_set + greater1_ctx;
            if cabac.decode_bin(&mut contexts.coeff_abs_level_greater1_flag[ctx_inc]) == 1 {
                *base_level = 2;
                greater1_ctx = 0;
                if first_greater1.is_none() {
                    first_greater1 = Some(k);
                } else {
                    escape_data_present = true;
                }
            } else if greater1_ctx > 0 {
                greater1_ctx = (greater1_ctx + 1).min(3);
            }
        }
        had_greater1 = greater1_ctx == 0;
        if let Some(k) = first_greater1 {
            let ctx = &mut contexts.coeff_abs_level_greater2_flag[4 * chroma + ctx_set];
            if cabac.decode_bin(ctx) == 1 {
                base_levels[k] = 3;
                escape_data_present = true;
            }
        }

        let sign_hidden = coding.sign_hiding && last - first > 3;
        if coding.align_bypass && escape_data_present {
            cabac.align_bypass();
        }
        // coeff_sign_flag, the first one on top. A hidden one is 0.
        let coded_signs = count - usize::from(sign_hidden);
        let signs = cabac.decode_bypass_bits(coded_signs as u8) << (32 - coded_signs);

        let mut rice_param = match coding.rice_statistics {
            Some(sb_type) => u32::from(contexts.stat_coeff[sb_type] / 4).min(MAX_RICE_PARAM),
            None => 0,
        };
        let mut statistics = coding.rice_statistics;
        let mut sum_abs_level = 0;
        for (k, &n) in positions.iter().enumerate() {
            let mut abs_level = i64::from(base_levels[k]);
            // The largest base level that the flags can say here.
            let limit = match k {
                0..=7 if first_greater1 == Some(k) => 3,
                0..=7 => 2,
                _ => 1,
            };
            if abs_level == limit {
                let Some(remaining) =
                    coeff_abs_level_remaining(cabac, rice_param, coding.limited_prefix)
                else {
                    cabac.set_fault(TOO_LARGE);
                    continue;
                };
                if let Some(sb_type) = statistics.take() {
                    adapt(&mut contexts.stat_coeff[sb_type], remaining);
                }
                abs_level += remaining as i64;
                // Equations 9-24 and 9-25.
                if abs_level > 3 << rice_param {
                    rice_param = match coding.rice_statistics {
                        Some(_) => (rice_param + 1).min(MAX_RICE_PARAM),
                        None => (rice_param + 1).min(4),
                    };
                }
            }
            sum_abs_level += abs_level;
            let mut negative = signs >> (31 - k) & 1 == 1;
            if sign_hidden && k == count - 1 {
                negative = sum_abs_level % 2 == 1;
            }
            let place = usize::from(scan[usize::from(n)]);
            let (x, y) = (4 * x_s + place % 8, 4 * y_s + place / 8);
            let level = if negative { -abs_level } else { abs_level };
            if !block.put((y << log2_size) + x, level) {
                cabac.set_fault(TOO_LARGE);
            }
        }
    }
    (nz_cols as u8, nz_rows as u8)
}

/// No sound stream comes near it: a Rice parameter of 22 is for levels of 24 bits,
/// more than there are.
const MAX_RICE_PARAM: u32 = 24;

/// The change of StatCoeff by the first `coeff_abs_level_remaining` of a sub-block
/// (equation 9-23).
fn adapt(stat_coeff: &mut u8, remaining: u64) {
    let rice_param = *stat_coeff / 4;
    if rice_param < 32 && remaining >= 3 << rice_param {
        *stat_coeff += 1;
    } else if 2 * remaining < 1 << rice_param && *stat_coeff > 0 {
        *stat_coeff -= 1;
    }
}

/// `coeff_abs_level_remaining` (9.3.3.11, 9.3.3.3, and 9.3.3.4 with `limited`,
/// which is log2TransformRange then). `None` if it is no number below 2 to the
/// power of 32.
///
/// Both binarizations are ones, a zero, and a number of some bits: up to 3 ones
/// as TR has it, then as EGk of order cRiceParam + 1.
#[inline(always)]
fn coeff_abs_level_remaining(
    cabac: &mut CabacReader,
    rice_param: u32,
    limited: Option<u32>,
) -> Option<u64> {
    // Nearly always all of it is in the next 16 bins.
    let bins = cabac.peek_bypass_16();
    let ones = (bins << 16).leading_ones();
    let len = ones + 1 + rice_param;
    if ones < 4 && len <= 16 {
        cabac.take_bypass(bins, len);
        let low = bins >> (16 - len) & ((1 << rice_param) - 1);
        return Some(u64::from((ones << rice_param) + low));
    }
    long_level_remaining(cabac, bins, rice_param, limited)
}

#[inline(never)]
fn long_level_remaining(
    cabac: &mut CabacReader,
    bins: u32,
    rice_param: u32,
    limited: Option<u32>,
) -> Option<u64> {
    // 4 + maxPrefixExtensionLength. There is no zero behind so many ones. Without
    // `limited` there is no limit in the standard, but this many ones would be for
    // a number of 28 bits or more.
    let max_ones = 32 - limited.unwrap_or(0);
    let mut ones = (bins << 16).leading_ones().min(max_ones);
    if ones < 16 {
        cabac.take_bypass(bins, if ones < max_ones { ones + 1 } else { ones });
    } else {
        cabac.take_bypass(bins, 16);
        while ones < max_ones && cabac.decode_bypass() == 1 {
            ones += 1;
        }
    }
    let Some(extension) = ones.checked_sub(4) else {
        let low = cabac.decode_bypass_bits(rice_param as u8);
        return Some((u64::from(ones) << rice_param) + u64::from(low));
    };
    let order = rice_param + 1;
    let suffix_bits = match limited {
        Some(log2_range) if ones == max_ones => log2_range,
        None if ones == max_ones => return None,
        _ => extension + order,
    };
    if suffix_bits > 32 {
        return None;
    }
    let suffix = u64::from(cabac.decode_bypass_bits(suffix_bits as u8));
    // cMax, and what the shorter codes of the suffix are for.
    Some((4 << rice_param) + (((1u64 << extension) - 1) << order) + suffix)
}

/// The residual of a block without a transform, in place of its `trafo_size` x
/// `trafo_size` coefficients or levels: rotation and transform skip (8.6.2) and
/// residual DPCM (8.6.5).
///
/// - `ts_shift`: tsShift and bdShift of 8.6.2 folded into one shift to the
///   right: log2TransformRange − BitDepth − Log2( nTbS ), but not below 0 with
///   extended precision. It is negative for large blocks at high bit depths.
///   `None` without `transform_skip_flag`.
/// - `wide`: the coefficients, if they are in 32 bits.
/// - `rotate`: transform_skip_rotation_enabled_flag holds for this block: it is
///   4x4 and intra. That goes for transquant bypass, too.
///
/// Returns whether a residual was beyond 16 bits and is cut to them. The
/// standard sets no limit here. With the prediction added, the sample
/// is clipped to at most 12 bits, where the cut makes no difference. Only
/// cross-component prediction computes with the residual itself.
fn residual_without_transform(
    coeffs: &mut [i16],
    mut wide: Option<Vec<i32>>,
    trafo_size: usize,
    ts_shift: Option<i32>,
    rotate: bool,
    rdpcm: Option<Rdpcm>,
) -> bool {
    if rotate {
        coeffs.reverse();
        if let Some(wide) = &mut wide {
            wide.reverse();
        }
    }
    if ts_shift.is_none() && rdpcm.is_none() {
        return false;
    }
    let mut cut = false;
    // The sums of the columns so far. 32 numbers of 18 bits at most fit in.
    let mut above = [0i32; 32];
    for (y, row) in coeffs.chunks_exact_mut(trafo_size).enumerate() {
        let mut before = 0;
        for (x, value) in row.iter_mut().enumerate() {
            let c = match &wide {
                Some(wide) => wide[y * trafo_size + x],
                None => i32::from(*value),
            };
            let r = match ts_shift {
                None => c,
                Some(shift) if shift > 0 => (c + (1 << (shift - 1))) >> shift,
                Some(shift) => c << -shift,
            };
            let r = match rdpcm {
                None => r,
                Some(Rdpcm::Horizontal) => {
                    before += r;
                    before
                }
                Some(Rdpcm::Vertical) => {
                    above[x] += r;
                    above[x]
                }
            };
            let narrow = r.clamp(i16::MIN.into(), i16::MAX.into());
            cut |= narrow != r;
            *value = narrow as i16;
        }
    }
    cut
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::slice::SliceType;

    /// Scans of 4x4 blocks as 6.5.3 to 6.5.5 have them.
    #[test]
    fn scans() {
        let scan = |scan, n| scan_position(2, scan, n);
        let start = [0, 1, 2, 3, 4, 5, 6].map(|n| scan(ScanOrder::Diag, n));
        assert_eq!(
            start,
            [(0, 0), (0, 1), (1, 0), (0, 2), (1, 1), (2, 0), (0, 3)]
        );
        assert_eq!(scan(ScanOrder::Diag, 14), (3, 2));
        assert_eq!(scan(ScanOrder::Diag, 15), (3, 3));
        assert_eq!(scan(ScanOrder::Horiz, 6), (2, 1));
        assert_eq!(scan(ScanOrder::Vert, 6), (1, 2));
        assert_eq!(scan_position(3, ScanOrder::Diag, 63), (7, 7));
        assert_eq!(scan_position(0, ScanOrder::Diag, 0), (0, 0));
    }

    /// All that the syntax depends on.
    #[derive(Debug, Clone, Copy)]
    struct Setting {
        log2_size: usize,
        c_idx: usize,
        scan_idx: usize,
        one_sig_ctx: bool,
        sign_hiding: bool,
        align_bypass: bool,
        sb_type: Option<usize>,
        limited: Option<u32>,
    }

    /// The bins of an element, one by one.
    fn bypass_number(cabac: &mut CabacReader, bits: u32) -> i64 {
        (0..bits).fold(0, |v, _| v * 2 + i64::from(cabac.decode_bypass()))
    }

    /// 9.3.3.11: TR with cMax = 4 << cRiceParam, then EGk or limited EGk.
    fn plain_remaining(cabac: &mut CabacReader, rice: u32, limited: Option<u32>) -> Option<i64> {
        let mut prefix = 0;
        while prefix < 4 && cabac.decode_bypass() == 1 {
            prefix += 1;
        }
        if prefix < 4 {
            return Some((prefix << rice) + bypass_number(cabac, rice));
        }
        let c_max = 4i64 << rice;
        let mut k = rice + 1;
        if let Some(log2_transform_range) = limited {
            let max_prefix_extension_length = 28 - log2_transform_range;
            let mut extension = 0;
            while extension < max_prefix_extension_length && cabac.decode_bypass() == 1 {
                extension += 1;
            }
            let escape_length = if extension == max_prefix_extension_length {
                log2_transform_range
            } else {
                extension + k
            };
            let before = ((1i64 << extension) - 1) << k;
            return Some(c_max + before + bypass_number(cabac, escape_length));
        }
        let mut value = c_max;
        while cabac.decode_bypass() == 1 {
            value += 1i64 << k;
            k += 1;
            if k > 32 {
                return None;
            }
        }
        Some(value + bypass_number(cabac, k))
    }

    /// 7.3.8.11 from last_sig_coeff_x_prefix on, with 7.4.9.11 and the clauses on
    /// ctxInc, word by word: every flag in an array of its own. Returns
    /// TransCoeffLevel[ xC ][ yC ], or `None` where a level is too large.
    #[allow(clippy::needless_range_loop)]
    fn plain_levels(
        cabac: &mut CabacReader,
        contexts: &mut CabacContexts,
        s: Setting,
    ) -> Option<[[i64; 32]; 32]> {
        let luma = s.c_idx == 0;
        let scan_order = |log2, n: usize| {
            let scan = [ScanOrder::Diag, ScanOrder::Horiz, ScanOrder::Vert][s.scan_idx];
            scan_position(log2, scan, n)
        };
        let mut level = [[0; 32]; 32];
        let c_max = (s.log2_size << 1) - 1;
        let (ctx_offset, ctx_shift) = if luma {
            let log2 = s.log2_size;
            (3 * (log2 - 2) + ((log2 - 1) >> 2), (log2 + 1) >> 2)
        } else {
            (15, s.log2_size - 2)
        };
        let mut prefix = [0; 2];
        for (c, prefix) in prefix.iter_mut().enumerate() {
            let ctx = match c {
                0 => &mut contexts.last_sig_coeff_x_prefix,
                _ => &mut contexts.last_sig_coeff_y_prefix,
            };
            while *prefix < c_max
                && cabac.decode_bin(&mut ctx[(*prefix >> ctx_shift) + ctx_offset]) == 1
            {
                *prefix += 1;
            }
        }
        let mut last = prefix;
        for last in &mut last {
            if *last > 3 {
                let bits = (*last >> 1) - 1;
                let suffix = bypass_number(cabac, bits as u32) as usize;
                *last = (1 << bits) * (2 + (*last & 1)) + suffix;
            }
        }
        if s.scan_idx == 2 {
            last.swap(0, 1);
        }
        let blocks = 1 << (s.log2_size - 2);
        let (mut last_scan_pos, mut last_sub_block) = (16, blocks * blocks - 1);
        loop {
            if last_scan_pos == 0 {
                last_scan_pos = 16;
                last_sub_block -= 1;
            }
            last_scan_pos -= 1;
            let (x_s, y_s) = scan_order(s.log2_size - 2, last_sub_block);
            let (x, y) = scan_order(2, last_scan_pos);
            if [(x_s << 2) + x, (y_s << 2) + y] == last {
                break;
            }
        }
        let mut coded_sub_block = [[false; 9]; 9];
        let mut sig = [[false; 32]; 32];
        sig[last[0]][last[1]] = true;
        // (greater1Ctx, lastGreater1Flag) of the last invocation of 9.3.4.2.6.
        let mut last_invocation: Option<(u32, bool)> = None;
        for i in (0..=last_sub_block).rev() {
            let (x_s, y_s) = scan_order(s.log2_size - 2, i);
            let mut escape_data_present = false;
            let mut infer_sb_dc = false;
            let right = coded_sub_block[x_s + 1][y_s];
            let below = coded_sub_block[x_s][y_s + 1];
            coded_sub_block[x_s][y_s] = true;
            if i < last_sub_block && i > 0 {
                let csbf_ctx = usize::from(right || below);
                let ctx_inc = if luma { csbf_ctx } else { 2 + csbf_ctx };
                coded_sub_block[x_s][y_s] =
                    cabac.decode_bin(&mut contexts.coded_sub_block_flag[ctx_inc]) == 1;
                infer_sb_dc = true;
            }
            let start = if i == last_sub_block {
                last_scan_pos
            } else {
                16
            };
            for n in (0..start).rev() {
                let (x_p, y_p) = scan_order(2, n);
                let (x_c, y_c) = ((x_s << 2) + x_p, (y_s << 2) + y_p);
                if coded_sub_block[x_s][y_s] && (n > 0 || !infer_sb_dc) {
                    let sig_ctx = if s.one_sig_ctx {
                        if luma {
                            42
                        } else {
                            16
                        }
                    } else if s.log2_size == 2 {
                        [0, 1, 4, 5, 2, 3, 4, 5, 6, 6, 8, 8, 7, 7, 8][(y_c << 2) + x_c]
                    } else if x_c + y_c == 0 {
                        0
                    } else {
                        let mut ctx = match (right, below) {
                            (false, false) if x_p + y_p == 0 => 2,
                            (false, false) if x_p + y_p < 3 => 1,
                            (false, false) => 0,
                            (true, false) => [2, 1, 0, 0][y_p],
                            (false, true) => [2, 1, 0, 0][x_p],
                            (true, true) => 2,
                        };
                        if luma {
                            if x_s + y_s > 0 {
                                ctx += 3;
                            }
                            ctx += match s.log2_size {
                                3 if s.scan_idx == 0 => 9,
                                3 => 15,
                                _ => 21,
                            };
                        } else {
                            ctx += if s.log2_size == 3 { 9 } else { 12 };
                        }
                        ctx
                    };
                    let ctx_inc = if luma { sig_ctx } else { 27 + sig_ctx };
                    sig[x_c][y_c] = cabac.decode_bin(&mut contexts.sig_coeff_flag[ctx_inc]) == 1;
                    if sig[x_c][y_c] {
                        infer_sb_dc = false;
                    }
                } else if n == 0 && infer_sb_dc && coded_sub_block[x_s][y_s] {
                    sig[x_c][y_c] = true;
                }
            }
            let at = |n| {
                let (x, y) = scan_order(2, n);
                ((x_s << 2) + x, (y_s << 2) + y)
            };
            let (mut first_sig, mut last_sig) = (16i32, -1i32);
            let mut num_greater1 = 0;
            let mut last_greater1_scan_pos = -1;
            let (mut greater1, mut greater2) = ([0; 16], [0; 16]);
            let mut ctx_set = 0;
            for n in (0..16).rev() {
                let (x_c, y_c) = at(n);
                if !sig[x_c][y_c] {
                    continue;
                }
                if num_greater1 < 8 {
                    let advance = |(ctx, flag)| match (ctx, flag) {
                        (0, _) | (_, true) => 0,
                        (ctx, false) => ctx + 1,
                    };
                    let greater1_ctx = if num_greater1 == 0 {
                        ctx_set = if i == 0 || !luma { 0 } else { 2 };
                        if last_invocation.map_or(1, advance) == 0 {
                            ctx_set += 1;
                        }
                        1
                    } else {
                        advance(last_invocation.unwrap())
                    };
                    let ctx_inc =
                        ctx_set * 4 + greater1_ctx.min(3) as usize + if luma { 0 } else { 16 };
                    let ctx = &mut contexts.coeff_abs_level_greater1_flag[ctx_inc];
                    greater1[n] = i64::from(cabac.decode_bin(ctx));
                    last_invocation = Some((greater1_ctx, greater1[n] == 1));
                    num_greater1 += 1;
                    if greater1[n] == 1 && last_greater1_scan_pos == -1 {
                        last_greater1_scan_pos = n as i32;
                    } else if greater1[n] == 1 {
                        escape_data_present = true;
                    }
                } else {
                    escape_data_present = true;
                }
                if last_sig == -1 {
                    last_sig = n as i32;
                }
                first_sig = n as i32;
            }
            let sign_hidden = s.sign_hiding && last_sig - first_sig > 3;
            if last_greater1_scan_pos != -1 {
                let ctx_inc = ctx_set + if luma { 0 } else { 4 };
                let ctx = &mut contexts.coeff_abs_level_greater2_flag[ctx_inc];
                greater2[last_greater1_scan_pos as usize] = i64::from(cabac.decode_bin(ctx));
                if greater2[last_greater1_scan_pos as usize] == 1 {
                    escape_data_present = true;
                }
            }
            if s.align_bypass && escape_data_present {
                cabac.align_bypass();
            }
            let mut sign = [0; 16];
            for n in (0..16).rev() {
                let (x_c, y_c) = at(n);
                if sig[x_c][y_c] && (!sign_hidden || n as i32 != first_sig) {
                    sign[n] = i64::from(cabac.decode_bypass());
                }
            }
            let (mut num_sig, mut sum_abs) = (0, 0);
            // (cAbsLevel, cRiceParam) of the last invocation of 9.3.3.11.
            let mut last_remaining: Option<(i64, u32)> = None;
            for n in (0..16).rev() {
                let (x_c, y_c) = at(n);
                if !sig[x_c][y_c] {
                    continue;
                }
                let base_level = 1 + greater1[n] + greater2[n];
                let limit = match num_sig < 8 {
                    true if n as i32 == last_greater1_scan_pos => 3,
                    true => 2,
                    false => 1,
                };
                let mut remaining = 0;
                if base_level == limit {
                    let init_rice = s.sb_type.map_or(0, |t| contexts.stat_coeff[t] / 4);
                    let (last_abs, last_rice) = last_remaining.unwrap_or((0, init_rice.into()));
                    let mut rice = last_rice + u32::from(last_abs > 3 * (1 << last_rice));
                    if s.sb_type.is_none() {
                        rice = rice.min(4);
                    }
                    remaining = plain_remaining(cabac, rice, s.limited)?;
                    if remaining > 1 << 24 {
                        return None;
                    }
                    if let (Some(t), None) = (s.sb_type, last_remaining) {
                        let stat = &mut contexts.stat_coeff[t];
                        if remaining >= 3 << (*stat / 4) {
                            *stat += 1;
                        } else if 2 * remaining < 1 << (*stat / 4) && *stat > 0 {
                            *stat -= 1;
                        }
                    }
                    last_remaining = Some((base_level + remaining, rice));
                }
                level[x_c][y_c] = (remaining + base_level) * (1 - 2 * sign[n]);
                if sign_hidden {
                    sum_abs += remaining + base_level;
                    if n as i32 == first_sig && sum_abs % 2 == 1 {
                        level[x_c][y_c] = -level[x_c][y_c];
                    }
                }
                num_sig += 1;
            }
        }
        Some(level)
    }

    /// Random data is residuals of all kinds. What comes of it, the bits read and
    /// the contexts afterwards are those of the syntax table.
    #[test]
    fn levels_are_those_of_the_syntax_table() {
        let mut seed = 0x2545_F491_4F6C_DD1Du64;
        let mut random = move |below: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed >> 20) % below
        };
        let mut whole = 0;
        for round in 0..6000 {
            let log2_size = 2 + random(4) as usize;
            let flag = |chance: u64| chance == 0;
            let log2_range = [None, None, Some(15), Some(18)][random(4) as usize];
            let setting = Setting {
                log2_size,
                c_idx: random(3) as usize,
                scan_idx: if log2_size < 4 { random(3) as usize } else { 0 },
                one_sig_ctx: flag(random(4)),
                sign_hiding: flag(random(2)),
                align_bypass: flag(random(4)),
                sb_type: flag(random(2)).then(|| random(4) as usize),
                limited: log2_range,
            };
            // Fewer ones make smaller levels.
            let (ones, len) = (random(4), 40 + random(600));
            let mut data: Vec<u8> = (0..len)
                .map(|_| (0..ones).fold(random(256), |byte, _| byte & random(256)) as u8)
                .collect();
            data[0] &= 0x7F;
            let slice_type = [SliceType::I, SliceType::P, SliceType::B][random(3) as usize];
            let mut contexts = CabacContexts::init(random(52) as i32, slice_type, false);
            contexts.stat_coeff = [0; 4].map(|_: u8| random(20) as u8);
            let mut plain_contexts = contexts;
            let mut cabac = CabacReader::new(&data, 0).unwrap();
            let mut plain_cabac = CabacReader::new(&data, 0).unwrap();
            let plain = plain_levels(&mut plain_cabac, &mut plain_contexts, setting);

            let scan = [ScanOrder::Diag, ScanOrder::Horiz, ScanOrder::Vert][setting.scan_idx];
            let chroma = setting.c_idx.min(1);
            let last =
                last_significant_position(&mut cabac, &mut contexts, log2_size, chroma, scan);
            let mut narrow = vec![0; 1 << (2 * log2_size)];
            // The scaling here is by 1, so that the levels come out.
            let mut block = Coefficients {
                narrow: &mut narrow,
                wide: Some(vec![0; 1 << (2 * log2_size)]),
                log2_range: log2_range.unwrap_or(15),
                scaling: Some(Scaling {
                    level_scale: 1,
                    matrix: None,
                    bd_shift: 4,
                }),
            };
            let coding = LevelCoding {
                log2_size,
                chroma,
                scan_idx: setting.scan_idx,
                one_sig_ctx: setting.one_sig_ctx,
                sign_hiding: setting.sign_hiding,
                align_bypass: setting.align_bypass,
                rice_statistics: setting.sb_type,
                limited_prefix: setting.limited,
            };
            let bounds = decode_levels(&mut cabac, &mut contexts, &coding, last, &mut block);
            let sound = cabac.check().is_ok();
            let Some(levels) = plain.filter(|_| sound) else {
                // Damage was noticed, or the data is at its end.
                assert!(!sound, "{round}: {setting:?}");
                continue;
            };
            whole += 1;
            let decoded = block.wide.unwrap();
            for y in 0..1 << log2_size {
                for x in 0..1 << log2_size {
                    let level = i64::from(decoded[(y << log2_size) + x]);
                    assert_eq!(level, levels[x][y], "{round}: {x}, {y} of {setting:?}");
                    let inside = x < bounds.0.into() && y < bounds.1.into();
                    assert!(level == 0 || inside);
                }
            }
            let rest = |cabac: &mut CabacReader| cabac.decode_bypass_bits(32);
            assert_eq!(rest(&mut cabac), rest(&mut plain_cabac), "{round}");
            assert_eq!(contexts.stat_coeff, plain_contexts.stat_coeff);
        }
        assert!(whole > 3000, "{whole}");
    }

    /// Equation 8-309 by hand: qP 28 is 64 << 4 for an 8-bit 4x4 block, whose
    /// bdShift is 5: ( 3 * 16 * 1024 + 16 ) >> 5 = 1536.
    #[test]
    fn scaling_of_levels() {
        let matrix = [32u8; 16];
        let mut narrow = [0i16; 16];
        let mut block = Coefficients {
            narrow: &mut narrow,
            wide: None,
            log2_range: 15,
            scaling: Some(Scaling {
                level_scale: 64 << 4,
                matrix: None,
                bd_shift: 5,
            }),
        };
        assert!(block.put(0, 3));
        assert!(block.put(1, -32768));
        assert!(!block.put(2, 32768));
        block.scaling.as_mut().unwrap().matrix = Some(&matrix);
        assert!(block.put(3, -3));
        block.scaling = None;
        assert!(block.put(4, -32768));
        assert_eq!(narrow[..5], [1536, -32768, 0, -3072, -32768]);
    }

    /// Transform skip of one coefficient in each direction (8.6.2, 8.6.5), and
    /// the rotation of 8.6.2.
    #[test]
    fn residual_of_a_block_without_transform() {
        let mut coeffs = [0i16; 16];
        coeffs[1] = 64;
        // 8 bits, 4x4: 15 - 8 - 2 = 5.
        let mut across = coeffs;
        residual_without_transform(
            &mut across,
            None,
            4,
            Some(5),
            false,
            Some(Rdpcm::Horizontal),
        );
        assert_eq!(across[..5], [0, 2, 2, 2, 0]);
        let mut down = coeffs;
        residual_without_transform(&mut down, None, 4, None, true, Some(Rdpcm::Vertical));
        // Position 1 goes to 14, the last row.
        assert_eq!(down[12..], [0, 0, 64, 0]);
    }

    /// Residuals beyond 16 bits: sums are exact before they are cut, so that one
    /// that comes back into the range is right. At 12 bits a 32x32 block has the shift
    /// 15 - 12 - 5 = -2 (8-298, 8-299).
    #[test]
    fn residuals_beyond_16_bits() {
        let mut coeffs = [0i16; 16];
        coeffs[4..8].copy_from_slice(&[30_000, 30_000, -32_768, -30_000]);
        let mut across = coeffs;
        let dpcm = Some(Rdpcm::Horizontal);
        assert!(residual_without_transform(
            &mut across,
            None,
            4,
            None,
            false,
            dpcm
        ));
        assert_eq!(across[4..8], [30_000, 32_767, 27_232, -2768]);
        let dpcm = Some(Rdpcm::Vertical);
        assert!(!residual_without_transform(
            &mut coeffs,
            None,
            4,
            None,
            false,
            dpcm
        ));
        let mut large = vec![0i16; 1024];
        large[..4].copy_from_slice(&[8191, 8192, -8192, -8193]);
        assert!(residual_without_transform(
            &mut large,
            None,
            32,
            Some(-2),
            false,
            None
        ));
        assert_eq!(large[..4], [32_764, 32_767, -32_768, -32_768]);
    }
}
