//! NAL units, the parameter sets and slice headers (7.3).

use super::level::{Format, Level};
use crate::bits::BitWriter;

/// nal_unit_type.
const SLICE: u8 = 1;
const IDR_SLICE: u8 = 5;
const SEQUENCE: u8 = 7;
const PICTURE: u8 = 8;

/// Bits of frame_num.
const FRAME_NUM_BITS: u32 = 8;

/// The quantiser that slices give theirs relative to.
const BASE_QP: i32 = 26;

fn ue(w: &mut BitWriter, value: u32) {
    let bits = 32 - (value + 1).leading_zeros();
    w.put(0, bits - 1);
    w.put(value + 1, bits);
}

fn se(w: &mut BitWriter, value: i32) {
    ue(w, 2 * value.unsigned_abs() - u32::from(value > 0));
}

/// A NAL unit without a start code: `payload` with the bytes in it that keep start codes out.
fn nal(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + payload.len() / 64 + 8);
    // Everything here is needed by what follows, so nal_ref_idc is never 0.
    out.push(3 << 5 | kind);
    let mut zeros = 0;
    for &byte in payload {
        if zeros == 2 && byte <= 3 {
            out.push(3);
            zeros = 0;
        }
        zeros = if byte == 0 { zeros + 1 } else { 0 };
        out.push(byte);
    }
    out
}

/// The sequence parameter set, as a NAL unit.
pub(super) fn sequence(format: &Format, width: u32, height: u32, level: Level) -> Vec<u8> {
    let mut w = BitWriter::default();
    // High profile, without constraints.
    w.put(100, 8);
    w.put(0, 8);
    w.put(level.idc().into(), 8);
    ue(&mut w, 0);
    // 4:2:0 of 8 bits, no bypass and no scaling matrices.
    for value in [1, 0, 0] {
        ue(&mut w, value);
    }
    w.put(0, 2);
    ue(&mut w, FRAME_NUM_BITS - 4);
    // Frames are shown in the order they are sent in.
    ue(&mut w, 2);
    ue(&mut w, format.references);
    w.put(0, 1);
    ue(&mut w, format.mb_width - 1);
    ue(&mut w, format.mb_height - 1);
    // Frames only, and direct_8x8_inference_flag, which most levels want set.
    w.put(0b11, 2);
    // Cropping counts in chroma samples, so an odd size is shown with one more column or row, which
    // repeats the last one.
    let crop = [
        (16 * format.mb_width - width) / 2,
        (16 * format.mb_height - height) / 2,
    ];
    w.put(u32::from(crop != [0, 0]), 1);
    if crop != [0, 0] {
        for value in [0, crop[0], 0, crop[1]] {
            ue(&mut w, value);
        }
    }

    // Video usability information: square samples, no overscan information.
    w.put(1, 1);
    w.put(1, 1);
    w.put(1, 8);
    w.put(0, 1);
    // Unspecified video format, limited range; primaries, transfer and matrix of BT.601.
    w.put(1, 1);
    w.put(5, 3);
    w.put(0, 1);
    w.put(1, 1);
    for _ in 0..3 {
        w.put(6, 8);
    }
    // Chroma is where it is by default. Time counts in fields, at a fixed rate.
    w.put(0, 1);
    w.put(1, 1);
    w.put(format.rate.den, 32);
    w.put(2 * format.rate.num, 32);
    w.put(1, 1);
    // No buffer model is sent and no picture structure.
    w.put(0, 3);
    // Restrictions: vectors may leave the picture, no promise about sizes, the longest vectors as
    // powers of two, no frame waits for another one to be shown.
    w.put(1, 1);
    w.put(1, 1);
    for value in [0, 0, 13, 11, 0, format.references] {
        ue(&mut w, value);
    }
    w.put(1, 1);
    nal(SEQUENCE, &w.finish())
}

/// The picture parameter set, as a NAL unit.
pub(super) fn picture(format: &Format) -> Vec<u8> {
    let mut w = BitWriter::default();
    ue(&mut w, 0);
    ue(&mut w, 0);
    // CABAC, no field order, one slice group.
    w.put(0b10, 2);
    ue(&mut w, 0);
    ue(&mut w, format.references - 1);
    ue(&mut w, 0);
    // No weighted prediction.
    w.put(0, 3);
    // The quantisers of slices and SP slices, and chroma as luma.
    for value in [BASE_QP - 26, 0, 0] {
        se(&mut w, value);
    }
    // Deblocking as by default, intra prediction from anything, no redundant pictures.
    w.put(0, 3);
    // The 8x8 transform, no scaling matrices, Cr as Cb.
    w.put(0b10, 2);
    se(&mut w, 0);
    w.put(1, 1);
    nal(PICTURE, &w.finish())
}

/// The header of the only slice of a frame.
pub(super) struct Slice {
    /// Its number in the segment. The first one is the keyframe.
    pub(super) frame: u32,
    /// Two keyframes in a row need different ones.
    pub(super) idr_id: u32,
    pub(super) qp: i32,
    /// How many frames it may be predicted from, and how many the picture parameter set says.
    pub(super) references: u32,
    pub(super) usual_references: u32,
}

impl Slice {
    /// The bytes that the arithmetic code follows.
    pub(super) fn header(&self) -> Vec<u8> {
        let mut w = BitWriter::default();
        let key = self.frame == 0;
        ue(&mut w, 0);
        ue(&mut w, if key { 7 } else { 5 });
        ue(&mut w, 0);
        w.put(self.frame % (1 << FRAME_NUM_BITS), FRAME_NUM_BITS);
        if key {
            ue(&mut w, self.idr_id);
            // Earlier frames are shown, and this one is kept like others.
            w.put(0, 2);
        } else {
            let fewer = self.references != self.usual_references;
            w.put(fewer.into(), 1);
            if fewer {
                ue(&mut w, self.references - 1);
            }
            // The list of references stays as it is, and the oldest one makes room.
            w.put(0, 2);
            ue(&mut w, 0);
        }
        se(&mut w, self.qp - BASE_QP);
        while w.len() % 8 != 0 {
            w.put(1, 1);
        }
        w.finish()
    }

    /// The finished slice as a NAL unit.
    pub(super) fn nal(&self, payload: &[u8]) -> Vec<u8> {
        nal(if self.frame == 0 { IDR_SLICE } else { SLICE }, payload)
    }
}
