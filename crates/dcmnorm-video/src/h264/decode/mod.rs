//! The H.264 decoder: the core of [rust_h264](https://github.com/roticv/rust_h264) 0.6.1 by
//! roticv, MIT OR Apache-2.0 (the licence texts are beside this crate's own). The README lists what
//! was left out and changed. File names are upstream's, so that its fixes can be carried over.
//!
//! It decodes one slice at a time, and manages the picture buffer. What belongs to a picture, and when
//! it is shown, is for the index and the segment decoder to say.

mod bitstream;
mod cabac;
mod cabac_tables;
mod cavlc;
mod chroma;
mod deblock;
mod decode_cabac;
mod decode_cavlc;
mod decoder;
mod dpb;
mod error;
mod inter_pred;
mod intra_pred;
mod mv_pred;
mod nal;
mod neighbor;
mod pixel;
mod pps;
mod residual;
mod scalar;
mod sei;
mod slice;
mod slice_context;
mod sps;

#[cfg(test)]
pub(crate) use bitstream::BitWriter;
pub(crate) use bitstream::BitstreamReader;
pub(crate) use decoder::{
    apply_reference_marking, check_supported, has_mmco5, prepare_slice, run_slice, PictureState,
};
pub(crate) use dpb::{DecodedPicture, Dpb, DpbState, Flaws, Motion, PictureMeta, PictureStructure};
pub(crate) use error::DecodeError;
pub(crate) use nal::{
    find_start_code, parse_nal_bytes, remove_emulation_prevention, NalUnit, NalUnitType,
};
pub(crate) use pps::{parse_pps, Pps};
pub(crate) use sei::{recovery_points, RecoveryPoint};
pub(crate) use slice::{parse_slice_header, SliceHeader, SliceType};
pub(crate) use sps::{parse_sps, Sps};

/// The standard's tables that the encoder needs too.
pub(super) mod tables {
    #[cfg(test)]
    pub(in crate::h264) use super::cabac::CabacReader;
    pub(in crate::h264) use super::cabac::{
        initial_contexts, ContextVariable, LevelCounts, ResidualContexts, LAST_INC_8X8,
        LEVEL_U_COFF, SIGNIFICANT_INC_8X8_FRAME,
    };
    pub(in crate::h264) use super::deblock::{ALPHA_TABLE, BETA_TABLE, TC0_TABLE};
    pub(in crate::h264) use super::residual::{
        inverse_dct_8x8, DEQUANT_8X8_POS_CAT, LEVEL_SCALE, LEVEL_SCALE_8X8, QPC_TABLE, ZIGZAG_4X4,
        ZIGZAG_8X8_CABAC,
    };
}
