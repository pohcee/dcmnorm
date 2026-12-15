//! MP4 / ISO base media: the first video track of the wanted codec, samples in the order of the
//! file's sample table (decode order).
//!
//! Edit lists (`elst`) are ignored: they shift or trim presentation time, but the elementary
//! stream holds every sample, and the decoder works from the stream alone.
//!
//! Boxes are walked with a plain iterator and fixed paths (`moov/trak/mdia/minf/stbl/...`), so
//! nesting depth is whatever the code spells out, never what the file says.

use std::ops::Range;

use super::{be16, be32, be64, codec_name, damaged, START_CODE};
use crate::{VideoCodec, VideoError};

/// Parameter-set bytes plus how to turn the samples into a bare stream.
struct Description {
    /// Parameter sets as Annex B NAL units, written once before the first sample that uses them.
    prefix: Vec<u8>,
    /// Size of the NAL length field; 0 means the samples already are the bare stream (MPEG-2).
    length_size: usize,
}

#[derive(Clone)]
struct BoxRef {
    kind: [u8; 4],
    body: Range<usize>,
}

/// Iterates the boxes in `data[pos..end]`. Fewer than 8 bytes left are ignored (DICOM's pad
/// byte). A top-level box running past the end of the file is clamped (a truncated `mdat`); a
/// nested one is an error.
struct Boxes<'a> {
    data: &'a [u8],
    pos: usize,
    end: usize,
    top: bool,
}

fn boxes(data: &[u8], range: Range<usize>, top: bool) -> Boxes<'_> {
    Boxes {
        data,
        pos: range.start,
        end: range.end.min(data.len()),
        top,
    }
}

impl Iterator for Boxes<'_> {
    type Item = Result<BoxRef, VideoError>;

    fn next(&mut self) -> Option<Self::Item> {
        let at = self.pos;
        if at.checked_add(8)? > self.end {
            return None;
        }
        let size32 = be32(self.data, at)?;
        let kind: [u8; 4] = self.data[at + 4..at + 8].try_into().ok()?;
        let (header, size) = match size32 {
            0 => (8, (self.end - at) as u64),
            1 => match be64(self.data, at + 8) {
                Some(s) if at + 16 <= self.end => (16, s),
                _ => return self.fail("box header runs off the end"),
            },
            n => (8, u64::from(n)),
        };
        if size < header as u64 {
            return self.fail("box smaller than its own header");
        }
        let mut stop = usize::try_from(size)
            .ok()
            .and_then(|s| at.checked_add(s))
            .filter(|&e| e <= self.end);
        if stop.is_none() && self.top {
            stop = Some(self.end);
        }
        let Some(stop) = stop else {
            return self.fail("box runs past its parent");
        };
        self.pos = stop;
        Some(Ok(BoxRef {
            kind,
            body: at + header..stop,
        }))
    }
}

impl Boxes<'_> {
    fn fail(&mut self, reason: &str) -> Option<Result<BoxRef, VideoError>> {
        self.pos = self.end;
        Some(Err(damaged(format!("MP4: {reason}"))))
    }
}

fn find(data: &[u8], parent: &Range<usize>, kind: &[u8; 4]) -> Result<Option<BoxRef>, VideoError> {
    for b in boxes(data, parent.clone(), false) {
        let b = b?;
        if &b.kind == kind {
            return Ok(Some(b));
        }
    }
    Ok(None)
}

/// A plausible first box: a known type with a size that is 0, 1 or at least a header.
pub(crate) fn looks_like_mp4(data: &[u8]) -> bool {
    let (Some(size), Some(kind)) = (be32(data, 0), data.get(4..8)) else {
        return false;
    };
    matches!(
        kind,
        b"ftyp" | b"moov" | b"mdat" | b"free" | b"wide" | b"skip" | b"styp" | b"moof"
    ) && (size <= 1 || size >= 8)
}

fn fourcc(k: &[u8; 4]) -> String {
    k.iter()
        .map(|&b| if b.is_ascii_graphic() { b as char } else { '?' })
        .collect()
}

pub(crate) fn extract(data: &[u8], codec: VideoCodec) -> Result<Vec<u8>, VideoError> {
    let mut moov = None;
    for b in boxes(data, 0..data.len(), true) {
        let b = b?;
        match &b.kind {
            // Fragments hold their samples in `moof`/`trun` boxes, not in the sample tables.
            b"moof" => return Err(VideoError::Unsupported("fragmented MP4".into())),
            b"moov" if moov.is_none() => moov = Some(b),
            _ => {}
        }
    }
    let moov = moov.ok_or_else(|| VideoError::NotVideo("the MP4 has no movie box".into()))?;

    let mut other_video: Vec<String> = Vec::new();
    for trak in boxes(data, moov.body.clone(), false) {
        let trak = trak?;
        if &trak.kind != b"trak" {
            continue;
        }
        let Some(mdia) = find(data, &trak.body, b"mdia")? else {
            continue;
        };
        if let Some(hdlr) = find(data, &mdia.body, b"hdlr")? {
            // version/flags, pre_defined, then the handler type.
            if data.get(hdlr.body.start + 8..hdlr.body.start + 12) != Some(b"vide") {
                continue;
            }
        }
        let Some(minf) = find(data, &mdia.body, b"minf")? else {
            continue;
        };
        let Some(stbl) = find(data, &minf.body, b"stbl")? else {
            continue;
        };
        let Some(stsd) = find(data, &stbl.body, b"stsd")? else {
            continue;
        };
        let (descriptions, others) = read_descriptions(data, &stsd.body, codec)?;
        other_video.extend(others);
        if descriptions.is_empty() {
            continue;
        }
        return read_samples(data, &stbl.body, &descriptions);
    }

    other_video.dedup();
    Err(VideoError::NotVideo(if other_video.is_empty() {
        "the MP4 has no video track".into()
    } else {
        format!(
            "the MP4 holds {} video, not {}",
            other_video.join("/"),
            codec_name(codec)
        )
    }))
}

/// Sample entries of a track. Returns the descriptions (in `stsd` order, so the 1-based index in
/// `stsc` addresses them) if every entry is of `codec`, and names of the other codecs seen
/// otherwise.
fn read_descriptions(
    data: &[u8],
    stsd: &Range<usize>,
    codec: VideoCodec,
) -> Result<(Vec<Description>, Vec<String>), VideoError> {
    const MAX_ENTRIES: usize = 256;
    // version/flags, entry count; the entries are boxes themselves.
    let entries_at = stsd.start + 8;
    let mut found = Vec::new();
    let mut others = Vec::new();
    for entry in boxes(data, entries_at..stsd.end, false).take(MAX_ENTRIES) {
        let entry = entry?;
        // A visual sample entry is 78 bytes of fixed fields, then child boxes.
        let children = entry.body.start + 78..entry.body.end;
        let (entry_codec, name) = match &entry.kind {
            b"avc1" | b"avc3" => (Some(VideoCodec::H264), String::new()),
            b"hvc1" | b"hev1" => (Some(VideoCodec::Hevc), String::new()),
            b"mp4v" => {
                let esds = if children.start <= children.end {
                    find(data, &children, b"esds")?
                } else {
                    None
                };
                let object = esds.and_then(|e| esds_object_type(&data[e.body]));
                match object {
                    Some(0x60..=0x65 | 0x6A) => (Some(VideoCodec::Mpeg2), String::new()),
                    _ => (None, "MPEG-4 Part 2".into()),
                }
            }
            kind => (None, fourcc(kind)),
        };
        match entry_codec {
            Some(c) if c == codec => {
                if children.start > children.end {
                    return Err(damaged("MP4: sample entry too short"));
                }
                found.push(match codec {
                    VideoCodec::Mpeg2 => Description {
                        prefix: Vec::new(),
                        length_size: 0,
                    },
                    VideoCodec::H264 => avc_description(data, &children)?,
                    VideoCodec::Hevc => hevc_description(data, &children)?,
                });
            }
            Some(c) => others.push(codec_name(c).to_string()),
            None => others.push(name),
        }
    }
    if !others.is_empty() && !found.is_empty() {
        // One track whose samples switch codec cannot be one stream.
        return Err(VideoError::Unsupported(
            "MP4 video track mixing codecs".into(),
        ));
    }
    Ok((found, others))
}

/// Object type indication of an `esds` box (0x60-0x65 MPEG-2 video, 0x6A MPEG-1 video).
fn esds_object_type(esds: &[u8]) -> Option<u8> {
    let mut i = 4; // version/flags
    for _ in 0..8 {
        let tag = *esds.get(i)?;
        i += 1;
        let mut size = 0usize;
        for _ in 0..4 {
            let b = *esds.get(i)?;
            i += 1;
            size = size << 7 | (b & 0x7F) as usize;
            if b & 0x80 == 0 {
                break;
            }
        }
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
            0x04 => return esds.get(i).copied(),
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
    })
}

/// Sample table boxes, as byte ranges of `data`.
struct Tables<'a> {
    stsc: &'a [u8],
    stsz: &'a [u8],
    chunk_offsets: &'a [u8],
    wide_offsets: bool,
}

impl Tables<'_> {
    fn stsc(&self, i: usize, field: usize) -> u32 {
        // Entry layout is validated by `read_samples` before use.
        be32(self.stsc, 8 + i * 12 + field * 4).unwrap_or(0)
    }
    fn chunk_offset(&self, i: usize) -> Option<u64> {
        if self.wide_offsets {
            be64(self.chunk_offsets, 8 + i * 8)
        } else {
            be32(self.chunk_offsets, 8 + i * 4).map(u64::from)
        }
    }
    fn sample_size(&self, i: usize) -> Option<u32> {
        match be32(self.stsz, 4)? {
            0 => be32(self.stsz, 12 + i * 4),
            n => Some(n),
        }
    }
}

fn read_samples(
    data: &[u8],
    stbl: &Range<usize>,
    descriptions: &[Description],
) -> Result<Vec<u8>, VideoError> {
    let (mut stsc, mut stsz, mut stco, mut co64) = (None, None, None, None);
    for b in boxes(data, stbl.clone(), false) {
        let b = b?;
        let body = &data[b.body.clone()];
        match &b.kind {
            b"stsc" => stsc = Some(body),
            b"stsz" => stsz = Some(body),
            b"stz2" => {
                return Err(VideoError::Unsupported(
                    "MP4 compact sample sizes (stz2)".into(),
                ))
            }
            b"stco" => stco = Some(body),
            b"co64" => co64 = Some(body),
            _ => {}
        }
    }
    let missing = || damaged("MP4: video track lacks a sample table");
    let tables = Tables {
        stsc: stsc.ok_or_else(missing)?,
        stsz: stsz.ok_or_else(missing)?,
        wide_offsets: stco.is_none(),
        chunk_offsets: stco.or(co64).ok_or_else(missing)?,
    };

    // Validate every count against the bytes that back it before any of it is trusted.
    let short = || damaged("MP4: sample table is shorter than its count");
    let sample_count = be32(tables.stsz, 8).ok_or_else(short)? as usize;
    let constant_size = be32(tables.stsz, 4).ok_or_else(short)?;
    if constant_size == 0 && tables.stsz.len() / 4 < 3 + sample_count {
        return Err(short());
    }
    let offset_size = if tables.wide_offsets { 8 } else { 4 };
    let chunks = be32(tables.chunk_offsets, 4).ok_or_else(short)? as usize;
    if tables.chunk_offsets.len() < 8 || (tables.chunk_offsets.len() - 8) / offset_size < chunks {
        return Err(short());
    }
    let runs = be32(tables.stsc, 4).ok_or_else(short)? as usize;
    if tables.stsc.len() < 8 || (tables.stsc.len() - 8) / 12 < runs {
        return Err(short());
    }
    if sample_count == 0 || runs == 0 {
        return Err(damaged("MP4: video track has no samples"));
    }
    let mut previous_first = 0;
    for i in 0..runs {
        let first = tables.stsc(i, 0);
        if first <= previous_first {
            return Err(damaged("MP4: stsc chunk numbers do not increase"));
        }
        previous_first = first;
    }
    if tables.stsc(0, 0) != 1 {
        return Err(damaged("MP4: stsc does not start at chunk 1"));
    }

    // Distinct samples cannot hold more bytes than the file; a table that claims more points
    // several samples at the same bytes, which would multiply the output.
    let total = if constant_size == 0 {
        (0..sample_count).try_fold(0u64, |t, i| {
            t.checked_add(u64::from(tables.sample_size(i)?))
        })
    } else {
        Some(u64::from(constant_size) * sample_count as u64)
    };
    match total {
        Some(t) if t <= data.len() as u64 => {}
        _ => {
            return Err(damaged(
                "MP4: sample sizes add up to more than the file holds",
            ))
        }
    }

    let mut out = Vec::with_capacity(total.unwrap_or(0) as usize);
    let mut written = vec![false; descriptions.len()];
    let mut sample = 0usize;
    let mut run = 0usize;
    'chunks: for chunk in 0..chunks {
        while run + 1 < runs && u64::from(tables.stsc(run + 1, 0)) <= chunk as u64 + 1 {
            run += 1;
        }
        let per_chunk = tables.stsc(run, 1);
        let desc_index = (tables.stsc(run, 2) as usize)
            .checked_sub(1)
            .filter(|&d| d < descriptions.len())
            .ok_or_else(|| damaged("MP4: sample refers to a missing description"))?;
        let description = &descriptions[desc_index];
        let mut offset = tables.chunk_offset(chunk).ok_or_else(short)?;
        for _ in 0..per_chunk {
            if sample == sample_count {
                break 'chunks;
            }
            let size = u64::from(tables.sample_size(sample).ok_or_else(short)?);
            let end = offset
                .checked_add(size)
                .filter(|&e| e <= data.len() as u64)
                .ok_or_else(|| damaged(format!("MP4: sample {sample} lies outside the file")))?;
            // Both fit in usize: they are at most the file length.
            let bytes = &data[offset as usize..end as usize];
            if !std::mem::replace(&mut written[desc_index], true) {
                out.extend_from_slice(&description.prefix);
            }
            if description.length_size == 0 {
                out.extend_from_slice(bytes);
            } else {
                append_nals(bytes, description.length_size, &mut out)
                    .ok_or_else(|| damaged(format!("MP4: sample {sample} has a bad NAL length")))?;
            }
            offset = end;
            sample += 1;
        }
    }
    if sample != sample_count {
        return Err(damaged(
            "MP4: the sample table lists more samples than its chunks hold",
        ));
    }
    Ok(out)
}

/// Length-prefixed NAL units to Annex B. `None` when a length overruns the sample.
fn append_nals(sample: &[u8], length_size: usize, out: &mut Vec<u8>) -> Option<()> {
    let mut at = 0usize;
    while at < sample.len() {
        let field = sample.get(at..at + length_size)?;
        let len = field.iter().fold(0usize, |n, &b| n << 8 | b as usize);
        at += length_size;
        let nal = sample.get(at..at.checked_add(len)?)?;
        push_nal(out, nal);
        at += len;
    }
    Some(())
}
