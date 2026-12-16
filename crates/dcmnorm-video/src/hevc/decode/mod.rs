//! The HEVC decoder: the core of [rust_h265](https://github.com/roticv/rust_h265) 0.4.1 by
//! roticv, MIT OR Apache-2.0 (the licence texts are beside this crate's own). The README lists what
//! was left out and changed. Most file names are upstream's, so that its fixes can be carried over.
//!
//! It takes the slices of one picture after another from `hevc::segment`, or NAL units in stream
//! order, and then returns pictures in display order.
//!
//! What is marked `#[inline(never)]` here has many callers. Inlined, it takes 35 KB more of the
//! WebAssembly module (gzipped) and is no faster.

// The decoder keeps upstream's parsed headers whole, also the fields that nothing reads.
#![allow(dead_code)]

mod bitstream;
mod boundary_strength;
mod cabac;
mod cabac_tables;
mod coding_tree;
mod damage;
mod deblock;
mod decoder;
mod dpb;
mod error;
mod inter_pred;
mod intra;
mod intra_pred;
mod inverse_transform;
mod motion;
mod nal;
mod output;
mod picture_state;
mod pixel;
mod pps;
mod profile_tier_level;
mod qp;
mod reconstruction;
mod residual_coding;
mod sao;
mod scaling_list;
mod sequence;
mod slice;
mod sps;
mod syntax_elements;
#[cfg(test)]
mod test_support;

pub(crate) use bitstream::BitstreamReader;
pub(crate) use damage::Flaw;
pub(crate) use decoder::{Decoder, Picture};
pub(crate) use dpb::{DecodedPicture, DecodedPictureBuffer, PictureReferenceStatus};
pub(crate) use error::DecodeError;
pub(crate) use nal::{parse_annex_b, parse_nal, remove_emulation_prevention, NalUnit, NalUnitType};
pub(crate) use output::{OutputLimits, OutputQueue};
pub(crate) use pixel::PixelData;
pub(crate) use pps::{parse_pps, peek_pps_id, Pps};
pub(crate) use sequence::{is_reference, mark_references, missing_references, Sequence, Start};
pub(crate) use slice::{parse_slice_segment_header, SliceHeader};
pub(crate) use sps::{parse_sps, parse_vps_timing, peek_sps_id, Sps};
