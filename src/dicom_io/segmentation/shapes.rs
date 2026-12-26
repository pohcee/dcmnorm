//! Masks as shapes and back: outlines, clean-up, the slices in between, and a surface of triangles.
//!
//! Plain functions over flat arrays, without any DICOM in them, so that a page can run them in a worker.
//! A mask has a byte for each pixel, row by row and slice by slice; anything but 0 is inside. Points count
//! from the outer corner of the first pixel, so that its centre is at (0.5, 0.5). The results are the same
//! on every platform: whole numbers wherever something is compared, else sums, products and square roots.

use std::fmt;

/// Columns, rows and slices.
pub type MaskSize = [usize; 3];

/// Why a shape can't be made: the arrays don't fit each other.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShapeError(String);

impl fmt::Display for ShapeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for ShapeError {}

fn refuse<T>(message: impl Into<String>) -> Result<T, ShapeError> {
    Err(ShapeError(message.into()))
}

/// Closed lines, one after the other.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Contours {
    /// x and y of every point. The last point of a line isn't the first one again.
    pub points: Vec<f64>,
    /// Where each line begins, counted in points, and after the last one where it ends.
    pub offsets: Vec<u32>,
    /// For a hole the line that it is in, else -1.
    pub parents: Vec<i32>,
}

fn check_mask(mask: &[u8], size: MaskSize) -> Result<(), ShapeError> {
    let count = size.iter().try_fold(1usize, |n, &axis| n.checked_mul(axis));
    // Voxels and edges are counted in 32 bits.
    if count.is_none_or(|count| count > u32::MAX as usize || size.iter().any(|&n| n >= 1 << 31)) {
        return refuse("the mask is too large");
    }
    if count != Some(mask.len()) {
        return refuse(format!(
            "the mask has {} bytes, not {} x {} x {}",
            mask.len(),
            size[0],
            size[1],
            size[2]
        ));
    }
    Ok(())
}

fn check_lines(points: &[f64], offsets: &[u32], per_point: usize) -> Result<(), ShapeError> {
    let wrong = || refuse("the lines' offsets don't fit their points");
    let count = points.len() / per_point;
    if !points.len().is_multiple_of(per_point) {
        return wrong();
    }
    match (offsets.first(), offsets.last()) {
        (None, None) if count == 0 => return Ok(()),
        (Some(0), Some(&last)) if last as usize == count => {}
        _ => return wrong(),
    }
    if offsets.windows(2).any(|pair| pair[0] > pair[1]) {
        return wrong();
    }
    if points.iter().any(|v| !v.is_finite()) {
        return refuse("a point isn't a number");
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Outlines
// ---------------------------------------------------------------------------------------------

/// Follows the edges between pixels that are inside and outside. An outer line goes clockwise as seen on
/// the screen and a hole the other way round. Pixels that only touch at a corner get lines of their own,
/// so no line crosses itself, and filling the lines gives exactly the mask again.
pub fn mask_to_contours(mask: &[u8], columns: usize, rows: usize) -> Result<Contours, ShapeError> {
    check_mask(mask, [columns, rows, 1])?;
    let inside = |x: isize, y: isize| {
        x >= 0
            && y >= 0
            && (x as usize) < columns
            && (y as usize) < rows
            && mask[y as usize * columns + x as usize] != 0
    };
    // Which piece a pixel belongs to: pieces hang together by sides.
    let pieces = label(mask, [columns, rows, 1], true, false);
    let mut outer_of_piece = vec![-1i32; pieces.count];
    let mut holes: Vec<(usize, u32)> = Vec::new();
    let mut found = Contours {
        offsets: vec![0],
        ..Contours::default()
    };
    // The upper sides that were walked; every line has one, walked to the right for an outer
    // piece of it (inside below) or to the left (inside above, the pixel's lower side).
    let mut upper = vec![false; mask.len()];
    let mut lower = vec![false; mask.len()];
    for y in 0..rows as isize {
        for x in 0..columns as isize {
            if !inside(x, y) {
                continue;
            }
            let at = y as usize * columns + x as usize;
            for from_above in [true, false] {
                let fresh = if from_above {
                    !upper[at] && !inside(x, y - 1)
                } else {
                    !lower[at] && !inside(x, y + 1)
                };
                if !fresh {
                    continue;
                }
                // The corner that we stand on and the way we go, with the inside to the right.
                let (mut px, mut py, mut dx, mut dy) = if from_above {
                    (x, y, 1isize, 0isize)
                } else {
                    (x + 1, y + 1, -1, 0)
                };
                let start = (px, py, dx, dy);
                let first = found.points.len();
                let mut area = 0i128;
                loop {
                    // The pixel to the right of the step.
                    let (ix, iy) = match (dx, dy) {
                        (1, 0) => (px, py),
                        (0, 1) => (px - 1, py),
                        (-1, 0) => (px - 1, py - 1),
                        _ => (px, py - 1),
                    };
                    let pixel = iy as usize * columns + ix as usize;
                    if dx == 1 {
                        upper[pixel] = true;
                    } else if dx == -1 {
                        lower[pixel] = true;
                    }
                    let (nx, ny) = (px + dx, py + dy);
                    area += (px as i128) * (ny as i128) - (nx as i128) * (py as i128);
                    (px, py) = (nx, ny);
                    // Ahead of the pixel, and ahead of what is to the left of the step.
                    let ahead = inside(ix + dx, iy + dy);
                    let left = inside(ix + dx + dy, iy + dy - dx);
                    let turn = if !ahead {
                        // Stay with this pixel, also when the next one touches its corner.
                        (-dy, dx)
                    } else if left {
                        (dy, -dx)
                    } else {
                        (dx, dy)
                    };
                    if turn != (dx, dy) {
                        found.points.extend([px as f64, py as f64]);
                        (dx, dy) = turn;
                    }
                    if (px, py, dx, dy) == start {
                        break;
                    }
                }
                debug_assert!(found.points.len() >= first + 8);
                let line = found.parents.len();
                let piece = pieces.of[at] as usize - 1;
                if area > 0 {
                    outer_of_piece[piece] = line as i32;
                } else {
                    holes.push((line, piece as u32));
                }
                found.parents.push(-1);
                found.offsets.push((found.points.len() / 2) as u32);
            }
        }
    }
    for (line, piece) in holes {
        found.parents[line] = outer_of_piece[piece as usize];
    }
    Ok(found)
}

/// Fills closed lines, all together by the even-odd rule: a line inside another one is a hole. A pixel is
/// inside when its centre is; a centre exactly on an edge counts for the shape to its right or below.
/// Lines of fewer than three points hold nothing.
pub fn contours_to_mask(
    points: &[f64],
    offsets: &[u32],
    columns: usize,
    rows: usize,
) -> Result<Vec<u8>, ShapeError> {
    check_lines(points, offsets, 2)?;
    let count = columns
        .checked_mul(rows)
        .filter(|&count| count <= u32::MAX as usize);
    let Some(count) = count else {
        return refuse("the mask is too large");
    };
    let mut mask = vec![0; count];
    // For each row, where its centre line crosses an edge: the first pixel to the right of it.
    let mut crossings: Vec<Vec<u32>> = vec![Vec::new(); rows];
    for line in offsets.windows(2) {
        let line = &points[line[0] as usize * 2..line[1] as usize * 2];
        if line.len() < 6 {
            continue;
        }
        let mut from = [line[line.len() - 2], line[line.len() - 1]];
        for to in line.chunks_exact(2) {
            let to = [to[0], to[1]];
            // Downwards, so that two shapes that share an edge agree on it.
            let (top, bottom) = if from[1] <= to[1] {
                (from, to)
            } else {
                (to, from)
            };
            from = to;
            // The centres y + 0.5 with top <= centre < bottom.
            let first = (top[1] - 0.5).ceil().max(0.0);
            let last = (bottom[1] - 0.5).ceil().min(rows as f64);
            if first >= last {
                continue;
            }
            let slope = (bottom[0] - top[0]) / (bottom[1] - top[1]);
            for y in first as usize..last as usize {
                let x = top[0] + (y as f64 + 0.5 - top[1]) * slope;
                let x = x.clamp(top[0].min(bottom[0]), top[0].max(bottom[0]));
                let pixel = (x - 0.5).ceil().clamp(0.0, columns as f64);
                crossings[y].push(pixel as u32);
            }
        }
    }
    for (row, crossings) in mask.chunks_exact_mut(columns.max(1)).zip(&mut crossings) {
        crossings.sort_unstable();
        for pair in crossings.chunks_exact(2) {
            for pixel in &mut row[pair[0] as usize..pair[1] as usize] {
                *pixel ^= 1;
            }
        }
    }
    Ok(mask)
}

/// Cuts a channel of no width from each outer line to its holes, so that one line says it all, as a
/// structure set wants it (PS3.3 C.8.8.6.3). The result has the outer lines only, in their order;
/// filling it gives what filling the lines gave.
pub fn join_holes(
    points: &[f64],
    offsets: &[u32],
    parents: &[i32],
) -> Result<Contours, ShapeError> {
    check_lines(points, offsets, 2)?;
    let count = offsets.len().saturating_sub(1);
    if parents.len() != count {
        return refuse("there must be one parent for each line");
    }
    let line = |at: usize| -> Vec<[f64; 2]> {
        points[offsets[at] as usize * 2..offsets[at + 1] as usize * 2]
            .chunks_exact(2)
            .map(|p| [p[0], p[1]])
            .collect()
    };
    let mut holes_of: Vec<Vec<usize>> = vec![Vec::new(); count];
    for (at, &parent) in parents.iter().enumerate() {
        if parent < 0 {
            continue;
        }
        let outer = parent as usize;
        if outer >= count || parents[outer] >= 0 {
            return refuse(format!("line {at} is a hole in no outer line"));
        }
        holes_of[outer].push(at);
    }
    let mut joined = Contours {
        offsets: vec![0],
        ..Contours::default()
    };
    for at in 0..count {
        if parents[at] >= 0 {
            continue;
        }
        let mut whole = line(at);
        // From the left, so that what is to the left of a hole is joined already.
        let mut holes: Vec<(Vec<[f64; 2]>, usize)> = holes_of[at]
            .iter()
            .map(|&hole| line(hole))
            .filter(|hole| hole.len() > 2)
            .map(|hole| {
                let leftmost = (0..hole.len())
                    .min_by(|&a, &b| {
                        let (a, b) = (hole[a], hole[b]);
                        a[0].total_cmp(&b[0]).then(a[1].total_cmp(&b[1]))
                    })
                    .unwrap_or(0);
                (hole, leftmost)
            })
            .collect();
        holes.sort_by(|(a, i), (b, k)| {
            let (a, b) = (a[*i], b[*k]);
            a[0].total_cmp(&b[0]).then(a[1].total_cmp(&b[1]))
        });
        for (hole, leftmost) in holes {
            let [x, y] = hole[leftmost];
            // The nearest edge to the left at this height.
            let mut best: Option<(f64, usize)> = None;
            for i in 0..whole.len() {
                let (a, b) = (whole[i], whole[(i + 1) % whole.len()]);
                if y < a[1].min(b[1]) || y > a[1].max(b[1]) {
                    continue;
                }
                let on_edge = if a[1] == b[1] {
                    // Along the ray: its nearest point that isn't beyond the hole.
                    let (low, high) = (a[0].min(b[0]), a[0].max(b[0]));
                    if low > x {
                        continue;
                    }
                    high.min(x)
                } else {
                    a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1])
                };
                if on_edge <= x && best.is_none_or(|(nearest, _)| on_edge > nearest) {
                    best = Some((on_edge, i));
                }
            }
            let Some((channel, edge)) = best else {
                return refuse("a hole lies outside the line that it is said to be in");
            };
            let mut with = Vec::with_capacity(whole.len() + hole.len() + 4);
            let mut push = |point: [f64; 2]| {
                if with.last() != Some(&point) {
                    with.push(point);
                }
            };
            whole[..=edge].iter().for_each(|&p| push(p));
            push([channel, y]);
            for i in 0..=hole.len() {
                push(hole[(leftmost + i) % hole.len()]);
            }
            push([channel, y]);
            whole[edge + 1..].iter().for_each(|&p| push(p));
            whole = with;
        }
        joined.points.extend(whole.into_iter().flatten());
        joined.offsets.push((joined.points.len() / 2) as u32);
        joined.parents.push(-1);
    }
    Ok(joined)
}

// ---------------------------------------------------------------------------------------------
// Pieces: islands and holes
// ---------------------------------------------------------------------------------------------

struct Pieces {
    /// For each voxel the number of its piece from 1, or 0.
    of: Vec<u32>,
    count: usize,
}

/// Numbers the pieces that hang together: of what is inside, or with `outside` of the rest. `flat` keeps to
/// each slice. By sides, or with `corners` by edges and corners too.
fn label_of(mask: &[u8], size: MaskSize, flat: bool, corners: bool, outside: bool) -> Pieces {
    let [columns, rows, slices] = size;
    let mut steps: Vec<[isize; 3]> = Vec::new();
    for z in -1..=1isize {
        for y in -1..=1isize {
            for x in -1..=1isize {
                let sides = x.abs() + y.abs() + z.abs();
                if sides > 0 && (corners || sides == 1) && !(flat && z != 0) {
                    steps.push([x, y, z]);
                }
            }
        }
    }
    let wanted = |at: usize| (mask[at] != 0) != outside;
    let mut of = vec![0u32; mask.len()];
    let mut count = 0;
    let mut open: Vec<usize> = Vec::new();
    for start in 0..mask.len() {
        if of[start] != 0 || !wanted(start) {
            continue;
        }
        count += 1;
        of[start] = count as u32;
        open.push(start);
        while let Some(at) = open.pop() {
            let x = (at % columns) as isize;
            let y = (at / columns % rows) as isize;
            let z = (at / columns / rows) as isize;
            for step in &steps {
                let (x, y, z) = (x + step[0], y + step[1], z + step[2]);
                if x < 0
                    || y < 0
                    || z < 0
                    || x >= columns as isize
                    || y >= rows as isize
                    || z >= slices as isize
                {
                    continue;
                }
                let next = (z as usize * rows + y as usize) * columns + x as usize;
                if of[next] == 0 && wanted(next) {
                    of[next] = count as u32;
                    open.push(next);
                }
            }
        }
    }
    Pieces { of, count }
}

fn label(mask: &[u8], size: MaskSize, flat: bool, corners: bool) -> Pieces {
    label_of(mask, size, flat, corners, false)
}

/// Which pieces [`remove_islands`] keeps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Keep {
    /// The largest one, in each slice with `flat`; the first of several that are as large.
    Largest,
    /// All of at least this many voxels.
    AtLeast(u64),
}

/// Leaves out small pieces. A piece hangs together by sides, edges and corners; with `flat` each slice is
/// looked at alone.
pub fn remove_islands(
    mask: &[u8],
    size: MaskSize,
    flat: bool,
    keep: Keep,
) -> Result<Vec<u8>, ShapeError> {
    check_mask(mask, size)?;
    let pieces = label(mask, size, flat, true);
    let mut sizes = vec![0u64; pieces.count + 1];
    let mut slice_of = vec![0usize; pieces.count + 1];
    let in_slice = (size[0] * size[1]).max(1);
    for (at, &piece) in pieces.of.iter().enumerate() {
        sizes[piece as usize] += 1;
        slice_of[piece as usize] = if flat { at / in_slice } else { 0 };
    }
    let mut kept = vec![false; pieces.count + 1];
    match keep {
        Keep::AtLeast(least) => {
            for (kept, &size) in kept.iter_mut().zip(&sizes) {
                *kept = size >= least;
            }
        }
        Keep::Largest => {
            let mut largest = vec![0usize; size[2].max(1)];
            for piece in 1..=pieces.count {
                let best = &mut largest[slice_of[piece]];
                if *best == 0 || sizes[piece] > sizes[*best] {
                    *best = piece;
                }
            }
            for piece in largest {
                kept[piece] = true;
            }
        }
    }
    kept[0] = false;
    let inside = pieces
        .of
        .iter()
        .map(|&piece| u8::from(kept[piece as usize]));
    Ok(inside.collect())
}

/// Fills what is enclosed: outside voxels that can't be reached from the border by sides. With `flat` each
/// slice is looked at alone, so a tunnel is filled too. Holes of more than `most` voxels stay.
pub fn fill_holes(
    mask: &[u8],
    size: MaskSize,
    flat: bool,
    most: Option<u64>,
) -> Result<Vec<u8>, ShapeError> {
    check_mask(mask, size)?;
    let [columns, rows, slices] = size;
    let pieces = label_of(mask, size, flat, false, true);
    let mut open = vec![false; pieces.count + 1];
    let mut sizes = vec![0u64; pieces.count + 1];
    for (at, &piece) in pieces.of.iter().enumerate() {
        let (x, y, z) = (at % columns, at / columns % rows, at / columns / rows);
        let border = x == 0
            || y == 0
            || x + 1 == columns
            || y + 1 == rows
            || !flat && (z == 0 || z + 1 == slices);
        sizes[piece as usize] += 1;
        open[piece as usize] |= border;
    }
    let filled = |piece: usize| !open[piece] && most.is_none_or(|most| sizes[piece] <= most);
    let inside = pieces
        .of
        .iter()
        .map(|&piece| u8::from(piece == 0 || filled(piece as usize)));
    Ok(inside.collect())
}

// ---------------------------------------------------------------------------------------------
// Smoothing
// ---------------------------------------------------------------------------------------------

/// Rounds the shape off: blurs it with a Gaussian of `sigma` voxels along each axis and takes what is at
/// least half inside. An axis of 0 is left alone, which is how a slice stays by itself. The border
/// goes on outside as it is. Thin parts vanish.
pub fn smooth_mask(mask: &[u8], size: MaskSize, sigma: [f64; 3]) -> Result<Vec<u8>, ShapeError> {
    check_mask(mask, size)?;
    if sigma.iter().any(|&s| !(0.0..=100.0).contains(&s)) {
        return refuse("the smoothing must be 0 to 100 voxels along each axis");
    }
    const ONE: u32 = 65535;
    let mut values: Vec<u16> = mask
        .iter()
        .map(|&v| if v != 0 { ONE as u16 } else { 0 })
        .collect();
    let strides = [1, size[0], size[0] * size[1]];
    for axis in 0..3 {
        if sigma[axis] == 0.0 || size[axis] < 2 {
            continue;
        }
        let weights = gaussian(sigma[axis]);
        let reach = weights.len() - 1;
        let (length, stride) = (size[axis], strides[axis]);
        let mut line = vec![0u32; length + 2 * reach];
        for start in 0..values.len() {
            // The first voxel of each line along the axis.
            if start / stride % length != 0 {
                continue;
            }
            for i in 0..length {
                line[reach + i] = u32::from(values[start + i * stride]);
            }
            let (first, last) = (line[reach], line[reach + length - 1]);
            line[..reach].fill(first);
            line[reach + length..].fill(last);
            for i in 0..length {
                let at = reach + i;
                let mut sum = u64::from(line[at]) * u64::from(weights[0]);
                for (k, &weight) in weights.iter().enumerate().skip(1) {
                    sum += u64::from(line[at - k] + line[at + k]) * u64::from(weight);
                }
                values[start + i * stride] = ((sum + (1 << 23)) >> 24) as u16;
            }
        }
    }
    Ok(values
        .into_iter()
        .map(|v| u8::from(u32::from(v) * 2 >= ONE))
        .collect())
}

/// The middle and one side of a Gaussian, in whole numbers that add up to 2^24 with both sides.
fn gaussian(sigma: f64) -> Vec<u32> {
    let reach = (3.0 * sigma).ceil() as usize;
    let bell: Vec<f64> = (0..=reach)
        .map(|i| (-0.5 * (i as f64 / sigma).powi(2)).exp())
        .collect();
    let sum = bell[0] + 2.0 * bell[1..].iter().sum::<f64>();
    let mut weights: Vec<u32> = bell
        .iter()
        // Rounded coarsely first, so that the last digit of `exp` can't matter.
        .map(|v| ((v / sum * f64::from(1 << 16)).round() as u32) << 8)
        .collect();
    let sides: u32 = weights[1..].iter().sum();
    weights[0] = (1 << 24) - 2 * sides;
    weights
}

// ---------------------------------------------------------------------------------------------
// Between slices
// ---------------------------------------------------------------------------------------------

/// How far each pixel is from the edge of the shape: greater than 0 inside. `step` is a pixel's width and
/// height.
fn signed_distance(slice: &[u8], columns: usize, rows: usize, step: [f64; 2]) -> Vec<f64> {
    let to_inside = squared_distance(slice, columns, rows, step, true);
    let to_outside = squared_distance(slice, columns, rows, step, false);
    let half = 0.5 * step[0].min(step[1]);
    to_inside
        .into_iter()
        .zip(to_outside)
        .map(|(inside, outside)| {
            if inside == 0.0 {
                outside.sqrt() - half
            } else {
                half - inside.sqrt()
            }
        })
        .collect()
}

/// The squared distance to the nearest pixel that is inside, or outside; beyond the image all is outside.
fn squared_distance(
    slice: &[u8],
    columns: usize,
    rows: usize,
    step: [f64; 2],
    to_inside: bool,
) -> Vec<f64> {
    const FAR: f64 = 1e30;
    // Along the columns first, with one row and column of margin.
    let (wide, high) = (columns + 2, rows + 2);
    let mut distance = vec![if to_inside { FAR } else { 0.0 }; wide * high];
    for (y, row) in slice.chunks_exact(columns).enumerate() {
        for (x, &value) in row.iter().enumerate() {
            let target = (value != 0) == to_inside;
            distance[(y + 1) * wide + x + 1] = if target { 0.0 } else { FAR };
        }
    }
    let mut line = Vec::new();
    let mut found = Vec::new();
    for x in 0..wide {
        line.clear();
        line.extend((0..high).map(|y| distance[y * wide + x]));
        nearest(&line, step[1], &mut found);
        for y in 0..high {
            distance[y * wide + x] = found[y];
        }
    }
    for row in distance.chunks_exact_mut(wide) {
        nearest(row, step[0], &mut found);
        row.copy_from_slice(&found);
    }
    (0..rows)
        .flat_map(|y| {
            let start = (y + 1) * wide + 1;
            start..start + columns
        })
        .map(|at| distance[at])
        .collect()
}

/// The lowest of the parabolas that stand on `heights` (Felzenszwalb and Huttenlocher).
fn nearest(heights: &[f64], step: f64, found: &mut Vec<f64>) {
    let square = step * step;
    let mut standing: Vec<(usize, f64)> = Vec::with_capacity(heights.len());
    for (q, &height) in heights.iter().enumerate() {
        if height >= 1e29 {
            continue;
        }
        let from = loop {
            let Some(&(p, start)) = standing.last() else {
                break f64::NEG_INFINITY;
            };
            let (a, b) = (p as f64, q as f64);
            let meet =
                ((height / square + b * b) - (heights[p] / square + a * a)) / (2.0 * (b - a));
            if meet > start {
                break meet;
            }
            standing.pop();
        };
        standing.push((q, from));
    }
    found.clear();
    let mut k = 0;
    for x in 0..heights.len() {
        while k + 1 < standing.len() && standing[k + 1].1 < x as f64 {
            k += 1;
        }
        found.push(standing.get(k).map_or(1e30, |&(p, _)| {
            let away = x as f64 - p as f64;
            away * away * square + heights[p]
        }));
    }
}

/// Fills empty slices that lie between two with something on them: their outlines go over into each other,
/// by the distance to the edge. `step` is a pixel's width and height, `heights` where each slice lies, in
/// rising or falling order. Two shapes that don't touch when laid over each other are first moved onto each other, so that a
/// slanting vessel doesn't break off. Slices that hold something stay as they are.
pub fn interpolate_slices(
    mask: &[u8],
    size: MaskSize,
    step: [f64; 2],
    heights: &[f64],
) -> Result<Vec<u8>, ShapeError> {
    check_mask(mask, size)?;
    let [columns, rows, slices] = size;
    if !step.iter().all(|&s| s.is_finite() && s > 0.0) {
        return refuse("a pixel's width and height must be greater than 0");
    }
    if heights.len() != slices {
        return refuse(format!(
            "there are {} heights for {slices} slices",
            heights.len()
        ));
    }
    let rises = heights.windows(2).all(|h| h[0] < h[1]);
    let falls = heights.windows(2).all(|h| h[0] > h[1]);
    if slices > 1 && !rises && !falls || heights.iter().any(|h| !h.is_finite()) {
        return refuse("the slices' heights must rise or fall");
    }
    let mut out: Vec<u8> = mask.iter().map(|&v| u8::from(v != 0)).collect();
    let area = columns * rows;
    if area == 0 {
        return Ok(out);
    }
    let holds = |z: usize| mask[z * area..(z + 1) * area].iter().any(|&v| v != 0);
    let full: Vec<usize> = (0..slices).filter(|&z| holds(z)).collect();
    for pair in full.windows(2) {
        let (below, above) = (pair[0], pair[1]);
        if above == below + 1 {
            continue;
        }
        let a = &mask[below * area..(below + 1) * area];
        let b = &mask[above * area..(above + 1) * area];
        // How far the second shape lies from the first, in whole pixels.
        let apart = if a.iter().zip(b).any(|(&a, &b)| a != 0 && b != 0) {
            [0, 0]
        } else {
            let (a, b) = (centre(a, columns), centre(b, columns));
            [
                (b[0] - a[0]).round() as isize,
                (b[1] - a[1]).round() as isize,
            ]
        };
        // Room for both when they are moved.
        let room = [
            columns + 2 * apart[0].unsigned_abs(),
            rows + 2 * apart[1].unsigned_abs(),
        ];
        let [left, top] = apart.map(isize::unsigned_abs);
        let placed = |slice: &[u8], by: [isize; 2]| {
            let mut wide = vec![0u8; room[0] * room[1]];
            for (at, &value) in slice.iter().enumerate() {
                if value != 0 {
                    let x = (at % columns + left) as isize - by[0];
                    let y = (at / columns + top) as isize - by[1];
                    wide[y as usize * room[0] + x as usize] = 1;
                }
            }
            signed_distance(&wide, room[0], room[1], step)
        };
        let first = placed(a, [0, 0]);
        let second = placed(b, apart);
        for z in below + 1..above {
            let part = (heights[z] - heights[below]) / (heights[above] - heights[below]);
            let moved = apart.map(|v| (v as f64 * part).round() as isize);
            for (at, (&a, &b)) in first.iter().zip(&second).enumerate() {
                if a + (b - a) * part <= 0.0 {
                    continue;
                }
                let x = (at % room[0]) as isize - left as isize + moved[0];
                let y = (at / room[0]) as isize - top as isize + moved[1];
                if x >= 0 && y >= 0 && (x as usize) < columns && (y as usize) < rows {
                    out[z * area + y as usize * columns + x as usize] = 1;
                }
            }
        }
    }
    Ok(out)
}

fn centre(slice: &[u8], columns: usize) -> [f64; 2] {
    let (mut x, mut y, mut n) = (0u64, 0u64, 0u64);
    for (at, _) in slice.iter().enumerate().filter(|(_, &v)| v != 0) {
        x += (at % columns) as u64;
        y += (at / columns) as u64;
        n += 1;
    }
    [x as f64 / n.max(1) as f64, y as f64 / n.max(1) as f64]
}

// ---------------------------------------------------------------------------------------------
// A surface
// ---------------------------------------------------------------------------------------------

/// A closed surface of triangles whose fronts face outwards.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Mesh {
    /// x, y and z of every corner.
    pub positions: Vec<f32>,
    /// Three corners each, counted from 0; anticlockwise as seen from outside.
    pub triangles: Vec<u32>,
}

impl Mesh {
    fn corner(&self, at: u32) -> [f64; 3] {
        let at = at as usize * 3;
        [0, 1, 2].map(|i| f64::from(self.positions[at + i]))
    }

    /// The volume inside, in cubic units of the positions.
    pub fn volume(&self) -> f64 {
        self.triangles
            .chunks_exact(3)
            .map(|t| {
                let [a, b, c] = [0, 1, 2].map(|i| self.corner(t[i]));
                dot(a, cross(b, c)) / 6.0
            })
            .sum()
    }

    /// The size of the surface, in square units of the positions.
    pub fn area(&self) -> f64 {
        self.triangles
            .chunks_exact(3)
            .map(|t| {
                let [a, b, c] = [0, 1, 2].map(|i| self.corner(t[i]));
                let normal = cross(minus(b, a), minus(c, a));
                dot(normal, normal).sqrt() / 2.0
            })
            .sum()
    }
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn minus(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

/// The corners of a cube are numbered x + 2y + 4z. Its edges: from which corner, along which axis.
const EDGES: [(usize, usize); 12] = [
    (0, 0),
    (2, 0),
    (4, 0),
    (6, 0),
    (0, 1),
    (1, 1),
    (4, 1),
    (5, 1),
    (0, 2),
    (1, 2),
    (2, 2),
    (3, 2),
];

/// Cuts a ring into triangles, with as few cuts between edges of one side (`is_bad`) as can be: the cube
/// beyond that side may make the same cut, and four triangles would meet there. How many there are, and the
/// triangles, the other way round than the ring.
fn cut_ring(ring: &[u8], is_bad: &dyn Fn(u8, u8) -> bool) -> (usize, Vec<[u8; 3]>) {
    let last = ring.len() - 1;
    // The triangle on the line from the last to the first has one of the others for its third corner.
    let ways = (1..last).map(|at| {
        let mut bad = 0;
        let mut triangles = vec![[ring[0], ring[last], ring[at]]];
        for part in [&ring[..=at], &ring[at..]] {
            if part.len() > 2 {
                let (more, own) = cut_ring(part, is_bad);
                bad += more + usize::from(is_bad(part[0], part[part.len() - 1]));
                triangles.extend(own);
            }
        }
        (bad, triangles)
    });
    ways.min_by_key(|(bad, _)| *bad).unwrap_or_default()
}

/// For each of the 256 ways that a cube's corners can be inside, its triangles as edges.
///
/// Worked out instead of typed in: on each side of the cube the surface runs so that corners which are
/// inside stay apart when they only face each other. That depends on the side alone, so two cubes that
/// share one agree, and the surface closes.
fn cube_table() -> Vec<Vec<[u8; 3]>> {
    let edge_between = |a: usize, b: usize| {
        let (low, high) = (a.min(b), a.max(b));
        let axis = (high - low).trailing_zeros() as usize;
        EDGES.iter().position(|&e| e == (low, axis)).unwrap_or(0) as u8
    };
    // The corners of each side in a ring, anticlockwise as seen from outside.
    const SIDES: [[usize; 4]; 6] = [
        [0, 4, 6, 2],
        [1, 3, 7, 5],
        [0, 1, 5, 4],
        [2, 6, 7, 3],
        [0, 2, 3, 1],
        [4, 5, 7, 6],
    ];
    let corners = |edge: u8| {
        let (low, axis) = EDGES[edge as usize];
        [low, low | 1 << axis]
    };
    let shares_side = |a: u8, b: u8| {
        let has = |side: &[usize; 4], edge: u8| corners(edge).iter().all(|at| side.contains(at));
        SIDES.iter().any(|side| has(side, a) && has(side, b))
    };
    (0..256usize)
        .map(|case| {
            let inside = |corner: usize| case >> corner & 1 == 1;
            // From edge to edge, with the inside to the left as seen from outside the cube.
            let mut next = [None; 12];
            for side in SIDES {
                for i in 0..4 {
                    let (from, to) = (side[i], side[(i + 1) % 4]);
                    if !inside(from) || inside(to) {
                        continue;
                    }
                    // The line that cuts this run of inside corners off: back to where it begins.
                    let mut k = i;
                    while inside(side[(k + 3) % 4]) {
                        k = (k + 3) % 4;
                    }
                    let start = edge_between(side[(k + 3) % 4], side[k]);
                    next[edge_between(from, to) as usize] = Some(start);
                }
            }
            let mut triangles = Vec::new();
            for first in 0..12 {
                let mut ring: Vec<u8> = Vec::new();
                let mut at = first;
                while let Some(to) = next[at].take() {
                    ring.push(at as u8);
                    at = to as usize;
                }
                if ring.len() > 2 {
                    triangles.extend(cut_ring(&ring, &|a, b| shares_side(a, b)).1);
                }
            }
            triangles
        })
        .collect()
}

/// Makes the closed surface of a mask, halfway between the centres of voxels inside and outside; what is
/// beyond the mask is outside. `to_patient` takes the index of a voxel (its centre) to a place, three rows of
/// four numbers. `smoothing` rounds the steps off that many times without shrinking the shape (Taubin):
/// 0 leaves them, 10 is enough for most.
pub fn mask_to_mesh(
    mask: &[u8],
    size: MaskSize,
    to_patient: &[[f64; 4]; 3],
    smoothing: u32,
) -> Result<Mesh, ShapeError> {
    check_mask(mask, size)?;
    if to_patient.iter().flatten().any(|v| !v.is_finite()) {
        return refuse("the way to the patient isn't made of numbers");
    }
    if smoothing > 1000 {
        return refuse("a mesh is smoothed 1000 times at most");
    }
    let [columns, rows, _] = size;
    let axis = |i: usize| [0, 1, 2].map(|r| to_patient[r][i]);
    let turned = dot(axis(0), cross(axis(1), axis(2)));
    if turned == 0.0 {
        return refuse("the way to the patient doesn't span a volume");
    }
    // Only where there is something.
    let mut low = [usize::MAX; 3];
    let mut high = [0; 3];
    for (at, _) in mask.iter().enumerate().filter(|(_, &v)| v != 0) {
        let place = [at % columns, at / columns % rows, at / columns / rows];
        for i in 0..3 {
            low[i] = low[i].min(place[i]);
            high[i] = high[i].max(place[i]);
        }
    }
    if low[0] == usize::MAX {
        return Ok(Mesh::default());
    }
    let inside = |x: usize, y: usize, z: usize| {
        // Counted from one before `low`.
        let place = [x + low[0], y + low[1], z + low[2]];
        (0..3).all(|i| place[i] > low[i] && place[i] <= high[i] + 1)
            && mask[((place[2] - 1) * rows + place[1] - 1) * columns + place[0] - 1] != 0
    };
    let cubes = [0, 1, 2].map(|i| high[i] - low[i] + 2);
    let (wide, tall) = (cubes[0] + 1, cubes[1] + 1);
    let table = cube_table();
    const NONE: u32 = u32::MAX;
    // The corner on each edge that begins in this layer and the next, by axis.
    let layer = || vec![[NONE; 3]; wide * tall];
    let mut layers = [layer(), layer()];
    let mut places: Vec<[f64; 3]> = Vec::new();
    let mut triangles: Vec<u32> = Vec::new();
    for z in 0..cubes[2] {
        for y in 0..cubes[1] {
            let mut left = 0;
            for x in 0..cubes[0] {
                // The four corners with the lower x were the higher ones of the last cube.
                let mut case = if x == 0 { 0 } else { left };
                for corner in [1, 3, 5, 7] {
                    let is_in = inside(x + 1, y + (corner >> 1 & 1), z + (corner >> 2));
                    case |= usize::from(is_in) << corner;
                }
                left = (case >> 1) & 0b0101_0101;
                for triangle in &table[case] {
                    for &edge in triangle {
                        let (corner, along) = EDGES[edge as usize];
                        let at = [x + (corner & 1), y + (corner >> 1 & 1)];
                        let slot = &mut layers[corner >> 2][at[1] * wide + at[0]][along];
                        if *slot == NONE {
                            *slot = places.len() as u32;
                            let mut place = [
                                (at[0] + low[0]) as f64 - 1.0,
                                (at[1] + low[1]) as f64 - 1.0,
                                (z + (corner >> 2) + low[2]) as f64 - 1.0,
                            ];
                            place[along] += 0.5;
                            places.push(place);
                        }
                        triangles.push(*slot);
                    }
                }
            }
        }
        layers.swap(0, 1);
        layers[1].fill([NONE; 3]);
        if places.len() >= 1 << 31 {
            return refuse("the surface has too many corners");
        }
    }
    for place in &mut places {
        *place = [0, 1, 2].map(|r| {
            let [a, b, c, d] = to_patient[r];
            a * place[0] + b * place[1] + c * place[2] + d
        });
    }
    if turned < 0.0 {
        triangles.chunks_exact_mut(3).for_each(|t| t.swap(1, 2));
    }
    for _ in 0..smoothing {
        relax(&mut places, &triangles, 0.5);
        relax(&mut places, &triangles, -0.53);
    }
    Ok(Mesh {
        positions: places.iter().flatten().map(|&v| v as f32).collect(),
        triangles,
    })
}

/// Moves every corner by `share` of the way to the middle of its neighbours.
fn relax(places: &mut [[f64; 3]], triangles: &[u32], share: f64) {
    let mut sums = vec![([0.0; 3], 0u32); places.len()];
    for t in triangles.chunks_exact(3) {
        // Each edge is in two triangles, once in each direction.
        for (from, to) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
            let neighbour = places[to as usize];
            let (sum, count) = &mut sums[from as usize];
            for i in 0..3 {
                sum[i] += neighbour[i];
            }
            *count += 1;
        }
    }
    for (place, (sum, count)) in places.iter_mut().zip(sums) {
        if count > 0 {
            for i in 0..3 {
                place[i] += share * (sum[i] / f64::from(count) - place[i]);
            }
        }
    }
}
