//! Conversion between decoded frames and 8-bit RGB or grey.
//!
//! All arithmetic is integer, so every target gives the same bytes.
//! Chroma is treated as progressively sited even for interlaced frames: no
//! per-field chroma handling. Siting follows MPEG-2: left horizontally,
//! vertically centred between luma rows.
//!
//! A malformed `Frame` (wrong plane count or size, short or mistyped samples,
//! bit depth outside 8..=12, zero size) never panics: it is `InvalidInput`, and
//! so is a requested size that is zero or overflows.

use crate::frame::{ChromaFormat, ColorInfo, Frame, FrameStatus, Matrix, Plane, Samples};
use crate::VideoError;

/// YCbCr to RGB coefficients in 16-bit fixed point, range scaling folded in.
/// `r = y*ky + cr*rv`, `g = y*ky - cb*gu - cr*gv`, `b = y*ky + cb*bu`.
struct Coeffs {
    ky: i32,
    rv: i32,
    gu: i32,
    gv: i32,
    bu: i32,
}

fn coeffs(color: ColorInfo) -> Coeffs {
    let (ky, rv, gu, gv, bu) = match (color.matrix, color.full_range) {
        // Grey takes only the scale of the luma, which is the same for all.
        (Matrix::Bt601 | Matrix::Other(_), true) => (65536, 91881, 22553, 46802, 116130),
        (Matrix::Bt601 | Matrix::Other(_), false) => (76309, 104597, 25675, 53279, 132201),
        (Matrix::Bt709, true) => (65536, 103206, 12276, 30679, 121609),
        (Matrix::Bt709, false) => (76309, 117489, 13975, 34925, 138438),
        (Matrix::Bt2020, true) => (65536, 96639, 10784, 37444, 123299),
        (Matrix::Bt2020, false) => (76309, 110014, 12277, 42626, 140363),
        (Matrix::Fcc, true) => (65536, 91750, 21749, 46653, 116654),
        (Matrix::Fcc, false) => (76309, 104448, 24759, 53109, 132798),
        (Matrix::Smpte240m, true) => (65536, 103285, 14852, 31236, 119669),
        (Matrix::Smpte240m, false) => (76309, 117579, 16907, 35559, 136230),
    };
    Coeffs { ky, rv, gu, gv, bu }
}

/// A frame whose layout has been checked, so the loops below can index freely.
struct Checked<'a> {
    frame: &'a Frame,
    /// Bits above 8; the 8-bit coefficients are applied and the result shifted down by this much more.
    shift: u32,
}

fn check(frame: &Frame) -> Option<Checked<'_>> {
    if frame.width == 0 || frame.height == 0 || !(8..=12).contains(&frame.bit_depth) {
        return None;
    }
    if frame.planes.len() != frame.chroma.plane_count() {
        return None;
    }
    let chroma = frame.chroma.chroma_size(frame.width, frame.height);
    for (i, p) in frame.planes.iter().enumerate() {
        let (w, h) = if i == 0 {
            (frame.width, frame.height)
        } else {
            chroma?
        };
        let n = w.checked_mul(h)?;
        let typed = matches!(
            (&p.samples, frame.bit_depth),
            (Samples::U8(_), 8) | (Samples::U16(_), 9..=16)
        );
        if p.width != w || p.height != h || !typed || p.samples.len() < n {
            return None;
        }
    }
    Some(Checked {
        frame,
        shift: u32::from(frame.bit_depth) - 8,
    })
}

/// Copies row `y` of a plane into `dst` (length = plane width) as i32, clamped to `max`
/// (the largest value the bit depth allows). Depths stop at 12 bits and samples are
/// clamped so the products below stay inside i32.
fn load_row(plane: &Plane, y: usize, dst: &mut [i32], max: i32) {
    let w = plane.width;
    match &plane.samples {
        Samples::U8(s) => {
            for (d, &v) in dst.iter_mut().zip(&s[y * w..(y + 1) * w]) {
                *d = i32::from(v);
            }
        }
        Samples::U16(s) => {
            for (d, &v) in dst.iter_mut().zip(&s[y * w..(y + 1) * w]) {
                *d = i32::from(v).min(max);
            }
        }
    }
}

fn max_sample(frame: &Frame) -> i32 {
    (1 << frame.bit_depth) - 1
}

fn clamp8(v: i32) -> u8 {
    v.clamp(0, 255) as u8
}

/// Rounding shift right by `16 + extra`.
fn round_shift(v: i32, extra: u32) -> i32 {
    let s = 16 + extra;
    (v + (1 << (s - 1))) >> s
}

/// Vertically blends chroma rows for luma row `y` into `dst`, then expands horizontally to `width`.
struct ChromaRows<'a> {
    chroma: &'a [Plane],
    format: ChromaFormat,
    width: usize,
    max: i32,
    rows: [Vec<i32>; 2],
    vert: Vec<i32>,
}

impl<'a> ChromaRows<'a> {
    fn new(frame: &'a Frame) -> Self {
        let cw = frame
            .chroma
            .chroma_size(frame.width, frame.height)
            .map_or(0, |s| s.0);
        ChromaRows {
            chroma: &frame.planes[1..],
            format: frame.chroma,
            width: frame.width,
            max: max_sample(frame),
            rows: [vec![0; cw], vec![0; cw]],
            vert: vec![0; cw],
        }
    }

    /// Fills `out` (length `width`) with the upsampled chroma of plane `idx` (0 = Cb, 1 = Cr) at luma row `y`.
    fn row(&mut self, idx: usize, y: usize, out: &mut [i32]) {
        let plane = &self.chroma[idx];
        let cw = plane.width;
        match self.format {
            ChromaFormat::Yuv444 => {
                load_row(plane, y, out, self.max);
                return;
            }
            ChromaFormat::Yuv422 | ChromaFormat::Grey => {
                load_row(plane, y, &mut self.vert, self.max)
            }
            ChromaFormat::Yuv420 => {
                // Chroma row j sits half a luma row below luma row 2j: the nearer
                // chroma row gets weight 3/4, the next one in that direction 1/4.
                let j = y / 2;
                let other = if y.is_multiple_of(2) {
                    j.saturating_sub(1)
                } else {
                    (j + 1).min(plane.height - 1)
                };
                let [near, far] = &mut self.rows;
                load_row(plane, j, near, self.max);
                load_row(plane, other, far, self.max);
                for ((d, &a), &b) in self.vert.iter_mut().zip(near.iter()).zip(far.iter()) {
                    *d = (3 * a + b + 2) >> 2;
                }
            }
        }
        // Chroma sample i is at luma x = 2i; odd luma columns average their neighbours.
        let v = &self.vert;
        for (x, o) in out.iter_mut().enumerate().take(self.width) {
            let i = x / 2;
            *o = if x % 2 == 0 {
                v[i]
            } else {
                (v[i] + v[(i + 1).min(cw - 1)] + 1) >> 1
            };
        }
    }
}

/// Expands luma row `y` to 8-bit full range (limited-range luma 16..=235 becomes 0..=255).
fn grey_row(c: &Checked, y: usize, luma: &mut [i32], out: &mut [u8]) {
    load_row(&c.frame.planes[0], y, luma, max_sample(c.frame));
    let k = coeffs(c.frame.color).ky;
    let off = if c.frame.color.full_range {
        0
    } else {
        16 << c.shift
    };
    for (o, &l) in out.iter_mut().zip(luma.iter()) {
        *o = clamp8(round_shift((l - off) * k, c.shift));
    }
}

fn convert_rgb(c: &Checked) -> Vec<u8> {
    let f = c.frame;
    let (w, h) = (f.width, f.height);
    let mut out = vec![0u8; w * h * 3];
    let mut luma = vec![0i32; w];
    if f.chroma == ChromaFormat::Grey {
        let mut g = vec![0u8; w];
        for (y, row) in out.chunks_exact_mut(w * 3).enumerate() {
            grey_row(c, y, &mut luma, &mut g);
            for (px, &v) in row.as_chunks_mut::<3>().0.iter_mut().zip(&g) {
                px.fill(v);
            }
        }
        return out;
    }
    let k = coeffs(f.color);
    let (ymid, cmid) = (
        if f.color.full_range { 0 } else { 16 << c.shift },
        128 << c.shift,
    );
    let mut rows = ChromaRows::new(f);
    let (mut cb, mut cr) = (vec![0i32; w], vec![0i32; w]);
    for (y, row) in out.chunks_exact_mut(w * 3).enumerate() {
        load_row(&f.planes[0], y, &mut luma, max_sample(f));
        rows.row(0, y, &mut cb);
        rows.row(1, y, &mut cr);
        for (((px, &l), &u), &v) in row
            .as_chunks_mut::<3>()
            .0
            .iter_mut()
            .zip(&luma)
            .zip(&cb)
            .zip(&cr)
        {
            let yy = (l - ymid) * k.ky;
            let (u, v) = (u - cmid, v - cmid);
            px[0] = clamp8(round_shift(yy + v * k.rv, c.shift));
            px[1] = clamp8(round_shift(yy - u * k.gu - v * k.gv, c.shift));
            px[2] = clamp8(round_shift(yy + u * k.bu, c.shift));
        }
    }
    out
}

fn convert_grey(c: &Checked) -> Vec<u8> {
    let (w, h) = (c.frame.width, c.frame.height);
    let mut out = vec![0u8; w * h];
    let mut luma = vec![0i32; w];
    for (y, row) in out.chunks_exact_mut(w).enumerate() {
        grey_row(c, y, &mut luma, row);
    }
    out
}

/// Bilinear resize of interleaved 8-bit samples (`ch` per pixel), sample centres aligned.
/// Weights have 8 bits, so a flat image stays exactly flat.
fn scale(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize, ch: usize) -> Vec<u8> {
    // For each destination index: first source index and the weight (0..=255) of the next one.
    let axis = |d: usize, s: usize| -> Vec<(usize, i32)> {
        (0..d)
            .map(|i| {
                let pos = ((2 * i as i64 + 1) * s as i64 - d as i64) * 65536 / (2 * d as i64);
                let pos = pos.max(0);
                let i0 = ((pos >> 16) as usize).min(s - 1);
                (i0, ((pos & 0xffff) >> 8) as i32)
            })
            .collect()
    };
    let (xs, ys) = (axis(dw, sw), axis(dh, sh));
    let stride = sw * ch;
    let hrow = |y: usize, buf: &mut [u8]| {
        let row = &src[y * stride..(y + 1) * stride];
        for (px, &(x0, f)) in buf.chunks_exact_mut(ch).zip(&xs) {
            let x1 = (x0 + 1).min(sw - 1);
            for c in 0..ch {
                px[c] = ((i32::from(row[x0 * ch + c]) * (256 - f)
                    + i32::from(row[x1 * ch + c]) * f
                    + 128)
                    >> 8) as u8;
            }
        }
    };
    let mut out = vec![0u8; dw * dh * ch];
    let (mut r0, mut r1) = (vec![0u8; dw * ch], vec![0u8; dw * ch]);
    for (row, &(y0, f)) in out.chunks_exact_mut(dw * ch).zip(&ys) {
        hrow(y0, &mut r0);
        hrow((y0 + 1).min(sh - 1), &mut r1);
        for ((o, &a), &b) in row.iter_mut().zip(&r0).zip(&r1) {
            *o = ((i32::from(a) * (256 - f) + i32::from(b) * f + 128) >> 8) as u8;
        }
    }
    out
}

fn output_len(width: usize, height: usize, ch: usize) -> Option<usize> {
    if width == 0 || height == 0 {
        return None;
    }
    width.checked_mul(height)?.checked_mul(ch)
}

fn render(frame: &Frame, width: usize, height: usize, ch: usize) -> Result<Vec<u8>, VideoError> {
    if output_len(width, height, ch).is_none() {
        return Err(bad_size(width, height));
    }
    let c = check(frame).ok_or_else(|| {
        VideoError::InvalidInput(format!(
            "a {}x{} frame of {} bits ({:?}) whose planes do not fit or whose depth is not 8 to 12",
            frame.width, frame.height, frame.bit_depth, frame.chroma
        ))
    })?;
    if ch == 3 && frame.chroma != ChromaFormat::Grey {
        frame.color.matrix.supported(frame.chroma)?;
    }
    let native = if ch == 3 {
        convert_rgb(&c)
    } else {
        convert_grey(&c)
    };
    Ok(if (width, height) == (frame.width, frame.height) {
        native
    } else {
        scale(&native, frame.width, frame.height, width, height, ch)
    })
}

/// Converts a frame to interleaved 8-bit RGB of `width` x `height`, bilinearly
/// scaled when that differs from the frame's size. Grey frames replicate luma.
///
/// This ignores `Frame::status`: a damaged frame is converted like any other, so check that first.
/// It allocates `width * height * 3` bytes whatever the frame's size is, so check a size that comes
/// from a file.
///
/// `InvalidInput` if a frame not made by this crate is inconsistent, or the size is zero.
/// `Unsupported` if its colour matrix isn't converted (see [`Matrix::supported`]).
pub fn to_rgb8(frame: &Frame, width: usize, height: usize) -> Result<Vec<u8>, VideoError> {
    render(frame, width, height, 3)
}

/// Converts a frame to 8-bit grey of `width` x `height`: the luma, expanded to
/// full range per the frame's range flag, scaled bilinearly if needed.
///
/// As [`to_rgb8`], it ignores `Frame::status`, allocates the size it is asked for (`width * height`
/// bytes) and refuses what is inconsistent.
pub fn to_grey8(frame: &Frame, width: usize, height: usize) -> Result<Vec<u8>, VideoError> {
    render(frame, width, height, 1)
}

fn bad_size(width: usize, height: usize) -> VideoError {
    VideoError::InvalidInput(format!("bad image size {width}x{height}"))
}

fn check_input(len: usize, width: usize, height: usize, ch: usize) -> Result<(), VideoError> {
    let expected = output_len(width, height, ch).ok_or_else(|| bad_size(width, height))?;
    if len != expected {
        return Err(VideoError::InvalidInput(format!(
            "expected {expected} bytes for {width}x{height}, got {len}"
        )));
    }
    Ok(())
}

fn frame_from(width: usize, height: usize, chroma: ChromaFormat, planes: Vec<Plane>) -> Frame {
    Frame {
        width,
        height,
        bit_depth: 8,
        chroma,
        color: ColorInfo::default(),
        planes,
        status: FrameStatus::Good,
    }
}

fn plane8(width: usize, height: usize, samples: Vec<u8>) -> Plane {
    Plane {
        width,
        height,
        samples: Samples::U8(samples),
    }
}

/// Builds a BT.601 limited-range 4:2:0 frame from interleaved 8-bit RGB.
pub fn from_rgb8(rgb: &[u8], width: usize, height: usize) -> Result<Frame, VideoError> {
    check_input(rgb.len(), width, height, 3)?;
    let (cw, ch) = ChromaFormat::Yuv420
        .chroma_size(width, height)
        .unwrap_or((0, 0));
    let (mut yp, mut cbp, mut crp) = (
        vec![0u8; width * height],
        vec![0u8; cw * ch],
        vec![0u8; cw * ch],
    );
    // Full-size chroma of the previous and current row pair, summed vertically.
    let (mut cb_sum, mut cr_sum) = (vec![0i32; width], vec![0i32; width]);
    for cy in 0..ch {
        cb_sum.fill(0);
        cr_sum.fill(0);
        // An odd last row is counted twice so both rows of the pair always exist.
        for y in [2 * cy, (2 * cy + 1).min(height - 1)] {
            let src = &rgb[y * width * 3..(y + 1) * width * 3];
            let yrow = &mut yp[y * width..(y + 1) * width];
            for (((px, yo), cb), cr) in src
                .as_chunks::<3>()
                .0
                .iter()
                .zip(yrow)
                .zip(&mut cb_sum)
                .zip(&mut cr_sum)
            {
                let (r, g, b) = (i32::from(px[0]), i32::from(px[1]), i32::from(px[2]));
                *yo = clamp8(16 + round_shift(16829 * r + 33039 * g + 6416 * b, 0));
                *cb += 128 + round_shift(-9714 * r - 19071 * g + 28784 * b, 0);
                *cr += 128 + round_shift(28784 * r - 24103 * g - 4681 * b, 0);
            }
        }
        // Chroma sits at even luma columns: filter 1-2-1 across them, clamped at the edges.
        for cx in 0..cw {
            let (l, m, r) = (
                (2 * cx).saturating_sub(1),
                2 * cx,
                (2 * cx + 1).min(width - 1),
            );
            cbp[cy * cw + cx] = clamp8((cb_sum[l] + 2 * cb_sum[m] + cb_sum[r] + 4) >> 3);
            crp[cy * cw + cx] = clamp8((cr_sum[l] + 2 * cr_sum[m] + cr_sum[r] + 4) >> 3);
        }
    }
    let planes = vec![
        plane8(width, height, yp),
        plane8(cw, ch, cbp),
        plane8(cw, ch, crp),
    ];
    Ok(frame_from(width, height, ChromaFormat::Yuv420, planes))
}

/// Builds a grey frame (one luma plane, limited range 16..=235) from 8-bit grey.
pub fn from_grey8(grey: &[u8], width: usize, height: usize) -> Result<Frame, VideoError> {
    check_input(grey.len(), width, height, 1)?;
    // 219/255 in 16-bit fixed point.
    let luma = grey
        .iter()
        .map(|&g| clamp8(16 + round_shift(56284 * i32::from(g), 0)))
        .collect();
    Ok(frame_from(
        width,
        height,
        ChromaFormat::Grey,
        vec![plane8(width, height, luma)],
    ))
}
