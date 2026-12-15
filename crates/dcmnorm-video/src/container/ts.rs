//! MPEG transport stream (188-byte packets, or 192 with a 4-byte timestamp in front, as in M2TS).

use std::collections::{BTreeMap, HashMap};

use super::{be16, codec_name, codec_of_stream_type, damaged, note_distinct, note_loss};
use crate::{VideoCodec, VideoError};

const PACKET: usize = 188;
const SYNC: u8 = 0x47;
/// Longest PSI section accepted (the format allows 4096 for private sections; PAT and PMT are far
/// smaller).
const MAX_SECTION: usize = 4096;
/// Packet positions looked at to call something a transport stream.
const DETECT_PACKETS: usize = 8;
const MAX_PROGRAMS: usize = 1024;

#[derive(Clone, Copy)]
pub(crate) struct Layout {
    /// Bytes in front of the sync byte (the M2TS timestamp).
    prefix: usize,
    stride: usize,
}

/// Judged from a bounded prefix: most of the sync bytes must be where a layout puts them, so
/// one damaged byte does not hide a transport stream.
fn scan(data: &[u8]) -> Option<Layout> {
    [(0, 188), (4, 192), (0, 204)]
        .into_iter()
        .find_map(|(prefix, stride)| {
            let (mut found, mut in_range) = (0usize, 0usize);
            for i in 0..DETECT_PACKETS {
                match data.get(prefix + i * stride) {
                    Some(&b) => {
                        in_range += 1;
                        found += usize::from(b == SYNC);
                    }
                    None => break,
                }
            }
            // One lone 0x47 proves nothing.
            (found >= 2 && found * 3 >= in_range * 2).then_some(Layout { prefix, stride })
        })
}

/// 188-byte or 192-byte packets.
pub(crate) fn layout(data: &[u8]) -> Option<Layout> {
    scan(data).filter(|l| l.stride != 204)
}

/// 204-byte packets (with Reed-Solomon bytes): recognised only to be refused by name.
pub(crate) fn is_204(data: &[u8]) -> bool {
    scan(data).is_some_and(|l| l.stride == 204)
}

struct Packet<'a> {
    pusi: bool,
    /// transport_error_indicator: the contents are untrustworthy.
    error: bool,
    pid: u16,
    scrambled: bool,
    cc: u8,
    discontinuity: bool,
    has_payload: bool,
    payload: &'a [u8],
}

/// Walks the packets. After sync is lost it slides forward until a sync byte is followed by
/// another one a packet later. A partial packet at the end (DICOM's pad byte, truncation) is
/// ignored.
fn packets(data: &[u8], layout: Layout) -> impl Iterator<Item = Packet<'_>> {
    let mut pos = 0usize;
    let mut synced = true;
    std::iter::from_fn(move || loop {
        if pos.checked_add(layout.stride)? > data.len() {
            return None;
        }
        let at = pos + layout.prefix;
        if data[at] != SYNC {
            synced = false;
            pos += 1;
            continue;
        }
        if !synced {
            let next = at + layout.stride;
            if next < data.len() && data[next] != SYNC {
                pos += 1;
                continue;
            }
            synced = true;
        }
        let raw = &data[at..at + PACKET];
        pos += layout.stride;
        let afc = (raw[3] >> 4) & 3;
        let mut start = 4usize;
        let mut discontinuity = false;
        if afc & 2 != 0 {
            start = 5 + raw[4] as usize;
            discontinuity = raw[4] > 0 && raw[5] & 0x80 != 0;
        }
        let has_payload = afc & 1 != 0 && start < PACKET;
        return Some(Packet {
            pusi: raw[1] & 0x40 != 0,
            error: raw[1] & 0x80 != 0,
            pid: (u16::from(raw[1] & 0x1F) << 8) | u16::from(raw[2]),
            scrambled: raw[3] >> 6 != 0,
            cc: raw[3] & 15,
            discontinuity,
            has_payload,
            payload: if has_payload { &raw[start..] } else { &[] },
        });
    })
}

const CRC_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut crc = (i as u32) << 24;
        let mut bit = 0;
        while bit < 8 {
            crc = if crc & 0x8000_0000 != 0 {
                (crc << 1) ^ 0x04C1_1DB7
            } else {
                crc << 1
            };
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
};

/// The CRC-32/MPEG-2 of a whole PSI section, CRC field included, is zero.
fn crc_ok(section: &[u8]) -> bool {
    section.iter().fold(0xFFFF_FFFFu32, |crc, &b| {
        (crc << 8) ^ CRC_TABLE[((crc >> 24) as u8 ^ b) as usize]
    }) == 0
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
    if s[0] != 0 || s.len() < 12 || s[5] & 1 == 0 || !crc_ok(s) {
        return None;
    }
    let end = s.len() - 4;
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

/// Program number of a PMT section, from its header alone (nothing is parsed or checked yet).
fn pmt_program(s: &[u8]) -> Option<u16> {
    (s[0] == 2 && s.len() >= 16 && s[5] & 1 != 0).then(|| be16(s, 3))?
}

/// (stream_type, PID) entries of a PMT section whose header `pmt_program` accepted.
fn parse_pmt(s: &[u8]) -> Option<Vec<(u8, u16)>> {
    if !crc_ok(s) {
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

fn first_of_codec(streams: &[(u8, u16)], codec: VideoCodec) -> Option<u16> {
    streams
        .iter()
        .find(|&&(t, _)| codec_of_stream_type(t) == Some(codec))
        .map(|&(_, pid)| pid)
}

struct Choice {
    program: u16,
    pmt_pid: u16,
    video_pid: u16,
}

/// The first program, in PAT order, with a video stream of `codec`.
fn choose_video(data: &[u8], layout: Layout, codec: VideoCodec) -> Result<Choice, VideoError> {
    let mut pat_reader = Sections::default();
    let mut pat_sections: BTreeMap<u8, Vec<(u16, u16)>> = BTreeMap::new();
    let mut pat_last = None;
    // Distinct programs in PAT order, and the PID each one's PMT must arrive on.
    let mut programs: Vec<u16> = Vec::new();
    let mut pmt_pid_of: HashMap<u16, u16> = HashMap::new();
    let mut readers: HashMap<u16, Sections> = HashMap::new();
    let mut pmts: HashMap<u16, Vec<(u8, u16)>> = HashMap::new();
    let mut pat_done = false;

    for pkt in packets(data, layout) {
        if pkt.error || !pkt.has_payload {
            continue;
        }
        if pkt.pid == 0 {
            if pat_done {
                continue;
            }
            pat_reader.feed(pkt.pusi, pkt.payload, |s| {
                if let Some((number, last, entries)) = parse_pat(s) {
                    pat_last = Some(last);
                    pat_sections.insert(number, entries);
                }
            });
            if pat_last.is_some_and(|last| pat_sections.len() > last as usize) {
                pat_done = true;
                for &(program, pid) in pat_sections.values().flatten() {
                    if programs.len() < MAX_PROGRAMS && !pmt_pid_of.contains_key(&program) {
                        programs.push(program);
                        pmt_pid_of.insert(program, pid);
                        readers.entry(pid).or_default();
                    }
                }
            }
        } else if let Some(reader) = readers.get_mut(&pkt.pid) {
            reader.feed(pkt.pusi, pkt.payload, |s| {
                // Only a section of a listed, still unread program on its own PID is parsed.
                if let Some(program) = pmt_program(s) {
                    if pmt_pid_of.get(&program) == Some(&pkt.pid) && !pmts.contains_key(&program) {
                        if let Some(streams) = parse_pmt(s) {
                            pmts.insert(program, streams);
                        }
                    }
                }
            });
        }
        if pat_done && pmts.len() >= programs.len() {
            break;
        }
    }

    if !pat_done {
        return Err(VideoError::NotVideo(
            "the transport stream has no program table".into(),
        ));
    }
    let mut seen: Vec<String> = Vec::new();
    for &program in &programs {
        let Some(streams) = pmts.get(&program) else {
            continue;
        };
        if let Some(video_pid) = first_of_codec(streams, codec) {
            return Ok(Choice {
                program,
                pmt_pid: pmt_pid_of[&program],
                video_pid,
            });
        }
        for &(t, _) in streams {
            if let Some(c) = codec_of_stream_type(t) {
                note_distinct(&mut seen, codec_name(c));
            }
        }
    }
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
    scrambled: bool,
    /// Packets whose header could not be read.
    bad_headers: u32,
    /// The stream announced a gap since this packet began, so missing data is no loss.
    announced_gap: bool,
    /// Packets that ended before their length, or within their header.
    cut_short: u32,
    /// Data that belongs to no packet counts as one too: the video moved here from another PID.
    moved: bool,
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
            self.finish();
            self.state = PesState::Header;
        }
        match self.state {
            PesState::Idle => self.cut_short += u32::from(std::mem::take(&mut self.moved)),
            PesState::Skip => {}
            PesState::Data => self.emit(payload, out),
            PesState::Header => {
                // The header can in principle run over several packets.
                self.head.extend_from_slice(payload);
                if self.head.len() < 9 {
                    return;
                }
                if self.head[..3] != [0, 0, 1] || self.head[6] & 0xC0 != 0x80 {
                    self.state = PesState::Skip;
                    self.bad_headers += 1;
                    return;
                }
                // PES_scrambling_control: the payload is encrypted.
                if self.head[6] & 0x30 != 0 {
                    self.scrambled = true;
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

    /// Ends the current packet. One without a length (0) is over whenever the next one starts.
    fn finish(&mut self) {
        let unfinished = match self.state {
            PesState::Idle | PesState::Skip => false,
            PesState::Header => true,
            PesState::Data => self.remaining.is_some_and(|left| left > 0),
        };
        self.cut_short += u32::from(unfinished && !self.announced_gap);
        self.state = PesState::Idle;
        self.head.clear();
        self.remaining = None;
        self.announced_gap = false;
        self.moved = false;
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

pub(crate) fn extract(
    data: &[u8],
    codec: VideoCodec,
) -> Result<(Vec<u8>, Option<String>), VideoError> {
    let layout = layout(data).ok_or_else(|| damaged("transport stream lost its sync"))?;
    let choice = choose_video(data, layout, codec)?;
    let mut video_pid = choice.video_pid;

    let mut out = Vec::new();
    let mut incomplete = None;
    let mut pes = Pes::default();
    let mut pmt_reader = Sections::default();
    let mut previous: Option<(u8, &[u8])> = None;
    let mut last_cc: Option<u8> = None;
    // A jump of the video counter is a join of two files (not a loss) only if it lands on a PES
    // start, a PAT with the counter of the file's first PAT came by since the last video packet,
    // and the video counter is the one the file began with: the second file starts afresh.
    let mut first_pat_cc: Option<u8> = None;
    let mut first_video_cc: Option<u8> = None;
    let mut fresh_pat = false;
    for pkt in packets(data, layout) {
        if pkt.pid == 0 && pkt.has_payload && !pkt.error {
            let first = *first_pat_cc.get_or_insert(pkt.cc);
            fresh_pat |= pkt.cc == first;
        }
        // A later PMT of the same program may move the video to another PID: follow it.
        if pkt.pid == choice.pmt_pid && pkt.has_payload && !pkt.error {
            let mut moved = None;
            pmt_reader.feed(pkt.pusi, pkt.payload, |s| {
                if pmt_program(s) == Some(choice.program) {
                    moved = parse_pmt(s).and_then(|st| first_of_codec(&st, codec));
                }
            });
            if let Some(pid) = moved.filter(|&p| p != video_pid) {
                video_pid = pid;
                pes.finish();
                pes.moved = true;
                previous = None;
                last_cc = None;
            }
            continue;
        }
        if pkt.pid != video_pid {
            continue;
        }
        if pkt.error {
            note_loss(&mut incomplete, || {
                "the transport stream has transport errors on the video PID".into()
            });
            continue;
        }
        if pkt.scrambled {
            return Err(VideoError::Unsupported("scrambled transport stream".into()));
        }
        pes.announced_gap |= pkt.discontinuity;
        if !pkt.has_payload {
            if pkt.discontinuity {
                // The counter of the next payload packet follows this one's.
                last_cc = Some(pkt.cc);
                previous = None;
            }
            continue;
        }
        // A packet may legally be sent twice in a row (the copy's adaptation field may differ);
        // its payload must not be taken twice.
        if previous == Some((pkt.cc, pkt.payload)) {
            continue;
        }
        previous = Some((pkt.cc, pkt.payload));
        if let Some(last) = last_cc {
            let joined = pkt.pusi && fresh_pat && first_video_cc == Some(pkt.cc);
            if pkt.cc != (last + 1) & 15 && !pkt.discontinuity && !joined {
                note_loss(&mut incomplete, || {
                    "the transport stream has lost packets or joined recordings on the video PID"
                        .into()
                });
            }
        }
        last_cc = Some(pkt.cc);
        first_video_cc.get_or_insert(pkt.cc);
        fresh_pat = false;
        pes.push(pkt.pusi, pkt.payload, &mut out);
        if pes.scrambled {
            return Err(VideoError::Unsupported(
                "scrambled transport stream (PES scrambling)".into(),
            ));
        }
    }
    pes.finish();
    if pes.cut_short > 0 {
        note_loss(&mut incomplete, || {
            "a PES packet on the video PID is cut short".into()
        });
    }
    if pes.bad_headers > 0 {
        note_loss(&mut incomplete, || {
            "a PES header on the video PID is damaged".into()
        });
    }
    if out.is_empty() {
        return Err(VideoError::NotVideo(
            "the transport stream's video PID carries no data".into(),
        ));
    }
    Ok((out, incomplete))
}
