//! MP4 / ISO base media: the first video track of the wanted codec, samples in the order of the
//! file's sample table (decode order).
//!
//! Edit lists (`elst`) are ignored: they shift or trim presentation time, but the elementary
//! stream holds every sample, and the decoder works from the stream alone.
//!
//! Boxes are walked with a plain iterator and fixed paths (`moov/trak/mdia/minf/stbl/...`), so
//! nesting depth is whatever the code spells out, never what the file says.

mod entries;
mod tables;

use std::ops::Range;

use super::{be32, be64, codec_name, damaged, note_distinct};
use crate::{VideoCodec, VideoError};

#[derive(Clone)]
struct BoxRef {
    kind: [u8; 4],
    body: Range<usize>,
}

/// Iterates the boxes in a range. Fewer than 8 bytes left are ignored (DICOM's pad byte). A
/// top-level box running past the end of the file is clamped (a truncated `mdat`); a nested one
/// is an error.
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

/// A first box of a known type that ends where the data end, or where another box begins.
/// `extract` skips top-level boxes that it does not know (`uuid`, `sidx`, `meta` and others), so the
/// second one may have any type: an unknown one has to lie within the data, which video does not do
/// by chance.
pub(crate) fn first_box_is_framed(data: &[u8]) -> bool {
    if !looks_like_mp4(data) {
        return false;
    }
    let Some(rest) = be32(data, 0).and_then(|size| data.get(size as usize..)) else {
        return false;
    };
    // Too little for a box is ignored, as `Boxes` does: the pad byte of DICOM.
    if rest.len() < 8 || looks_like_mp4(rest) {
        return true;
    }
    let is_type = rest[4..8].iter().all(|b| (0x20..0x7F).contains(b));
    // Not as `top`, which clamps a box that is too long.
    is_type && matches!(boxes(rest, 0..rest.len(), false).next(), Some(Ok(_)))
}

pub(crate) fn extract(
    data: &[u8],
    codec: VideoCodec,
) -> Result<(Vec<u8>, Option<String>), VideoError> {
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
    let mut unsupported = None;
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
            if data[hdlr.body].get(8..12) != Some(b"vide") {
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
        let (descriptions, others) = match entries::read(data, &stsd.body, codec) {
            // Another track may be fine: an encrypted one can come with a clear one.
            Err(e @ VideoError::Unsupported(_)) => {
                unsupported.get_or_insert(e);
                continue;
            }
            read => read?,
        };
        for name in others {
            note_distinct(&mut other_video, name);
        }
        if descriptions.is_empty() {
            continue;
        }
        return tables::read_samples(data, &stbl.body, &descriptions);
    }

    if let Some(e) = unsupported {
        return Err(e);
    }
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
