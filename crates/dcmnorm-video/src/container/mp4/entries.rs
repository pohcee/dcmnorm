//! Sample descriptions (`stsd`): which codec a track holds and the parameter sets that must
//! precede its samples.

use std::ops::Range;

use super::{boxes, find};
use crate::container::{be16, be32, codec_name, damaged, START_CODE};
use crate::{VideoCodec, VideoError};

/// Parameter-set bytes plus how to turn the samples into a bare stream.
pub(super) struct Description {
    /// Written before the first sample that uses this description, and again whenever the
    /// samples switch back to it.
    pub prefix: Vec<u8>,
    /// Size of the NAL length field; 0 means the samples already are the bare stream (MPEG-2).
    pub length_size: usize,
    /// The prefix is a sequence header the samples may already start with: skip it then.
    pub prefix_is_sequence_header: bool,
}

pub(super) const SEQUENCE_HEADER: [u8; 4] = [0, 0, 1, 0xB3];

/// Sample entries of a track. Returns the descriptions (in `stsd` order, so the 1-based index in
/// `stsc` addresses them) if every entry is of `codec`, and names of the other codecs seen
/// otherwise.
pub(super) fn read(
    data: &[u8],
    stsd: &Range<usize>,
    codec: VideoCodec,
) -> Result<(Vec<Description>, Vec<String>), VideoError> {
    const MAX_ENTRIES: u32 = 256;
    // version/flags, entry count; the entries are boxes themselves.
    let entries_at = stsd.start + 8;
    let count = be32(&data[stsd.clone()], 4)
        .ok_or_else(|| damaged("MP4: sample descriptions cut short"))?;
    let mut found = Vec::new();
    let mut others = Vec::new();
    for entry in boxes(data, entries_at..stsd.end, false).take(count.min(MAX_ENTRIES) as usize) {
        let entry = entry?;
        // A visual sample entry is 78 bytes of fixed fields, then child boxes.
        let children = entry.body.start + 78..entry.body.end;
        let has_children = children.start <= children.end;
        let mut dsi = Vec::new();
        let (entry_codec, name) = match &entry.kind {
            b"avc1" | b"avc3" => (Some(VideoCodec::H264), String::new()),
            b"hvc1" | b"hev1" => (Some(VideoCodec::Hevc), String::new()),
            // QuickTime and MP4 names for MPEG-2 video without or with an esds.
            b"m2v1" | b"mp2v" => (Some(VideoCodec::Mpeg2), String::new()),
            b"mp4v" => {
                let esds = if has_children {
                    find(data, &children, b"esds")?
                } else {
                    None
                };
                match esds.and_then(|e| esds_info(&data[e.body])) {
                    Some((0x60..=0x65 | 0x6A, info)) => {
                        dsi = info;
                        (Some(VideoCodec::Mpeg2), String::new())
                    }
                    _ => (None, "MPEG-4 Part 2".into()),
                }
            }
            b"encv" => {
                return Err(VideoError::Unsupported("encrypted MP4 video (encv)".into()));
            }
            kind => (None, fourcc(kind)),
        };
        match entry_codec {
            Some(c) if c == codec => {
                found.push(match codec {
                    VideoCodec::Mpeg2 => {
                        // m2v1/mp2v may carry an esds too; a missing one is no problem.
                        if dsi.is_empty() && has_children {
                            if let Some(e) = find(data, &children, b"esds")? {
                                dsi = esds_info(&data[e.body]).map(|i| i.1).unwrap_or_default();
                            }
                        }
                        Description {
                            prefix: dsi,
                            length_size: 0,
                            prefix_is_sequence_header: true,
                        }
                    }
                    _ if !has_children => return Err(damaged("MP4: sample entry too short")),
                    VideoCodec::H264 => avc_description(data, &children)?,
                    VideoCodec::Hevc => hevc_description(data, &children)?,
                });
            }
            Some(c) => others.push(codec_name(c).to_string()),
            None => others.push(name),
        }
    }
    if count > MAX_ENTRIES && !found.is_empty() {
        return Err(VideoError::Unsupported(format!(
            "an MP4 track with {count} sample descriptions"
        )));
    }
    if !others.is_empty() && !found.is_empty() {
        // One track whose samples switch codec cannot be one stream.
        return Err(VideoError::WrongCodec(
            "MP4 video track mixing codecs".into(),
        ));
    }
    Ok((found, others))
}

fn fourcc(k: &[u8; 4]) -> String {
    k.iter()
        .map(|&b| if b.is_ascii_graphic() { b as char } else { '?' })
        .collect()
}

/// Descriptor size: up to four bytes of seven bits.
fn descriptor_size(esds: &[u8], i: &mut usize) -> Option<usize> {
    let mut size = 0usize;
    for _ in 0..4 {
        let b = *esds.get(*i)?;
        *i += 1;
        size = size << 7 | (b & 0x7F) as usize;
        if b & 0x80 == 0 {
            return Some(size);
        }
    }
    None
}

/// Object type indication of an `esds` box (0x60-0x65 MPEG-2 video, 0x6A MPEG-1 video) and its
/// decoder-specific info, which for MPEG video is the sequence header.
fn esds_info(esds: &[u8]) -> Option<(u8, Vec<u8>)> {
    let mut i = 4; // version/flags
    for _ in 0..8 {
        let tag = *esds.get(i)?;
        i += 1;
        let size = descriptor_size(esds, &mut i)?;
        match tag {
            0x03 => {
                // ES_ID, flags, then optional fields the flags announce; the next descriptor
                // is nested inside this one.
                let flags = *esds.get(i + 2)?;
                i += 3;
                if flags & 0x80 != 0 {
                    i += 2;
                }
                if flags & 0x40 != 0 {
                    i += 1 + *esds.get(i)? as usize;
                }
                if flags & 0x20 != 0 {
                    i += 2;
                }
            }
            0x04 => {
                let config = &esds[..i.checked_add(size)?.min(esds.len())];
                let object = *config.get(i)?;
                // Object type, stream type, buffer size, max and average bit rate: 13 bytes.
                let mut j = i + 13;
                let mut dsi = &[][..];
                if config.get(j) == Some(&0x05) {
                    j += 1;
                    if let Some(n) = descriptor_size(config, &mut j) {
                        dsi = config.get(j..j.checked_add(n)?).unwrap_or(&[]);
                    }
                }
                return Some((object, dsi.to_vec()));
            }
            _ => i = i.checked_add(size)?,
        }
    }
    None
}

fn push_nal(prefix: &mut Vec<u8>, set: &[u8]) {
    if !set.is_empty() {
        prefix.extend_from_slice(&START_CODE);
        prefix.extend_from_slice(set);
    }
}

fn length_size(byte: u8) -> Result<usize, VideoError> {
    match (byte & 3) + 1 {
        n @ (1 | 2 | 4) => Ok(n as usize),
        n => Err(VideoError::Unsupported(format!(
            "{n}-byte NAL length field"
        ))),
    }
}

/// `len`-prefixed (2 bytes) parameter sets, `count` of them, from `body[at..]`; returns the new
/// position.
fn read_sets(body: &[u8], mut at: usize, count: usize, prefix: &mut Vec<u8>) -> Option<usize> {
    for _ in 0..count {
        let len = be16(body, at)? as usize;
        let start = at + 2;
        push_nal(prefix, body.get(start..start.checked_add(len)?)?);
        at = start + len;
    }
    Some(at)
}

fn avc_description(data: &[u8], children: &Range<usize>) -> Result<Description, VideoError> {
    let avcc =
        find(data, children, b"avcC")?.ok_or_else(|| damaged("MP4: avc1 entry without avcC"))?;
    let body = &data[avcc.body];
    let bad = || damaged("MP4: avcC is truncated");
    if body.len() < 7 {
        return Err(bad());
    }
    let length_size = length_size(body[4])?;
    let mut prefix = Vec::new();
    let at = read_sets(body, 6, (body[5] & 0x1F) as usize, &mut prefix).ok_or_else(bad)?;
    let pps = *body.get(at).ok_or_else(bad)? as usize;
    read_sets(body, at + 1, pps, &mut prefix).ok_or_else(bad)?;
    Ok(Description {
        prefix,
        length_size,
        prefix_is_sequence_header: false,
    })
}

fn hevc_description(data: &[u8], children: &Range<usize>) -> Result<Description, VideoError> {
    let hvcc =
        find(data, children, b"hvcC")?.ok_or_else(|| damaged("MP4: hvc1 entry without hvcC"))?;
    let body = &data[hvcc.body];
    let bad = || damaged("MP4: hvcC is truncated");
    if body.len() < 23 {
        return Err(bad());
    }
    let length_size = length_size(body[21])?;
    let mut prefix = Vec::new();
    let mut at = 23;
    for _ in 0..body[22] {
        let kind = body.get(at).ok_or_else(bad)? & 0x3F;
        let count = be16(body, at + 1).ok_or_else(bad)? as usize;
        // Only VPS, SPS and PPS go in front; SEI arrays are not parameter sets.
        let mut sets = Vec::new();
        at = read_sets(body, at + 3, count, &mut sets).ok_or_else(bad)?;
        if (32..=34).contains(&kind) {
            prefix.extend_from_slice(&sets);
        }
    }
    Ok(Description {
        prefix,
        length_size,
        prefix_is_sequence_header: false,
    })
}
