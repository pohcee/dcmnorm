//! What goes from one picture to the next besides samples and motion. The decoder and the index
//! both keep it here, so that they cannot disagree.

use std::collections::HashSet;

use crate::hevc::decode::decoder::Decoder;
use crate::hevc::decode::dpb::{
    DecodedPictureBuffer, PictureReferenceStatus, ReferencePictureSets,
};
use crate::hevc::decode::error::DecodeError;
use crate::hevc::decode::nal::NalUnitType;
use crate::hevc::decode::slice::SliceHeader;
use crate::hevc::decode::sps::Sps;

/// Where a decoder is in the stream, for the picture order counts (8.3.1) and for the RASL
/// pictures that are skipped (8.1.3).
#[derive(Default)]
pub(crate) struct Sequence {
    /// POC of the most recent decoded picture with `temporal_id == 0` (and
    /// not a sub-layer non-reference or RASL/RADL picture): the
    /// "prevTid0Pic" of spec 8.3.1, from which a picture's POC follows.
    pub(crate) prev_tid0_poc: i32,
    /// True once any picture has been decoded. Together with `after_eos`
    /// this decides whether an IRAP picture starts a new coded video
    /// sequence and so has NoRaslOutputFlag = 1 (spec 8.1.3): the first
    /// picture in the bitstream, or the first picture after an EOS NAL.
    /// IDR and BLA pictures always have NoRaslOutputFlag = 1 regardless.
    seen_picture: bool,
    /// True after an end-of-sequence NAL until the next picture starts.
    after_eos: bool,
    /// True while the RASL pictures associated with the most recent CRA
    /// must be skipped because that CRA had NoRaslOutputFlag = 1 (spec
    /// 8.1.3 / 8.3.2): their references precede the CRA and were never
    /// decoded. Cleared at the next IRAP picture.
    skip_rasl: bool,
    /// The POCs of the pictures of this sequence. No two are the same.
    counts: HashSet<i32>,
    /// The highest of them.
    highest: Option<i32>,
    /// That of the last IRAP picture.
    keyframe: Option<i32>,
}

/// How a picture relates to those before it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Start {
    /// It starts a coded video sequence: NoRaslOutputFlag is 1.
    pub(crate) new_sequence: bool,
    /// There are pictures of another sequence before it, whose output ends
    /// here (C.5.2.2).
    pub(crate) ends_another: bool,
}

impl Sequence {
    /// An end of sequence NAL unit: the next picture must be an IRAP and
    /// starts a new coded video sequence (NoRaslOutputFlag = 1).
    pub(crate) fn end(&mut self) {
        self.after_eos = true;
    }

    /// Whether the picture is not decoded and not shown.
    pub(crate) fn skips(&self, nut: NalUnitType) -> bool {
        matches!(nut, NalUnitType::RaslN | NalUnitType::RaslR) && self.skip_rasl
    }

    /// Enters the next picture. What [`skips`](Self::skips) says holds for it then.
    pub(crate) fn start_picture(&mut self, nut: NalUnitType) -> Start {
        // Spec 8.1.3: an IRAP picture has NoRaslOutputFlag = 1 when it
        // is IDR, BLA, the first picture in the bitstream, or the first
        // picture after an EOS NAL. Such a picture starts a new coded
        // video sequence: its POC MSB is 0 (8.3.1) and, for a CRA, the
        // associated RASL pictures are not decoded (8.1.3).
        let new_sequence = nut.is_irap() && (!nut.is_cra() || !self.seen_picture || self.after_eos);
        // Behind an EOS any other picture has lost its keyframe.
        let ends_another = self.seen_picture && (new_sequence || self.after_eos);
        if new_sequence || ends_another {
            self.restart();
        }
        if nut.is_irap() {
            // RASL pictures are skipped after any IRAP with NoRaslOutputFlag
            // = 1: a BLA always, a CRA that starts decoding (spec 8.1.3).
            // IDR pictures have no associated RASL pictures.
            self.skip_rasl = new_sequence;
            self.keyframe = None;
        }
        self.seen_picture = true;
        self.after_eos = false;
        Start {
            new_sequence,
            ends_another,
        }
    }

    fn restart(&mut self) {
        self.counts.clear();
        self.highest = None;
        self.keyframe = None;
    }

    /// Takes in the POC of a picture. Returns whether it can't belong to the
    /// sequence of those before it: the start of another one was lost then,
    /// somewhere in between. Nothing may be predicted from the pictures before
    /// this one, as the same numbers mean others. `restarts` says whether
    /// something else shows that: another SPS, as only the start of a sequence
    /// can bring one into force (7.4.2.4.2), or a damaged EOS NAL unit.
    pub(crate) fn contradicts(&mut self, nut: NalUnitType, poc: i32, restarts: bool) -> bool {
        // Those before an IRAP picture are shown before it, and of those behind
        // it only the leading ones are (7.4.2.2, 8.3.1).
        let misplaced = if nut.is_irap() {
            self.highest.is_some_and(|highest| poc < highest)
        } else {
            let leads = nut.is_leading();
            self.keyframe
                .is_some_and(|keyframe| (poc < keyframe) != leads)
        };
        let contradicts = restarts || misplaced || self.counts.contains(&poc);
        if contradicts {
            self.restart();
        }
        self.counts.insert(poc);
        self.highest = self.highest.max(Some(poc));
        if nut.is_irap() {
            self.keyframe = Some(poc);
        }
        contradicts
    }

    /// PicOrderCntVal of the picture whose first slice has the header `sh`.
    pub(crate) fn order_count(
        &self,
        sh: &SliceHeader,
        sps: &Sps,
        start: Start,
    ) -> Result<i32, DecodeError> {
        if sh.nal_unit_type.is_idr() {
            return Ok(0);
        }
        Decoder::compute_poc(
            self.prev_tid0_poc,
            sh.slice_pic_order_cnt_lsb,
            sps.log2_max_pic_order_cnt_lsb,
            start.new_sequence,
        )
        .ok_or(DecodeError::InvalidSyntax("PicOrderCntVal out of range"))
    }

    /// Spec 8.3.1: prevTid0Pic is simply the previous TemporalId-0 picture
    /// that is not RASL/RADL/sub-layer non-reference. IRAP pictures qualify
    /// like any other, so store their actual POC (a mid-stream CRA keeps a
    /// non-zero POC; a BLA's POC is its LSB).
    pub(crate) fn end_picture(&mut self, nut: NalUnitType, temporal_id: u8, poc: i32) {
        let is_tid0 = temporal_id == 0
            && !nut.is_sub_layer_non_reference()
            && !matches!(nut, NalUnitType::RadlR | NalUnitType::RaslR);
        if is_tid0 {
            self.prev_tid0_poc = poc;
        }
    }
}

/// The reference picture set of a picture, whose `sh.poc` is known, and marks the pictures in `dpb`
/// by it (8.3.2).
pub(crate) fn mark_references(
    sh: &SliceHeader,
    sps: &Sps,
    start: Start,
    dpb: &DecodedPictureBuffer,
) -> Result<ReferencePictureSets, DecodeError> {
    let log2_max_poc_lsb = sps.log2_max_pic_order_cnt_lsb;
    let mut rps =
        Decoder::derive_rps_from_slice_header_parts(sh, &sps.st_ref_pic_sets, log2_max_poc_lsb)?;
    // No decoder has to hold more (MaxDpbSize, A.4.2).
    if rps.all().count() > 16 {
        return Err(DecodeError::InvalidSyntax(
            "more than 16 reference pictures",
        ));
    }
    if sh.nal_unit_type.is_irap() {
        // An IRAP picture predicts from nothing: its Curr sets
        // are empty (8.3.2), so no reference is generated for
        // them.
        rps.st_curr_before.clear();
        rps.st_curr_after.clear();
        rps.lt_curr.clear();
    }
    if start.new_sequence {
        // 8.3.2: a picture starting a coded video sequence marks
        // every picture in the DPB unused; its RPS names only
        // pictures that will never be decoded (8.3.3), not
        // older pictures that happen to share a POC.
        dpb.unmark_all_references();
    } else {
        Decoder::apply_rps_marking(&mut rps, dpb, log2_max_poc_lsb);
    }
    Ok(rps)
}

/// The pictures that the current one may predict from (RefPicSetStCurrBefore, StCurrAfter, LtCurr)
/// and that are not in `dpb`. A sound stream has none.
pub(crate) fn missing_references(
    rps: &ReferencePictureSets,
    dpb: &DecodedPictureBuffer,
) -> Vec<(i32, PictureReferenceStatus)> {
    // In order, and one named twice (a damaged RPS) only once.
    let mut missing: Vec<(i32, PictureReferenceStatus)> = Vec::new();
    let mut add = |poc, status| {
        if let Err(place) = missing.binary_search_by_key(&poc, |&(poc, _)| poc) {
            missing.insert(place, (poc, status));
        }
    };
    for &poc in rps.st_curr_before.iter().chain(&rps.st_curr_after) {
        if dpb.find_st_ref(poc).is_none() {
            add(poc, PictureReferenceStatus::ShortTerm);
        }
    }
    for &poc in &rps.lt_curr {
        let present = dpb
            .pictures()
            .iter()
            .any(|p| p.poc == poc && p.reference_status() == PictureReferenceStatus::LongTerm);
        if !present {
            add(poc, PictureReferenceStatus::LongTerm);
        }
    }
    missing
}

/// Whether later pictures may predict from one with this NAL unit type and TemporalId.
pub(crate) fn is_reference(nut: NalUnitType, temporal_id: u8, sps: &Sps) -> bool {
    // Pictures of a higher sub-layer may still predict from the others.
    let highest = temporal_id >= sps.sps_max_sub_layers_minus1;
    !(highest && nut.is_sub_layer_non_reference())
}
