//! The deblocking filter (8.7), with the standard's thresholds unchanged.

use super::macroblock::MbInfo;
use crate::h264::decode::tables::{ALPHA_TABLE, BETA_TABLE, QPC_TABLE, TC0_TABLE};

/// Eight samples across an edge, for 16 places along it. The edge is in the middle.
type Across = [[i16; 16]; 8];

#[inline(always)]
fn each(f: impl Fn(usize) -> i16) -> [i16; 16] {
    std::array::from_fn(f)
}

#[inline(always)]
fn either(condition: bool, yes: i16, no: i16) -> i16 {
    if condition {
        yes
    } else {
        no
    }
}

/// What the quantisers of both sides make of the thresholds.
struct Thresholds {
    alpha: i16,
    beta: i16,
    /// tC0 by strength, from 1 on.
    clip: [i32; 3],
}

impl Thresholds {
    fn new(qp: i32) -> Self {
        let at = qp.clamp(0, 51) as usize;
        Thresholds {
            alpha: ALPHA_TABLE[at] as i16,
            beta: BETA_TABLE[at] as i16,
            clip: TC0_TABLE[at],
        }
    }

    /// tC0 for each of the 16 places, and -1 where the strength is 0.
    fn clips(&self, strengths: [u8; 4]) -> [i16; 16] {
        each(|i| match strengths[i / 4] {
            0 => -1,
            s => self.clip[usize::from(s - 1) % 3] as i16,
        })
    }
}

/// Where the samples differ little enough for the edge to be an artefact.
#[inline(always)]
fn is_artefact(s: &Across, t: &Thresholds) -> [bool; 16] {
    std::array::from_fn(|i| {
        let [p1, p0, q0, q1] = [s[2][i], s[3][i], s[4][i], s[5][i]];
        ((p0 - q0).abs() < t.alpha) & ((p1 - p0).abs() < t.beta) & ((q1 - q0).abs() < t.beta)
    })
}

/// Changes up to three samples on each side, for strength 4.
fn strong(s: &mut Across, t: &Thresholds) {
    let filter = is_artefact(s, t);
    let old = *s;
    for side in 0..2 {
        // From the edge outwards on this side, and the first two on the other.
        let at = |n: usize| if side == 0 { 3 - n } else { 4 + n };
        let [a0, a1, a2, a3, b0, b1] =
            [at(0), at(1), at(2), at(3), 7 - at(0), 7 - at(1)].map(|n| &old[n]);
        let smooth: [bool; 16] = std::array::from_fn(|i| {
            filter[i]
                & ((a0[i] - b0[i]).abs() < (t.alpha >> 2) + 2)
                & ((a2[i] - a0[i]).abs() < t.beta)
        });
        s[at(0)] = each(|i| {
            let few = (2 * a1[i] + a0[i] + b1[i] + 2) >> 2;
            let many = (a2[i] + 2 * (a1[i] + a0[i] + b0[i]) + b1[i] + 4) >> 3;
            either(filter[i], either(smooth[i], many, few), a0[i])
        });
        s[at(1)] = each(|i| either(smooth[i], (a2[i] + a1[i] + a0[i] + b0[i] + 2) >> 2, a1[i]));
        s[at(2)] = each(|i| {
            let value = (2 * a3[i] + 3 * a2[i] + a1[i] + a0[i] + b0[i] + 4) >> 3;
            either(smooth[i], value, a2[i])
        });
    }
}

#[inline(always)]
fn clipped(value: i16, limit: i16) -> i16 {
    value.min(limit).max(-limit)
}

/// Changes up to two samples on each side, for strengths 1 to 3.
fn normal(s: &mut Across, t: &Thresholds, clips: &[i16; 16]) {
    let artefact = is_artefact(s, t);
    let filter: [bool; 16] = std::array::from_fn(|i| artefact[i] & (clips[i] >= 0));
    let [_, p2, p1, p0, q0, q1, q2, _] = *s;
    let more_p = each(|i| either((p2[i] - p0[i]).abs() < t.beta, 1, 0));
    let more_q = each(|i| either((q2[i] - q0[i]).abs() < t.beta, 1, 0));
    let outer = |a1: &[i16; 16], a2: &[i16; 16], more: &[i16; 16]| {
        each(|i| {
            let middle = (p0[i] + q0[i] + 1) >> 1;
            let change = clipped(((a2[i] + middle) >> 1) - a1[i], clips[i]);
            a1[i] + either(filter[i] & (more[i] != 0), change, 0)
        })
    };
    let change = each(|i| {
        let value = (4 * (q0[i] - p0[i]) + (p1[i] - q1[i]) + 4) >> 3;
        either(
            filter[i],
            clipped(value, clips[i] + more_p[i] + more_q[i]),
            0,
        )
    });
    s[2] = outer(&p1, &p2, &more_p);
    s[5] = outer(&q1, &q2, &more_q);
    s[3] = each(|i| (p0[i] + change[i]).clamp(0, 255));
    s[4] = each(|i| (q0[i] - change[i]).clamp(0, 255));
}

/// Chroma: only the two samples at the edge change. `old` holds p1, p0, q0, q1 for 8 places, which
/// have the strengths of 16 luma samples.
fn chroma(s: &mut [[i16; 8]; 4], t: &Thresholds, strengths: [u8; 4]) {
    for i in 0..8 {
        let strength = strengths[i / 2];
        let [p1, p0, q0, q1] = [s[0][i], s[1][i], s[2][i], s[3][i]];
        let skip = strength == 0
            || (p0 - q0).abs() >= t.alpha
            || (p1 - p0).abs() >= t.beta
            || (q1 - q0).abs() >= t.beta;
        if skip {
            continue;
        }
        if strength == 4 {
            s[1][i] = (2 * p1 + p0 + q1 + 2) >> 2;
            s[2][i] = (2 * q1 + q0 + p1 + 2) >> 2;
        } else {
            let clip = t.clip[usize::from(strength - 1)] as i16 + 1;
            let change = clipped((4 * (q0 - p0) + (p1 - q1) + 4) >> 3, clip);
            s[1][i] = (p0 + change).clamp(0, 255);
            s[2][i] = (q0 - change).clamp(0, 255);
        }
    }
}

/// How strongly the edge between two 4x4 blocks is filtered, neither of them intra.
#[inline(always)]
fn strength(p: &MbInfo, at_p: usize, q: &MbInfo, at_q: usize) -> u8 {
    if (p.coded >> at_p | q.coded >> at_q) & 1 != 0 {
        return 2;
    }
    let far = |t: usize| (p.vectors[at_p][t] - q.vectors[at_q][t]).unsigned_abs() >= 4;
    u8::from(far(0) || far(1))
}

/// Filters a whole picture in place.
pub(super) fn filter(planes: &mut [Vec<u8>; 3], mbs: &[MbInfo], mb_width: usize) {
    for (n, mb) in mbs.iter().enumerate() {
        let (column, row) = (n % mb_width, n / mb_width);
        // Vertical edges first, and those of the whole macroblock before the horizontal ones.
        for down in [false, true] {
            let before = if down {
                (row > 0).then(|| &mbs[n - mb_width])
            } else {
                (column > 0).then(|| &mbs[n - 1])
            };
            // The block at place `i` along edge `edge`.
            let block = |edge: usize, i: usize| if down { 4 * edge + i } else { 4 * i + edge };
            for edge in 0..4 {
                let (strengths, p) = if edge == 0 {
                    let Some(p) = before else {
                        continue;
                    };
                    if p.is_intra() || mb.is_intra() {
                        ([4; 4], p)
                    } else {
                        let of = |i| strength(p, block(3, i), mb, block(0, i));
                        (std::array::from_fn(of), p)
                    }
                } else {
                    // The middle of an 8x8 transform is no edge, and chroma has none here.
                    if mb.large_transform && edge % 2 == 1 {
                        continue;
                    }
                    if mb.is_intra() {
                        ([3; 4], mb)
                    } else {
                        let of = |i| strength(mb, block(edge - 1, i), mb, block(edge, i));
                        (std::array::from_fn(of), mb)
                    }
                };
                if strengths == [0; 4] {
                    continue;
                }
                let t = Thresholds::new((p.qp + mb.qp + 1) >> 1);
                if t.alpha != 0 {
                    luma_edge(
                        &mut planes[0],
                        16 * mb_width,
                        [16 * column, 16 * row],
                        (down, 4 * edge),
                        &t,
                        strengths,
                    );
                }
                if edge % 2 == 0 {
                    let of = |mb: &MbInfo| QPC_TABLE[mb.qp.clamp(0, 51) as usize];
                    let t = Thresholds::new((of(p) + of(mb) + 1) >> 1);
                    if t.alpha != 0 {
                        for plane in &mut planes[1..] {
                            chroma_edge(
                                plane,
                                8 * mb_width,
                                [8 * column, 8 * row],
                                (down, 2 * edge),
                                &t,
                                strengths,
                            );
                        }
                    }
                }
            }
        }
    }
}

/// Filters the luma of one edge, which is `offset` samples into the macroblock at (`x`, `y`).
fn luma_edge(
    plane: &mut [u8],
    stride: usize,
    [x, y]: [usize; 2],
    (down, offset): (bool, usize),
    t: &Thresholds,
    strengths: [u8; 4],
) {
    let mut s: Across = [[0; 16]; 8];
    let start = if down {
        (y + offset - 4) * stride + x
    } else {
        y * stride + x + offset - 4
    };
    if down {
        for (k, to) in s.iter_mut().enumerate() {
            let from = &plane[start + k * stride..][..16];
            for (to, from) in to.iter_mut().zip(from) {
                *to = i16::from(*from);
            }
        }
    } else {
        for i in 0..16 {
            let from = &plane[start + i * stride..][..8];
            for k in 0..8 {
                s[k][i] = i16::from(from[k]);
            }
        }
    }
    if !is_artefact(&s, t).contains(&true) {
        return;
    }
    if strengths[0] == 4 {
        strong(&mut s, t);
    } else {
        normal(&mut s, t, &t.clips(strengths));
    }
    if down {
        for (k, from) in s.iter().enumerate().skip(1).take(6) {
            let to = &mut plane[start + k * stride..][..16];
            for (to, from) in to.iter_mut().zip(from) {
                *to = *from as u8;
            }
        }
    } else {
        for i in 0..16 {
            let to = &mut plane[start + i * stride..][..8];
            for k in 1..7 {
                to[k] = s[k][i] as u8;
            }
        }
    }
}

fn chroma_edge(
    plane: &mut [u8],
    stride: usize,
    [x, y]: [usize; 2],
    (down, offset): (bool, usize),
    t: &Thresholds,
    strengths: [u8; 4],
) {
    // From sample to sample across the edge, and along it.
    let (across, along, start) = if down {
        (stride, 1, (y + offset - 2) * stride + x)
    } else {
        (1, stride, y * stride + x + offset - 2)
    };
    let mut s: [[i16; 8]; 4] = std::array::from_fn(|k| {
        std::array::from_fn(|i| i16::from(plane[start + k * across + i * along]))
    });
    chroma(&mut s, t, strengths);
    for k in 1..3 {
        for i in 0..8 {
            plane[start + k * across + i * along] = s[k][i] as u8;
        }
    }
}
