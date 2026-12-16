//! What a picture does to the picture buffer. The index takes these steps with pictures that have
//! no samples and the decoder with those it decodes, so that both always hold the same.

use std::sync::Arc;

use super::decode::{
    apply_reference_marking, has_mmco5, DecodedPicture, Dpb, NalUnitType, PictureMeta,
    PictureStructure, SliceHeader, Sps,
};

/// A picture as its first readable slice has it, and as the index places it.
pub(super) struct Coming<'a> {
    pub(super) sps: &'a Sps,
    pub(super) header: &'a SliceHeader,
    pub(super) idr: bool,
    pub(super) ref_idc: u8,
    /// It is the second field of a frame.
    pub(super) second: bool,
    /// And the first one can't be read.
    pub(super) first_lost: bool,
    /// Its recovery point message says that the pictures in front of it are not the ones that it
    /// was made behind.
    pub(super) broken_link: bool,
    /// It is a keyframe, or the first field of one.
    pub(super) keyframe: bool,
}

/// What the numbers in its header come to.
pub(super) struct Entered {
    /// PicOrderCnt, and that of each field, for the picture itself.
    pub(super) poc: i32,
    pub(super) field_poc: [i32; 2],
    /// The same for the pictures behind it, with its frame_num, structure and size.
    pub(super) meta: PictureMeta,
    /// Pictures are missing in front of it.
    pub(super) lost: bool,
}

impl Coming<'_> {
    fn nal_type(&self) -> NalUnitType {
        NalUnitType::from(if self.idr { 5 } else { 1 })
    }

    /// Readies the buffer for decoding the picture. `frame` has the size and format of a frame.
    pub(super) fn enter(&self, dpb: &mut Dpb, frame: &PictureMeta) -> Entered {
        let (sps, header) = (self.sps, self.header);
        if !self.second && !self.idr {
            dpb.complete_lone_field();
        }
        dpb.set_max_ref_frames(sps.max_num_ref_frames);
        let poc = dpb.compute_poc(sps, header, self.nal_type(), self.ref_idc);
        let lost = !self.second && !self.idr && dpb.fill_frame_num_gap(sps, header, frame);
        if self.broken_link {
            dpb.lose_all();
        }
        if !self.idr && dpb.prev_ref_frame_num().is_none() {
            dpb.lose_track();
        }
        let field_poc = Dpb::frame_field_pocs(sps, header, poc);
        // One with memory management operation 5 goes on as frame_num 0, with the order counts
        // moved so that the smaller one is 0 (8.2.1, 8.2.5.4.5).
        let (frame_num, pic_order_cnt, later_field_poc) = if has_mmco5(&header.mmco_ops) {
            (0, 0, field_poc.map(|p| p.wrapping_sub(poc)))
        } else {
            (header.frame_num, poc, field_poc)
        };
        let (structure, height) = match (header.field_pic_flag, header.bottom_field_flag) {
            (false, _) => (PictureStructure::Frame, frame.height),
            (true, false) => (PictureStructure::TopField, frame.height / 2),
            (true, true) => (PictureStructure::BottomField, frame.height / 2),
        };
        let meta = PictureMeta {
            height,
            frame_num,
            pic_order_cnt,
            field_poc: later_field_poc,
            structure,
            ..*frame
        };
        Entered {
            poc,
            field_poc,
            meta,
            lost,
        }
    }

    /// Takes in the decoded picture, and drops those that it marks as unused.
    pub(super) fn leave(&self, dpb: &mut Dpb, picture: Arc<DecodedPicture>) {
        let header = self.header;
        if self.keyframe && !self.idr {
            // The second field may be shown first.
            let earlier = i32::from(header.field_pic_flag);
            dpb.pass_keyframe(picture.pic_order_cnt.saturating_sub(earlier));
        }
        apply_reference_marking(
            dpb,
            picture,
            self.nal_type(),
            self.ref_idc,
            header.frame_num,
            // log2_max_frame_num_minus4 is at most 12.
            1 << (self.sps.log2_max_frame_num_minus4 + 4),
            header.field_pic_flag,
            &header.mmco_ops,
            header.adaptive_ref_pic_marking,
            header.long_term_reference_flag,
        );
        let alone = header.field_pic_flag && (!self.second || self.first_lost);
        dpb.picture_done(alone && self.ref_idc > 0);
    }
}

/// The size and format of a frame of `sps`.
pub(super) fn frame_of(sps: &Sps) -> PictureMeta {
    let mb_width = sps.pic_width_in_mbs_minus1 + 1;
    let fields = if sps.frame_mbs_only_flag { 1 } else { 2 };
    PictureMeta {
        width: mb_width * 16,
        height: (sps.pic_height_in_map_units_minus1 + 1) * 16 * fields,
        frame_num: 0,
        pic_order_cnt: 0,
        field_poc: [0; 2],
        mb_width,
        is_intra: true,
        structure: PictureStructure::Frame,
        chroma_422: sps.chroma_format_idc == 2,
        sample_bytes: if sps.bit_depth_luma_minus8 > 0 { 2 } else { 1 },
    }
}
