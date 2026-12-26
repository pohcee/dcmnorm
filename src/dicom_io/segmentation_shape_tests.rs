//! Outlines, clean-up, the slices in between and surfaces: against slow and obvious ways of saying the same.

use std::collections::HashMap;

use super::segmentation::shapes::*;

/// The same numbers every time.
struct Random(u64);

impl Random {
    fn next(&mut self, below: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (self.0 >> 33) % below
    }
}

fn picture(rows: &[&str]) -> (Vec<u8>, usize, usize) {
    let mask = rows.iter().flat_map(|row| row.bytes());
    let mask = mask.map(|b| u8::from(b == b'#')).collect();
    (mask, rows[0].len(), rows.len())
}

fn noise(random: &mut Random, count: usize, percent: u64) -> Vec<u8> {
    (0..count)
        .map(|_| u8::from(random.next(100) < percent))
        .collect()
}

fn area_of(line: &[f64]) -> f64 {
    let n = line.len() / 2;
    (0..n)
        .map(|i| {
            let k = (i + 1) % n;
            line[2 * i] * line[2 * k + 1] - line[2 * k] * line[2 * i + 1]
        })
        .sum::<f64>()
        / 2.0
}

fn line(contours: &Contours, at: usize) -> &[f64] {
    &contours.points[contours.offsets[at] as usize * 2..contours.offsets[at + 1] as usize * 2]
}

#[test]
fn outlines_run_along_the_pixels() {
    let (mask, columns, rows) = picture(&[
        ".......", //
        ".####..", //
        ".#..#.#", //
        ".####..",
    ]);
    let found = mask_to_contours(&mask, columns, rows).unwrap();
    assert_eq!(found.parents, [-1, 0, -1]);
    assert_eq!(line(&found, 0), [5.0, 1.0, 5.0, 4.0, 1.0, 4.0, 1.0, 1.0]);
    assert_eq!(area_of(line(&found, 0)), 12.0);
    assert_eq!(area_of(line(&found, 1)), -2.0);
    assert_eq!(line(&found, 2).len(), 8);

    // Pixels that touch at a corner stay two shapes, and what they enclose isn't a hole.
    let (mask, columns, rows) = picture(&["#.", ".#"]);
    let found = mask_to_contours(&mask, columns, rows).unwrap();
    assert_eq!(found.parents, [-1, -1]);
    let (mask, columns, rows) = picture(&[
        "###.", //
        "#.#.", //
        "##.#",
    ]);
    let found = mask_to_contours(&mask, columns, rows).unwrap();
    assert_eq!(found.parents, [-1, -1]);

    // A hole in an island in a hole.
    let (mask, columns, rows) = picture(&[
        "#######", //
        "#.....#", //
        "#.###.#", //
        "#.#.#.#", //
        "#.###.#", //
        "#.....#", //
        "#######",
    ]);
    let found = mask_to_contours(&mask, columns, rows).unwrap();
    assert_eq!(found.parents, [-1, 0, -1, 2]);
}

#[test]
fn a_mask_comes_back_from_its_outlines() {
    let mut random = Random(1);
    for round in 0..400 {
        let columns = 1 + random.next(35) as usize;
        let rows = 1 + random.next(33) as usize;
        let mask = noise(&mut random, columns * rows, [0, 30, 50, 75, 100][round % 5]);
        let lines = mask_to_contours(&mask, columns, rows).unwrap();
        let back = contours_to_mask(&lines.points, &lines.offsets, columns, rows).unwrap();
        assert_eq!(back, mask, "{columns} x {rows}");
        // One area each: outer lines count up, holes down.
        let area: f64 = (0..lines.parents.len())
            .map(|at| {
                let area = area_of(line(&lines, at));
                assert_eq!(area > 0.0, lines.parents[at] < 0);
                area
            })
            .sum();
        assert_eq!(area, mask.iter().map(|&v| f64::from(v)).sum::<f64>());

        // With channels in place of holes: one line for each piece, and the same mask.
        let joined = join_holes(&lines.points, &lines.offsets, &lines.parents).unwrap();
        let outer = lines.parents.iter().filter(|&&p| p < 0).count();
        assert_eq!(joined.parents, vec![-1; outer]);
        let back = contours_to_mask(&joined.points, &joined.offsets, columns, rows).unwrap();
        assert_eq!(back, mask, "{columns} x {rows}, joined");
    }
}

/// Whether the centre is inside, one pixel at a time.
fn even_odd(points: &[f64], offsets: &[u32], x: f64, y: f64) -> bool {
    let mut inside = false;
    for at in offsets.windows(2) {
        let line = &points[at[0] as usize * 2..at[1] as usize * 2];
        let n = line.len() / 2;
        for i in 0..n {
            let k = (i + 1) % n;
            let (mut a, mut b) = (
                [line[2 * i], line[2 * i + 1]],
                [line[2 * k], line[2 * k + 1]],
            );
            if a[1] > b[1] {
                (a, b) = (b, a);
            }
            if a[1] <= y && y < b[1] {
                let at = a[0] + (y - a[1]) * ((b[0] - a[0]) / (b[1] - a[1]));
                inside ^= at <= x;
            }
        }
    }
    inside
}

#[test]
fn lines_are_filled_by_the_centres() {
    let mut random = Random(7);
    for _ in 0..300 {
        // Also partly outside, crossing itself, and with corners right on the centres.
        let mut points = Vec::new();
        let mut offsets = vec![0u32];
        for _ in 0..1 + random.next(3) {
            for _ in 0..3 + random.next(6) {
                points.push(random.next(160) as f64 / 4.0 - 4.0);
                points.push(random.next(150) as f64 / 4.0 - 3.0);
            }
            offsets.push((points.len() / 2) as u32);
        }
        let mask = contours_to_mask(&points, &offsets, 35, 33).unwrap();
        for (at, &value) in mask.iter().enumerate() {
            let (x, y) = ((at % 35) as f64 + 0.5, (at / 35) as f64 + 0.5);
            assert_eq!(value != 0, even_odd(&points, &offsets, x, y), "{x} {y}");
        }
    }
    // An edge through the centres belongs to the shape to its right or below; two that share it leave
    // nothing out and take nothing twice.
    let square = |x: f64, y: f64| [x, y, x + 2.0, y, x + 2.0, y + 2.0, x, y + 2.0];
    let mask = contours_to_mask(&square(0.5, 0.5), &[0, 4], 4, 4).unwrap();
    assert_eq!(mask, picture(&["##..", "##..", "....", "...."]).0);
    let both: Vec<f64> = square(0.5, 0.5)
        .into_iter()
        .chain(square(2.5, 0.5))
        .collect();
    let mask = contours_to_mask(&both, &[0, 4, 8], 5, 3).unwrap();
    assert_eq!(mask, picture(&["####.", "####.", "....."]).0);
    // Points and lines hold nothing.
    let mask = contours_to_mask(&[1.0, 1.0, 3.0, 3.0], &[0, 2], 4, 4).unwrap();
    assert!(mask.iter().all(|&v| v == 0));
    assert_eq!(contours_to_mask(&[], &[], 2, 2).unwrap(), [0; 4]);
}

#[test]
fn small_pieces_and_holes_go() {
    let (mask, columns, rows) = picture(&[
        "##...#", //
        "##....", //
        "..#...", //
        "....##",
    ]);
    let size = [columns, rows, 1];
    let largest = remove_islands(&mask, size, true, Keep::Largest).unwrap();
    let wanted = picture(&["##....", "##....", "..#...", "......"]).0;
    assert_eq!(largest, wanted);
    let two = remove_islands(&mask, size, true, Keep::AtLeast(2)).unwrap();
    assert_eq!(two.iter().filter(|&&v| v != 0).count(), 7);

    // Two slices: the piece above hangs on to the one below only when it is seen as a whole.
    let above = picture(&["......", "......", "......", "....#."]).0;
    let both = [mask.clone(), above].concat();
    let size = [columns, rows, 2];
    let count = |mask: Vec<u8>| mask.iter().filter(|&&v| v != 0).count();
    let whole = remove_islands(&both, size, false, Keep::AtLeast(3)).unwrap();
    assert_eq!(count(whole), 8);
    let flat = remove_islands(&both, size, true, Keep::AtLeast(3)).unwrap();
    assert_eq!(count(flat), 5);
    let flat = remove_islands(&both, size, true, Keep::Largest).unwrap();
    assert_eq!(count(flat), 6);

    // Open at a corner is closed: outside pixels hang together by sides.
    let (mask, columns, rows) = picture(&[
        "####.", //
        "#..#.", //
        "#..#.", //
        "###..",
    ]);
    let filled = fill_holes(&mask, [columns, rows, 1], true, None).unwrap();
    assert_eq!(count(filled), 15);
    assert_eq!(
        fill_holes(&mask, [columns, rows, 1], true, Some(3)).unwrap(),
        mask
    );
    // A tube is open at its ends, but closed in each slice; as a flat volume all is border.
    let tube = mask.repeat(3);
    let size = [columns, rows, 3];
    assert_eq!(fill_holes(&tube, size, false, None).unwrap(), tube);
    assert_eq!(count(fill_holes(&tube, size, true, None).unwrap()), 45);
}

fn ball(size: MaskSize, centre: [f64; 3], step: [f64; 3], radius: f64) -> Vec<u8> {
    let [columns, rows, slices] = size;
    (0..columns * rows * slices)
        .map(|at| {
            let place = [at % columns, at / columns % rows, at / columns / rows];
            let away: f64 = (0..3)
                .map(|i| ((place[i] as f64 - centre[i]) * step[i]).powi(2))
                .sum();
            u8::from(away <= radius * radius)
        })
        .collect()
}

#[test]
fn smoothing_rounds_off_and_keeps_the_size() {
    let size = [35, 33, 31];
    let mut random = Random(3);
    let ball = ball(size, [17.0, 16.0, 15.0], [1.0; 3], 10.0);
    // Ragged at its edge.
    let ragged: Vec<u8> = ball
        .iter()
        .map(|&v| if random.next(12) == 0 { 1 - v } else { v })
        .collect();
    let smooth = smooth_mask(&ragged, size, [1.2; 3]).unwrap();
    let wrong = smooth.iter().zip(&ball).filter(|(a, b)| a != b).count();
    let whole = ball.iter().filter(|&&v| v != 0).count();
    assert!(wrong * 20 < whole, "{wrong} of {whole}");
    // Slice by slice, and nothing at all.
    let flat = smooth_mask(&ragged, size, [1.2, 1.2, 0.0]).unwrap();
    let one = smooth_mask(
        &ragged[33 * 35 * 9..33 * 35 * 10],
        [35, 33, 1],
        [1.2, 1.2, 0.0],
    )
    .unwrap();
    assert_eq!(flat[33 * 35 * 9..33 * 35 * 10], one);
    assert_eq!(smooth_mask(&ragged, size, [0.0; 3]).unwrap(), ragged);
    // All inside stays so, at the border too.
    assert_eq!(
        smooth_mask(&[1; 60], [5, 4, 3], [2.0; 3]).unwrap(),
        vec![1; 60]
    );
    assert!(smooth_mask(&ball, size, [-1.0; 3]).is_err());
}

#[test]
fn slices_in_between_go_over_into_each_other() {
    let size = [41, 39, 9];
    let area = 41 * 39;
    let disc = |x: f64, y: f64, radius: f64| {
        let step = [0.5, 0.8, 1.0];
        ball([41, 39, 1], [x, y, 0.0], step, radius)
    };
    let count = |slice: &[u8]| slice.iter().filter(|&&v| v != 0).count() as f64;
    // Radius 4 to 8 mm: in the middle 6.
    let mut mask = vec![0; area * 9];
    mask[area..2 * area].copy_from_slice(&disc(20.0, 19.0, 4.0));
    mask[7 * area..8 * area].copy_from_slice(&disc(20.0, 19.0, 8.0));
    let heights: Vec<f64> = (0..9).map(|z| 10.0 - 2.5 * f64::from(z)).collect();
    let filled = interpolate_slices(&mask, size, [0.5, 0.8], &heights).unwrap();
    let slice = |z: usize| &filled[z * area..(z + 1) * area];
    assert_eq!(count(slice(0)) + count(slice(8)), 0.0);
    assert_eq!(slice(1), &mask[area..2 * area]);
    let middle = count(slice(4)) * 0.4;
    let wanted = std::f64::consts::PI * 36.0;
    assert!((middle / wanted - 1.0).abs() < 0.05, "{middle} {wanted}");
    for z in 1..7 {
        assert!(count(slice(z)) <= count(slice(z + 1)), "{z}");
    }

    // Unevenly spaced: the slice nearest to the first looks like it.
    let near = [0.0, 1.0, 1.1, 2.0, 3.0, 4.0, 5.0, 20.0, 21.0];
    let uneven = interpolate_slices(&mask, size, [0.5, 0.8], &near).unwrap();
    assert!(count(&uneven[2 * area..3 * area]) < count(slice(2)));

    // A slanting vessel: nothing in common, and still one of the same size on the way.
    let mut mask = vec![0; area * 9];
    mask[..area].copy_from_slice(&disc(6.0, 6.0, 2.0));
    mask[8 * area..].copy_from_slice(&disc(34.0, 32.0, 2.0));
    let filled = interpolate_slices(&mask, size, [0.5, 0.8], &heights).unwrap();
    assert_eq!(filled[4 * area..5 * area], disc(20.0, 19.0, 2.0));
    for z in 0..9 {
        assert!(count(&filled[z * area..(z + 1) * area]) > 25.0, "{z}");
    }
    let wrong = interpolate_slices(&mask, size, [0.5, 0.8], &[0.0; 9]);
    assert!(wrong.unwrap_err().to_string().contains("rise or fall"));
}

/// Every edge is walked once in each direction, or as often in both.
fn assert_closed(mesh: &Mesh) {
    let mut edges: HashMap<(u32, u32), i32> = HashMap::new();
    for t in mesh.triangles.chunks_exact(3) {
        assert!(t[0] != t[1] && t[1] != t[2] && t[2] != t[0]);
        for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
            *edges.entry((a.min(b), a.max(b))).or_default() += if a < b { 1 } else { -1 };
        }
    }
    assert!(edges.values().all(|&n| n == 0));
}

/// How many triangles meet at an edge at most.
fn most_at_an_edge(mesh: &Mesh) -> usize {
    let mut edges: HashMap<(u32, u32), usize> = HashMap::new();
    for t in mesh.triangles.chunks_exact(3) {
        for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
            *edges.entry((a.min(b), a.max(b))).or_default() += 1;
        }
    }
    edges.into_values().max().unwrap_or(0)
}

const UNIT: [[f64; 4]; 3] = [
    [1.0, 0.0, 0.0, 0.0],
    [0.0, 1.0, 0.0, 0.0],
    [0.0, 0.0, 1.0, 0.0],
];

#[test]
fn a_surface_is_closed_whatever_the_mask() {
    let mut random = Random(5);
    for round in 0..60u32 {
        let size = [2, 3, 4].map(|n| n + random.next(6) as usize);
        let count = size.iter().product();
        let mask = noise(&mut random, count, [15, 40, 60, 90][round as usize % 4]);
        let mesh = mask_to_mesh(&mask, size, &UNIT, round % 3).unwrap();
        assert_closed(&mesh);
        assert!(most_at_an_edge(&mesh) <= 2);
        if round % 3 == 0 {
            assert!(mesh.volume() > 0.0 || mask.iter().all(|&v| v == 0));
        }
    }
    // One voxel is an eight-sided body with corners half a step away.
    let mut one = vec![0; 27];
    one[13] = 1;
    let mesh = mask_to_mesh(&one, [3, 3, 3], &UNIT, 0).unwrap();
    assert_eq!((mesh.positions.len(), mesh.triangles.len()), (18, 24));
    assert!((mesh.volume() - 1.0 / 6.0).abs() < 1e-6);
    let middle: f32 = mesh.positions.iter().sum::<f32>() / 18.0;
    assert_eq!(middle, 1.0);
    // It closes at the mask's border, too.
    let full = mask_to_mesh(&[1; 24], [2, 3, 4], &UNIT, 0).unwrap();
    assert_closed(&full);
    assert!(full.volume() > 20.0 && full.volume() < 24.0);
    let empty = mask_to_mesh(&[0; 24], [2, 3, 4], &UNIT, 3).unwrap();
    assert_eq!(empty, Mesh::default());
}

#[test]
fn the_surface_of_a_ball_has_its_volume() {
    let size = [51, 49, 27];
    let step = [0.8, 0.9, 1.5];
    let mask = ball(size, [25.0, 24.0, 13.0], step, 15.0);
    let voxels = mask.iter().filter(|&&v| v != 0).count() as f64 * step[0] * step[1] * step[2];
    let (volume, area) = (
        4.0 / 3.0 * std::f64::consts::PI * 3375.0,
        4.0 * std::f64::consts::PI * 225.0,
    );
    let (c, s) = (0.3f64.cos(), 0.3f64.sin());
    for mirror in [1.0, -1.0] {
        // Turned about z, moved, and once with the slices running the other way.
        let way = [
            [c * step[0], -s * step[1], 0.0, 40.0],
            [s * step[0], c * step[1], 0.0, -7.0],
            [0.0, 0.0, mirror * step[2], 100.0],
        ];
        let rough = mask_to_mesh(&mask, size, &way, 0).unwrap();
        assert_closed(&rough);
        assert!(
            (rough.volume() / voxels - 1.0).abs() < 0.01,
            "{} of {voxels}",
            rough.volume()
        );
        let mesh = mask_to_mesh(&mask, size, &way, 10).unwrap();
        assert_closed(&mesh);
        assert!(
            (mesh.volume() / volume - 1.0).abs() < 0.02,
            "{} of {volume}",
            mesh.volume()
        );
        assert!(
            (mesh.area() / area - 1.0).abs() < 0.03,
            "{} of {area}",
            mesh.area()
        );
        // Where it should be: the middle of the ball.
        let centre = [25.0, 24.0, 13.0];
        for i in 0..3 {
            let wanted = way[i][3] + (0..3).map(|k| way[i][k] * centre[k]).sum::<f64>();
            let all = mesh.positions.iter().skip(i).step_by(3);
            let found = all.map(|&v| f64::from(v)).sum::<f64>() / (mesh.positions.len() / 3) as f64;
            assert!((found - wanted).abs() < 0.01, "{found} {wanted}");
        }
    }
}

#[test]
fn arrays_that_do_not_fit_are_refused() {
    let problem = |result: Result<Contours, ShapeError>| result.unwrap_err().to_string();
    assert!(problem(mask_to_contours(&[0; 5], 2, 3)).contains("5 bytes"));
    assert!(problem(join_holes(&[0.0; 6], &[0, 3], &[0])).contains("no outer line"));
    assert!(problem(join_holes(&[0.0; 6], &[0, 3], &[])).contains("one parent"));
    for (points, offsets) in [
        (&[0.0; 5][..], &[0, 2][..]),
        (&[0.0; 6], &[0, 2]),
        (&[0.0; 6], &[1, 3]),
        (&[0.0; 6], &[0, 3, 1, 3]),
        (&[0.0; 6], &[]),
        (&[f64::NAN; 6], &[0, 3]),
    ] {
        assert!(contours_to_mask(points, offsets, 4, 4).is_err());
    }
    assert!(contours_to_mask(&[], &[], usize::MAX, 2).is_err());
    assert!(remove_islands(&[0; 3], [2, 2, 1], true, Keep::Largest).is_err());
    assert!(mask_to_mesh(&[1; 8], [2, 2, 2], &[[0.0; 4]; 3], 0).is_err());
    // Nothing at all is fine.
    assert_eq!(mask_to_contours(&[], 0, 0).unwrap().offsets, [0]);
    assert!(fill_holes(&[], [0, 5, 1], true, None).unwrap().is_empty());
}
