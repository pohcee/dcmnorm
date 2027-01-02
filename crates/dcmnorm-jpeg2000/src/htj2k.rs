//! HTJ2K (JPEG 2000 Part 15) and Part 1 decode and lossless HTJ2K encode via pure-Rust `j2k`.

use j2k::{
    encode_j2k_lossless, CpuDecodeParallelism, DecodeSettings, J2kBlockCodingMode, J2kDecoder,
    J2kEncodeValidation, J2kLosslessEncodeOptions, J2kLosslessSamples, J2kMarkerSegment,
    J2kProgressionOrder, J2kView, ReversibleTransform,
};

use crate::codestream::{lacks_image_data, locate, with_end_marker};
use crate::stuffing::or_corrected;
use crate::threads::per_call_threads;
use crate::{DecodedComponent, DecodedImage};

/// Historical diagnostic env var kept for API compatibility.
pub const SIMD_ENV: &str = "DCMNORM_HTJ2K_SIMD";

/// Which compiled JPEG 2000 backend variant this process uses.
pub fn variant_name() -> &'static str {
    "j2k-rust"
}

fn decode_parallelism() -> CpuDecodeParallelism {
    if per_call_threads() <= 1 {
        CpuDecodeParallelism::Serial
    } else {
        CpuDecodeParallelism::Auto
    }
}

fn parse_view(codestream: &[u8]) -> Result<J2kView<'_>, String> {
    J2kView::parse(codestream).or_else(|strict_err| {
        // Some JP2-wrapped DICOM fragments carry non-strict container metadata boxes; allow
        // lenient JP2/JPH metadata recovery only for JP2/JPH containers, never raw codestreams.
        if codestream.starts_with(&crate::codestream::JP2_SIGNATURE) {
            J2kView::parse_with_settings(codestream, DecodeSettings::lenient())
                .map_err(|e| e.to_string())
        } else {
            Err(strict_err.to_string())
        }
    })
}

fn native_plane_to_i32(plane: &j2k::J2kNativeComponentPlane) -> Result<Vec<i32>, String> {
    let data = plane.data();
    let signed = plane.signed();
    match plane.bytes_per_sample() {
        1 => Ok(data
            .iter()
            .map(|&b| {
                if signed {
                    i32::from(b as i8)
                } else {
                    i32::from(b)
                }
            })
            .collect()),
        2 => Ok(data
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&[lo, hi]| {
                if signed {
                    i32::from(i16::from_le_bytes([lo, hi]))
                } else {
                    i32::from(u16::from_le_bytes([lo, hi]))
                }
            })
            .collect()),
        3 => Ok(data
            .as_chunks::<3>()
            .0
            .iter()
            .map(|&[lo, mid, hi]| {
                // The sign is in the highest byte.
                let value = i32::from_le_bytes([0, lo, mid, hi]);
                if signed {
                    value >> 8
                } else {
                    (value as u32 >> 8) as i32
                }
            })
            .collect()),
        4 => Ok(data
            .as_chunks::<4>()
            .0
            .iter()
            .map(|&c| i32::from_le_bytes(c))
            .collect()),
        other => Err(format!("unsupported decoded bytes_per_sample: {other}")),
    }
}

/// Says so in the log if part of an image that was decoded isn't there. A caller that shows the image finds that out
/// with [`crate::codestream::defect`].
fn warn_of_missing_data(codestream: &[u8]) {
    if locate(codestream).is_some_and(|located| lacks_image_data(located.codestream)) {
        tracing::warn!("part of the JPEG 2000 image data is missing: what is left was decoded, at a lower quality or with blank parts");
    }
}

/// Decodes a raw HTJ2K, classic Part 1, or JP2-wrapped codestream at full resolution.
///
/// An image that lacks part of its data is decoded too, with a warning in the log.
pub fn decode(codestream: &[u8]) -> Result<DecodedImage, String> {
    or_corrected(with_end_marker(codestream), decode_as_is)
}

fn decode_as_is(codestream: &[u8]) -> Result<DecodedImage, String> {
    let view = parse_view(codestream)?;
    let mut decoder = J2kDecoder::from_view(view).map_err(|e| e.to_string())?;
    decoder.set_cpu_decode_parallelism(decode_parallelism());
    let decoded = decoder
        .decode_native_components()
        .map_err(|e| format!("j2k decode failed: {e}"))?;
    warn_of_missing_data(codestream);

    let mut components = Vec::with_capacity(decoded.planes().len());
    for plane in decoded.planes() {
        let (width, height) = plane.dimensions();
        components.push(DecodedComponent {
            width,
            height,
            precision: plane.bit_depth(),
            signed: plane.signed(),
            data: native_plane_to_i32(plane)?,
        });
    }
    Ok(DecodedImage { components })
}

/// Why [`decode_into`] didn't fill the buffer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeIntoError {
    /// The codestream's layout differs from the expected one (component count, dimensions,
    /// per-component size/depth, or a depth too wide for the sample size). Nothing was decoded;
    /// use [`decode`] instead.
    LayoutMismatch {
        components: u16,
        width: u32,
        height: u32,
        depth: u8,
    },
    /// The codestream couldn't be decoded.
    Failed(String),
}

/// Decodes straight into `out` as DICOM native pixel data: `components` samples interleaved per
/// pixel, `bytes_per_sample` (1 or 2) little-endian bytes each (low bits of the two's-complement
/// value for signed data). Images that lack part of their data: as [`decode`].
pub fn decode_into(
    codestream: &[u8],
    out: &mut [u8],
    bytes_per_sample: u32,
    components: u16,
    width: u32,
    height: u32,
) -> Result<(), DecodeIntoError> {
    if bytes_per_sample != 1 && bytes_per_sample != 2 {
        return Err(DecodeIntoError::Failed(format!(
            "unsupported bytes_per_sample {bytes_per_sample} (expected 1 or 2)"
        )));
    }

    // Another layout is no fault of the codestream's, so there is nothing to correct then.
    or_corrected(
        with_end_marker(codestream),
        |codestream| match decode_into_as_is(
            codestream,
            out,
            bytes_per_sample,
            components,
            width,
            height,
        ) {
            Err(DecodeIntoError::Failed(error)) => Err(error),
            done => Ok(done),
        },
    )
    .map_err(DecodeIntoError::Failed)?
}

fn decode_into_as_is(
    codestream: &[u8],
    out: &mut [u8],
    bytes_per_sample: u32,
    components: u16,
    width: u32,
    height: u32,
) -> Result<(), DecodeIntoError> {
    let view = parse_view(codestream).map_err(DecodeIntoError::Failed)?;
    let info = view.info();
    let (actual_w, actual_h) = info.dimensions;
    let actual_components = info.components;
    let (actual_depth, mixed_depth, subsampled) = if let Some(support) = view.support_info() {
        let depth = support.components.first().map_or(0, |c| c.bit_depth);
        (
            depth,
            support.has_mixed_bit_depths(),
            support.has_component_subsampling(),
        )
    } else {
        (0, false, false)
    };

    if actual_components != components
        || actual_w != width
        || actual_h != height
        || mixed_depth
        || subsampled
        || actual_depth == 0
        || u32::from(actual_depth) > bytes_per_sample * 8
    {
        return Err(DecodeIntoError::LayoutMismatch {
            components: actual_components,
            width: actual_w,
            height: actual_h,
            depth: actual_depth,
        });
    }

    let expected_bytes = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(usize::from(components)))
        .and_then(|n| n.checked_mul(bytes_per_sample as usize))
        .ok_or_else(|| DecodeIntoError::Failed("output buffer size overflow".to_owned()))?;
    if out.len() < expected_bytes {
        return Err(DecodeIntoError::Failed(format!(
            "output buffer too small: got {}, expected at least {expected_bytes}",
            out.len()
        )));
    }

    let mut decoder =
        J2kDecoder::from_view(view).map_err(|e| DecodeIntoError::Failed(e.to_string()))?;
    decoder.set_cpu_decode_parallelism(decode_parallelism());
    let decoded = decoder
        .decode_native_components()
        .map_err(|e| DecodeIntoError::Failed(format!("j2k decode failed: {e}")))?;
    warn_of_missing_data(codestream);

    let planes = decoded.planes();
    if planes.len() != usize::from(components)
        || planes.iter().any(|p| p.dimensions() != (width, height))
    {
        let first = planes.first();
        let (w, h) = first.map_or((0, 0), |p| p.dimensions());
        return Err(DecodeIntoError::LayoutMismatch {
            components: planes.len() as u16,
            width: w,
            height: h,
            depth: first.map_or(0, |p| p.bit_depth()),
        });
    }

    let dst = &mut out[..expected_bytes];
    let bps = bytes_per_sample as usize;
    let n_pix = width as usize * height as usize;

    // Fast path for single-component grayscale: copy straight from the fused grayscale IDWT plane.
    if planes.len() == 1 {
        let plane = &planes[0];
        let src = plane.data();
        if usize::from(plane.bytes_per_sample()) == bps {
            dst.copy_from_slice(src);
        } else if plane.bytes_per_sample() == 1 && bps == 2 {
            let signed = plane.signed();
            for (s, d) in src.iter().zip(dst.as_chunks_mut::<2>().0.iter_mut()) {
                *d = if signed {
                    i16::from(*s as i8).to_le_bytes()
                } else {
                    u16::from(*s).to_le_bytes()
                };
            }
        } else {
            return Err(DecodeIntoError::LayoutMismatch {
                components: 1,
                width,
                height,
                depth: plane.bit_depth(),
            });
        }
        return Ok(());
    }

    // Multi-component interleave into caller buffer.
    let spp = planes.len();
    if bps == 1 {
        for (c, plane) in planes.iter().enumerate() {
            if plane.bytes_per_sample() != 1 {
                return Err(DecodeIntoError::LayoutMismatch {
                    components: spp as u16,
                    width,
                    height,
                    depth: plane.bit_depth(),
                });
            }
            for (i, &b) in plane.data().iter().enumerate().take(n_pix) {
                dst[i * spp + c] = b;
            }
        }
    } else {
        for (c, plane) in planes.iter().enumerate() {
            let src = plane.data();
            match plane.bytes_per_sample() {
                2 => {
                    for (i, &[lo, hi]) in src.as_chunks::<2>().0.iter().enumerate().take(n_pix) {
                        let off = (i * spp + c) * 2;
                        dst[off] = lo;
                        dst[off + 1] = hi;
                    }
                }
                1 => {
                    let signed = plane.signed();
                    for (i, &b) in src.iter().enumerate().take(n_pix) {
                        let off = (i * spp + c) * 2;
                        let v: [u8; 2] = if signed {
                            i16::from(b as i8).to_le_bytes()
                        } else {
                            u16::from(b).to_le_bytes()
                        };
                        dst[off] = v[0];
                        dst[off + 1] = v[1];
                    }
                }
                _ => {
                    return Err(DecodeIntoError::LayoutMismatch {
                        components: spp as u16,
                        width,
                        height,
                        depth: plane.bit_depth(),
                    });
                }
            }
        }
    }

    Ok(())
}

/// Progression order for [`encode_lossless`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Progression {
    Lrcp,
    Rpcl,
}

/// Lossless (reversible 5/3, single layer, no colour transform) HTJ2K encode of planar samples:
/// `planes.len()` components, each `width * height` values at `bit_depth` bits (1-16).
///
/// Emits `PLT` (`0xFF58`) packet-length marker segments in the tile-part header so callers can
/// locate packet and resolution boundaries in O(markers) without scanning packet headers.
pub fn encode_lossless(
    planes: &[&[i32]],
    width: u32,
    height: u32,
    bit_depth: u8,
    signed: bool,
    progression: Progression,
) -> Result<Vec<u8>, String> {
    if planes.is_empty() || planes.len() > u16::MAX as usize {
        return Err(format!("unsupported component count {}", planes.len()));
    }
    if !(1..=16).contains(&bit_depth) {
        return Err(format!(
            "unsupported bit_depth {bit_depth} (expected 1..=16)"
        ));
    }
    let expected = width as usize * height as usize;
    if let Some(bad) = planes.iter().find(|plane| plane.len() != expected) {
        return Err(format!(
            "plane has {} samples, expected {expected}",
            bad.len()
        ));
    }

    let spp = planes.len();
    let bps = if bit_depth <= 8 { 1usize } else { 2usize };
    let mut interleaved = Vec::with_capacity(expected * spp * bps);

    if bps == 1 {
        if spp == 1 {
            for &v in planes[0] {
                interleaved.push(if signed { (v as i8) as u8 } else { v as u8 });
            }
        } else {
            for i in 0..expected {
                for plane in planes {
                    let v = plane[i];
                    interleaved.push(if signed { (v as i8) as u8 } else { v as u8 });
                }
            }
        }
    } else if spp == 1 {
        for &v in planes[0] {
            let bytes = if signed {
                (v as i16).to_le_bytes()
            } else {
                (v as u16).to_le_bytes()
            };
            interleaved.extend_from_slice(&bytes);
        }
    } else {
        for i in 0..expected {
            for plane in planes {
                let v = plane[i];
                let bytes = if signed {
                    (v as i16).to_le_bytes()
                } else {
                    (v as u16).to_le_bytes()
                };
                interleaved.extend_from_slice(&bytes);
            }
        }
    }

    let samples = J2kLosslessSamples {
        data: &interleaved,
        width,
        height,
        components: spp as u16,
        bit_depth,
        signed,
    };
    let options = J2kLosslessEncodeOptions::default()
        .with_block_coding_mode(J2kBlockCodingMode::HighThroughput)
        .with_progression(match progression {
            Progression::Lrcp => J2kProgressionOrder::Lrcp,
            Progression::Rpcl => J2kProgressionOrder::Rpcl,
        })
        .with_reversible_transform(ReversibleTransform::None53)
        .with_max_decomposition_levels(Some(5))
        .with_marker_segments(&[J2kMarkerSegment::Plt])
        .with_validation(J2kEncodeValidation::External);

    encode_j2k_lossless(samples, &options)
        .map(|encoded| encoded.codestream)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pattern(width: u32, height: u32, bits: u8, signed: bool) -> Vec<i32> {
        let max = (1i64 << bits) - 1;
        (0..width * height)
            .map(|i| {
                // Sharp discontinuities: a lossy codec masquerading as lossless can't fake these.
                let v = (i64::from(i).wrapping_mul(2_654_435_761) >> 7) & max;
                if signed {
                    (v - (1i64 << (bits - 1))) as i32
                } else {
                    v as i32
                }
            })
            .collect()
    }

    #[test]
    fn lossless_round_trip_is_exact() {
        for &(width, height, bits, signed, components) in &[
            (1u32, 1u32, 8u8, false, 1usize),
            (2, 2, 12, false, 1),
            (7, 5, 16, false, 1),
            (16, 16, 16, true, 1),
            (37, 29, 8, false, 1),
            (64, 64, 16, false, 1),
            (512, 512, 12, false, 1),
            (300, 200, 16, true, 1),
            (64, 48, 8, false, 3),
        ] {
            let planes: Vec<Vec<i32>> = (0..components)
                .map(|c| {
                    let mut p = pattern(width, height, bits, signed);
                    let n = p.len();
                    p.rotate_left(c * 7 % n);
                    p
                })
                .collect();
            let refs: Vec<&[i32]> = planes.iter().map(Vec::as_slice).collect();
            for progression in [Progression::Lrcp, Progression::Rpcl] {
                let encoded = encode_lossless(&refs, width, height, bits, signed, progression)
                    .unwrap_or_else(|e| panic!("{width}x{height}x{components} {bits}-bit: {e}"));
                let decoded = decode(&encoded).unwrap();
                assert_eq!(decoded.components.len(), components);
                for (c, component) in decoded.components.iter().enumerate() {
                    assert_eq!((component.width, component.height), (width, height));
                    assert_eq!(component.precision, bits);
                    assert_eq!(component.signed, signed);
                    assert_eq!(
                        component.data, planes[c],
                        "{width}x{height} {bits}-bit c{c}"
                    );
                }
            }
        }
    }

    /// Part 1 allows 65535 quality layers, and archives hold X-ray images with 38 to 50.
    #[test]
    fn decodes_more_than_32_quality_layers() {
        // Synthetic 64x48 12-bit pattern, 50 layers, lossless; written by OpenJPEG.
        let codestream = include_bytes!("testdata/lrcp-50-layers.j2k");
        let decoded = decode(codestream).unwrap();
        let expected: Vec<i32> = (0..48)
            .flat_map(|y| (0..64).map(move |x| (x * 61 + y * 37 + x * y * 5) % 4096))
            .collect();
        assert_eq!(decoded.components[0].data, expected);

        let mut out = vec![0u8; 64 * 48 * 2];
        decode_into(codestream, &mut out, 2, 1, 64, 48).unwrap();
        let expected: Vec<u8> = expected
            .iter()
            .flat_map(|&v| (v as u16).to_le_bytes())
            .collect();
        assert_eq!(out, expected);
    }

    #[test]
    fn decode_into_matches_plane_decode_and_rejects_mismatches() {
        for &(bits, signed, components) in &[
            (12u8, false, 1usize),
            (16, true, 1),
            (8, false, 3),
            (8, true, 1),
        ] {
            let (width, height) = (97u32, 61u32);
            let planes: Vec<Vec<i32>> = (0..components)
                .map(|c| {
                    pattern(width, height, bits, signed)
                        .into_iter()
                        .map(|v| v ^ c as i32)
                        .collect()
                })
                .collect();
            let refs: Vec<&[i32]> = planes.iter().map(Vec::as_slice).collect();
            let encoded =
                encode_lossless(&refs, width, height, bits, signed, Progression::Lrcp).unwrap();
            let bps = if bits > 8 { 2usize } else { 1 };
            let mut out = vec![0u8; width as usize * height as usize * components * bps];
            decode_into(
                &encoded,
                &mut out,
                bps as u32,
                components as u16,
                width,
                height,
            )
            .unwrap();
            let mut expected = Vec::with_capacity(out.len());
            for i in 0..(width * height) as usize {
                for plane in &planes {
                    expected.extend_from_slice(&plane[i].to_le_bytes()[..bps]);
                }
            }
            assert_eq!(out, expected, "{bits}-bit signed={signed} x{components}");

            let mismatch = decode_into(
                &encoded,
                &mut out,
                bps as u32,
                components as u16,
                width + 1,
                height,
            );
            assert!(matches!(
                mismatch,
                Err(DecodeIntoError::LayoutMismatch { width: 97, .. })
            ));
        }
        assert!(matches!(
            decode_into(&[1, 2, 3], &mut [0u8; 4], 1, 1, 2, 2),
            Err(DecodeIntoError::Failed(_))
        ));
    }

    #[test]
    fn garbage_is_an_error_not_a_crash() {
        assert!(decode(&[0xFF, 0x4F, 0xFF, 0x51, 0, 1, 2, 3]).is_err());
        assert!(decode(&[1, 2, 3]).is_err());
        assert!(decode(&[]).is_err());
    }

    #[test]
    fn truncated_codestream_is_rejected() {
        let plane = pattern(128, 128, 12, false);
        let encoded = encode_lossless(&[&plane], 128, 128, 12, false, Progression::Lrcp).unwrap();
        assert!(encoded.len() > 64);

        let mut out = vec![0u8; 128 * 128 * 2];
        // Mid-payload, and with the last byte of the image data gone.
        for cut in [encoded.len() - 3, encoded.len() / 2] {
            let truncated = &encoded[..cut];
            let err = decode(truncated).expect_err("truncated codestream must fail decode()");
            assert!(
                err.contains("truncated") || err.contains("failed"),
                "unexpected error for cut={cut}: {err}"
            );
            assert!(
                matches!(
                    decode_into(truncated, &mut out, 2, 1, 128, 128),
                    Err(DecodeIntoError::Failed(_))
                ),
                "truncated codestream must fail decode_into() at cut={cut}"
            );
        }
    }

    /// Some encoders write zeros over the end marker. The image is whole, and OpenJPEG opens it too.
    #[test]
    fn a_missing_end_marker_is_no_damage() {
        // Synthetic 64x64 12-bit picture, one tile in 12 tile-parts; written by OpenJPEG.
        let classic = include_bytes!("testdata/lrcp-12-tile-parts.j2k").to_vec();
        let plane = pattern(64, 64, 12, false);
        let high_throughput =
            encode_lossless(&[&plane], 64, 64, 12, false, Progression::Lrcp).unwrap();
        for encoded in [classic, high_throughput] {
            let whole = decode(&encoded).unwrap();
            let mut whole_bytes = vec![0u8; 64 * 64 * 2];
            decode_into(&encoded, &mut whole_bytes, 2, 1, 64, 64).unwrap();
            let end = encoded.len() - 2;
            assert_eq!(encoded[end..], [0xFF, 0xD9]);
            for tail in [&[][..], &[0, 0], &[0, 0, 0xFF], &[0xFF], &[0, 0, 0, 0]] {
                let stream = [&encoded[..end], tail].concat();
                assert_eq!(decode(&stream).unwrap(), whole, "{tail:02X?}");
                let mut bytes = vec![0u8; 64 * 64 * 2];
                decode_into(&stream, &mut bytes, 2, 1, 64, 64).unwrap();
                assert_eq!(bytes, whole_bytes, "{tail:02X?}");
            }
            // Anything else there, or gone, is still an error.
            for stream in [
                [&encoded[..end], &[0, 1]].concat(),
                [&encoded[..end], &[0; 5]].concat(),
                encoded[..end - 1].to_vec(),
                encoded[..end / 2].to_vec(),
            ] {
                decode(&stream).expect_err("damage other than a missing end marker");
            }
        }
    }

    /// A tile-part may leave out how many its tile has (`TNsot` 0), and encoders do: all but the last, or every one.
    #[test]
    fn tile_parts_that_do_not_say_how_many_there_are() {
        let mut stream = include_bytes!("testdata/lrcp-12-tile-parts.j2k").to_vec();
        let whole = decode(&stream).unwrap();
        let end = stream.len() - 2;
        let parts = tile_parts(&stream);

        // Only the last says so. The end marker isn't needed then, but the last tile-part is.
        parts[..11].iter().for_each(|part| stream[part + 11] = 0);
        assert_eq!(stream[parts[11] + 11], 12);
        for tail in [&[0xFF, 0xD9][..], &[], &[0, 0], &[0, 0, 0xFF]] {
            let stream = [&stream[..end], tail].concat();
            assert_eq!(decode(&stream).unwrap(), whole, "{tail:02X?}");
        }
        for tail in [&[][..], &[0, 0], &[0, 0, 0xFF]] {
            decode(&[&stream[..parts[11]], tail].concat())
                .expect_err("the last tile-part is missing, and with it the count");
        }

        // None says so: 10 layers in 10 tile-parts. With its end marker this is an ordinary image.
        let cod = stream.windows(2).position(|m| m == [0xFF, 0x52]).unwrap();
        assert_eq!(stream[cod + 6..cod + 8], [0, 12]);
        let mut ten = stream[..parts[10]].to_vec();
        ten[cod + 7] = 10;
        let said = {
            let mut said = ten.clone();
            parts[..10].iter().for_each(|part| said[part + 11] = 10);
            decode(&[&said[..], &[0xFF, 0xD9]].concat()).unwrap()
        };
        let with_marker = [&ten[..], &[0xFF, 0xD9]].concat();
        assert_eq!(crate::codestream::missing_end_marker(&with_marker), None);
        assert_eq!(decode(&with_marker).unwrap(), said);
        let mut bytes = vec![0u8; 64 * 64 * 2];
        decode_into(&with_marker, &mut bytes, 2, 1, 64, 64).unwrap();
        decode(&ten).expect_err("neither a count nor an end marker");
    }

    /// What is left of an image is decoded, and `defect` tells that it isn't all of it, also where no header says how
    /// many tile-parts there should be.
    #[test]
    fn missing_image_data_is_decoded_and_told() {
        use crate::codestream::{defect, Defect};
        let whole = include_bytes!("testdata/lrcp-12-tile-parts.j2k").to_vec();
        let parts = tile_parts(&whole);
        assert_eq!(parts.len(), 12);
        let samples = decode(&whole).unwrap();
        for says_count in [true, false] {
            let mut stream = whole.clone();
            if !says_count {
                parts.iter().for_each(|part| stream[part + 11] = 0);
            }
            assert_eq!(defect(&stream), None, "whole, says_count {says_count}");
            for kept in 1..12 {
                let left = [&stream[..parts[kept]], &[0xFF, 0xD9]].concat();
                assert_ne!(decode(&left).unwrap(), samples, "{kept} tile-parts");
                assert_eq!(defect(&left), Some(Defect::ImageDataMissing), "{kept}");
                assert_eq!(
                    defect(&[&left[..], &[0]].concat()),
                    Some(Defect::ImageDataMissing),
                    "padded"
                );
            }
        }
        let end = whole.len() - 2;
        assert_eq!(defect(&whole[..end]), Some(Defect::EndMarkerMissing));

        // A tile without any tile-part: the header says that the image is two tiles wide.
        let plane = pattern(64, 64, 12, false);
        let high_throughput =
            encode_lossless(&[&plane], 64, 64, 12, false, Progression::Rpcl).unwrap();
        for mut stream in [whole, high_throughput] {
            assert_eq!(stream[8..12], 64u32.to_be_bytes());
            assert_eq!(stream[24..28], 64u32.to_be_bytes(), "the tiles' width");
            stream[8..12].copy_from_slice(&128u32.to_be_bytes());
            assert_eq!(defect(&stream), Some(Defect::ImageDataMissing));
        }
    }

    /// `encoded`, an image of 64x64 in one tile, twice side by side: 128x64 in two tiles.
    fn two_tiles(encoded: &[u8]) -> Vec<u8> {
        let (first, end) = (tile_parts(encoded)[0], encoded.len() - 2);
        let mut second = encoded[first..end].to_vec();
        for part in tile_parts(encoded) {
            second[part - first + 5] = 1; // Isot
        }
        let mut stream = [&encoded[..end], &second, &encoded[end..]].concat();
        stream[8..12].copy_from_slice(&128u32.to_be_bytes());
        stream
    }

    /// Wherever an image is cut off, `decode` refuses it, its whole tile-parts can be decoded, and `defect` tells.
    #[test]
    fn images_that_are_cut_off() {
        use crate::codestream::{defect, whole_part_of_cut_off, Defect};
        let classic = include_bytes!("testdata/lrcp-12-tile-parts.j2k").to_vec();
        let plane = pattern(64, 64, 12, false);
        let high_throughput =
            encode_lossless(&[&plane], 64, 64, 12, false, Progression::Lrcp).unwrap();
        for (name, stream) in [
            ("one tile", classic.clone()),
            ("two tiles", two_tiles(&classic)),
            ("two tiles, HTJ2K", two_tiles(&high_throughput)),
        ] {
            let whole = decode(&stream).unwrap();
            assert_eq!(defect(&stream), None, "{name}");
            let parts = tile_parts(&stream);
            assert!(parts.len() > 1);
            let mut shown = 0;
            for cut in (0..stream.len() - 2).step_by(97) {
                decode(&stream[..cut]).expect_err("cut off");
                let Some(left) = whole_part_of_cut_off(&stream[..cut]) else {
                    assert!(cut < parts[1], "{name} at {cut}");
                    let unknown = Some(Defect::CompletenessUnknown);
                    assert_eq!(defect(&stream[..cut]), unknown, "{name} at {cut}");
                    continue;
                };
                let image = decode(&left).unwrap_or_else(|e| panic!("{name} at {cut}: {e}"));
                assert_ne!(image, whole, "{name} at {cut}");
                assert_eq!(image.components[0].width, whole.components[0].width);
                let expected = Some(Defect::ImageDataMissing);
                assert_eq!(defect(&stream[..cut]), expected, "{name} at {cut}");
                shown += 1;
            }
            assert!(shown > 5, "{name}: {shown}");
        }

        // The first tile is there in full, and shown as it was.
        let stream = two_tiles(&high_throughput);
        let left = whole_part_of_cut_off(&stream[..stream.len() - 100]).unwrap();
        let (whole, left) = (decode(&stream).unwrap(), decode(&left).unwrap());
        let rows = |image: &DecodedImage| {
            let rows = image.components[0].data.chunks(128);
            rows.map(|row| row[..64].to_vec()).collect::<Vec<_>>()
        };
        assert_eq!(rows(&left), rows(&whole));

        // A single tile-part: nothing of it can be shown.
        for cut in (0..high_throughput.len() - 2).step_by(97) {
            assert_eq!(whole_part_of_cut_off(&high_throughput[..cut]), None);
            let unknown = Some(Defect::CompletenessUnknown);
            assert_eq!(defect(&high_throughput[..cut]), unknown);
        }

        // No tile-part says how many there are, and the end marker is gone, but every packet is there.
        let mut silent = classic;
        let end = silent.len() - 2;
        for part in tile_parts(&silent) {
            silent[part + 11] = 0;
        }
        decode(&silent[..end]).expect_err("nothing in the headers proves that it is whole");
        assert_eq!(defect(&silent[..end]), Some(Defect::EndMarkerMissing));
        assert_eq!(whole_part_of_cut_off(&silent[..end]).unwrap(), silent);
    }

    /// A whole image must never be called incomplete, however it is encoded.
    #[test]
    fn whole_images_have_no_defect() {
        use crate::codestream::defect;
        for whole in [
            &include_bytes!("testdata/lrcp-12-tile-parts.j2k")[..],
            include_bytes!("testdata/lrcp-50-layers.j2k"),
            include_bytes!("../../../test/files/htj2k_conformance/ds0_ht_02_b11.j2k"),
            include_bytes!("../../../test/files/htj2k_conformance/ds0_ht_10_b11.j2k"),
        ] {
            assert_eq!(defect(whole), None);
        }
        for progression in [Progression::Lrcp, Progression::Rpcl] {
            for (width, height) in [(1, 1), (64, 64), (257, 130)] {
                let plane = pattern(width, height, 12, false);
                let encoded =
                    encode_lossless(&[&plane], width, height, 12, false, progression).unwrap();
                assert_eq!(defect(&encoded), None, "{width}x{height} {progression:?}");
            }
        }
    }

    /// The offset of every tile-part.
    fn tile_parts(stream: &[u8]) -> Vec<usize> {
        let mut at = stream.windows(2).position(|m| m == [0xFF, 0x90]).unwrap();
        let mut parts = Vec::new();
        while stream[at..].starts_with(&[0xFF, 0x90]) {
            parts.push(at);
            at += u32::from_be_bytes(stream[at + 6..at + 10].try_into().unwrap()) as usize;
        }
        parts
    }

    #[test]
    fn concurrent_calls_are_thread_safe() {
        let plane_a = pattern(1024, 768, 12, false);
        let encoded_a =
            encode_lossless(&[&plane_a], 1024, 768, 12, false, Progression::Lrcp).unwrap();
        let plane_b = pattern(256, 256, 16, true);
        let encoded_b =
            encode_lossless(&[&plane_b], 256, 256, 16, true, Progression::Lrcp).unwrap();
        let expected_b: Vec<u8> = plane_b
            .iter()
            .flat_map(|v| v.to_le_bytes()[..2].to_vec())
            .collect();

        std::thread::scope(|scope| {
            for t in 0..8 {
                let plane_a = &plane_a;
                let encoded_a = &encoded_a;
                let plane_b = &plane_b;
                let encoded_b = &encoded_b;
                let expected_b = &expected_b;
                scope.spawn(move || {
                    let mut out_b = vec![0u8; expected_b.len()];
                    for i in 0..10 {
                        if (t + i) % 2 == 0 {
                            let decoded = decode(encoded_a).unwrap();
                            assert_eq!(decoded.components[0].data, *plane_a);
                            let again = encode_lossless(
                                &[plane_a],
                                1024,
                                768,
                                12,
                                false,
                                Progression::Rpcl,
                            )
                            .unwrap();
                            assert_eq!(decode(&again).unwrap().components[0].data, *plane_a);
                        } else {
                            decode_into(encoded_b, &mut out_b, 2, 1, 256, 256).unwrap();
                            assert_eq!(out_b, *expected_b);
                            let again =
                                encode_lossless(&[plane_b], 256, 256, 16, true, Progression::Lrcp)
                                    .unwrap();
                            decode_into(&again, &mut out_b, 2, 1, 256, 256).unwrap();
                            assert_eq!(out_b, *expected_b);
                        }
                    }
                });
            }
        });

        // Concurrent Rayon workers exercising single-threaded per_call_threads() == 1 mode.
        use rayon::prelude::*;
        (0..16).into_par_iter().for_each(|_| {
            assert_eq!(per_call_threads(), 1);
            let mut out_b = vec![0u8; expected_b.len()];
            decode_into(&encoded_b, &mut out_b, 2, 1, 256, 256).unwrap();
            assert_eq!(out_b, expected_b);
            let again =
                encode_lossless(&[&plane_b], 256, 256, 16, true, Progression::Lrcp).unwrap();
            decode_into(&again, &mut out_b, 2, 1, 256, 256).unwrap();
            assert_eq!(out_b, expected_b);
        });
    }

    #[test]
    fn encode_lossless_writes_plt_marker_matching_packets() {
        for &(width, height, bits, signed, components) in &[
            (16u32, 16u32, 8u8, false, 1usize),
            (300, 200, 16, true, 1),
            (512, 512, 12, false, 1),
            (64, 48, 8, false, 3),
        ] {
            let planes: Vec<Vec<i32>> = (0..components)
                .map(|c| {
                    let mut p = pattern(width, height, bits, signed);
                    let n = p.len();
                    p.rotate_left(c * 7 % n);
                    p
                })
                .collect();
            let refs: Vec<&[i32]> = planes.iter().map(Vec::as_slice).collect();
            for progression in [Progression::Lrcp, Progression::Rpcl] {
                let encoded = encode_lossless(&refs, width, height, bits, signed, progression)
                    .unwrap_or_else(|e| panic!("{width}x{height}x{components} {bits}-bit: {e}"));
                assert!(encoded.starts_with(&[0xFF, 0x4F]));

                let mut pos = 2usize;
                let mut nl = None;
                let mut sot_start = None;
                let mut psot = None;
                let mut sod_end = None;
                let mut plt_lengths = Vec::new();
                while pos + 2 <= encoded.len() {
                    assert_eq!(encoded[pos], 0xFF, "expected marker at offset {pos}");
                    let marker = u16::from_be_bytes([encoded[pos], encoded[pos + 1]]);
                    pos += 2;
                    if marker == 0xFF93 {
                        sod_end = Some(pos);
                        break;
                    }
                    let seg_len = usize::from(u16::from_be_bytes([encoded[pos], encoded[pos + 1]]));
                    let body = &encoded[pos + 2..pos + seg_len];
                    match marker {
                        0xFF52 => nl = Some(body[5]),
                        0xFF90 => {
                            sot_start = Some(pos - 2);
                            psot =
                                Some(u32::from_be_bytes([body[2], body[3], body[4], body[5]])
                                    as usize);
                        }
                        0xFF58 => {
                            let mut acc = 0usize;
                            let mut pending = false;
                            for &b in &body[1..] {
                                acc = (acc << 7) | usize::from(b & 0x7F);
                                pending = (b & 0x80) != 0;
                                if !pending {
                                    plt_lengths.push(acc);
                                    acc = 0;
                                }
                            }
                            assert!(!pending, "unterminated PLT varint");
                        }
                        _ => {}
                    }
                    pos += seg_len;
                }

                let nl = nl.expect("COD marker missing");
                let sot_start = sot_start.expect("SOT marker missing");
                let psot = psot.expect("Psot missing");
                let sod_end = sod_end.expect("SOD marker missing");
                assert!(!plt_lengths.is_empty(), "PLT marker missing");
                assert_eq!(
                    plt_lengths.len(),
                    (usize::from(nl) + 1) * components,
                    "unexpected PLT packet count for {width}x{height}x{components} {progression:?}"
                );
                let payload_end = sod_end + plt_lengths.iter().sum::<usize>();
                assert_eq!(payload_end, sot_start + psot, "PLT sum != tile-part end");
                assert_eq!(&encoded[payload_end..], &[0xFF, 0xD9], "expected EOC");

                // Confirm every cumulative resolution boundary in PLT is exact and minimal.
                let partial_satisfies = |prefix_len: usize, reduction: u8| -> bool {
                    let settings = DecodeSettings::default().with_partial_codestream(true);
                    let Ok(view) = J2kView::parse_with_settings(&encoded[..prefix_len], settings)
                    else {
                        return false;
                    };
                    let Ok(mut decoder) = J2kDecoder::from_view(view) else {
                        return false;
                    };
                    decoder
                        .codestream_completeness()
                        .ok()
                        .and_then(|c| c.min_exact_reduction())
                        .is_some_and(|min_red| min_red <= reduction)
                };
                let mut offset = sod_end;
                for r in 0..=usize::from(nl) {
                    let start = r * components;
                    offset += plt_lengths[start..start + components].iter().sum::<usize>();
                    let reduction = nl - r as u8;
                    assert!(
                        partial_satisfies(offset, reduction),
                        "prefix {offset} should satisfy reduction {reduction} for {width}x{height}x{components} {progression:?}"
                    );
                    assert!(
                        !partial_satisfies(offset - 1, reduction),
                        "prefix {} should not satisfy reduction {reduction} for {width}x{height}x{components} {progression:?}",
                        offset - 1
                    );
                }

                let decoded = decode(&encoded).unwrap();
                for (c, component) in decoded.components.iter().enumerate() {
                    assert_eq!(component.data, planes[c]);
                }
            }
        }
    }
}
