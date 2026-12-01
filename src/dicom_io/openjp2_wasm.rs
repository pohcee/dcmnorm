#![cfg(target_arch = "wasm32")]

use std::borrow::Cow;

use dcmnorm_core::value::Value;
use dcmnorm_dictionary::tags;
use dcmnorm_object::DefaultDicomObject;
use openjp2::Image;

/// Pure-Rust structural JPEG 2000 codestream header inspection, mirroring
/// `dcmnorm_jpeg2000::codestream` so WASM avoids the C/C++ `dcmnorm-jpeg2000` crate.
pub(super) mod codestream {
    pub const JP2_SIGNATURE: [u8; 12] = [
        0x00, 0x00, 0x00, 0x0C, 0x6A, 0x50, 0x20, 0x20, 0x0D, 0x0A, 0x87, 0x0A,
    ];
    const SOC: [u8; 2] = [0xFF, 0x4F];
    const SIZ: [u8; 2] = [0xFF, 0x51];
    const COD: u8 = 0x52;
    const SOT: u8 = 0x90;
    const SOD: u8 = 0x93;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct Located<'a> {
        pub codestream: &'a [u8],
    }

    pub fn locate(fragment: &[u8]) -> Option<Located<'_>> {
        if fragment.starts_with(&SOC) {
            return Some(Located {
                codestream: fragment,
            });
        }
        if !fragment.starts_with(&JP2_SIGNATURE) {
            return None;
        }
        let mut pos = 0usize;
        while pos + 8 <= fragment.len() {
            let lbox = u32::from_be_bytes(fragment[pos..pos + 4].try_into().ok()?) as u64;
            let kind = &fragment[pos + 4..pos + 8];
            let (header, length) = match lbox {
                0 => (8u64, (fragment.len() - pos) as u64),
                1 => {
                    let xl = fragment.get(pos + 8..pos + 16)?;
                    (16, u64::from_be_bytes(xl.try_into().ok()?))
                }
                2..=7 => return None,
                n => (8, n),
            };
            if length < header {
                return None;
            }
            let payload_start = pos + header as usize;
            if kind == b"jp2c" {
                let end = (pos as u64)
                    .saturating_add(length)
                    .min(fragment.len() as u64) as usize;
                let codestream = fragment.get(payload_start..end)?;
                return codestream
                    .starts_with(&SOC)
                    .then_some(Located { codestream });
            }
            pos = usize::try_from((pos as u64).checked_add(length)?).ok()?;
        }
        None
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct Siz {
        pub precisions: Vec<u8>,
    }

    impl Siz {
        pub fn components(&self) -> u16 {
            self.precisions.len() as u16
        }

        pub fn max_precision(&self) -> u8 {
            self.precisions.iter().copied().max().unwrap_or(0)
        }
    }

    pub fn read_siz(codestream: &[u8]) -> Option<Siz> {
        if !codestream.starts_with(&SOC) || codestream.get(2..4)? != SIZ {
            return None;
        }
        let segment = &codestream[4..];
        let lsiz = usize::from(u16::from_be_bytes(segment.get(0..2)?.try_into().ok()?));
        let u32_at = |offset: usize| -> Option<u32> {
            Some(u32::from_be_bytes(
                segment.get(offset..offset + 4)?.try_into().ok()?,
            ))
        };
        let (xsiz, ysiz, xosiz, yosiz) = (u32_at(4)?, u32_at(8)?, u32_at(12)?, u32_at(16)?);
        let csiz = usize::from(u16::from_be_bytes(segment.get(36..38)?.try_into().ok()?));
        if csiz == 0 || lsiz != 38 + 3 * csiz || xsiz <= xosiz || ysiz <= yosiz {
            return None;
        }
        let components = segment.get(38..38 + 3 * csiz)?;
        let precisions = components
            .chunks_exact(3)
            .map(|component| (component[0] & 0x7F) + 1)
            .collect();
        Some(Siz { precisions })
    }

    pub fn uses_mct(codestream: &[u8]) -> Option<bool> {
        if !codestream.starts_with(&SOC) {
            return None;
        }
        let mut pos = 2usize;
        loop {
            let marker = codestream.get(pos..pos + 2)?;
            if marker[0] != 0xFF || marker[1] == SOT || marker[1] == SOD {
                return None;
            }
            let length = usize::from(u16::from_be_bytes(
                codestream.get(pos + 2..pos + 4)?.try_into().ok()?,
            ));
            if length < 2 {
                return None;
            }
            if marker[1] == COD {
                return codestream.get(pos + 8).map(|&mct| mct != 0);
            }
            pos += 2 + length;
        }
    }
}

/// Decodes a single JPEG 2000 or HTJ2K encapsulated frame from `object` into
/// interleaved native little-endian pixel bytes using pure-Rust `openjp2` 0.7.
pub(super) fn decode_jpeg2000_frame(
    object: &DefaultDicomObject,
    frame_index: usize,
) -> Result<Vec<u8>, String> {
    let cols = object
        .get(tags::COLUMNS)
        .and_then(|e| e.uint16().ok())
        .ok_or_else(|| "missing Columns attribute".to_owned())? as usize;
    let rows = object
        .get(tags::ROWS)
        .and_then(|e| e.uint16().ok())
        .ok_or_else(|| "missing Rows attribute".to_owned())? as usize;
    let samples_per_pixel = object
        .get(tags::SAMPLES_PER_PIXEL)
        .and_then(|e| e.uint16().ok())
        .unwrap_or(1) as usize;
    let bits_allocated = object
        .get(tags::BITS_ALLOCATED)
        .and_then(|e| e.uint16().ok())
        .ok_or_else(|| "missing BitsAllocated attribute".to_owned())?;

    if bits_allocated != 8 && bits_allocated != 16 {
        return Err(format!(
            "BitsAllocated other than 8 or 16 is not supported (got {bits_allocated})"
        ));
    }

    let number_of_frames = object
        .get(tags::NUMBER_OF_FRAMES)
        .and_then(|e| e.to_str().ok())
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(1);

    if frame_index >= number_of_frames {
        return Err(format!(
            "frame index {frame_index} out of bounds for {number_of_frames} frame(s)"
        ));
    }

    let pixel_data = object
        .element(tags::PIXEL_DATA)
        .map_err(|e| format!("missing PixelData element: {e}"))?;
    let Value::PixelSequence(pixel_seq) = pixel_data.value() else {
        return Err("expected encapsulated JPEG 2000 PixelData".to_owned());
    };

    let fragments = pixel_seq.fragments();
    let offset_table = pixel_seq.offset_table();

    let frame_bytes: Cow<'_, [u8]> = if fragments.len() == number_of_frames {
        Cow::Borrowed(
            fragments
                .get(frame_index)
                .ok_or_else(|| format!("missing fragment for frame {frame_index}"))?,
        )
    } else if number_of_frames == 1 {
        let mut combined = Vec::new();
        for frag in fragments {
            combined.extend_from_slice(frag);
        }
        Cow::Owned(combined)
    } else {
        let base_offset = offset_table.get(frame_index).copied();
        let base_offset = if frame_index == 0 {
            base_offset.unwrap_or(0) as usize
        } else {
            base_offset.ok_or_else(|| {
                format!("missing Basic Offset Table entry for frame {frame_index}")
            })? as usize
        };
        let next_offset = offset_table
            .get(frame_index + 1)
            .copied()
            .map(|v| v as usize);

        let mut offset = 0usize;
        let mut combined = Vec::new();
        for frag in fragments {
            if offset >= base_offset {
                combined.extend_from_slice(frag);
            }
            offset += frag.len() + 8;
            if let Some(next) = next_offset {
                if offset >= next {
                    break;
                }
            }
        }
        Cow::Owned(combined)
    };

    let image = Image::from_bytes(&frame_bytes)
        .map_err(|e| format!("pure-Rust openjp2 decode failed: {e}"))?;

    let bytes_per_sample = usize::from(bits_allocated / 8);
    let expected_pixels = cols * rows;
    let mut dst = vec![0u8; expected_pixels * samples_per_pixel * bytes_per_sample];

    for (comp_idx, comp) in image.components().iter().enumerate() {
        if comp_idx >= samples_per_pixel {
            break;
        }
        let samples = &comp.data;
        if samples.len() > expected_pixels {
            return Err(format!(
                "decoded component {comp_idx} has {} samples, exceeding {cols}x{rows}",
                samples.len()
            ));
        }
        for (pixel_idx, &sample) in samples.iter().enumerate() {
            let offset =
                pixel_idx * samples_per_pixel * bytes_per_sample + comp_idx * bytes_per_sample;
            dst[offset..offset + bytes_per_sample]
                .copy_from_slice(&sample.to_le_bytes()[..bytes_per_sample]);
        }
    }

    Ok(dst)
}

/// Decodes all JPEG 2000 / HTJ2K frames from `object` into concatenated native
/// little-endian pixel bytes using pure-Rust `openjp2` 0.7.
pub(super) fn decode_jpeg2000_all_frames(object: &DefaultDicomObject) -> Result<Vec<u8>, String> {
    let number_of_frames = object
        .get(tags::NUMBER_OF_FRAMES)
        .and_then(|e| e.to_str().ok())
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(1);

    let mut decoded = Vec::new();
    for frame_index in 0..number_of_frames {
        let frame = decode_jpeg2000_frame(object, frame_index)?;
        decoded.extend_from_slice(&frame);
    }
    Ok(decoded)
}
