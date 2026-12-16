//! Decodes the frames of a segment one picture at a time.

use std::ops::Range;
use std::sync::Arc;

use super::buffer::{frame_of, Coming, Entered};
use super::decode::{
    check_supported, parse_pps, parse_slice_header, parse_sps, prepare_slice, run_slice,
    DecodedPicture, Dpb, DpbState, Flaws, NalUnitType, PictureState, PictureStructure, Pps,
    SliceHeader, SliceType, Sps,
};
use super::index::{
    coded_size, color_of, nal_units, starts_picture, Mark, NalAt, SetsInForce, StreamState,
};
use crate::{
    AccessUnit, ChromaFormat, ColorInfo, Frame, FrameStatus, Headers, Plane, Samples, Segment,
    VideoError, VideoIndex,
};

/// Decodes the wanted frames of one segment in display order, and holds no more pictures than the
/// stream needs: its references, and those that wait for their turn to be shown.
///
/// The boundaries of pictures and what each does to the references are those of the index.
pub(crate) struct SegmentDecoder<'a> {
    stream: &'a [u8],
    index: &'a VideoIndex,
    state: &'a StreamState,
    /// Units still to go through, up to the last wanted one.
    units: Range<u32>,
    /// Frames still to hand out.
    frames: Range<u32>,
    /// Where decoding started if it has not gone back yet.
    first_unit: u32,
    /// Decoding started at a keyframe that is no IDR picture, the one that shows this frame.
    /// Pictures shown before it only take up their places in the picture buffer.
    promised: Option<u32>,
    /// What is held before the first unit. It goes into `dpb` once the size of a picture is known.
    held: Option<&'a DpbState>,
    dpb: Dpb,
    /// The parameter sets used last, the latest at the end.
    sets: Vec<Sets>,
    waiting: Vec<Shown>,
    /// How many units have been decoded, not only read past.
    decoded: usize,
    /// A recovery point turned out to promise too much.
    went_back: bool,
}

/// So many pairs of parameter sets are remembered: pictures can choose among 256 at a time.
const MAX_SETS: usize = 256;
/// More pictures than an index ever has wait for an earlier one to be shown: the 16 that the standard
/// allows, and as many again around one that can't be read and has its place by a guess.
const MAX_WAITING: usize = 64;

/// The parameter sets in force.
#[derive(Clone)]
struct Sets {
    from: SetsInForce,
    sps: Arc<Sps>,
    pps: Arc<Pps>,
}

/// Why a picture can't be trusted.
#[derive(Debug, Clone, Default)]
struct Damage {
    reason: Option<String>,
    /// The reason is in its own data.
    own: bool,
}

impl Damage {
    /// Its own data is damaged.
    fn note(&mut self, reason: impl FnOnce() -> String) {
        if !self.own {
            self.reason = Some(reason());
            self.own = true;
        }
    }

    /// Something that it depends on is.
    fn inherit(&mut self, reason: impl FnOnce() -> String) {
        self.reason.get_or_insert_with(reason);
    }
}

/// A frame that waits for its turn.
struct Shown {
    display_index: u32,
    /// The frame, or its fields. Nothing if none of it can be read; it is black then.
    pictures: Vec<Arc<DecodedPicture>>,
    /// Where the visible part of the frame starts, in luma samples.
    crop: (usize, usize),
    color: ColorInfo,
    damage: Option<String>,
    /// It is predicted from what the recovery point promised to do without.
    unpromised: bool,
}

/// A picture whose slices are being decoded.
struct Open {
    sets: Sets,
    /// Of its first slice, and whether that is one of an IDR picture, and its nal_ref_idc.
    header: Arc<SliceHeader>,
    idr: bool,
    ref_idc: u8,
    second: bool,
    first_lost: bool,
    broken_link: bool,
    keyframe: bool,
    entered: Entered,
    /// `None` for one that is only read past.
    picture: Option<PictureState>,
    damage: Damage,
    unpromised: bool,
}

impl Open {
    fn coming(&self) -> Coming<'_> {
        Coming {
            sps: &self.sets.sps,
            header: &self.header,
            idr: self.idr,
            ref_idc: self.ref_idc,
            second: self.second,
            first_lost: self.first_lost,
            broken_link: self.broken_link,
            keyframe: self.keyframe,
        }
    }

    /// Decodes one of its slices, whose data starts at `data` in `rbsp`.
    /// Behind the `last` one of the stream may be something that is no video.
    fn slice(
        &mut self,
        dpb: &Dpb,
        header: &SliceHeader,
        rbsp: &[u8],
        data: (usize, u8),
        last: bool,
    ) {
        let Some(picture) = &mut self.picture else {
            return;
        };
        let first_mb = header.first_mb_in_slice;
        let at = |reason: &dyn std::fmt::Display| {
            format!("the slice at macroblock {first_mb}: {reason}")
        };
        if self.idr && header.slice_type != SliceType::I {
            return self
                .damage
                .note(|| at(&"it is predicted, in an IDR picture"));
        }
        // Before any other work, as there may be very many.
        if picture.is_taken(header) {
            return self
                .damage
                .note(|| at(&"its first macroblock belongs to another slice"));
        }
        let plan = prepare_slice(
            (&self.sets.sps, &self.sets.pps),
            dpb,
            header,
            (rbsp, data, last),
            (self.entered.poc, self.entered.field_poc),
            &frame_of(&self.sets.sps),
        );
        let plan = match plan {
            Ok(plan) => plan,
            Err(error) => return self.damage.note(|| at(&error)),
        };
        let (uses, result) = run_slice(&plan, picture);
        if let Err(error) = result {
            self.damage.note(|| at(&error));
        }
        let mut entries = uses.entries;
        entries[1] |= u32::from(uses.colocated);
        let used = entries.iter().zip(&plan.flaws).flat_map(|(used, flaws)| {
            let used = move |(i, _): &(usize, &Flaws)| used >> i & 1 == 1;
            flaws.iter().enumerate().filter(used)
        });
        for (_, flaws) in used {
            self.unpromised |= flaws.unpromised;
            if flaws.missing {
                let reason = "a picture it is predicted from is missing from the stream";
                self.damage.inherit(|| reason.into());
            }
            if let Some(n) = flaws.damaged {
                let reason = || format!("it is predicted from frame {n}, which is damaged");
                self.damage.inherit(reason);
            }
        }
    }
}

/// The unit that is being decoded.
struct Reading {
    n: u32,
    unit: AccessUnit,
    /// What the index knows of it.
    first_lost: bool,
    broken_link: bool,
    /// Otherwise it is only read past.
    decode: bool,
    /// It is not to be used, as a recovery point promised.
    promised: bool,
    open: Option<Open>,
    /// Its pictures that are done: a frame, or one or two fields.
    pictures: Vec<Arc<DecodedPicture>>,
    crop: (usize, usize),
    color: ColorInfo,
    damage: Damage,
    /// A slice came before the first picture that can't be read.
    unread: bool,
}

impl Reading {
    /// A slice can't be read, or isn't one of the unit's pictures.
    fn unreadable(&mut self) {
        let reason = || "a slice header cannot be read".to_string();
        self.damage.note(reason);
        match &mut self.open {
            // One of a field may as well be of the other field.
            Some(open) if !open.header.field_pic_flag => open.damage.note(reason),
            Some(_) => {}
            None => self.unread = true,
        }
    }
}

impl<'a> SegmentDecoder<'a> {
    pub(crate) fn new(
        stream: &'a [u8],
        index: &'a VideoIndex,
        segment: &Segment,
        wanted: &Range<u32>,
    ) -> Result<Self, VideoError> {
        let Headers::H264(state) = &index.headers else {
            return Err(wrong_index());
        };
        let units = index
            .units
            .get(segment.units.start as usize..segment.units.end as usize)
            .ok_or_else(wrong_index)?;
        let start = segment.frames.start.max(wanted.start);
        let frames = start..segment.frames.end.min(wanted.end).max(start);
        let last = units
            .iter()
            .rposition(|unit| frames.contains(&unit.display_index));
        let count = last.map_or(0, |last| last as u32 + 1);
        let held = state.held_before(segment.units.start);
        if held.is_some_and(|held| !held.is_possible()) {
            return Err(wrong_index());
        }
        Ok(SegmentDecoder {
            stream,
            index,
            state,
            units: segment.units.start..segment.units.start + count,
            frames,
            first_unit: segment.units.start,
            promised: held.map(|_| segment.frames.start),
            held,
            dpb: empty_buffer(state),
            sets: Vec::new(),
            waiting: Vec::new(),
            decoded: 0,
            went_back: false,
        })
    }

    /// Whether a recovery point was no place to start at.
    pub(crate) fn went_back(&self) -> bool {
        self.went_back
    }

    fn go_back(&mut self) -> Result<(), VideoError> {
        let start = safe_start(self.index, self.state, self.first_unit);
        if self.state.held_before(start).is_some() {
            // Only where a segment was cut out of its stream.
            return Err(VideoError::NeedsEarlier);
        }
        self.units.start = start;
        self.went_back = true;
        self.promised = None;
        self.held = None;
        self.dpb = empty_buffer(self.state);
        self.waiting.clear();
        Ok(())
    }

    fn next_frame(&mut self) -> Result<Frame, VideoError> {
        loop {
            let next = self.frames.start;
            let found = self.waiting.iter().position(|s| s.display_index == next);
            if let Some(found) = found {
                let shown = self.waiting.swap_remove(found);
                if !shown.unpromised {
                    return Ok(shown.frame(self.index));
                }
                self.go_back()?;
            }
            let n = self.units.next().ok_or_else(wrong_index)?;
            self.decode_unit(n)?;
        }
    }

    fn decode_unit(&mut self, n: u32) -> Result<(), VideoError> {
        let unit = *self.index.units.get(n as usize).ok_or_else(wrong_index)?;
        let end = unit.offset.checked_add(unit.len);
        let bytes = end.and_then(|end| self.stream.get(unit.offset..end));
        let bytes = bytes.ok_or_else(wrong_index)?;
        let wanted = self.frames.contains(&unit.display_index);

        if unit.headless {
            let is_marked = |mark| self.state.is_marked(n, mark);
            let (idr, reference) = (is_marked(Mark::IdrLost), is_marked(Mark::ReferenceLost));
            self.dpb.pass_unreadable(idr, reference);
            if wanted {
                self.waiting.push(Shown {
                    display_index: unit.display_index,
                    pictures: Vec::new(),
                    crop: (0, 0),
                    color: self.index.color,
                    damage: Some("its slice headers are lost or cannot be read".into()),
                    unpromised: false,
                });
            }
            return Ok(());
        }
        if let Some(held) = self.state.held_before(n) {
            // The index knows what must be held here.
            if self.held.is_none() && *held != self.dpb.state() {
                return Err(wrong_index());
            }
        }
        // Nobody needs the samples of one that was promised not to be used, nor of one that is
        // neither shown nor a reference.
        let promised = self.promised.is_some_and(|from| unit.display_index < from);
        let decode = !promised && (unit.reference || wanted);
        self.decoded += usize::from(decode);

        let mut reading = Reading {
            n,
            unit,
            first_lost: self.state.is_marked(n, Mark::FirstFieldLost),
            broken_link: self.state.is_marked(n, Mark::BrokenLink),
            decode,
            promised,
            open: None,
            pictures: Vec::new(),
            crop: (0, 0),
            color: self.index.color,
            damage: Damage::default(),
            unread: false,
        };
        if reading.first_lost {
            let is_marked = |mark| self.state.is_marked(n, mark);
            let (idr, reference) = (is_marked(Mark::IdrLost), is_marked(Mark::ReferenceLost));
            self.dpb.pass_unreadable(idr, reference);
        }
        for mut nal in nal_units(bytes) {
            if matches!(nal.header(), Some((_, 1 | 5))) {
                nal.at += unit.offset;
                self.slice(&nal, &mut reading)?;
            }
        }
        self.close(&mut reading);
        if self.state.is_marked(n, Mark::SecondFieldLost) {
            let idr = self.state.is_marked(n, Mark::IdrLost);
            self.dpb.pass_unreadable(idr, false);
            reading
                .damage
                .note(|| "one of its fields cannot be read".into());
        }
        if self.state.is_marked(n, Mark::DoubtfulPair) {
            let reason = "its fields may be of two frames";
            reading.damage.note(|| reason.into());
        }
        if let [field] = &reading.pictures[..] {
            if field.structure != PictureStructure::Frame {
                reading
                    .damage
                    .note(|| "one of its fields is missing".into());
            }
        }
        if reading.pictures.is_empty() {
            // The index found a picture here.
            return Err(wrong_index());
        }
        if wanted {
            // Those that can't be read take no memory, and there may be any number of them.
            let decoded = self.waiting.iter().filter(|s| !s.pictures.is_empty());
            if decoded.count() >= MAX_WAITING {
                return Err(wrong_index());
            }
            let unpromised = reading.pictures.iter().any(|p| p.flaws.unpromised);
            self.waiting.push(Shown {
                display_index: unit.display_index,
                pictures: reading.pictures,
                crop: reading.crop,
                color: reading.color,
                damage: reading.damage.reason,
                unpromised,
            });
        }
        Ok(())
    }

    /// Reads a slice of a unit, and decodes it if that is called for.
    fn slice(&mut self, nal: &NalAt<'a>, reading: &mut Reading) -> Result<(), VideoError> {
        let starts = self.state.starts_picture(reading.n, nal.at);
        let sets = match self.state.sets_at(nal.at) {
            Some(from) => self.sets_of(*from)?,
            None => return Err(wrong_index()),
        };
        let parsed = nal.parse();
        let read = parsed.as_ref().and_then(|parsed| {
            let (kind, ref_idc) = (parsed.nal_unit_type, parsed.nal_ref_idc);
            let read = parse_slice_header(&parsed.rbsp, &sets.sps, &sets.pps, kind, ref_idc).ok();
            let (header, reader) = read.filter(|(header, reader)| {
                header.pic_parameter_set_id == sets.pps.pic_parameter_set_id
                    && reader.bits_remaining() > 0
            })?;
            let idr = kind == NalUnitType::SliceIdr;
            Some((header, reader.position(), idr, ref_idc, &parsed.rbsp))
        });
        let Some((header, data, idr, ref_idc, rbsp)) = read else {
            if starts {
                return Err(wrong_index());
            }
            reading.unreadable();
            return Ok(());
        };
        if header.redundant_pic_cnt > 0 {
            return Ok(());
        }
        let header = Arc::new(header);
        let last = self.state.is_last(nal.at);
        if !starts {
            let next = (&*header, idr, ref_idc);
            let open = reading
                .open
                .as_mut()
                .filter(|open| !starts_picture((&open.header, open.idr, open.ref_idc), next));
            match open {
                Some(open) => open.slice(&self.dpb, &header, rbsp, data, last),
                // The index knows no such picture.
                None => reading.unreadable(),
            }
            return Ok(());
        }
        self.close(reading);
        let mut open = self.open(reading, sets, Arc::clone(&header), (idr, ref_idc));
        open.slice(&self.dpb, &header, rbsp, data, last);
        reading.open = Some(open);
        Ok(())
    }

    /// Starts the picture of a first slice.
    fn open(
        &mut self,
        reading: &mut Reading,
        sets: Sets,
        header: Arc<SliceHeader>,
        (idr, ref_idc): (bool, u8),
    ) -> Open {
        let frame = frame_of(&sets.sps);
        if let Some(held) = self.held.take() {
            self.dpb.restore(held, &frame);
        }
        let second = reading.first_lost || !reading.pictures.is_empty();
        let coming = Coming {
            sps: &sets.sps,
            header: &header,
            idr,
            ref_idc,
            second,
            first_lost: reading.first_lost,
            broken_link: reading.broken_link && !second,
            keyframe: reading.unit.keyframe && !second,
        };
        let entered = coming.enter(&mut self.dpb, &frame);
        let picture = reading
            .decode
            .then(|| PictureState::new(&sets.sps, &sets.pps, &header, entered.meta));
        let mut damage = Damage::default();
        if sets.from.doubtful {
            damage.note(|| "its parameter sets may be lost".into());
        }
        if reading.unread && !header.field_pic_flag {
            damage.note(|| "a slice header cannot be read".into());
        }
        reading.color = color_of(&sets.sps);
        reading.crop = (sets.sps.crop_left() as usize, sets.sps.crop_top() as usize);
        Open {
            idr,
            ref_idc,
            second,
            first_lost: reading.first_lost,
            broken_link: reading.broken_link && !second,
            keyframe: reading.unit.keyframe && !second,
            entered,
            picture,
            damage,
            unpromised: false,
            header,
            sets,
        }
    }

    /// Ends the picture that is being decoded, if any.
    fn close(&mut self, reading: &mut Reading) {
        let Some(mut open) = reading.open.take() else {
            return;
        };
        if let Some(picture) = &open.picture {
            let (missing, all) = picture.missing_mbs();
            if missing > 0 {
                let reason = || format!("{missing} of {all} macroblocks are missing");
                open.damage.note(reason);
            }
        }
        let flaws = Flaws {
            missing: false,
            damaged: open
                .damage
                .reason
                .is_some()
                .then_some(reading.unit.display_index),
            unpromised: open.unpromised || reading.promised,
        };
        let picture = match open.picture.take() {
            Some(picture) => picture.finish(flaws),
            None => {
                let frame = frame_of(&open.sets.sps);
                self.dpb.stand_in(&frame, open.entered.meta, flaws)
            }
        };
        let picture = Arc::new(picture);
        open.coming().leave(&mut self.dpb, Arc::clone(&picture));
        reading.pictures.push(picture);
        if let Some(reason) = open.damage.reason {
            if open.damage.own {
                reading.damage.note(|| reason);
            } else {
                reading.damage.inherit(|| reason);
            }
        }
    }

    /// The parameter sets, which must describe the indexed pictures.
    fn sets_of(&mut self, from: SetsInForce) -> Result<Sets, VideoError> {
        if let Some(known) = self.sets.iter().rposition(|sets| sets.from == from) {
            // Pictures may take them in turn.
            self.sets[known..].rotate_left(1);
            return self.sets.last().cloned().ok_or_else(wrong_index);
        }
        let body = |at: usize, kind: NalUnitType| {
            let nal = NalAt::find_set(self.stream, at).and_then(|nal| nal.parse());
            let nal = nal.filter(|nal| nal.nal_unit_type == kind);
            nal.map(|nal| nal.rbsp).ok_or_else(wrong_index)
        };
        let same = self.sets.iter().rfind(|sets| sets.from.sps == from.sps);
        let sps = match same {
            Some(sets) => Arc::clone(&sets.sps),
            None => self.checked(&body(from.sps, NalUnitType::Sps)?)?,
        };
        let pps = body(from.pps, NalUnitType::Pps)?;
        let pps = parse_pps(&pps, Some(&sps)).map_err(|_| wrong_index())?;
        let sets = Sets {
            from,
            sps,
            pps: Arc::new(pps),
        };
        if self.sets.len() == MAX_SETS {
            self.sets.remove(0);
        }
        self.sets.push(sets.clone());
        Ok(sets)
    }

    /// The SPS in `rbsp`, which must be of the size and format of the index.
    fn checked(&self, rbsp: &[u8]) -> Result<Arc<Sps>, VideoError> {
        let sps = parse_sps(rbsp).map_err(|_| wrong_index())?;
        let chroma = match sps.chroma_format_idc {
            0 => ChromaFormat::Grey,
            1 => ChromaFormat::Yuv420,
            _ => ChromaFormat::Yuv422,
        };
        let index = self.index;
        let format = (
            sps.width(),
            sps.height(),
            sps.bit_depth_luma_minus8 + 8,
            chroma,
        );
        let expected = (
            index.width,
            index.height,
            index.bit_depth.into(),
            index.chroma,
        );
        if check_supported(&sps).is_err()
            || format != expected
            || coded_size(&sps) != self.state.coded
        {
            return Err(wrong_index());
        }
        Ok(Arc::new(sps))
    }
}

fn empty_buffer(state: &StreamState) -> Dpb {
    let mut dpb = Dpb::new(0);
    dpb.long_terms = state.long_terms;
    dpb
}

/// The nearest unit up to `unit` from which everything can be decoded, whatever recovery points
/// promise: an IDR picture, or the start of the stream.
fn safe_start(index: &VideoIndex, state: &StreamState, unit: u32) -> u32 {
    let idr = |&n: &u32| {
        let unit = index.units.get(n as usize);
        unit.is_some_and(|u| u.keyframe) && state.held_before(n).is_none()
    };
    (0..=unit).rev().find(idr).unwrap_or(0)
}

/// Segments `from..` up to the one before the next IDR picture, as a single segment that starts at
/// the IDR picture before them; and the number of the segment after those. `None` if `from` starts
/// at an IDR picture itself.
pub(crate) fn joined(index: &VideoIndex, from: usize) -> Option<(Segment, usize)> {
    let Headers::H264(state) = &index.headers else {
        return None;
    };
    let promised = |s: &&Segment| state.held_before(s.units.start).is_some();
    let rest = index.segments.get(from..)?;
    let count = rest.iter().take_while(promised).count();
    let (first, last) = (rest.first()?, rest[..count].last()?);
    let segment = Segment {
        units: safe_start(index, state, first.units.start)..last.units.end,
        frames: first.frames.start..last.frames.end,
    };
    Some((segment, from + count))
}

impl Iterator for SegmentDecoder<'_> {
    type Item = Result<(u32, Frame), VideoError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.frames.is_empty() {
            return None;
        }
        let result = self.next_frame().map(|f| (self.frames.start, f));
        // Nothing can follow an error: later frames may depend on what failed.
        self.frames.start = match result {
            Ok(_) => self.frames.start + 1,
            Err(_) => self.frames.end,
        };
        Some(result)
    }
}

impl Shown {
    fn frame(self, index: &VideoIndex) -> Frame {
        let (width, height) = (index.width as usize, index.height as usize);
        let half = |size: Option<(usize, usize)>| size.unwrap_or((0, 0));
        let chroma = half(index.chroma.chroma_size(width, height));
        let shift = usize::from(index.chroma != ChromaFormat::Yuv422);
        let (x, y) = self.crop;
        let planes = (0..index.chroma.plane_count()).map(|plane| {
            let (window, size) = match plane {
                0 => ((x, y), (width, height)),
                _ => ((x / 2, y >> shift), chroma),
            };
            Plane {
                width: size.0,
                height: size.1,
                samples: self.samples(index, plane, window, size),
            }
        });
        Frame {
            width,
            height,
            bit_depth: index.bit_depth,
            chroma: index.chroma,
            color: self.color,
            planes: planes.collect(),
            status: match &self.damage {
                Some(reason) => FrameStatus::Damaged(reason.clone()),
                None => FrameStatus::Good,
            },
        }
    }

    /// The visible part of a plane, `size` samples from `(x, y)` on, with the fields woven.
    fn samples(
        &self,
        index: &VideoIndex,
        plane: usize,
        (x, y): (usize, usize),
        (width, height): (usize, usize),
    ) -> Samples {
        let deep = index.bit_depth > 8;
        let [first, ..] = &self.pictures[..] else {
            let black = if plane == 0 { 16 } else { 128 };
            return if deep {
                Samples::U16(vec![black << (index.bit_depth - 8); width * height])
            } else {
                Samples::U8(vec![black as u8; width * height])
            };
        };
        let second = self.pictures.get(1).unwrap_or(first);
        let (top, bottom) = match first.structure {
            PictureStructure::BottomField => (second, first),
            _ => (first, second),
        };
        let bytes = if deep { 2 } else { 1 };
        let stride = first.row_bytes() / if plane == 0 { 1 } else { 2 };
        let row = |line: usize| {
            let line = y + line;
            let (picture, line) = match first.structure {
                PictureStructure::Frame => (first, line),
                _ if line.is_multiple_of(2) => (top, line / 2),
                _ => (bottom, line / 2),
            };
            let samples = if plane == 0 {
                picture.luma()
            } else {
                picture.chroma(plane - 1)
            };
            let at = line * stride + x * bytes;
            &samples[at..at + width * bytes]
        };
        if deep {
            let rows = (0..height).flat_map(|line| row(line).as_chunks::<2>().0);
            Samples::U16(rows.map(|v| u16::from_le_bytes(*v)).collect())
        } else {
            let mut samples = Vec::with_capacity(width * height);
            (0..height).for_each(|line| samples.extend_from_slice(row(line)));
            Samples::U8(samples)
        }
    }
}

/// How many pictures are decoded for the frames of `wanted` that segment `segment` holds. Only for
/// the tests.
#[doc(hidden)]
pub fn decoded_pictures(
    stream: &[u8],
    index: &VideoIndex,
    segment: usize,
    wanted: Range<u32>,
) -> Result<usize, VideoError> {
    let segment = index.segments.get(segment).ok_or_else(wrong_index)?;
    let mut decoder = SegmentDecoder::new(stream, index, segment, &wanted)?;
    decoder.by_ref().try_for_each(|frame| frame.map(drop))?;
    Ok(decoder.decoded)
}

fn wrong_index() -> VideoError {
    VideoError::InvalidInput("the index does not belong to this stream".into())
}
