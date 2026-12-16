//! Writes H.264 streams header by header, and the macroblocks of pictures that are one macroblock
//! large.

#[derive(Default)]
pub struct Bits(pub Vec<bool>);

impl Bits {
    pub fn u(&mut self, width: u32, value: u32) -> &mut Self {
        self.0.extend((0..width).rev().map(|i| value >> i & 1 == 1));
        self
    }

    pub fn ue(&mut self, value: u32) -> &mut Self {
        let width = 32 - (value + 1).leading_zeros();
        self.u(width - 1, 0).u(width, value + 1)
    }

    pub fn se(&mut self, value: i32) -> &mut Self {
        self.ue(if value > 0 {
            2 * value as u32 - 1
        } else {
            2 * value.unsigned_abs()
        })
    }

    /// The NAL unit of these bits: a start code, `header`, and emulation prevention.
    pub fn nal(&mut self, header: u8) -> Vec<u8> {
        self.u(1, 1);
        let mut out = vec![0, 0, 0, 1, header];
        let mut zeros = 0;
        for bits in self.0.chunks(8) {
            let byte = bits.iter().enumerate();
            let byte = byte.fold(0, |a, (i, &b)| a | u8::from(b) << (7 - i));
            if zeros >= 2 && byte <= 3 {
                out.push(3);
                zeros = 0;
            }
            zeros = if byte == 0 { zeros + 1 } else { 0 };
            out.push(byte);
        }
        out
    }
}

#[derive(Clone)]
pub struct Sps {
    pub profile: u32,
    /// constraint_set0_flag is the highest bit.
    pub constraints: u32,
    pub id: u32,
    /// (chroma_format_idc, bit depth, lossless), for the High profiles.
    pub high: Option<(u32, u32, bool)>,
    pub frame_num_bits: u32,
    pub poc_type: u32,
    pub lsb_bits: u32,
    /// Of type 1: offset_for_non_ref_pic, offset_for_top_to_bottom_field, offset_for_ref_frame.
    pub offsets: (i32, i32, Vec<i32>),
    pub refs: u32,
    pub gaps_allowed: bool,
    /// In macroblocks.
    pub size: (u32, u32),
    /// Off the right, in units of 2 samples.
    pub crop: u32,
    pub interlaced: bool,
    /// max_num_reorder_frames.
    pub reorder: Option<u32>,
    /// matrix_coefficients and video_full_range_flag.
    pub color: Option<(u32, bool)>,
}

pub const SPS: Sps = Sps {
    profile: 77,
    constraints: 0,
    id: 0,
    high: None,
    frame_num_bits: 4,
    poc_type: 0,
    lsb_bits: 6,
    offsets: (0, 0, Vec::new()),
    refs: 4,
    gaps_allowed: false,
    size: (4, 3),
    crop: 0,
    interlaced: false,
    reorder: None,
    color: None,
};

impl Sps {
    pub fn nal(&self) -> Vec<u8> {
        let mut b = Bits::default();
        b.u(8, self.profile).u(8, self.constraints).u(8, 40);
        b.ue(self.id);
        if let Some((chroma, depth, lossless)) = self.high {
            b.ue(chroma);
            if chroma == 3 {
                b.u(1, 0);
            }
            b.ue(depth - 8).ue(depth - 8).u(1, lossless.into()).u(1, 0);
        }
        b.ue(self.frame_num_bits - 4).ue(self.poc_type);
        match self.poc_type {
            0 => {
                b.ue(self.lsb_bits - 4);
            }
            1 => {
                let (non_ref, bottom, frames) = &self.offsets;
                b.u(1, 0).se(*non_ref).se(*bottom).ue(frames.len() as u32);
                for &offset in frames {
                    b.se(offset);
                }
            }
            _ => {}
        }
        b.ue(self.refs).u(1, self.gaps_allowed.into());
        b.ue(self.size.0 - 1).ue(self.size.1 - 1);
        b.u(1, u32::from(!self.interlaced));
        if self.interlaced {
            b.u(1, 0);
        }
        b.u(1, 1).u(1, u32::from(self.crop > 0));
        if self.crop > 0 {
            b.ue(0).ue(self.crop).ue(0).ue(0);
        }
        let restricted = self.reorder.is_some();
        let described = restricted || self.color.is_some();
        b.u(1, described.into());
        if described {
            // No aspect ratio and overscan.
            b.u(2, 0).u(1, self.color.is_some().into());
            if let Some((matrix, full_range)) = self.color {
                b.u(3, 5).u(1, full_range.into()).u(1, 1);
                b.u(8, 1).u(8, 1).u(8, matrix);
            }
            // Nothing else but the bitstream restriction.
            b.u(5, 0).u(1, restricted.into());
        }
        if let Some(reorder) = self.reorder {
            b.u(1, 1);
            b.ue(0).ue(0).ue(9).ue(9).ue(reorder).ue(reorder.max(4));
        }
        b.nal(0x67)
    }
}

/// `groups` is num_slice_groups_minus1, `redundant` is redundant_pic_cnt_present_flag.
pub fn pps_with(id: u32, sps: u32, groups: u32, redundant: bool) -> Vec<u8> {
    let mut b = Bits::default();
    b.ue(id).ue(sps).u(1, 0).u(1, 0).ue(groups);
    if groups > 0 {
        b.ue(1);
    }
    b.ue(0).ue(0).u(1, 0).u(2, 0).se(0).se(0).se(0);
    b.u(1, 0).u(1, 0).u(1, redundant.into());
    b.nal(0x68)
}

pub fn pps(id: u32, sps: u32) -> Vec<u8> {
    pps_with(id, sps, 0, false)
}

pub const P: u32 = 5;
pub const B: u32 = 6;
pub const I: u32 = 7;
pub const SP: u32 = 8;

#[derive(Clone, Copy)]
pub struct Slice {
    pub nal_type: u8,
    pub ref_idc: u8,
    pub first_mb: u32,
    pub kind: u32,
    pub pps: u32,
    pub frame_num: u32,
    /// `Some(true)` for a bottom field, `None` for a frame.
    pub field: Option<bool>,
    /// idr_pic_id
    pub idr: u32,
    /// pic_order_cnt_lsb, or delta_pic_order_cnt[0] of type 1.
    pub poc: i32,
    pub redundant: Option<u32>,
    /// Memory management operations without their parameters, so 5 only.
    pub mmco5: bool,
    /// Others, each with its parameters.
    pub marking: &'static [u32],
    /// num_ref_idx_active of both lists.
    pub active: [u32; 2],
    /// Modifications of the first list, each with its parameter.
    pub reorder: &'static [u32],
}

/// A picture that is none of those below.
pub const PICTURE: Slice = Slice {
    nal_type: 1,
    ref_idc: 2,
    first_mb: 0,
    kind: P,
    pps: 0,
    frame_num: 0,
    field: None,
    idr: 0,
    poc: 0,
    redundant: None,
    mmco5: false,
    marking: &[],
    active: [1; 2],
    reorder: &[],
};

pub fn idr(idr: u32) -> Slice {
    Slice {
        nal_type: 5,
        kind: I,
        idr,
        ..PICTURE
    }
}

/// A reference picture of P slices.
pub fn p(frame_num: u32, poc: i32) -> Slice {
    Slice {
        frame_num,
        poc,
        ..PICTURE
    }
}

/// A B picture that isn't a reference.
pub fn b(frame_num: u32, poc: i32) -> Slice {
    Slice {
        kind: B,
        ref_idc: 0,
        ..p(frame_num, poc)
    }
}

/// A picture of I slices that isn't an IDR.
pub fn i(frame_num: u32, poc: i32) -> Slice {
    Slice {
        kind: I,
        ..p(frame_num, poc)
    }
}

impl Slice {
    pub fn bits(&self, sps: &Sps) -> Bits {
        let mut w = Bits::default();
        w.ue(self.first_mb).ue(self.kind).ue(self.pps);
        w.u(sps.frame_num_bits, self.frame_num);
        if sps.interlaced {
            w.u(1, self.field.is_some().into());
            if let Some(bottom) = self.field {
                w.u(1, bottom.into());
            }
        }
        if self.nal_type == 5 {
            w.ue(self.idr);
        }
        match sps.poc_type {
            0 => {
                w.u(sps.lsb_bits, self.poc as u32);
            }
            1 => {
                w.se(self.poc);
            }
            _ => {}
        }
        if let Some(count) = self.redundant {
            w.ue(count);
        }
        if self.kind != I {
            if self.kind == B {
                w.u(1, 1);
            }
            let changed = self.active != [1; 2];
            w.u(1, changed.into());
            for &active in &self.active[..if self.kind == B { 2 } else { 1 }] {
                if changed {
                    w.ue(active - 1);
                }
            }
            w.u(1, u32::from(!self.reorder.is_empty()));
            if !self.reorder.is_empty() {
                self.reorder.iter().for_each(|&v| _ = w.ue(v));
                w.ue(3);
            }
            if self.kind == B {
                w.u(1, 0);
            }
        }
        if self.nal_type == 5 {
            w.u(2, 0);
        } else if self.ref_idc > 0 {
            let adaptive = self.mmco5 || !self.marking.is_empty();
            w.u(1, adaptive.into());
            self.marking.iter().for_each(|&v| _ = w.ue(v));
            if self.mmco5 {
                w.ue(5);
            }
            if adaptive {
                w.ue(0);
            }
        }
        // slice_qp_delta
        w.se(0);
        w
    }

    /// Something stands for the macroblocks, which the index doesn't read.
    pub fn nal(&self, sps: &Sps) -> Vec<u8> {
        self.with(sps, |w| _ = w.u(16, 0xA5A5))
    }

    /// `macroblocks` writes the slice data.
    pub fn with(&self, sps: &Sps, macroblocks: impl FnOnce(&mut Bits)) -> Vec<u8> {
        let mut w = self.bits(sps);
        macroblocks(&mut w);
        w.nal(self.ref_idc << 5 | self.nal_type)
    }

    /// Of one macroblock that holds its samples, all of them `value`.
    pub fn flat(&self, sps: &Sps, value: u8) -> Vec<u8> {
        self.with(sps, |w| {
            match self.kind {
                I => w.ue(25),
                P => w.ue(0).ue(5 + 25),
                _ => w.ue(0).ue(23 + 25),
            };
            while !w.0.len().is_multiple_of(8) {
                w.u(1, 0);
            }
            (0..384).for_each(|_| _ = w.u(8, value.into()));
        })
    }

    /// Of one macroblock that copies the picture `reference` of its list: the first one in a P
    /// slice, the second one in a B slice.
    pub fn copy(&self, sps: &Sps, reference: u32) -> Vec<u8> {
        self.with(sps, |w| {
            let active = if self.kind == P {
                w.ue(0).ue(0);
                self.active[0]
            } else {
                w.ue(0).ue(2);
                self.active[1]
            };
            match active {
                1 => {}
                2 => _ = w.u(1, 1 - reference),
                _ => _ = w.ue(reference),
            }
            // No difference to the predicted vector, and no coefficients.
            w.se(0).se(0).ue(0);
        })
    }

    /// With a slice type that there is none of, so that nothing behind it can be read.
    pub fn unreadable(&self, sps: &Sps) -> Vec<u8> {
        Slice { kind: 200, ..*self }.nal(sps)
    }
}

pub const DELIMITER: [u8; 6] = [0, 0, 0, 1, 9, 0xF0];

/// A recovery point message.
pub fn recovery(frames: u32, exact: bool, broken: bool) -> Vec<u8> {
    let mut payload = Bits::default();
    payload.ue(frames).u(1, exact.into()).u(1, broken.into());
    payload.u(2, 0).u(1, 1);
    while !payload.0.len().is_multiple_of(8) {
        payload.u(1, 0);
    }
    let mut message = Bits::default();
    message.u(8, 6).u(8, payload.0.len() as u32 / 8);
    message.0.extend(payload.0);
    message.nal(6)
}

/// Parameter sets, and then one slice for each picture.
pub fn stream(sps: &Sps, pictures: &[Slice]) -> Vec<u8> {
    let mut out = [sps.nal(), pps(0, sps.id)].concat();
    out.extend(pictures.iter().flat_map(|s| s.nal(sps)));
    out
}

/// An IDR and a P picture for each of `first..first + count`, `frame_num` and order count in step.
pub fn p_run(first: u32, count: u32) -> Vec<Slice> {
    let numbers = first..first + count;
    numbers.map(|n| p(n % 16, (2 * n % 64) as i32)).collect()
}
