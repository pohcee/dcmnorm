use dcmnorm_video::{
    from_grey8, from_rgb8, to_grey8, to_rgb8, ChromaFormat, ColorInfo, Frame, FrameStatus, Matrix,
    Plane, Samples, VideoError,
};

fn rgb8(frame: &Frame, width: usize, height: usize) -> Vec<u8> {
    to_rgb8(frame, width, height).unwrap()
}

fn grey8(frame: &Frame, width: usize, height: usize) -> Vec<u8> {
    to_grey8(frame, width, height).unwrap()
}

fn flat(rgb: [u8; 3], w: usize, h: usize) -> Vec<u8> {
    rgb.iter().copied().cycle().take(w * h * 3).collect()
}

fn luma8(f: &Frame) -> &[u8] {
    match &f.planes[0].samples {
        Samples::U8(v) => v,
        _ => panic!("expected 8-bit"),
    }
}

fn frame444(bit_depth: u8, y: u16, cb: u16, cr: u16, color: ColorInfo) -> Frame {
    let plane = |v: u16| Plane {
        width: 4,
        height: 4,
        samples: if bit_depth == 8 {
            Samples::U8(vec![v as u8; 16])
        } else {
            Samples::U16(vec![v; 16])
        },
    };
    Frame {
        width: 4,
        height: 4,
        bit_depth,
        chroma: ChromaFormat::Yuv444,
        color,
        planes: vec![plane(y), plane(cb), plane(cr)],
        status: FrameStatus::Good,
    }
}

#[test]
fn known_colours_round_trip() {
    for rgb in [
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
        [255; 3],
        [0; 3],
        [128; 3],
    ] {
        let src = flat(rgb, 16, 16);
        let back = rgb8(&from_rgb8(&src, 16, 16).unwrap(), 16, 16);
        for (a, b) in src.iter().zip(&back) {
            assert!(a.abs_diff(*b) <= 3, "{rgb:?}: {a} vs {b}");
        }
    }
}

#[test]
fn white_is_limited_range() {
    let white = from_rgb8(&flat([255; 3], 16, 16), 16, 16).unwrap();
    assert!(luma8(&white).iter().all(|&v| v == 235));
    for p in &white.planes[1..] {
        assert!(matches!(&p.samples, Samples::U8(v) if v.iter().all(|&c| c == 128)));
    }
    let black = from_rgb8(&flat([0; 3], 16, 16), 16, 16).unwrap();
    assert!(luma8(&black).iter().all(|&v| v == 16));
}

#[test]
fn grey_round_trip() {
    let src: Vec<u8> = (0..=255).collect();
    let f = from_grey8(&src, 16, 16).unwrap();
    assert_eq!(f.chroma, ChromaFormat::Grey);
    let back = grey8(&f, 16, 16);
    for (a, b) in src.iter().zip(&back) {
        assert!(a.abs_diff(*b) <= 1, "{a} vs {b}");
    }
}

#[test]
fn bt709_differs_from_bt601() {
    let mut f = frame444(8, 150, 54, 34, ColorInfo::default());
    let a = rgb8(&f, 4, 4);
    f.color.matrix = Matrix::Bt709;
    let b = rgb8(&f, 4, 4);
    assert_ne!(a, b);
}

#[test]
fn ten_bit_white() {
    let f = frame444(10, 940, 512, 512, ColorInfo::default());
    assert!(rgb8(&f, 4, 4).iter().all(|&v| v == 255));
    let black = frame444(10, 64, 512, 512, ColorInfo::default());
    assert!(rgb8(&black, 4, 4).iter().all(|&v| v == 0));
}

#[test]
fn full_range_grey_expands_nothing() {
    let f = frame444(
        8,
        77,
        128,
        128,
        ColorInfo {
            matrix: Matrix::Bt601,
            full_range: true,
        },
    );
    assert!(grey8(&f, 4, 4).iter().all(|&v| v == 77));
}

#[test]
fn odd_sizes() {
    let src: Vec<u8> = (0..5 * 3 * 3).map(|i| (i * 7) as u8).collect();
    let f = from_rgb8(&src, 5, 3).unwrap();
    assert_eq!((f.planes[1].width, f.planes[1].height), (3, 2));
    assert_eq!((f.planes[2].width, f.planes[2].height), (3, 2));
    assert_eq!(rgb8(&f, 5, 3).len(), 5 * 3 * 3);
    assert_eq!(grey8(&f, 5, 3).len(), 15);
}

#[test]
fn scaling_keeps_flat_colour() {
    let f = from_rgb8(&flat([200, 100, 50], 16, 16), 16, 16).unwrap();
    let native = rgb8(&f, 16, 16);
    for (w, h) in [(40, 9), (7, 3), (1, 1)] {
        let out = rgb8(&f, w, h);
        assert_eq!(out.len(), w * h * 3);
        assert!(out.chunks(3).all(|px| px == &native[..3]), "{w}x{h}");
    }
    assert_eq!(grey8(&f, 40, 9).len(), 360);
}

#[test]
fn chroma_upsampling_is_smooth() {
    // Left half red, right half blue: the boundary pixels blend, not jump.
    let mut src = Vec::new();
    for _ in 0..4 {
        for x in 0..8 {
            src.extend_from_slice(if x < 4 { &[255, 0, 0] } else { &[0, 0, 255] });
        }
    }
    let out = rgb8(&from_rgb8(&src, 8, 4).unwrap(), 8, 4);
    assert!(out[0] > 200 && out[2] < 60);
    assert!(out[7 * 3 + 2] > 200 && out[7 * 3] < 60);
}

#[test]
fn grey_frame_to_rgb_replicates_luma() {
    let f = from_grey8(&[0, 100, 200, 255], 2, 2).unwrap();
    let rgb = rgb8(&f, 2, 2);
    let g = grey8(&f, 2, 2);
    for (px, &v) in rgb.chunks(3).zip(&g) {
        assert_eq!(px, [v, v, v]);
    }
}

#[test]
fn bad_input_is_refused() {
    assert!(matches!(
        from_rgb8(&[0; 12], 0, 4),
        Err(VideoError::InvalidInput(_))
    ));
    assert!(matches!(
        from_rgb8(&[0; 11], 2, 2),
        Err(VideoError::InvalidInput(_))
    ));
    assert!(matches!(
        from_grey8(&[0; 3], 2, 2),
        Err(VideoError::InvalidInput(_))
    ));
    assert!(matches!(
        from_grey8(&[], 2, 0),
        Err(VideoError::InvalidInput(_))
    ));
    assert!(matches!(
        from_rgb8(&[], usize::MAX, 2),
        Err(VideoError::InvalidInput(_))
    ));
}

#[test]
fn a_malformed_frame_is_an_error_not_black() {
    let refused = |f: &Frame, width, height| {
        for result in [to_rgb8(f, width, height), to_grey8(f, width, height)] {
            assert!(
                matches!(result, Err(VideoError::InvalidInput(_))),
                "{result:?}"
            );
        }
    };
    let good = frame444(8, 200, 128, 128, ColorInfo::default());
    refused(&good, 0, 2);
    refused(&good, 2, 0);
    refused(&good, usize::MAX, 2);
    let mut f = good.clone();
    f.planes[1].samples = Samples::U8(vec![128; 3]);
    refused(&f, 4, 4);
    f.planes.pop();
    refused(&f, 2, 2);
    for depth in [0, 7, 9, 20] {
        let mut f = good.clone();
        f.bit_depth = depth;
        refused(&f, 2, 2);
    }
    let mut f = good;
    f.width = 0;
    refused(&f, 2, 2);
}

#[test]
fn error_messages_are_readable() {
    let e = VideoError::Damaged {
        frame: Some(3),
        reason: "bad slice".into(),
    };
    assert_eq!(e.to_string(), "damaged video data at frame 3: bad slice");
    let e = VideoError::Damaged {
        frame: None,
        reason: "bad slice".into(),
    };
    assert_eq!(e.to_string(), "damaged video data: bad slice");
}

fn frame_depth(bit_depth: u8, y: u16, cb: u16, cr: u16, color: ColorInfo) -> Frame {
    frame444(bit_depth, y, cb, cr, color)
}

fn near(a: &[u8], b: &[u8]) {
    assert_eq!(a.len(), b.len());
    for (x, y) in a.iter().zip(b) {
        assert!(x.abs_diff(*y) <= 1, "{a:?} vs {b:?}");
    }
}

#[test]
fn high_bit_depth_extremes_do_not_overflow() {
    for bd in [10u8, 12] {
        let max = (1u32 << bd) - 1;
        let s = bd - 8;
        for matrix in [Matrix::Bt601, Matrix::Bt709, Matrix::Bt2020] {
            for full_range in [false, true] {
                let color = ColorInfo { matrix, full_range };
                let (white, black) = if full_range {
                    (max as u16, 0)
                } else {
                    (235u16 << s, 16u16 << s)
                };
                let mid = 128u16 << s;
                let w = rgb8(&frame_depth(bd, white, mid, mid, color), 4, 4);
                assert!(w.iter().all(|&v| v == 255), "{bd} {matrix:?} {full_range}");
                let b = rgb8(&frame_depth(bd, black, mid, mid, color), 4, 4);
                assert!(b.iter().all(|&v| v == 0), "{bd} {matrix:?} {full_range}");
                // Saturated chroma at both ends and every luma extreme must not panic.
                for luma in [0u16, max as u16, white, black] {
                    for chroma in [0u16, max as u16] {
                        let out = rgb8(&frame_depth(bd, luma, chroma, chroma, color), 4, 4);
                        assert_eq!(out.len(), 48);
                        let g = grey8(&frame_depth(bd, luma, chroma, chroma, color), 4, 4);
                        assert_eq!(g.len(), 16);
                    }
                }
            }
        }
    }
}

#[test]
fn samples_above_the_bit_depth_are_clamped() {
    let ten = ColorInfo::default();
    let over = rgb8(&frame_depth(10, 65535, 65535, 65535, ten), 4, 4);
    let top = rgb8(&frame_depth(10, 1023, 1023, 1023, ten), 4, 4);
    assert_eq!(over, top);
    assert_eq!(
        grey8(&frame_depth(10, 65535, 512, 512, ten), 4, 4),
        grey8(&frame_depth(10, 1023, 512, 512, ten), 4, 4)
    );
}

#[test]
fn bit_depths_above_twelve_are_refused_as_malformed() {
    for bd in [13u8, 14, 16] {
        let f = frame_depth(bd, 60160, 32768, 32768, ColorInfo::default());
        assert!(to_rgb8(&f, 4, 4).is_err());
        assert!(to_grey8(&f, 4, 4).is_err());
    }
}

#[test]
fn bt2020_and_full_range_known_values() {
    // Pure BT.2020 red in limited range is (74, 97, 240).
    let red = rgb8(
        &frame444(
            8,
            74,
            97,
            240,
            ColorInfo {
                matrix: Matrix::Bt2020,
                full_range: false,
            },
        ),
        4,
        4,
    );
    assert_eq!(red[0], 255);
    assert!(red[1] <= 3 && red[2] <= 3, "{red:?}");
    // Full range BT.601 (100, 200, 60), worked out by hand from the matrix.
    let full = rgb8(
        &frame444(
            8,
            100,
            200,
            60,
            ColorInfo {
                matrix: Matrix::Bt601,
                full_range: true,
            },
        ),
        4,
        4,
    );
    near(&full[..3], &[5, 124, 228]);
}

fn planes_frame(
    w: usize,
    h: usize,
    chroma: ChromaFormat,
    cb: (usize, usize, Vec<u8>),
    cr: Vec<u8>,
) -> Frame {
    let (cw, ch, cbv) = cb;
    Frame {
        width: w,
        height: h,
        bit_depth: 8,
        chroma,
        color: ColorInfo::default(),
        planes: vec![
            Plane {
                width: w,
                height: h,
                samples: Samples::U8(vec![120; w * h]),
            },
            Plane {
                width: cw,
                height: ch,
                samples: Samples::U8(cbv),
            },
            Plane {
                width: cw,
                height: ch,
                samples: Samples::U8(cr),
            },
        ],
        status: FrameStatus::Good,
    }
}

fn flat_px(cr: u16) -> [u8; 3] {
    let o = rgb8(&frame444(8, 120, 90, cr, ColorInfo::default()), 4, 4);
    [o[0], o[1], o[2]]
}

#[test]
fn yuv420_odd_height() {
    // 4x3 luma, 2x2 chroma; Cr is 200 on the top chroma row and 100 on the bottom.
    let f = planes_frame(
        4,
        3,
        ChromaFormat::Yuv420,
        (2, 2, vec![90; 4]),
        vec![200, 200, 100, 100],
    );
    let out = rgb8(&f, 4, 3);
    near(&out[0..3], &flat_px(200));
    near(&out[4 * 3..4 * 3 + 3], &flat_px(175)); // 3/4 of 200 plus 1/4 of 100
    near(&out[8 * 3..8 * 3 + 3], &flat_px(125)); // 3/4 of 100 plus 1/4 of the row above
    near(&flat_px(200), &[236, 77, 44]);
}

#[test]
fn yuv422() {
    // 5x2 luma, 3x2 chroma, Cr 200,100,200 across: odd columns average their neighbours.
    let f = planes_frame(
        5,
        2,
        ChromaFormat::Yuv422,
        (3, 2, vec![90; 6]),
        vec![200, 100, 200, 200, 100, 200],
    );
    let out = rgb8(&f, 5, 2);
    for (x, cr) in [(0, 200), (1, 150), (2, 100), (3, 150), (4, 200)] {
        near(&out[x * 3..x * 3 + 3], &flat_px(cr));
        near(&out[(5 + x) * 3..(5 + x) * 3 + 3], &flat_px(cr));
    }
}

/// matrix_coefficients means the same in every codec: what names a matrix is converted or refused by
/// name, and what names none is taken for BT.601, as if it were not stated.
#[test]
fn a_matrix_is_converted_or_refused_by_name() {
    for (code, matrix) in [
        (1, Matrix::Bt709),
        (2, Matrix::Bt601),
        (4, Matrix::Fcc),
        (5, Matrix::Bt601),
        (6, Matrix::Bt601),
        (7, Matrix::Smpte240m),
        (9, Matrix::Bt2020),
    ]
    .into_iter()
    .chain(
        [3].into_iter()
            .chain(18..=255)
            .map(|code| (code, Matrix::Bt601)),
    ) {
        assert_eq!(Matrix::from_code(code), matrix, "{code}");
        assert_eq!(matrix.supported(ChromaFormat::Yuv444), Ok(()), "{code}");
    }
    // Samples that are RGB can't have less chroma, so there the code is a mistake.
    let rgb = Matrix::from_code(0);
    for chroma in [ChromaFormat::Yuv420, ChromaFormat::Yuv422] {
        assert_eq!(rgb.supported(chroma), Ok(()));
        let picture = |matrix| {
            let color = ColorInfo {
                matrix,
                full_range: false,
            };
            let mut frame = frame444(8, 126, 90, 170, color);
            frame.chroma = chroma;
            let rows = if chroma == ChromaFormat::Yuv420 { 2 } else { 4 };
            for plane in &mut frame.planes[1..] {
                (plane.width, plane.height) = (2, rows);
                let Samples::U8(samples) = &mut plane.samples else {
                    panic!("8 bits");
                };
                samples.truncate(2 * rows);
            }
            rgb8(&frame, 4, 4)
        };
        assert_eq!(picture(rgb), picture(Matrix::Bt601));
    }
    for (code, name) in [
        (0, "RGB"),
        (8, "YCgCo"),
        (10, "constant luminance"),
        (11, "YDzDx"),
        (12, "primaries"),
        (13, "primaries"),
        (14, "ICtCp"),
        (15, "IPT-C2"),
        (16, "YCgCo"),
        (17, "YCgCo"),
    ] {
        let matrix = Matrix::from_code(code);
        let color = ColorInfo {
            matrix,
            full_range: false,
        };
        let frame = frame444(8, 126, 128, 128, color);
        let Err(VideoError::Unsupported(text)) = to_rgb8(&frame, 4, 4) else {
            panic!("{code} was converted");
        };
        assert!(
            text.contains(name) && text.contains(&format!("matrix_coefficients {code}")),
            "{text}"
        );
        // Brightness needs no matrix.
        assert_eq!(grey8(&frame, 4, 4), [128; 16]);
    }
}

/// Pure red and blue of each, worked out by hand from Kr and Kb.
#[test]
fn fcc_and_smpte_240m_known_values() {
    for (matrix, red, blue) in [
        (Matrix::Fcc, (76, 85, 255), (28, 255, 108)),
        (Matrix::Smpte240m, (54, 99, 255), (22, 255, 114)),
    ] {
        for ((y, cb, cr), rgb) in [(red, [254, 0, 0]), (blue, [0, 0, 254])] {
            let color = ColorInfo {
                matrix,
                full_range: true,
            };
            let out = rgb8(&frame444(8, y, cb, cr, color), 4, 4);
            near(&out[..3], &rgb);
        }
    }
}
