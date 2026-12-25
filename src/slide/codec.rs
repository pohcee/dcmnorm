//! Tile byte handling: completing abbreviated JPEG tiles, marking RGB JPEG, reading JPEG and
//! JPEG 2000 headers, and decoding the TIFF compressions that have no DICOM transfer syntax
//! (none, LZW, deflate, PackBits) to raw samples.

use super::tiff::{
    TiffImage, COMPRESSION_ADOBE_DEFLATE, COMPRESSION_APERIO_J2K_RGB, COMPRESSION_APERIO_J2K_YCBCR,
    COMPRESSION_DEFLATE, COMPRESSION_JPEG, COMPRESSION_JPEG2000, COMPRESSION_LZW, COMPRESSION_NONE,
    COMPRESSION_PACKBITS,
};
use super::SlideError;

pub const TS_EXPLICIT_VR_LITTLE_ENDIAN: &str = "1.2.840.10008.1.2.1";
pub const TS_JPEG_BASELINE: &str = "1.2.840.10008.1.2.4.50";
pub const TS_JPEG_EXTENDED: &str = "1.2.840.10008.1.2.4.51";
pub const TS_JPEG_LOSSLESS: &str = "1.2.840.10008.1.2.4.57";
pub const TS_JPEG_LOSSLESS_SV1: &str = "1.2.840.10008.1.2.4.70";
pub const TS_JPEG2000_LOSSLESS: &str = "1.2.840.10008.1.2.4.90";
pub const TS_JPEG2000: &str = "1.2.840.10008.1.2.4.91";

/// What a JPEG stream's frame header says.
#[derive(Clone, Debug, PartialEq)]
pub struct JpegInfo {
    /// SOF marker (0xC0..0xCF).
    pub sof: u8,
    pub precision: u8,
    pub width: u16,
    pub height: u16,
    /// (component id, horizontal sampling, vertical sampling).
    pub components: Vec<(u8, u8, u8)>,
    pub has_adobe: bool,
    pub has_jfif: bool,
    /// Predictor (Ss of the first SOS) for lossless JPEG.
    pub predictor: u8,
}

/// Reads a JPEG's markers up to the first scan.
pub fn jpeg_info(data: &[u8]) -> Option<JpegInfo> {
    if data.get(0..2)? != [0xFF, 0xD8] {
        return None;
    }
    let mut pos = 2;
    let mut info = JpegInfo {
        sof: 0,
        precision: 0,
        width: 0,
        height: 0,
        components: Vec::new(),
        has_adobe: false,
        has_jfif: false,
        predictor: 0,
    };
    loop {
        // skip fill bytes
        while data.get(pos)? == &0xFF && data.get(pos + 1)? == &0xFF {
            pos += 1;
        }
        if data.get(pos)? != &0xFF {
            return None;
        }
        let marker = *data.get(pos + 1)?;
        if marker == 0xD8 || (0xD0..=0xD7).contains(&marker) || marker == 0x01 {
            pos += 2;
            continue;
        }
        if marker == 0xD9 {
            return (info.sof != 0).then_some(info);
        }
        let length = usize::from(u16::from_be_bytes([
            *data.get(pos + 2)?,
            *data.get(pos + 3)?,
        ]));
        let segment = data.get(pos + 4..pos + 2 + length)?;
        match marker {
            0xC0..=0xCF if marker != 0xC4 && marker != 0xC8 && marker != 0xCC => {
                info.sof = marker;
                info.precision = *segment.first()?;
                info.height = u16::from_be_bytes([*segment.get(1)?, *segment.get(2)?]);
                info.width = u16::from_be_bytes([*segment.get(3)?, *segment.get(4)?]);
                let count = usize::from(*segment.get(5)?);
                for index in 0..count {
                    let c = segment.get(6 + index * 3..9 + index * 3)?;
                    info.components.push((c[0], c[1] >> 4, c[1] & 0x0F));
                }
            }
            0xE0 if segment.starts_with(b"JFIF") => info.has_jfif = true,
            0xEE if segment.starts_with(b"Adobe") => info.has_adobe = true,
            0xDA => {
                let count = usize::from(*segment.first()?);
                info.predictor = *segment.get(1 + count * 2)?;
                return (info.sof != 0).then_some(info);
            }
            _ => {}
        }
        pos += 2 + length;
    }
}

/// The DICOM transfer syntax for a JPEG stream, by its frame type.
pub fn jpeg_transfer_syntax(info: &JpegInfo) -> Result<&'static str, SlideError> {
    match info.sof {
        0xC0 if info.precision == 8 => Ok(TS_JPEG_BASELINE),
        0xC0 | 0xC1 => Ok(TS_JPEG_EXTENDED),
        0xC3 if info.predictor == 1 => Ok(TS_JPEG_LOSSLESS_SV1),
        0xC3 => Ok(TS_JPEG_LOSSLESS),
        other => Err(SlideError::Unsupported(format!(
            "JPEG tiles coded with SOF{} (only baseline, extended and lossless JPEG map to a DICOM transfer syntax)",
            other.wrapping_sub(0xC0)
        ))),
    }
}

/// Makes an abbreviated TIFF JPEG tile a complete stream: the tables of the image's JPEGTables
/// (tag 347, itself SOI ... EOI) go after the tile's SOI. A tile that needs no tables, or an
/// image with none, is returned as it is.
pub fn merge_jpeg_tables(tables: Option<&[u8]>, tile: &[u8]) -> Vec<u8> {
    let Some(tables) = tables else {
        return tile.to_vec();
    };
    if tables.len() <= 4 || !tile.starts_with(&[0xFF, 0xD8]) || !tables.starts_with(&[0xFF, 0xD8]) {
        return tile.to_vec();
    }
    let body = if tables.ends_with(&[0xFF, 0xD9]) {
        &tables[2..tables.len() - 2]
    } else {
        &tables[2..]
    };
    let mut merged = Vec::with_capacity(tile.len() + body.len());
    merged.extend_from_slice(&tile[..2]);
    merged.extend_from_slice(body);
    merged.extend_from_slice(&tile[2..]);
    merged
}

/// Inserts an Adobe APP14 marker with transform 0 after SOI, so that decoders take the three
/// components as RGB instead of converting them from YCbCr (TIFF Photometric RGB JPEG, which
/// some scanners write). A stream that already has an Adobe marker is left as it is.
pub fn mark_jpeg_rgb(stream: Vec<u8>) -> Vec<u8> {
    if jpeg_info(&stream).is_some_and(|info| info.has_adobe) {
        return stream;
    }
    let app14: [u8; 16] = [
        0xFF, 0xEE, 0x00, 0x0E, b'A', b'd', b'o', b'b', b'e', 0x00, 0x64, 0x00, 0x00, 0x00, 0x00,
        0x00,
    ];
    let mut out = Vec::with_capacity(stream.len() + app14.len());
    out.extend_from_slice(&stream[..2]);
    out.extend_from_slice(&app14);
    out.extend_from_slice(&stream[2..]);
    out
}

/// Locates a JPEG 2000 codestream in a tile (raw codestream, or inside a JP2 file).
pub fn j2k_codestream(tile: &[u8]) -> &[u8] {
    dcmnorm_jpeg2000::codestream::locate(tile)
        .map(|located| located.codestream)
        .unwrap_or(tile)
}

/// Whether a JPEG 2000 codestream uses the reversible 5-3 wavelet (COD SPcod transformation
/// byte, T.800 A.6.1); `None` when there is no COD in the main header.
pub fn j2k_reversible(codestream: &[u8]) -> Option<bool> {
    if codestream.get(0..2)? != [0xFF, 0x4F] {
        return None;
    }
    let mut pos = 2usize;
    loop {
        let marker = codestream.get(pos..pos + 2)?;
        if marker[0] != 0xFF || marker[1] == 0x90 || marker[1] == 0x93 {
            return None;
        }
        let length = usize::from(u16::from_be_bytes([
            *codestream.get(pos + 2)?,
            *codestream.get(pos + 3)?,
        ]));
        if length < 2 {
            return None;
        }
        if marker[1] == 0x52 {
            // Lcod(2) Scod(1) SGcod: progression(1) layers(2) MCT(1); SPcod: levels(1) xcb(1)
            // ycb(1) style(1) transformation(1)
            return codestream.get(pos + 13).map(|&t| t == 1);
        }
        pos += 2 + length;
    }
}

/// Turns an Aperio 33003 tile (three YCbCr components coded with the irreversible 9-7 wavelet
/// and no multiple component transformation) into a codestream that decodes to RGB, by setting
/// the MCT flag of its COD marker segments. Nothing else changes: the irreversible component
/// transformation (ICT, T.800 G.3) is the same YCbCr transform, and the DC level shift a decoder
/// applies to unsigned samples maps the stored, offset Cb/Cr to the centred values the inverse
/// ICT takes, so the decoder's output is the RGB the scanner started from. The DICOM frame is
/// then YBR_ICT, the photometric interpretation the VL Whole Slide Microscopy IOD allows.
///
/// Returns whether the codestream was changed. It is left alone (false) unless it is exactly
/// that case: three unsigned, unsubsampled components of one precision, the 9-7 wavelet, MCT
/// off, no COC segment (which could give a component another wavelet), and a well-formed
/// marker structure up to each tile-part's data.
pub fn aperio_ycbcr_as_ict(codestream: &mut [u8]) -> bool {
    let Some(cods) = ycbcr_cod_positions(codestream) else {
        return false;
    };
    for at in cods {
        codestream[at] = 1;
    }
    true
}

/// The positions of the MCT bytes of every COD segment (main header and tile-part headers) of
/// a codestream [`aperio_ycbcr_as_ict`] may change, or `None`.
fn ycbcr_cod_positions(codestream: &[u8]) -> Option<Vec<usize>> {
    let siz = dcmnorm_jpeg2000::codestream::read_siz(codestream)?;
    if siz.components() != 3
        || siz.signed.iter().any(|&s| s)
        || siz.precisions.iter().any(|&p| p != siz.precisions[0])
    {
        return None;
    }
    // XRsiz / YRsiz of each component: SOC(2) FF51(2) Lsiz(2) ... Csiz at 4 + 36, then 3 bytes
    // per component (Ssiz, XRsiz, YRsiz)
    let components = codestream.get(4 + 38..4 + 38 + 9)?;
    if components.chunks_exact(3).any(|c| c[1] != 1 || c[2] != 1) {
        return None;
    }
    let mut mct_bytes = Vec::new();
    // Walks marker segments from `pos` until SOT (main header) or SOD (tile-part header),
    // recording COD MCT bytes; returns the position of the marker that ended the walk.
    let walk = |mut pos: usize, end_marker: u8, found: &mut Vec<usize>| -> Option<usize> {
        loop {
            let marker = codestream.get(pos..pos + 2)?;
            if marker[0] != 0xFF {
                return None;
            }
            if marker[1] == end_marker {
                return Some(pos);
            }
            if marker[1] == 0x93 || marker[1] == 0x90 || marker[1] == 0xD9 {
                return None; // SOD / SOT / EOC out of place
            }
            let length = usize::from(u16::from_be_bytes([
                *codestream.get(pos + 2)?,
                *codestream.get(pos + 3)?,
            ]));
            if length < 2 {
                return None;
            }
            match marker[1] {
                0x53 => return None, // COC
                0x52 => {
                    // Lcod(2) Scod(1) progression(1) layers(2) MCT(1) levels(1) xcb(1) ycb(1)
                    // style(1) transformation(1)
                    if length < 12
                        || *codestream.get(pos + 8)? != 0
                        || *codestream.get(pos + 13)? != 0
                    {
                        return None;
                    }
                    found.push(pos + 8);
                }
                _ => {}
            }
            pos = pos.checked_add(2 + length)?;
        }
    };
    // main header: SIZ ... up to the first SOT
    let mut sot = walk(2, 0x90, &mut mct_bytes)?;
    if mct_bytes.is_empty() {
        return None; // no COD in the main header: not a codestream we understand
    }
    // tile-parts: SOT(2) Lsot(2)=10 Isot(2) Psot(4) TPsot(1) TNsot(1), header, SOD, data
    loop {
        if codestream.get(sot..sot + 2)? != [0xFF, 0x90] {
            // the end of the tile-parts: EOC, or a truncated stream after a whole tile-part
            break;
        }
        let psot = u32::from_be_bytes(codestream.get(sot + 6..sot + 10)?.try_into().ok()?);
        walk(sot + 12, 0x93, &mut mct_bytes)?;
        if psot == 0 {
            break; // the last tile-part runs to EOC
        }
        sot = sot.checked_add(psot as usize)?;
        if sot >= codestream.len() {
            break;
        }
    }
    Some(mct_bytes)
}

/// Decompresses one block of a raw-coded image (no compression, LZW, deflate, PackBits) and
/// undoes horizontal differencing. The result is the block's samples in file byte order.
pub fn decompress_raw(
    image: &TiffImage,
    data: &[u8],
    expected: usize,
) -> Result<Vec<u8>, SlideError> {
    let mut out = match image.compression {
        COMPRESSION_NONE => data.to_vec(),
        COMPRESSION_LZW => lzw_decode(data, expected)?,
        COMPRESSION_ADOBE_DEFLATE | COMPRESSION_DEFLATE => {
            use std::io::Read;
            let mut out = Vec::with_capacity(expected);
            flate2::read::ZlibDecoder::new(data)
                .take(expected as u64)
                .read_to_end(&mut out)
                .map_err(|error| SlideError::Format(format!("deflate tile: {error}")))?;
            out
        }
        COMPRESSION_PACKBITS => packbits_decode(data, expected),
        other => {
            return Err(SlideError::Unsupported(format!("TIFF compression {other}")));
        }
    };
    out.resize(expected, 0);
    Ok(out)
}

/// Undoes TIFF predictor 2 (horizontal differencing) in place, for `columns` pixels per row of
/// `samples` interleaved samples of `bytes` (1 or 2) bytes, in the file's byte order.
pub fn undo_horizontal_predictor(
    data: &mut [u8],
    columns: usize,
    samples: usize,
    bytes: usize,
    little: bool,
) {
    let row_len = columns * samples * bytes;
    if row_len == 0 {
        return;
    }
    for row in data.chunks_exact_mut(row_len) {
        if bytes == 1 {
            for index in samples..row.len() {
                row[index] = row[index].wrapping_add(row[index - samples]);
            }
        } else {
            let get = |row: &[u8], i: usize| {
                let pair = [row[i * 2], row[i * 2 + 1]];
                if little {
                    u16::from_le_bytes(pair)
                } else {
                    u16::from_be_bytes(pair)
                }
            };
            for index in samples..columns * samples {
                let value = get(row, index).wrapping_add(get(row, index - samples));
                let pair = if little {
                    value.to_le_bytes()
                } else {
                    value.to_be_bytes()
                };
                row[index * 2] = pair[0];
                row[index * 2 + 1] = pair[1];
            }
        }
    }
}

/// PackBits (Apple / TIFF compression 32773).
pub fn packbits_decode(data: &[u8], expected: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(expected);
    let mut pos = 0;
    while pos < data.len() && out.len() < expected {
        let n = data[pos] as i8;
        pos += 1;
        if n >= 0 {
            let count = n as usize + 1;
            let end = (pos + count).min(data.len());
            out.extend_from_slice(&data[pos..end]);
            pos = end;
        } else if n != -128 {
            let count = (-(n as i16)) as usize + 1;
            if let Some(&byte) = data.get(pos) {
                out.extend(std::iter::repeat_n(byte, count));
            }
            pos += 1;
        }
    }
    out.truncate(expected);
    out
}

/// TIFF LZW (MSB-first codes, code width grows one code early, ClearCode 256, EOI 257). Old
/// style (LSB-first, "compat") LZW is refused.
pub fn lzw_decode(data: &[u8], expected: usize) -> Result<Vec<u8>, SlideError> {
    if data.len() >= 2 && data[0] == 0x00 && data[1] & 0x01 != 0 {
        return Err(SlideError::Unsupported(
            "old-style (LSB-first) TIFF LZW".into(),
        ));
    }
    const CLEAR: u16 = 256;
    const EOI: u16 = 257;
    let mut out = Vec::with_capacity(expected);
    // table entries as (prefix index, last byte, length); strings rebuilt by walking prefixes
    let mut prefix: Vec<u16> = Vec::with_capacity(4096);
    let mut suffix: Vec<u8> = Vec::with_capacity(4096);
    let mut first: Vec<u8> = Vec::with_capacity(4096);
    let reset = |prefix: &mut Vec<u16>, suffix: &mut Vec<u8>, first: &mut Vec<u8>| {
        prefix.clear();
        suffix.clear();
        first.clear();
        for byte in 0..=255u16 {
            prefix.push(u16::MAX);
            suffix.push(byte as u8);
            first.push(byte as u8);
        }
        // 256 (clear) and 257 (EOI) are placeholders
        for _ in 0..2 {
            prefix.push(u16::MAX);
            suffix.push(0);
            first.push(0);
        }
    };
    reset(&mut prefix, &mut suffix, &mut first);
    let mut width = 9u32;
    let mut bit_pos = 0usize;
    let total_bits = data.len() * 8;
    let mut previous: Option<u16> = None;
    let mut scratch = Vec::with_capacity(4096);
    let emit =
        |code: u16, out: &mut Vec<u8>, scratch: &mut Vec<u8>, prefix: &[u16], suffix: &[u8]| {
            scratch.clear();
            let mut c = code;
            while c != u16::MAX {
                scratch.push(suffix[c as usize]);
                c = prefix[c as usize];
            }
            out.extend(scratch.iter().rev());
        };
    while bit_pos + width as usize <= total_bits && out.len() < expected {
        let mut code = 0u32;
        for _ in 0..width {
            let byte = data[bit_pos / 8];
            let bit = (byte >> (7 - (bit_pos % 8))) & 1;
            code = (code << 1) | u32::from(bit);
            bit_pos += 1;
        }
        let code = code as u16;
        if code == CLEAR {
            reset(&mut prefix, &mut suffix, &mut first);
            width = 9;
            previous = None;
            continue;
        }
        if code == EOI {
            break;
        }
        let next = prefix.len() as u16;
        match previous {
            None => {
                if code > 255 {
                    return Err(SlideError::Format("corrupt LZW data".into()));
                }
                out.push(code as u8);
            }
            Some(prev) => {
                if code < next {
                    emit(code, &mut out, &mut scratch, &prefix, &suffix);
                    if next < 4096 {
                        prefix.push(prev);
                        suffix.push(first[code as usize]);
                        first.push(first[prev as usize]);
                    }
                } else if code == next {
                    let f = first[prev as usize];
                    if next < 4096 {
                        prefix.push(prev);
                        suffix.push(f);
                        first.push(first[prev as usize]);
                    }
                    emit(code, &mut out, &mut scratch, &prefix, &suffix);
                } else {
                    return Err(SlideError::Format("corrupt LZW data".into()));
                }
            }
        }
        previous = Some(code);
        let size = prefix.len();
        // the code width grows one code early (TIFF LZW)
        width = if size + 1 >= 2048 {
            12
        } else if size + 1 >= 1024 {
            11
        } else if size + 1 >= 512 {
            10
        } else {
            9
        };
    }
    out.truncate(expected);
    Ok(out)
}

/// TIFF LZW encoder (for tests and tools that write TIFF).
pub fn lzw_encode(data: &[u8]) -> Vec<u8> {
    use std::collections::HashMap;
    let mut out = Vec::new();
    let mut acc: u64 = 0;
    let mut nbits = 0u32;
    let mut put = |code: u32, width: u32, out: &mut Vec<u8>| {
        acc = (acc << width) | u64::from(code);
        nbits += width;
        while nbits >= 8 {
            out.push((acc >> (nbits - 8)) as u8);
            nbits -= 8;
        }
    };
    let mut table: HashMap<(u32, u8), u32> = HashMap::new();
    let mut next = 258u32;
    let mut width = 9u32;
    put(256, width, &mut out);
    let mut current: Option<u32> = None;
    for &byte in data {
        match current {
            None => current = Some(u32::from(byte)),
            Some(prefix) => {
                if let Some(&code) = table.get(&(prefix, byte)) {
                    current = Some(code);
                } else {
                    put(prefix, width, &mut out);
                    table.insert((prefix, byte), next);
                    next += 1;
                    // the decoder widens one code early
                    if next + 1 > (1 << width) && width < 12 {
                        width += 1;
                    }
                    if next >= 4094 {
                        put(256, width, &mut out);
                        table.clear();
                        next = 258;
                        width = 9;
                    }
                    current = Some(u32::from(byte));
                }
            }
        }
    }
    if let Some(prefix) = current {
        put(prefix, width, &mut out);
        next += 1;
        if next + 1 > (1 << width) && width < 12 {
            width += 1;
        }
    }
    put(257, width, &mut out);
    if nbits > 0 {
        out.push((acc << (8 - nbits)) as u8);
    }
    out
}

/// Whether the image's blocks are JPEG 2000 codestreams.
pub fn is_j2k_compression(compression: u16) -> bool {
    matches!(
        compression,
        COMPRESSION_APERIO_J2K_YCBCR | COMPRESSION_APERIO_J2K_RGB | COMPRESSION_JPEG2000
    )
}

/// Whether blocks of this compression are decoded to raw samples (not passed through).
pub fn is_raw_compression(compression: u16) -> bool {
    matches!(
        compression,
        COMPRESSION_NONE
            | COMPRESSION_LZW
            | COMPRESSION_ADOBE_DEFLATE
            | COMPRESSION_DEFLATE
            | COMPRESSION_PACKBITS
    )
}

/// Whether blocks of this compression are JPEG.
pub fn is_jpeg_compression(compression: u16) -> bool {
    compression == COMPRESSION_JPEG
}

/// Decodes a complete JPEG stream to 8-bit interleaved samples: returns (samples, components).
/// `rgb_default` decodes a stream with no colour marker as RGB.
pub fn decode_jpeg_pixels(
    stream: &[u8],
    rgb_default: bool,
) -> Result<(Vec<u8>, u16, u16, u16), SlideError> {
    let mut decoder = dcmnorm_jpeg::Decoder::new(stream);
    if rgb_default {
        decoder.set_default_color_transform(dcmnorm_jpeg::ColorTransform::RGB);
    }
    let pixels = decoder
        .decode()
        .map_err(|error| SlideError::Format(format!("JPEG decode: {error}")))?;
    let info = decoder
        .info()
        .ok_or_else(|| SlideError::Format("JPEG decode: no frame header".into()))?;
    let components = match info.pixel_format {
        dcmnorm_jpeg::PixelFormat::L8 => 1,
        dcmnorm_jpeg::PixelFormat::RGB24 => 3,
        other => {
            return Err(SlideError::Unsupported(format!(
                "JPEG pixel format {other:?}"
            )));
        }
    };
    Ok((pixels, components, info.width, info.height))
}

/// Decodes a JPEG 2000 codestream to 8-bit interleaved samples; `ycbcr` converts components
/// stored as YCbCr (no MCT, Aperio 33003) to RGB.
pub fn decode_j2k_pixels(
    codestream: &[u8],
    ycbcr: bool,
) -> Result<(Vec<u8>, u16, u32, u32), SlideError> {
    let image = dcmnorm_jpeg2000::openjpeg::decode(codestream)
        .map_err(|error| SlideError::Format(format!("JPEG 2000 decode: {error}")))?;
    let components = &image.components;
    let first = components
        .first()
        .ok_or_else(|| SlideError::Format("JPEG 2000 decode: no components".into()))?;
    let (width, height) = (first.width, first.height);
    let to8 = |value: i32, precision: u8| -> u8 {
        if precision > 8 {
            (value >> (precision - 8)).clamp(0, 255) as u8
        } else {
            value.clamp(0, 255) as u8
        }
    };
    let pixels = (width * height) as usize;
    let count = components.len().min(3);
    if count == 3
        && components
            .iter()
            .take(3)
            .any(|c| c.width != width || c.height != height)
    {
        return Err(SlideError::Unsupported(
            "subsampled JPEG 2000 components".into(),
        ));
    }
    let mut out = Vec::with_capacity(pixels * count);
    for index in 0..pixels {
        if count == 3 {
            let mut s = [0u8; 3];
            for (k, slot) in s.iter_mut().enumerate() {
                *slot = to8(components[k].data[index], components[k].precision);
            }
            if ycbcr {
                s = ycbcr_to_rgb(s[0], s[1], s[2]);
            }
            out.extend_from_slice(&s);
        } else {
            out.push(to8(first.data[index], first.precision));
        }
    }
    Ok((out, if count == 3 { 3 } else { 1 }, width, height))
}

pub fn ycbcr_to_rgb(y: u8, cb: u8, cr: u8) -> [u8; 3] {
    let (y, cb, cr) = (f32::from(y), f32::from(cb) - 128.0, f32::from(cr) - 128.0);
    let clamp = |v: f32| v.round().clamp(0.0, 255.0) as u8;
    [
        clamp(y + 1.402 * cr),
        clamp(y - 0.344_136 * cb - 0.714_136 * cr),
        clamp(y + 1.772 * cb),
    ]
}
