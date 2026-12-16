//! Boundary strengths for the deblocking filter (8.7.2.2 to 8.7.2.4). The coding tree calls the two
//! functions here for every block; `deblock.rs` filters the whole picture afterwards.

use crate::hevc::decode::motion::{Motion, Mv};
use crate::hevc::decode::picture_state::{refill, PartMode, PictureState, SliceParams};
use crate::hevc::decode::pixel::Pixel;
use crate::hevc::decode::sps::Sps;

/// bS of all edges of the picture.
///
/// What else the derivation needs to know of earlier blocks (which transform
/// blocks have coefficients) goes in here, too.
#[derive(Default)]
pub struct EdgeStrengths {
    /// For every 4x4 luma block, the strength (0, 1 or 2) of the edge at its
    /// left and at its upper side. `deblock.rs` reads them at x / 4 + y / 4 *
    /// (picture width / 4) for edges on the 8x8 grid, 16 at once where it can.
    /// Nothing but 0 may be anywhere else.
    pub vertical: Vec<u8>,
    pub horizontal: Vec<u8>,
    /// For every 4x4 luma block, whether its transform block has coefficients.
    has_coefficients: Vec<bool>,
    /// Entries per row of each table.
    width: usize,
}

impl EdgeStrengths {
    /// For a new picture: all strengths are 0. `recycled` is that of an earlier
    /// picture, perhaps of another size, whose memory can be used again.
    ///
    /// Coding units lie inside the picture, but the tables must be as large as
    /// its CTBs: for chroma, `deblock.rs` reads up to 8 luma samples past the
    /// right and the lower border.
    pub fn new(sps: &Sps, recycled: Option<Self>) -> Self {
        let old = recycled.unwrap_or_default();
        let width = (sps.pic_width_in_luma_samples / 4) as usize;
        let height = (sps.pic_height_in_ctbs_y() * sps.ctb_size_y / 4) as usize;
        let blocks = width * height;
        Self {
            vertical: refill(Some(old.vertical), blocks, 0),
            horizontal: refill(Some(old.horizontal), blocks, 0),
            has_coefficients: refill(Some(old.has_coefficients), blocks, false),
            width,
        }
    }

    /// Forgets all that is known of the CTB of `size` samples at (`x`, `y`).
    pub(crate) fn forget(&mut self, (x, y): (u32, u32), size: u32) {
        let (column, row, blocks) = ((x / 4) as usize, (y / 4) as usize, (size / 4) as usize);
        let width = self.width.max(1);
        // CTBs can reach beyond the right border.
        let columns = column..(column + blocks).min(width);
        for strengths in [&mut self.vertical, &mut self.horizontal] {
            for line in strengths.chunks_mut(width).skip(row).take(blocks) {
                line[columns.clone()].fill(0);
            }
        }
        let lines = self.has_coefficients.chunks_mut(width);
        for line in lines.skip(row).take(blocks) {
            line[columns.clone()].fill(false);
        }
    }
}

/// Transform block edges (8.7.2.2, 8.7.2.4): the left and the upper edge of the
/// luma transform block of `1 << log2_trafo_size` samples at (`x0`, `y0`).
/// `cbf_luma`: it has coefficients that aren't 0. A coding unit without a
/// transform tree counts as one transform block without coefficients, also if it
/// is larger than any transform block can be.
///
/// Called in decoding order, when the motion of the block's coding unit and all
/// blocks to the left and above are in `state`. A block that isn't inter
/// predicted (`state.motion`) is intra.
///
/// - Edges off the 8x8 grid and at the picture's border have none.
/// - With `slice_params.deblocking_disabled` nothing is set: the strengths stay 0
///   (slice_deblocking_filter_disabled_flag, 8.7.2).
/// - Borders of slices and tiles are no special case here, `deblock.rs` leaves
///   those out that aren't filtered. But a neighbour in another slice has that
///   slice's reference picture lists: `slice_params.picture_slice_ref_lists`,
///   by the address in `state.ctb_slice_addr`.
pub fn transform_block_edges<P: Pixel>(
    state: &mut PictureState<P>,
    slice_params: &SliceParams,
    x0: u32,
    y0: u32,
    log2_trafo_size: u8,
    cbf_luma: bool,
) {
    let size = 1u32 << log2_trafo_size;
    if cbf_luma {
        // Also where this slice isn't deblocked: the next one can have an edge with it.
        let edges = &mut state.edges;
        let rows = edges.has_coefficients.chunks_mut(edges.width.max(1));
        for row in rows.skip((y0 / 4) as usize).take((size / 4) as usize) {
            let start = (x0 / 4) as usize;
            let end = (start + (size / 4) as usize).min(row.len());
            if let Some(blocks) = row.get_mut(start..end) {
                blocks.fill(true);
            }
        }
    }
    if slice_params.deblocking_disabled {
        return;
    }
    for direction in [Direction::Vertical, Direction::Horizontal] {
        set_edge(state, slice_params, (x0, y0), size, direction, true);
    }
}

/// Prediction block edges (8.7.2.3, 8.7.2.4) inside of an inter coding unit, once
/// its motion and all its transform blocks are there. Where a transform block
/// edge is at the same place, the stronger of the two must be the result. An edge
/// of an asymmetric partition may be off the 8x8 grid; then it has none.
///
/// With `slice_params.deblocking_disabled` nothing is set.
pub fn prediction_block_edges<P: Pixel>(
    state: &mut PictureState<P>,
    slice_params: &SliceParams,
    x_cb: u32,
    y_cb: u32,
    log2_cb_size: u8,
    part_mode: PartMode,
) {
    if slice_params.deblocking_disabled {
        return;
    }
    let size = 1u32 << log2_cb_size;
    let (half, quarter) = (size / 2, size / 4);
    // Where the blocks are divided (8.7.2.3): by a vertical and by a horizontal edge.
    let (column, row) = match part_mode {
        PartMode::Part2Nx2N => (None, None),
        PartMode::PartNxN => (Some(half), Some(half)),
        PartMode::PartNx2N => (Some(half), None),
        PartMode::PartnLx2N => (Some(quarter), None),
        PartMode::PartnRx2N => (Some(3 * quarter), None),
        PartMode::Part2NxN => (None, Some(half)),
        PartMode::Part2NxnU => (None, Some(quarter)),
        PartMode::Part2NxnD => (None, Some(3 * quarter)),
    };
    if let Some(dx) = column {
        let start = (x_cb + dx, y_cb);
        set_edge(state, slice_params, start, size, Direction::Vertical, false);
    }
    if let Some(dy) = row {
        let start = (x_cb, y_cb + dy);
        set_edge(
            state,
            slice_params,
            start,
            size,
            Direction::Horizontal,
            false,
        );
    }
}

/// The direction in which an edge runs. A vertical one has its neighbours to the left.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Direction {
    Vertical,
    Horizontal,
}

/// Sets bS along the edge of `length` samples that starts at (`x`, `y`), the first sample on its right or
/// lower side (8.7.2.4). `of_transform_block`: it is (also) a transform block's, so that coefficients count.
fn set_edge<P: Pixel>(
    state: &mut PictureState<P>,
    slice_params: &SliceParams,
    (x, y): (u32, u32),
    length: u32,
    direction: Direction,
    of_transform_block: bool,
) {
    let vertical = direction == Direction::Vertical;
    let across = if vertical { x } else { y };
    if across == 0 || across % 8 != 0 {
        return;
    }
    let lists = &slice_params.ref_pic_list_pocs;
    // The neighbours are all in one CTB, as the edge is in one.
    let neigh_lists = if across & ((1 << state.log2_ctb_size) - 1) != 0 {
        lists
    } else {
        let ctb = |x: u32, y: u32| {
            (y >> state.log2_ctb_size) as usize * state.width_in_ctbs
                + (x >> state.log2_ctb_size) as usize
        };
        let neigh_ctb = if vertical {
            ctb(x - 1, y)
        } else {
            ctb(x, y - 1)
        };
        let addr = state.ctb_slice_addr[neigh_ctb];
        if addr == state.ctb_slice_addr[ctb(x, y)] {
            lists
        } else {
            let of_slice = slice_params.picture_slice_ref_lists.get(&addr);
            of_slice.map_or(lists, |slice| &slice.pocs)
        }
    };

    let edges = &mut state.edges;
    let (table, beside, along) = if vertical {
        (&mut edges.vertical, 1, edges.width)
    } else {
        (&mut edges.horizontal, edges.width, 1)
    };
    let first = (y / 4) as usize * edges.width + (x / 4) as usize;
    for i in 0..length / 4 {
        let block = first + i as usize * along;
        let ((x_q, y_q), (x_p, y_p)) = if vertical {
            ((x, y + 4 * i), (x - 1, y + 4 * i))
        } else {
            ((x + 4 * i, y), (x + 4 * i, y - 1))
        };
        let curr = state.motion.at(x_q, y_q).unwrap_or_default();
        let neigh = state.motion.at(x_p, y_p).unwrap_or_default();
        let has_coefficients = |block: usize| edges.has_coefficients.get(block) == Some(&true);
        let strength = if !curr.is_inter() || !neigh.is_inter() {
            2
        } else if of_transform_block
            && (has_coefficients(block) || has_coefficients(block - beside))
        {
            1
        } else {
            inter_boundary_strength(&curr, &neigh, lists, neigh_lists)
        };
        if let Some(bs) = table.get_mut(block) {
            *bs = if of_transform_block {
                strength
            } else {
                strength.max(*bs)
            };
        }
    }
}

/// Boundary strength between two inter blocks (spec 8.7.2.4): 1 if they
/// use different reference pictures or any MV component differs by 4 or
/// more quarter samples, else 0.
///
/// The common case, identical motion on both sides (every 8×8 grid line
/// inside one prediction unit), is checked inline: with the same reference
/// lists both sides resolve to the same pictures and every |ΔMV| is 0, so
/// the strength is 0. Everything else goes to the out-of-line full check.
#[inline(always)]
fn inter_boundary_strength(
    curr: &Motion,
    neigh: &Motion,
    curr_ref_pocs: &[Vec<i32>; 2],
    neigh_ref_pocs: &[Vec<i32>; 2],
) -> u8 {
    if curr == neigh && std::ptr::eq(curr_ref_pocs, neigh_ref_pocs) {
        0
    } else {
        inter_boundary_strength_full(curr, neigh, curr_ref_pocs, neigh_ref_pocs)
    }
}

/// The conditions of 8.7.2.4 for bS 1 that concern motion.
///
/// The standard compares reference pictures, not indices or lists: here by
/// their POC, which the lists of each side's own slice give. An index can lie
/// beyond the list in damaged data, which must not panic; any result is right
/// then.
///
/// Vectors use all 16 bits, so that their difference doesn't fit into 16.
#[inline(never)]
fn inter_boundary_strength_full(
    curr: &Motion,
    neigh: &Motion,
    curr_ref_pocs: &[Vec<i32>; 2],
    neigh_ref_pocs: &[Vec<i32>; 2],
) -> u8 {
    // The vectors that a block has, each with its reference picture, and their number.
    let vectors = |motion: &Motion, pocs: &[Vec<i32>; 2]| {
        let vector = |x: usize| {
            let poc = pocs[x].get(motion.ref_idx[x] as usize).copied();
            (poc, motion.mv[x])
        };
        match motion.pred_flag {
            [true, true] => (2, vector(0), vector(1)),
            [true, false] => (1, vector(0), vector(0)),
            _ => (1, vector(1), vector(1)),
        }
    };
    let (n, a0, a1) = vectors(curr, curr_ref_pocs);
    let (neigh_n, b0, b1) = vectors(neigh, neigh_ref_pocs);
    if n != neigh_n {
        return 1;
    }
    let far = |a: Mv, b: Mv| {
        let distance = |a: i16, b: i16| (i32::from(a) - i32::from(b)).abs();
        distance(a.x, b.x) >= 4 || distance(a.y, b.y) >= 4
    };
    // Vectors are compared with those to the same picture. If both are to one picture, either way of
    // pairing them may fit.
    let fits =
        |(poc_a, a): (Option<i32>, Mv), (poc_b, b): (Option<i32>, Mv)| poc_a == poc_b && !far(a, b);
    let close = fits(a0, b0) && fits(a1, b1) || fits(a0, b1) && fits(a1, b0);
    u8::from(!close)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hevc::decode::dpb::SliceRefLists;
    use crate::hevc::decode::picture_state::PartMode::*;
    use crate::hevc::decode::slice::SliceType;
    use crate::hevc::decode::test_support::{self, partitions, Layout, Random};
    use std::sync::Arc;

    /// Vectors take the whole range of 16 bits, so their difference doesn't fit in that.
    #[test]
    fn vectors_at_both_ends_of_the_range_are_far_apart() {
        let pocs = [vec![0], vec![0]];
        for pred_flag in [[true, false], [false, true], [true, true]] {
            let side = |x| Motion {
                pred_flag,
                mv: [Mv { x, y: 0 }; 2],
                ref_idx: [0; 2],
            };
            let strength = inter_boundary_strength(&side(i16::MAX), &side(i16::MIN), &pocs, &pocs);
            assert_eq!(strength, 1, "{pred_flag:?}");
        }
    }

    /// Motion with these (POC, x, y), by lists that have POC i at index i.
    fn by_poc(list0: Option<(i8, i16, i16)>, list1: Option<(i8, i16, i16)>) -> Motion {
        let mut motion = Motion::default();
        for (x, vector) in [list0, list1].into_iter().enumerate() {
            if let Some((poc, mv_x, mv_y)) = vector {
                motion.pred_flag[x] = true;
                motion.ref_idx[x] = poc;
                motion.mv[x] = Mv { x: mv_x, y: mv_y };
            }
        }
        motion
    }

    #[test]
    fn strength_from_motion() {
        let pocs = [vec![0, 1, 2], vec![0, 1, 2]];
        let check = |a: Motion, b: Motion, expected| {
            assert_eq!(inter_boundary_strength(&a, &b, &pocs, &pocs), expected);
            assert_eq!(inter_boundary_strength(&b, &a, &pocs, &pocs), expected);
        };
        let (p, q) = (Some((1, 10, 20)), Some((2, -5, 0)));
        // One vector each: the list doesn't matter, the picture does.
        check(by_poc(p, None), by_poc(None, p), 0);
        check(by_poc(p, None), by_poc(Some((2, 10, 20)), None), 1);
        check(by_poc(p, None), by_poc(Some((1, 13, 17)), None), 0);
        check(by_poc(p, None), by_poc(Some((1, 14, 20)), None), 1);
        check(by_poc(p, None), by_poc(None, Some((1, 10, 16))), 1);
        // Another number of vectors.
        check(by_poc(p, p), by_poc(p, None), 1);
        // Two pictures, in either order.
        check(by_poc(p, q), by_poc(q, p), 0);
        check(by_poc(p, q), by_poc(q, Some((1, 10, 24))), 1);
        check(by_poc(p, q), by_poc(p, Some((0, -5, 0))), 1);
        check(by_poc(p, q), by_poc(p, p), 1);
        // One picture: either pairing will do, but not one of each.
        let near = Some((1, 12, 20));
        let far = Some((1, 40, 20));
        check(by_poc(p, far), by_poc(far, near), 0);
        check(by_poc(p, far), by_poc(near, far), 0);
        check(by_poc(p, far), by_poc(near, near), 1);
        // Indices beyond the lists.
        for ref_idx in [-128, -1, 3, 127] {
            let strength = inter_boundary_strength_full(
                &by_poc(Some((ref_idx, 0, 0)), None),
                &by_poc(p, q),
                &pocs,
                &[vec![], vec![]],
            );
            assert!(strength <= 1);
        }
    }

    /// What the standard asks for at one side of an edge.
    #[derive(Clone, Default)]
    struct Side {
        transform_block: usize,
        prediction_block: usize,
        coefficients: bool,
        /// PicOrderCnt and vector for each vector of an inter block.
        vectors: Vec<(i32, Mv)>,
    }

    fn far(a: Mv, b: Mv) -> bool {
        (a.x as i32 - b.x as i32).abs() >= 4 || (a.y as i32 - b.y as i32).abs() >= 4
    }

    /// bS for two sides (8.7.2.4), by its conditions one after another.
    fn strength_by_the_standard(p: &Side, q: &Side) -> u8 {
        let transform_edge = p.transform_block != q.transform_block;
        if !transform_edge && p.prediction_block == q.prediction_block {
            return 0;
        }
        if p.vectors.is_empty() || q.vectors.is_empty() {
            return 2;
        }
        if transform_edge && (p.coefficients || q.coefficients) {
            return 1;
        }
        let pictures = |side: &Side| {
            let mut pocs: Vec<i32> = side.vectors.iter().map(|v| v.0).collect();
            pocs.sort();
            pocs
        };
        if pictures(p) != pictures(q) {
            return 1;
        }
        let (a, b) = (&p.vectors, &q.vectors);
        let differ = if a.len() == 1 {
            far(a[0].1, b[0].1)
        } else if a[0].0 != a[1].0 {
            a.iter()
                .any(|(poc, mv)| far(*mv, b.iter().find(|v| v.0 == *poc).unwrap().1))
        } else {
            (far(a[0].1, b[0].1) || far(a[1].1, b[1].1))
                && (far(a[0].1, b[1].1) || far(a[1].1, b[0].1))
        };
        u8::from(differ)
    }

    /// Random pictures of coding units with all partitions and transform trees, in slices with
    /// different lists, some of them without deblocking.
    #[test]
    fn edges_follow_the_standard() {
        let mut random = Random::new(4);
        let mut seen = [0; 3];
        for round in 0..150 {
            let ctb_log2 = 4 + round % 3;
            let (w, h) = (
                8 * random.between(2, 17) as u32,
                8 * random.between(2, 17) as u32,
            );
            let sps = test_support::sps(w, h, ctb_log2 as u8);
            let layout = Layout::random(&mut random, &sps);
            let mut state = test_support::picture::<u8>(&sps);
            state.ctb_slice_addr.fill(-1);
            let mut slices = std::collections::BTreeMap::new();
            let (blocks_w, blocks_h) = ((w / 4) as usize, (h / 4) as usize);
            let mut sides = vec![Side::default(); blocks_w * blocks_h];
            let mut deblocked = vec![true; sides.len()];
            let mut blocks = 0;
            let mut params = test_support::slice_params(SliceType::B, 0, [&[0], &[0]]);
            let ctbs_w = sps.pic_width_in_ctbs_y();
            for &rs in &layout.order {
                let addr = layout.slice_addr[rs as usize];
                state.ctb_slice_addr[rs as usize] = addr;
                if addr == rs as i32 {
                    let mut list = || [0; 3].map(|_| random.below(3) as i32 - 1);
                    let lists = [list(), list()];
                    params = test_support::slice_params(SliceType::B, 5, [&lists[0], &lists[1]]);
                    let lists = SliceRefLists {
                        pocs: params.ref_pic_list_pocs.clone(),
                        is_long_term: Default::default(),
                    };
                    slices.insert(addr, lists);
                    params.picture_slice_ref_lists = Arc::new(slices.clone());
                    params.deblocking_disabled = random.below(5) == 0;
                }
                let (x, y) = ((rs % ctbs_w) << ctb_log2, (rs / ctbs_w) << ctb_log2);
                let mut nodes = vec![(x, y, ctb_log2)];
                while let Some((x_cb, y_cb, log2)) = nodes.pop() {
                    let n = 1u32 << log2;
                    if x_cb >= w || y_cb >= h {
                        continue;
                    }
                    let outside = x_cb + n > w || y_cb + n > h;
                    if outside || log2 > 3 && random.flag() {
                        for (dx, dy) in [(n / 2, n / 2), (0, n / 2), (n / 2, 0), (0, 0)] {
                            nodes.push((x_cb + dx, y_cb + dy, log2 - 1));
                        }
                        continue;
                    }
                    let mut fill =
                        |(x, y): (u32, u32),
                         (pw, ph): (u32, u32),
                         set: &mut dyn FnMut(&mut Side)| {
                            for by in y / 4..(y + ph) / 4 {
                                for bx in x / 4..(x + pw) / 4 {
                                    set(&mut sides[by as usize * blocks_w + bx as usize]);
                                }
                            }
                        };
                    let inter = random.below(5) > 0;
                    let modes = [
                        Part2Nx2N, Part2NxN, PartNx2N, Part2NxnU, Part2NxnD, PartnLx2N, PartnRx2N,
                        PartNxN,
                    ];
                    let mode = modes[random.below(if log2 == 3 { 3 } else { 8 }) as usize];
                    if inter {
                        for (dx, dy, pw, ph) in partitions(mode, n as i32) {
                            let at = (x_cb + dx as u32, y_cb + dy as u32);
                            let motion = {
                                let mut vector = || {
                                    let mv = [0, 2, 4, 60][random.below(4) as usize];
                                    (random.below(3) as i8, mv, 0)
                                };
                                let (a, b) = (Some(vector()), Some(vector()));
                                [by_poc(a, None), by_poc(None, b), by_poc(a, b)]
                                    [random.below(3) as usize]
                            };
                            let size = (pw as u32, ph as u32);
                            state.motion.set(at, size, motion);
                            blocks += 1;
                            fill(at, size, &mut |side| {
                                side.prediction_block = blocks;
                                side.vectors = (0..2)
                                    .filter(|&x| motion.pred_flag[x])
                                    .map(|x| {
                                        let i = motion.ref_idx[x] as usize;
                                        (params.ref_pic_list_pocs[x][i], motion.mv[x])
                                    })
                                    .collect();
                            });
                        }
                    }
                    let mut transforms = vec![(x_cb, y_cb, log2)];
                    while let Some((x, y, log2)) = transforms.pop() {
                        let n = 1u32 << log2;
                        if log2 > 2 && random.below(3) == 0 {
                            for (dx, dy) in [(n / 2, n / 2), (0, n / 2), (n / 2, 0), (0, 0)] {
                                transforms.push((x + dx, y + dy, log2 - 1));
                            }
                            continue;
                        }
                        let cbf = random.below(3) == 0;
                        blocks += 1;
                        fill((x, y), (n, n), &mut |side| {
                            side.transform_block = blocks;
                            side.coefficients = cbf;
                        });
                        transform_block_edges(&mut state, &params, x, y, log2 as u8, cbf);
                    }
                    if inter {
                        prediction_block_edges(&mut state, &params, x_cb, y_cb, log2 as u8, mode);
                    }
                    for by in y_cb / 4..(y_cb + n) / 4 {
                        for bx in x_cb / 4..(x_cb + n) / 4 {
                            let block = by as usize * blocks_w + bx as usize;
                            deblocked[block] = !params.deblocking_disabled;
                        }
                    }
                }
            }
            for by in 0..blocks_h {
                for bx in 0..blocks_w {
                    let block = by * blocks_w + bx;
                    let expected = |on_grid: bool, beside: usize| {
                        if !on_grid || !deblocked[block] {
                            return 0;
                        }
                        strength_by_the_standard(&sides[block - beside], &sides[block])
                    };
                    let vertical = expected(bx > 0 && bx % 2 == 0, 1);
                    let horizontal = expected(by > 0 && by % 2 == 0, blocks_w);
                    seen[usize::from(vertical)] += 1;
                    let at = format!("round {round}, {},{}", bx * 4, by * 4);
                    assert_eq!(state.edges.vertical[block], vertical, "vertical, {at}");
                    assert_eq!(
                        state.edges.horizontal[block], horizontal,
                        "horizontal, {at}"
                    );
                }
            }
            // Whole CTBs, with nothing beyond the picture.
            let rows = (sps.pic_height_in_ctbs_y() << ctb_log2) as usize / 4;
            assert_eq!(state.edges.vertical.len(), blocks_w * rows);
            let beyond = blocks_w * blocks_h..;
            assert!(state.edges.vertical[beyond.clone()]
                .iter()
                .all(|&bs| bs == 0));
            assert!(state.edges.horizontal[beyond].iter().all(|&bs| bs == 0));
        }
        assert!(seen.iter().all(|&n| n > 3000), "{seen:?}");
    }
}
