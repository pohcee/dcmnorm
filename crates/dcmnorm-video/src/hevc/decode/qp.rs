//! Quantization parameters (8.6.1).

use crate::hevc::decode::picture_state::refill;
use crate::hevc::decode::sps::Sps;

/// The luma QP of every coding unit, and what its prediction needs.
///
/// 8.6.1 (qPY_PRED, qPY_PREV, qPY_A, qPY_B, QpY) needs:
/// - QpY at every position of the picture, for the neighbours of a quantization group and for
///   deblocking (8.7.2.5). It can be negative, down to -QpBdOffsetY.
/// - where the current quantization group begins (xQg, yQg)
/// - the QpY of the last coding unit in decoding order
/// - IsCuQpDeltaCoded and CuQpDeltaVal
///
/// Every coding unit has a QpY: also one that is skipped, PCM, transquant bypass or without residual.
/// CuQpDeltaVal becomes known in the middle of a coding unit, and holds for all of it, but not for
/// the units before it in the same quantization group. Without `cu_qp_delta_enabled_flag` QpY is
/// SliceQpY everywhere, and `start_quantization_group` is never called.
///
/// Which neighbours count: available (6.4.1) and in the same CTB, seen from the quantization group.
#[derive(Default)]
pub struct QpState {
    /// QpY of every block of the smallest coding block size, in rows of `width`, for whole CTBs.
    table: Vec<i8>,
    width: usize,
    log2_unit: u8,
    /// CtbSizeY - 1.
    ctb_mask: u32,
    /// QpBdOffsetY.
    qp_bd_offset: i32,
    /// QpY of the last coding unit, or SliceQpY where a chain starts: qPY_PREV for a quantization
    /// group that starts now.
    previous: i32,
    /// qPY_PRED of the current quantization group.
    predicted: i32,
    /// QpY with CuQpDeltaVal as it is now.
    current: i32,
    is_delta_coded: bool,
}

impl QpState {
    /// For a new picture. `recycled` is that of an earlier one, perhaps of
    /// another size, whose memory can be used again.
    pub fn new(sps: &Sps, recycled: Option<Self>) -> Self {
        let log2_unit = sps.min_cb_log2_size_y;
        let units_per_ctb = sps.ctb_size_y >> log2_unit;
        let width = (sps.pic_width_in_ctbs_y() * units_per_ctb) as usize;
        let height = (sps.pic_height_in_ctbs_y() * units_per_ctb) as usize;
        Self {
            table: refill(recycled.map(|old| old.table), width * height, 0),
            width,
            log2_unit,
            ctb_mask: sps.ctb_size_y - 1,
            qp_bd_offset: 6 * (i32::from(sps.bit_depth_luma) - 8),
            previous: 0,
            predicted: 0,
            current: 0,
            is_delta_coded: false,
        }
    }

    /// The next quantization group is the first one in a slice, in a tile, or
    /// in a CTB row with `entropy_coding_sync_enabled_flag`: qPY_PREV is
    /// SliceQpY. `decoder.rs` calls this. A dependent slice segment that starts
    /// neither a tile nor such a row goes on with what was before.
    pub fn start_chain(&mut self, slice_qp_y: i32) {
        self.previous = slice_qp_y;
        // What holds if no quantization group is ever started.
        self.predicted = slice_qp_y;
        self.current = slice_qp_y;
        self.is_delta_coded = false;
    }

    /// A quantization group begins at luma sample (`x`, `y`), where
    /// `coding_quadtree( )` sets IsCuQpDeltaCoded and CuQpDeltaVal to 0
    /// (7.3.8.4). It can be called for several nodes at the same place, from
    /// the largest to the smallest.
    pub fn start_quantization_group(&mut self, x: u32, y: u32) {
        // Within the CTB what is to the left or above is always decoded, and of the same slice and
        // tile. Beyond its edge a neighbour doesn't count (ctbAddrA and ctbAddrB).
        let left = if x & self.ctb_mask > 0 {
            self.at(x - 1, y)
        } else {
            self.previous
        };
        let above = if y & self.ctb_mask > 0 {
            self.at(x, y - 1)
        } else {
            self.previous
        };
        self.predicted = (left + above + 1) >> 1;
        self.current = self.predicted;
        self.is_delta_coded = false;
    }

    /// IsCuQpDeltaCoded.
    pub fn is_cu_qp_delta_coded(&self) -> bool {
        self.is_delta_coded
    }

    /// CuQpDeltaVal was decoded (7.3.8.14): it is set, with IsCuQpDeltaCoded.
    /// The caller has checked its range.
    pub fn set_cu_qp_delta(&mut self, cu_qp_delta_val: i32) {
        self.is_delta_coded = true;
        // (8-283), which wraps around at both ends of the range of QpY.
        let offset = self.qp_bd_offset;
        let sum = self.predicted + cu_qp_delta_val + 52 + 2 * offset;
        self.current = sum.rem_euclid(52 + offset) - offset;
    }

    /// QpY of the current coding unit, with CuQpDeltaVal as it is now.
    pub fn qp_y(&self) -> i32 {
        self.current
    }

    /// The coding unit of `1 << log2_cb_size` samples at (`x`, `y`) is
    /// complete. The coding tree calls this for every one.
    pub fn finish_coding_unit(&mut self, x: u32, y: u32, log2_cb_size: u8) {
        let size = 1usize << log2_cb_size.saturating_sub(self.log2_unit);
        let (column, row) = (self.unit(x), self.unit(y));
        for line in self.table.chunks_mut(self.width).skip(row).take(size) {
            let end = (column + size).min(line.len());
            if let Some(units) = line.get_mut(column..end) {
                units.fill(self.current as i8);
            }
        }
        self.previous = self.current;
    }

    /// QpY of the coding unit that covers luma sample (`x`, `y`) of the picture.
    /// Blocks that were lost have any value from -QpBdOffsetY to 51.
    /// Beyond the picture it is any of these values, too.
    #[inline]
    pub fn at(&self, x: u32, y: u32) -> i32 {
        let unit = self.unit(y) * self.width + self.unit(x);
        self.table.get(unit).map_or(0, |&qp| i32::from(qp))
    }

    fn unit(&self, position: u32) -> usize {
        (position >> self.log2_unit) as usize
    }
}

/// QpC for qPi (8.6.1, table for ChromaArrayType 1 and the rule for others).
/// Deblocking uses the same table (8.7.2.5.5). `q_pi` can be negative, and more than 57 in
/// deblocking, which adds cQpPicOffset without cutting the sum.
pub fn chroma_qp(q_pi: i32, chroma_array_type: u32) -> i32 {
    if chroma_array_type != 1 {
        return q_pi.min(51);
    }
    // Table 8-10, for qPi from 30 to 43.
    const QP_C: [i32; 14] = [29, 30, 31, 32, 33, 33, 34, 34, 35, 35, 36, 36, 37, 37];
    match q_pi {
        ..30 => q_pi,
        30..=43 => QP_C[(q_pi - 30) as usize],
        44.. => q_pi - 6,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::test_support;

    /// QpC for 4:2:0 below, in and above the table, and for 4:4:4.
    #[test]
    fn test_chroma_qp_derivation() {
        for (q_pi, qp_c) in [(-12, -12), (0, 0), (24, 24), (29, 29), (30, 29), (33, 32)] {
            assert_eq!(chroma_qp(q_pi, 1), qp_c, "qPi {q_pi}");
        }
        for (q_pi, qp_c) in [(43, 37), (44, 38), (46, 40), (57, 51)] {
            assert_eq!(chroma_qp(q_pi, 1), qp_c, "qPi {q_pi}");
        }
        for (q_pi, qp_c) in [(-12, -12), (33, 33), (51, 51), (57, 51)] {
            assert_eq!(chroma_qp(q_pi, 3), qp_c, "qPi {q_pi}, 4:4:4");
        }
    }

    /// Deblocking doesn't cut qPi to 57: QpY 51 and an offset of 12.
    #[test]
    fn chroma_qp_goes_on_above_57() {
        assert_eq!(chroma_qp(63, 1), 57);
        assert_eq!(chroma_qp(63, 3), 51);
        // 4:2:2 has no table either.
        assert_eq!(chroma_qp(40, 2), 40);
        assert_eq!(chroma_qp(52, 2), 51);
    }

    fn state(bit_depth: u8) -> QpState {
        let mut sps = test_support::sps(48, 40, 5);
        sps.bit_depth_luma = bit_depth;
        QpState::new(&sps, None)
    }

    /// A quantization group of 16x16 with four coding units: those before the one that has
    /// CuQpDeltaVal keep the prediction, the others have the sum.
    #[test]
    fn delta_holds_from_its_coding_unit_on() {
        let mut qp = state(8);
        qp.start_chain(30);
        qp.start_quantization_group(0, 0);
        assert!(!qp.is_cu_qp_delta_coded());
        assert_eq!(qp.qp_y(), 30);
        qp.finish_coding_unit(0, 0, 3);
        qp.set_cu_qp_delta(-5);
        assert!(qp.is_cu_qp_delta_coded());
        assert_eq!(qp.qp_y(), 25);
        qp.finish_coding_unit(8, 0, 3);
        qp.finish_coding_unit(0, 8, 3);
        qp.finish_coding_unit(8, 8, 3);
        assert_eq!([(0, 0), (7, 7)].map(|(x, y)| qp.at(x, y)), [30, 30]);
        assert_eq!(
            [(8, 0), (0, 8), (15, 15)].map(|(x, y)| qp.at(x, y)),
            [25; 3]
        );

        // qPY_A is 25 at (15, 0), qPY_B is beyond the CTB: qPY_PREV, 25.
        qp.start_quantization_group(16, 0);
        assert!(!qp.is_cu_qp_delta_coded());
        qp.set_cu_qp_delta(10);
        assert_eq!(qp.qp_y(), 35);
        qp.finish_coding_unit(16, 0, 4);
        // qPY_B is 25 at (0, 15), qPY_A qPY_PREV, 35.
        qp.start_quantization_group(0, 16);
        assert_eq!(qp.qp_y(), 30);
        qp.set_cu_qp_delta(1);
        qp.finish_coding_unit(0, 16, 4);
        // (31 + 35 + 1) >> 1, neither of them being the last one.
        qp.start_quantization_group(16, 16);
        assert_eq!(qp.qp_y(), 33);
        qp.finish_coding_unit(16, 16, 4);
        // The next CTB: both neighbours are in another one.
        qp.start_quantization_group(32, 0);
        assert_eq!(qp.qp_y(), 33);
        qp.set_cu_qp_delta(4);
        qp.finish_coding_unit(32, 0, 4);
        // The next slice starts from its own QP.
        qp.start_chain(20);
        qp.start_quantization_group(0, 32);
        assert_eq!(qp.qp_y(), 20);
        // Without quantization groups it stays that.
        qp.start_chain(41);
        assert_eq!(qp.qp_y(), 41);
        qp.finish_coding_unit(0, 32, 3);
        assert_eq!(qp.at(7, 39), 41);
    }

    /// QpY wraps around within -QpBdOffsetY..=51, for every prediction and difference.
    #[test]
    fn luma_qp_wraps_around() {
        for (bit_depth, offset) in [(8, 0), (10, 12), (12, 24)] {
            let mut qp = state(bit_depth);
            for predicted in -offset..=51 {
                for delta in -(26 + offset / 2)..=25 + offset / 2 {
                    qp.start_chain(predicted);
                    qp.start_quantization_group(0, 0);
                    qp.set_cu_qp_delta(delta);
                    let expected = (predicted + delta + 52 + 2 * offset) % (52 + offset) - offset;
                    assert_eq!(qp.qp_y(), expected);
                    assert!((-offset..=51).contains(&expected));
                }
            }
            qp.start_chain(-offset);
            qp.finish_coding_unit(8, 8, 3);
            assert_eq!(qp.at(15, 8), -offset);
        }
    }

    /// Positions beyond the picture, and memory of a larger picture.
    #[test]
    fn beyond_the_picture_and_recycled() {
        let mut qp = state(8);
        qp.start_chain(51);
        for y in (0..64).step_by(32) {
            for x in (0..64).step_by(32) {
                qp.finish_coding_unit(x, y, 5);
            }
        }
        assert_eq!(qp.at(63, 63), 51);
        for (x, y) in [(64, 0), (0, 64), (72, 72), (u32::MAX, 0)] {
            assert!((0..=51).contains(&qp.at(x, y)));
        }
        let qp = QpState::new(&test_support::sps(16, 16, 4), Some(qp));
        assert_eq!(qp.table, [0; 4]);
    }
}
