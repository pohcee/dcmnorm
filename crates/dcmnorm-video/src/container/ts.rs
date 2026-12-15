//! MPEG transport stream (188-byte packets, or 192 with a 4-byte timestamp in front, as in M2TS).

use std::collections::{BTreeMap, HashMap};

use super::{be16, codec_name, codec_of_stream_type, damaged};
use crate::{VideoCodec, VideoError};

const PACKET: usize = 188;
const SYNC: u8 = 0x47;
/// Longest PSI section accepted (the format allows 4096 for private sections; PAT and PMT are far
/// smaller).
const MAX_SECTION: usize = 4096;
/// Sync bytes checked at the start to call something a transport stream.
const DETECT_PACKETS: usize = 5;
const MAX_PROGRAMS: usize = 1024;

#[derive(Clone, Copy)]
pub(crate) struct Layout {
    prefix: usize,
}

impl Layout {
    fn stride(self) -> usize {
        PACKET + self.prefix
    }
}

/// 188-byte or 192-byte packets, judged from the first few sync bytes only.
pub(crate) fn layout(data: &[u8]) -> Option<Layout> {
    [0usize, 4].into_iter().find_map(|prefix| {
        let layout = Layout { prefix };
        let mut found = 0;
        for i in 0..DETECT_PACKETS {
            let at = prefix + i * layout.stride();
            match data.get(at) {
                Some(&SYNC) => found += 1,
                Some(_) => return None,
                None => break,
            }
        }
        // One lone 0x47 proves nothing.
        (found >= 2).then_some(layout)
    })
}

struct Packet<'a> {
    raw: &'a [u8],
    pusi: bool,
    pid: u16,
    scrambled: bool,
    cc: u8,
    has_payload: bool,
    payload: &'a [u8],
}

/// Walks the packets, skipping garbage until sync is found again and packets flagged in error.
/// A partial packet at the end (DICOM's pad byte, truncation) is ignored.
fn packets(data: &[u8], layout: Layout) -> impl Iterator<Item = Packet<'_>> {
    let stride = layout.stride();
    let mut pos = 0usize;
    std::iter::from_fn(move || loop {
        let at = pos.checked_add(layout.prefix)?;
        if pos.checked_add(stride)? > data.len() {
            return None;
        }
        if data[at] != SYNC {
            pos += 1; // lost sync: slide forward, one byte at a time, once overall
            continue;
        }
        let raw = &data[at..at + PACKET];
        pos += stride;
        if raw[1] & 0x80 != 0 {
            continue; // transport error indicator: contents are untrustworthy
        }
        let afc = (raw[3] >> 4) & 3;
        let mut start = 4usize;
        if afc & 2 != 0 {
            start = 5 + raw[4] as usize;
        }
        let has_payload = afc & 1 != 0 && start < PACKET;
        return Some(Packet {
            raw,
            pusi: raw[1] & 0x40 != 0,
            pid: (u16::from(raw[1] & 0x1F) << 8) | u16::from(raw[2]),
            scrambled: raw[3] >> 6 != 0,
            cc: raw[3] & 15,
            has_payload,
            payload: if has_payload { &raw[start..] } else { &[] },
        });
    })
}

/// Collects PSI sections (PAT, PMT) that may span several packets.
#[derive(Default)]
struct Sections {
    buf: Vec<u8>,
}

impl Sections {
    fn feed(&mut self, pusi: bool, payload: &[u8], mut f: impl FnMut(&[u8])) {
        let mut rest = payload;
        if pusi {
            let Some((&pointer, body)) = payload.split_first() else {
                return;
            };
            let pointer = pointer as usize;
            if pointer > body.len() {
                self.buf.clear();
                return;
            }
            if !self.buf.is_empty() {
                // The tail of the section that began in an earlier packet.
                self.buf.extend_from_slice(&body[..pointer]);
                self.drain(&mut f);
            }
            self.buf.clear();
            rest = &body[pointer..];
        } else if self.buf.is_empty() {
            return; // no section start seen yet
        }
        self.buf.extend_from_slice(rest);
        self.drain(&mut f);
    }

    fn drain(&mut self, f: &mut impl FnMut(&[u8])) {
        loop {
            if self.buf.len() < 3 {
                return;
            }
            if self.buf[0] == 0xFF {
                self.buf.clear(); // stuffing after the last section
                return;
            }
            let total = 3 + (be16(&self.buf, 1).unwrap_or(0) & 0x0FFF) as usize;
            if total > MAX_SECTION {
                self.buf.clear();
                return;
            }
            if self.buf.len() < total {
                return;
            }
            f(&self.buf[..total]);
            self.buf.drain(..total);
        }
    }
}

/// A PAT section: its number, the last section's number, and (program_number, PMT PID) entries.
type PatSection = (u8, u8, Vec<(u16, u16)>);

fn parse_pat(s: &[u8]) -> Option<PatSection> {
    if s[0] != 0 || s.len() < 12 || s[5] & 1 == 0 {
        return None;
    }
    let end = s.len() - 4; // CRC is not checked: damage is the decoder's to report
    let mut entries = Vec::new();
    let mut i = 8;
    while i + 4 <= end {
        let program = be16(s, i)?;
        let pid = be16(s, i + 2)? & 0x1FFF;
        if program != 0 {
            entries.push((program, pid));
        }
        i += 4;
    }
    Some((s[6], s[7], entries))
}

/// (stream_type, PID) entries of a PMT section.
fn parse_pmt(s: &[u8], program: u16) -> Option<Vec<(u8, u16)>> {
    if s[0] != 2 || s.len() < 16 || s[5] & 1 == 0 || be16(s, 3)? != program {
        return None;
    }
    let end = s.len() - 4;
    let mut i = 12 + (be16(s, 10)? & 0x0FFF) as usize;
    let mut streams = Vec::new();
    while i + 5 <= end {
        streams.push((s[i], be16(s, i + 1)? & 0x1FFF));
        i += 5 + (be16(s, i + 3)? & 0x0FFF) as usize;
    }
    Some(streams)
}

/// The video PID to read: the first program, in PAT order, with a video stream of `codec`.
fn find_video_pid(data: &[u8], layout: Layout, codec: VideoCodec) -> Result<u16, VideoError> {
    let mut pat_sections = Sections::default();
    let mut pat: BTreeMap<u8, Vec<(u16, u16)>> = BTreeMap::new();
    let mut pat_last: Option<u8> = None;
    // PMT PID -> (section reader, programs announced on it); filled once the PAT is complete.
    let mut pmt_readers: HashMap<u16, (Sections, Vec<u16>)> = HashMap::new();
    let mut pmts: HashMap<u16, Vec<(u8, u16)>> = HashMap::new(); // by program number
    let mut wanted = 0usize;

    for pkt in packets(data, layout) {
        if !pkt.has_payload {
            continue;
        }
        if pkt.pid == 0 {
            pat_sections.feed(pkt.pusi, pkt.payload, |s| {
                if let Some((num, last, entries)) = parse_pat(s) {
                    pat_last = Some(last);
                    pat.insert(num, entries);
                }
            });
            if pmt_readers.is_empty() && pat_last.is_some_and(|last| pat.len() > last as usize) {
                for &(program, pid) in pat.values().flatten().take(MAX_PROGRAMS) {
                    pmt_readers.entry(pid).or_default().1.push(program);
                    wanted += 1;
                }
            }
        } else if let Some((reader, programs)) = pmt_readers.get_mut(&pkt.pid) {
            reader.feed(pkt.pusi, pkt.payload, |s| {
                for &program in programs.iter() {
                    if let Some(streams) = parse_pmt(s, program) {
                        pmts.entry(program).or_insert(streams);
                    }
                }
            });
        }
        if wanted > 0 && pmts.len() >= wanted {
            break;
        }
    }

    if pat.is_empty() {
        return Err(VideoError::NotVideo(
            "the transport stream has no program table".into(),
        ));
    }
    let mut seen: Vec<&'static str> = Vec::new();
    for &(program, _) in pat.values().flatten().take(MAX_PROGRAMS) {
        for &(stream_type, pid) in pmts.get(&program).into_iter().flatten() {
            match codec_of_stream_type(stream_type) {
                Some(c) if c == codec => return Ok(pid),
                Some(c) => seen.push(codec_name(c)),
                None => {}
            }
        }
    }
    seen.dedup();
    Err(VideoError::NotVideo(if seen.is_empty() {
        format!("the transport stream has no {} video", codec_name(codec))
    } else {
        format!(
            "the transport stream holds {} video, not {}",
            seen.join("/"),
            codec_name(codec)
        )
    }))
}

/// Strips PES headers from one elementary stream's packets.
#[derive(Default)]
struct Pes {
    head: Vec<u8>,
    state: PesState,
    /// Bytes of the packet still to come; `None` for the unbounded (length 0) form.
    remaining: Option<usize>,
}

#[derive(Default, PartialEq)]
enum PesState {
    #[default]
    Idle,
    Header,
    Data,
    Skip,
}

impl Pes {
    fn push(&mut self, pusi: bool, payload: &[u8], out: &mut Vec<u8>) {
        if pusi {
            self.state = PesState::Header;
            self.head.clear();
            self.remaining = None;
        }
        match self.state {
            PesState::Idle | PesState::Skip => {}
            PesState::Data => self.emit(payload, out),
            PesState::Header => {
                // The header can in principle run over several packets.
                self.head.extend_from_slice(payload);
                if self.head.len() < 9 {
                    return;
                }
                if self.head[..3] != [0, 0, 1] {
                    self.state = PesState::Skip;
                    return;
                }
                let need = 9 + self.head[8] as usize;
                if self.head.len() < need {
                    return;
                }
                let length = be16(&self.head, 4).unwrap_or(0) as usize;
                self.remaining = (length != 0).then(|| length.saturating_sub(need - 6));
                self.state = PesState::Data;
                let head = std::mem::take(&mut self.head);
                self.emit(&head[need..], out);
            }
        }
    }

    fn emit(&mut self, chunk: &[u8], out: &mut Vec<u8>) {
        match &mut self.remaining {
            None => out.extend_from_slice(chunk),
            Some(left) => {
                let n = (*left).min(chunk.len());
                out.extend_from_slice(&chunk[..n]);
                *left -= n;
            }
        }
    }
}

pub(crate) fn extract(data: &[u8], codec: VideoCodec) -> Result<Vec<u8>, VideoError> {
    let layout = layout(data).ok_or_else(|| damaged("transport stream lost its sync"))?;
    let video_pid = find_video_pid(data, layout, codec)?;

    let mut out = Vec::new();
    let mut pes = Pes::default();
    let mut previous: Option<(u8, &[u8])> = None;
    for pkt in packets(data, layout).filter(|p| p.pid == video_pid) {
        if pkt.scrambled {
            return Err(VideoError::Unsupported("scrambled transport stream".into()));
        }
        if !pkt.has_payload {
            continue;
        }
        // A packet may legally be sent twice in a row; the copy must not repeat its data.
        if previous == Some((pkt.cc, pkt.raw)) {
            continue;
        }
        previous = Some((pkt.cc, pkt.raw));
        // Other continuity errors are left for the decoder to report as damage.
        pes.push(pkt.pusi, pkt.payload, &mut out);
    }
    if out.is_empty() {
        return Err(VideoError::NotVideo(
            "the transport stream's video PID carries no data".into(),
        ));
    }
    Ok(out)
}
