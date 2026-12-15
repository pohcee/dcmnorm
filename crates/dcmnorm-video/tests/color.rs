use dcmnorm_video::{
    from_grey8, from_rgb8, to_grey8, to_rgb8, ChromaFormat, ColorInfo, Frame, FrameStatus, Matrix,
    Plane, Samples, VideoError,
};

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
        let back = to_rgb8(&from_rgb8(&src, 16, 16).unwrap(), 16, 16);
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
    let back = to_grey8(&f, 16, 16);
    for (a, b) in src.iter().zip(&back) {
        assert!(a.abs_diff(*b) <= 1, "{a} vs {b}");
    }
}

#[test]
fn bt709_differs_from_bt601() {
    let mut f = frame444(8, 150, 54, 34, ColorInfo::default());
    let a = to_rgb8(&f, 4, 4);
    f.color.matrix = Matrix::Bt709;
    let b = to_rgb8(&f, 4, 4);
    assert_ne!(a, b);
}

#[test]
fn ten_bit_white() {
    let f = frame444(10, 940, 512, 512, ColorInfo::default());
    assert!(to_rgb8(&f, 4, 4).iter().all(|&v| v == 255));
    let black = frame444(10, 64, 512, 512, ColorInfo::default());
    assert!(to_rgb8(&black, 4, 4).iter().all(|&v| v == 0));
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
    assert!(to_grey8(&f, 4, 4).iter().all(|&v| v == 77));
}

#[test]
fn odd_sizes() {
    let src: Vec<u8> = (0..5 * 3 * 3).map(|i| (i * 7) as u8).collect();
    let f = from_rgb8(&src, 5, 3).unwrap();
    assert_eq!((f.planes[1].width, f.planes[1].height), (3, 2));
    assert_eq!((f.planes[2].width, f.planes[2].height), (3, 2));
    assert_eq!(to_rgb8(&f, 5, 3).len(), 5 * 3 * 3);
    assert_eq!(to_grey8(&f, 5, 3).len(), 15);
}

#[test]
fn scaling_keeps_flat_colour() {
    let f = from_rgb8(&flat([200, 100, 50], 16, 16), 16, 16).unwrap();
    let native = to_rgb8(&f, 16, 16);
    for (w, h) in [(40, 9), (7, 3), (1, 1)] {
        let out = to_rgb8(&f, w, h);
        assert_eq!(out.len(), w * h * 3);
        assert!(out.chunks(3).all(|px| px == &native[..3]), "{w}x{h}");
    }
    assert_eq!(to_grey8(&f, 40, 9).len(), 360);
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
    let out = to_rgb8(&from_rgb8(&src, 8, 4).unwrap(), 8, 4);
    assert!(out[0] > 200 && out[2] < 60);
    assert!(out[7 * 3 + 2] > 200 && out[7 * 3] < 60);
}

#[test]
fn grey_frame_to_rgb_replicates_luma() {
    let f = from_grey8(&[0, 100, 200, 255], 2, 2).unwrap();
    let rgb = to_rgb8(&f, 2, 2);
    let g = to_grey8(&f, 2, 2);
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
fn malformed_frame_gives_black_not_a_panic() {
    let mut f = frame444(8, 200, 128, 128, ColorInfo::default());
    f.planes[1].samples = Samples::U8(vec![128; 3]);
    assert_eq!(to_rgb8(&f, 4, 4), vec![0; 48]);
    assert_eq!(to_grey8(&f, 3, 2), vec![0; 6]);
    f.planes.pop();
    assert_eq!(to_rgb8(&f, 2, 2), vec![0; 12]);
    f.bit_depth = 20;
    assert_eq!(to_rgb8(&f, 2, 2), vec![0; 12]);
    assert!(to_rgb8(&f, 0, 2).is_empty());
    assert!(to_rgb8(&f, usize::MAX, 2).is_empty());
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
