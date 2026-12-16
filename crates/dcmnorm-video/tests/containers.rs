mod common;

use common::clip;
use dcmnorm_video::container::{detect, elementary_stream, Container, Track};
use dcmnorm_video::{VideoCodec, VideoError};

const BARE: &str = "mpeg2/ipb_closed.m2v";
const TS: &str = "mpeg2/ipb_closed_ts.ts";
const PS: &str = "mpeg2/ipb_closed_ps.mpg";
const MP4: &str = "mpeg2/ipb_closed_mp4.mp4";
const H264_MP4: &str = "h264/h264_small.mp4";

fn trim_zeros(d: &[u8]) -> &[u8] {
    let n = d.iter().rposition(|&b| b != 0).map_or(0, |p| p + 1);
    &d[..n]
}

fn track(data: &[u8], codec: VideoCodec) -> Result<Track<'_>, VideoError> {
    elementary_stream(data, codec)
}

fn stream(data: &[u8], codec: VideoCodec) -> Result<Vec<u8>, VideoError> {
    track(data, codec).map(|t| t.stream.into_owned())
}

fn mpeg2(data: &[u8]) -> Result<Vec<u8>, VideoError> {
    stream(data, VideoCodec::Mpeg2)
}

// ---- hand-built inputs ------------------------------------------------------------------

fn bx(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut v = ((body.len() + 8) as u32).to_be_bytes().to_vec();
    v.extend_from_slice(kind);
    v.extend_from_slice(body);
    v
}

fn full(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    bx(kind, &[&[0u8; 4][..], body].concat())
}

fn u32s(v: &[u32]) -> Vec<u8> {
    v.iter().flat_map(|n| n.to_be_bytes()).collect()
}

/// A visual sample entry with one child box.
fn visual_entry(kind: &[u8; 4], child: Vec<u8>) -> Vec<u8> {
    bx(kind, &[vec![0u8; 78], child].concat())
}

struct Mp4 {
    entries: Vec<Vec<u8>>,
    /// (description index, samples) per chunk.
    chunks: Vec<(u32, Vec<Vec<u8>>)>,
    co64: bool,
    /// `moov` before `mdat`.
    faststart: bool,
}

impl Mp4 {
    fn new(entries: Vec<Vec<u8>>, chunks: Vec<(u32, Vec<Vec<u8>>)>) -> Self {
        Mp4 {
            entries,
            chunks,
            co64: false,
            faststart: false,
        }
    }

    fn build(&self) -> Vec<u8> {
        let ftyp = bx(b"ftyp", b"isom\0\0\0\0isom");
        if !self.faststart {
            return self.assemble(&ftyp, ftyp.len() as u64 + 8);
        }
        // The offsets in moov depend on moov's own size, which they do not change.
        let moov_len = self.assemble(&ftyp, 0).len() - ftyp.len() - 8 - self.mdat_len();
        self.assemble(&ftyp, (ftyp.len() + moov_len) as u64 + 8)
    }

    fn mdat_len(&self) -> usize {
        self.chunks.iter().flat_map(|c| &c.1).map(Vec::len).sum()
    }

    fn assemble(&self, ftyp: &[u8], mdat_start: u64) -> Vec<u8> {
        let mut mdat = Vec::new();
        let mut offsets = Vec::new();
        let mut sizes = Vec::new();
        let mut stsc = vec![self.chunks.len() as u32];
        for (i, (desc, samples)) in self.chunks.iter().enumerate() {
            offsets.push(mdat_start + mdat.len() as u64);
            stsc.extend([i as u32 + 1, samples.len() as u32, *desc]);
            for s in samples {
                sizes.push(s.len() as u32);
                mdat.extend_from_slice(s);
            }
        }
        let mut stsd = u32s(&[self.entries.len() as u32]);
        stsd.extend(self.entries.concat());
        let mut stsz = u32s(&[0, sizes.len() as u32]);
        stsz.extend(u32s(&sizes));
        let co = if self.co64 {
            let mut b = u32s(&[offsets.len() as u32]);
            b.extend(offsets.iter().flat_map(|o| o.to_be_bytes()));
            full(b"co64", &b)
        } else {
            let mut b = u32s(&[offsets.len() as u32]);
            b.extend(u32s(&offsets.iter().map(|&o| o as u32).collect::<Vec<_>>()));
            full(b"stco", &b)
        };
        let stbl = bx(
            b"stbl",
            &[
                full(b"stsd", &stsd),
                full(b"stsc", &u32s(&stsc)),
                full(b"stsz", &stsz),
                co,
            ]
            .concat(),
        );
        let hdlr = full(b"hdlr", &[&[0u8; 4][..], b"vide", &[0u8; 13]].concat());
        let trak = bx(b"trak", &bx(b"mdia", &[hdlr, bx(b"minf", &stbl)].concat()));
        let (mdat, moov) = (bx(b"mdat", &mdat), bx(b"moov", &trak));
        if self.faststart {
            [ftyp.to_vec(), moov, mdat].concat()
        } else {
            [ftyp.to_vec(), mdat, moov].concat()
        }
    }
}

fn avcc(ls: u8, sps: &[&[u8]], pps: &[&[u8]]) -> Vec<u8> {
    let mut b = vec![1, 0x64, 0, 0x1F, 0xFC | (ls - 1), 0xE0 | sps.len() as u8];
    for s in sps {
        b.extend((s.len() as u16).to_be_bytes());
        b.extend_from_slice(s);
    }
    b.push(pps.len() as u8);
    for p in pps {
        b.extend((p.len() as u16).to_be_bytes());
        b.extend_from_slice(p);
    }
    bx(b"avcC", &b)
}

fn hvcc(ls: u8, arrays: &[(u8, &[u8])]) -> Vec<u8> {
    let mut b = vec![0u8; 23];
    b[0] = 1;
    b[21] = 0xFC | (ls - 1);
    b[22] = arrays.len() as u8;
    for (kind, nal) in arrays {
        b.push(0x80 | kind);
        b.extend(1u16.to_be_bytes());
        b.extend((nal.len() as u16).to_be_bytes());
        b.extend_from_slice(nal);
    }
    bx(b"hvcC", &b)
}

fn prefixed(ls: usize, nals: &[&[u8]]) -> Vec<u8> {
    nals.iter()
        .flat_map(|n| [&(n.len() as u64).to_be_bytes()[8 - ls..], n].concat())
        .collect()
}

fn annex_b(nals: &[&[u8]]) -> Vec<u8> {
    nals.iter()
        .flat_map(|n| [&[0, 0, 0, 1][..], n].concat())
        .collect()
}

const SPS: &[u8] = &[0x67, 100, 2, 3]; // a known profile_idc, so it sniffs as an SPS
const PPS: &[u8] = &[0x68, 9];
const IDR: &[u8] = &[0x65, 1, 2, 3, 4];

// Transport stream writer.
fn crc32_mpeg(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= u32::from(b) << 24;
        for _ in 0..8 {
            crc = if crc & 0x8000_0000 != 0 {
                (crc << 1) ^ 0x04C1_1DB7
            } else {
                crc << 1
            };
        }
    }
    crc
}

struct TsWriter {
    out: Vec<u8>,
    cc: std::collections::HashMap<u16, u8>,
    prefix: bool,
    /// Put a PCR in the adaptation field of the first packet of every write.
    pcr: bool,
}

impl TsWriter {
    fn new(prefix: bool) -> Self {
        TsWriter {
            out: Vec::new(),
            cc: Default::default(),
            prefix,
            pcr: false,
        }
    }

    /// Splits `payload` over packets of `pid`, padding the last with adaptation-field stuffing.
    fn write(&mut self, pid: u16, payload: &[u8]) {
        let mut first = true;
        let mut rest = payload;
        while first || !rest.is_empty() {
            let pcr = self.pcr && first;
            let need = if pcr { 8 } else { 0 };
            let take = rest.len().min(184 - need);
            let (chunk, tail) = rest.split_at(take);
            let cc = self.cc.entry(pid).or_insert(0);
            let adaptation = 184 - take; // PCR plus stuffing
            let mut p = vec![
                0x47,
                (u8::from(first) << 6) | (pid >> 8) as u8,
                pid as u8,
                (if adaptation == 0 { 0x10 } else { 0x30 }) | *cc,
            ];
            *cc = (*cc + 1) & 15;
            if adaptation > 0 {
                p.push((adaptation - 1) as u8);
                if adaptation > 1 {
                    p.push(if pcr { 0x10 } else { 0 });
                    if pcr {
                        p.extend([0, 0, 0, 0, 0x7E, 0]);
                    }
                    p.resize(4 + adaptation, 0xFF);
                }
            }
            p.extend_from_slice(chunk);
            self.push_packet(p);
            rest = tail;
            first = false;
        }
    }

    fn push_packet(&mut self, p: Vec<u8>) {
        assert_eq!(p.len(), 188);
        if self.prefix {
            self.out.extend([0, 0, 0, 0]);
        }
        self.out.extend(p);
    }

    fn section(&mut self, pid: u16, table: u8, id: u16, body: &[u8]) {
        let len = 5 + body.len() + 4;
        let mut s = vec![table, 0xB0 | (len >> 8) as u8, len as u8];
        s.extend(id.to_be_bytes());
        s.extend([0xC1, 0, 0]);
        s.extend_from_slice(body);
        s.extend(crc32_mpeg(&s).to_be_bytes());
        self.write(pid, &[&[0u8][..], &s].concat());
    }

    fn pat(&mut self, programs: &[(u16, u16)]) {
        let body: Vec<u8> = programs
            .iter()
            .flat_map(|&(n, pid)| [n.to_be_bytes(), (0xE000 | pid).to_be_bytes()].concat())
            .collect();
        self.section(0, 0, 1, &body);
    }

    /// `streams`: (stream_type, pid, descriptor bytes).
    fn pmt(&mut self, pid: u16, program: u16, streams: &[(u8, u16, usize)]) {
        let mut body = vec![0xE1, 0x00, 0xF0, 0x00];
        for &(t, spid, desc) in streams {
            body.push(t);
            body.extend((0xE000 | spid).to_be_bytes());
            body.extend((0xF000 | desc as u16).to_be_bytes());
            body.extend(std::iter::repeat_n(0x55, desc));
        }
        self.section(pid, 2, program, &body);
    }

    /// PES packets of up to `chunk` bytes of `es`; every second one with unbounded length.
    fn pes(&mut self, pid: u16, stream_id: u8, es: &[u8], chunk: usize) {
        for (i, part) in es.chunks(chunk).enumerate() {
            let length = if i % 2 == 0 { part.len() + 3 + 5 } else { 0 };
            let mut p = vec![0, 0, 1, stream_id];
            p.extend((length as u16).to_be_bytes());
            p.extend([0x80, 0x80, 5, 0x21, 0, 1, 0, 1]); // PTS present
            p.extend_from_slice(part);
            self.write(pid, &p);
        }
    }

    fn null_packets(&mut self, n: usize) {
        for _ in 0..n {
            let mut p = vec![0x47, 0x1F, 0xFF, 0x10];
            p.resize(188, 0xFF);
            self.push_packet(p);
        }
    }
}

fn bare_clip() -> Vec<u8> {
    clip(BARE).data
}

// ---- tests --------------------------------------------------------------------------------

#[test]
fn same_stream_in_every_container() {
    let bare = bare_clip();
    for name in [TS, PS, MP4] {
        let got = mpeg2(&clip(name).data).unwrap();
        assert_eq!(trim_zeros(&got), trim_zeros(&bare), "{name}");
    }
}

#[test]
fn bare_stream_is_borrowed_and_detected_bare() {
    let bare = bare_clip();
    assert_eq!(detect(&bare), Container::Bare);
    let got = track(&bare, VideoCodec::Mpeg2).unwrap();
    assert!(matches!(got.stream, std::borrow::Cow::Borrowed(_)));
    assert_eq!(got.incomplete, None);
    assert_eq!(detect(&clip(TS).data), Container::MpegTs);
    assert_eq!(detect(&clip(PS).data), Container::MpegPs);
    assert_eq!(detect(&clip(MP4).data), Container::Mp4);
    assert_eq!(detect(&clip(H264_MP4).data), Container::Mp4);
}

/// A box of 435 bytes starts 00 00 01 B3, one of 442 00 00 01 BA, one of 480 to 495 00 00 01
/// E0..EF: those are the start codes of sequence headers, packs and video PES packets. The box types
/// and the next box tell them apart.
#[test]
fn an_mp4_whose_first_box_looks_like_a_start_code_is_an_mp4() {
    let boxed = |size: usize, kind: &[u8; 4]| {
        let mut b = (size as u32).to_be_bytes().to_vec();
        b.extend_from_slice(kind);
        b.resize(size, 0);
        b
    };
    // The size in the 64 bits after the type.
    let mut large = boxed(40, b"sidx");
    large[..4].copy_from_slice(&1u32.to_be_bytes());
    large[8..16].copy_from_slice(&40u64.to_be_bytes());
    let mut to_the_end = boxed(40, b"uuid");
    to_the_end[..4].fill(0);
    let cut = boxed(4000, b"mdat")[..100].to_vec();
    for size in [435, 442, 480, 487, 495] {
        for kind in [b"free", b"moov", b"mdat", b"ftyp", b"wide"] {
            for next in [
                boxed(16, b"mdat"),
                // Boxes that are skipped, and so may have any type.
                [boxed(60, b"uuid"), boxed(16, b"moov")].concat(),
                [boxed(8, b"abcd"), boxed(16, b"moov")].concat(),
                large.clone(),
                to_the_end.clone(),
                // A file that was cut off in its data.
                cut.clone(),
                // DICOM's pad byte.
                vec![0],
            ] {
                let mp4 = [boxed(size, kind), next.clone()].concat();
                let after = next.get(..8);
                assert_eq!(detect(&mp4), Container::Mp4, "{size} {kind:?} {after:?}");
            }
            // Nothing after it, as in a file that is only that box.
            assert_eq!(
                detect(&boxed(size, kind)),
                Container::Mp4,
                "{size} {kind:?}"
            );
        }
    }
    // Packs and PES packets that happen to have a box type in bytes 4 to 8 are still program
    // streams: no box follows where the size says.
    for (code, expected) in [
        (0xB3, Container::Bare),
        (0xBA, Container::MpegPs),
        (0xE0, Container::MpegPs),
        (0xEF, Container::MpegPs),
    ] {
        for kind in [b"free", b"moov", b"mdat"] {
            // Text (a box that would be too long), zeros (no type), bytes that are no text.
            for filler in [0x55, 0, 0xFF] {
                let mut data = vec![0, 0, 1, code];
                data.extend_from_slice(kind);
                data.resize(600, filler);
                assert_eq!(detect(&data), expected, "{code:x} {kind:?} {filler:x}");
            }
        }
    }
    // The ordinary ones.
    assert_eq!(
        detect(&[0, 0, 1, 0xBA, 0x44, 0, 4, 0, 4, 1, 0, 0, 3, 0xF8]),
        Container::MpegPs
    );
    assert_eq!(
        detect(&[0, 0, 1, 0xE0, 0, 0, 0x80, 0, 0]),
        Container::MpegPs
    );
}

#[test]
fn unknown_and_awkward_content_is_bare() {
    assert_eq!(detect(&[]), Container::Bare);
    assert_eq!(detect(&[0x47]), Container::Bare);
    assert_eq!(detect(b"hello, this is not video"), Container::Bare);
    // An H.264 Annex B stream, and a stream whose first byte happens to be a sync byte.
    assert_eq!(detect(&annex_b(&[SPS, PPS, IDR])), Container::Bare);
    let mut lone = vec![0u8; 400];
    lone[0] = 0x47;
    assert_eq!(detect(&lone), Container::Bare);
}

#[test]
fn wrong_codec_is_named() {
    for name in [TS, PS, MP4] {
        let err = stream(&clip(name).data, VideoCodec::H264).unwrap_err();
        match err {
            VideoError::NotVideo(text) => assert!(text.contains("MPEG-2"), "{name}: {text}"),
            e => panic!("{name}: {e:?}"),
        }
    }
    let err = stream(&clip(H264_MP4).data, VideoCodec::Mpeg2).unwrap_err();
    assert!(matches!(err, VideoError::NotVideo(t) if t.contains("H.264")));
}

#[test]
fn length_prefixes_become_start_codes() {
    let sample = prefixed(4, &[IDR]);
    let mp4 = Mp4::new(
        vec![visual_entry(b"avc1", avcc(4, &[SPS], &[PPS]))],
        vec![(1, vec![sample])],
    );
    for data in [mp4.build(), [mp4.build(), vec![0]].concat()] {
        let got = stream(&data, VideoCodec::H264).unwrap();
        assert_eq!(&*got, &annex_b(&[SPS, PPS, IDR])[..]);
    }
}

#[test]
fn other_length_sizes_and_co64() {
    for ls in [1u8, 2] {
        let mut mp4 = Mp4::new(
            vec![visual_entry(b"avc3", avcc(ls, &[SPS], &[PPS]))],
            vec![(1, vec![prefixed(ls as usize, &[IDR, IDR])])],
        );
        mp4.co64 = ls == 2;
        let data = mp4.build();
        let got = stream(&data, VideoCodec::H264).unwrap();
        assert_eq!(&*got, &annex_b(&[SPS, PPS, IDR, IDR])[..], "ls {ls}");
    }
    // A 3-byte length field is not a size the formats allow here.
    let mp4 = Mp4::new(
        vec![visual_entry(b"avc1", avcc(3, &[SPS], &[PPS]))],
        vec![(1, vec![prefixed(3, &[IDR])])],
    );
    assert!(matches!(
        stream(&mp4.build(), VideoCodec::H264),
        Err(VideoError::Unsupported(_))
    ));
}

#[test]
fn hevc_parameter_sets_come_first() {
    let (vps, sps, pps, sei) = (
        &[0x40u8, 1][..],
        &[0x42u8, 1, 7][..],
        &[0x44u8, 1][..],
        &[0x4Eu8, 1][..],
    );
    let idr = &[0x26u8, 1, 5, 5][..];
    let mp4 = Mp4::new(
        vec![visual_entry(
            b"hvc1",
            hvcc(2, &[(32, vps), (33, sps), (34, pps), (39, sei)]),
        )],
        vec![(1, vec![prefixed(2, &[idr]), prefixed(2, &[idr])])],
    );
    let data = mp4.build();
    let got = stream(&data, VideoCodec::Hevc).unwrap();
    assert_eq!(&*got, &annex_b(&[vps, sps, pps, idr, idr])[..]);
    assert!(stream(&data, VideoCodec::H264).is_err());
}

#[test]
fn each_description_puts_its_parameter_sets_before_its_first_sample() {
    let (sps2, pps2) = (&[0x67u8, 7, 7][..], &[0x68u8, 8][..]);
    let mp4 = Mp4::new(
        vec![
            visual_entry(b"avc1", avcc(4, &[SPS], &[PPS])),
            visual_entry(b"avc1", avcc(4, &[sps2], &[pps2])),
        ],
        vec![
            (1, vec![prefixed(4, &[IDR])]),
            (2, vec![prefixed(4, &[IDR]), prefixed(4, &[IDR])]),
            (1, vec![prefixed(4, &[IDR])]),
        ],
    );
    let data = mp4.build();
    let got = stream(&data, VideoCodec::H264).unwrap();
    assert_eq!(
        &*got,
        // Each sample decodes with its own description's sets, so the first description's
        // come again when it is back in use.
        &annex_b(&[SPS, PPS, IDR, sps2, pps2, IDR, IDR, SPS, PPS, IDR])[..]
    );
}

#[test]
fn sample_tables_are_checked_against_the_file() {
    let entry = visual_entry(b"avc1", avcc(4, &[SPS], &[PPS]));
    let good = Mp4::new(vec![entry], vec![(1, vec![prefixed(4, &[IDR])])]).build();
    let find = |needle: &[u8]| {
        good.windows(needle.len())
            .position(|w| w == needle)
            .unwrap()
    };

    // stsz: a million samples of 1000 bytes in a few-hundred-byte file.
    let mut huge = good.clone();
    let at = find(b"stsz") + 4; // version/flags, then sample_size, sample_count
    huge[at + 4..at + 8].copy_from_slice(&1000u32.to_be_bytes());
    huge[at + 8..at + 12].copy_from_slice(&1_000_000u32.to_be_bytes());
    let cut = track(&huge, VideoCodec::H264).unwrap();
    assert!(cut.incomplete.unwrap().contains("sample 1 of 1000000"));
    assert!(cut.stream.len() < huge.len());
    // Many 1-byte samples (cheap in the table) are bounded by the file length as well.
    let mut many = good.clone();
    many[at + 4..at + 8].copy_from_slice(&1u32.to_be_bytes());
    many[at + 8..at + 12].copy_from_slice(&u32::MAX.to_be_bytes());
    assert!(stream(&many, VideoCodec::H264).is_err());
    // A table that says it has more entries than bytes.
    let mut lies = good.clone();
    lies[at + 4..at + 8].copy_from_slice(&0u32.to_be_bytes());
    lies[at + 8..at + 12].copy_from_slice(&u32::MAX.to_be_bytes());
    assert!(stream(&lies, VideoCodec::H264).is_err());
    // Chunk offset beyond the file.
    let mut far = good.clone();
    let co = find(b"stco") + 4 + 4; // count, then the first offset
    far[co + 4..co + 8].copy_from_slice(&u32::MAX.to_be_bytes());
    assert!(stream(&far, VideoCodec::H264).is_err());
    // Four chunks all pointing at the same 200 bytes: each sample is inside the file, but
    // together they claim more than the file holds.
    let mut shared = Mp4::new(
        vec![visual_entry(b"m2v1", vec![])],
        vec![(1, vec![vec![7u8; 20]]); 4],
    )
    .build();
    let table = shared.windows(4).position(|w| w == b"stsz").unwrap() + 4 + 12;
    let offsets = shared.windows(4).position(|w| w == b"stco").unwrap() + 4 + 8;
    let first = shared[offsets..offsets + 4].to_vec();
    for i in 0..4 {
        shared[table + i * 4..table + i * 4 + 4].copy_from_slice(&200u32.to_be_bytes());
        shared[offsets + i * 4..offsets + i * 4 + 4].copy_from_slice(&first);
    }
    assert!(shared.len() < 800);
    match stream(&shared, VideoCodec::Mpeg2) {
        Err(VideoError::Damaged { reason, .. }) => assert!(reason.contains("more than the file")),
        r => panic!("{r:?}"),
    }
}

#[test]
fn fragmented_mp4_is_refused_by_name() {
    let mut data = Mp4::new(
        vec![visual_entry(b"avc1", avcc(4, &[SPS], &[PPS]))],
        vec![(1, vec![prefixed(4, &[IDR])])],
    )
    .build();
    data.extend(bx(b"moof", &[0u8; 16]));
    match stream(&data, VideoCodec::H264) {
        Err(VideoError::Unsupported(t)) => assert!(t.contains("fragmented MP4")),
        r => panic!("{r:?}"),
    }
}

fn nal_count(annex_b: &[u8]) -> usize {
    annex_b.windows(4).filter(|w| *w == [0, 0, 0, 1]).count()
}

#[test]
fn real_h264_mp4_starts_with_an_sps_and_keeps_every_nal() {
    let data = clip(H264_MP4).data;
    let got = stream(&data, VideoCodec::H264).unwrap();
    assert_eq!(&got[..4], &[0, 0, 0, 1]);
    assert_eq!(got[4] & 0x1F, 7, "first NAL is an SPS");

    // Count the NALs in the mdat the slow way, independent of the sample tables: this clip's
    // samples are length-prefixed (4 bytes) and follow each other.
    let mut at = 0;
    let mut mdat = None;
    while at + 8 <= data.len() {
        let size = u32::from_be_bytes(data[at..at + 4].try_into().unwrap()) as usize;
        if &data[at + 4..at + 8] == b"mdat" {
            mdat = Some(&data[at + 8..at + size]);
        }
        at += size;
    }
    let mdat = mdat.unwrap();
    let (mut i, mut nals) = (0, 0);
    while i + 4 <= mdat.len() {
        i += 4 + u32::from_be_bytes(mdat[i..i + 4].try_into().unwrap()) as usize;
        nals += 1;
    }
    assert_eq!(i, mdat.len());
    // Plus the SPS and PPS of the avcC.
    assert_eq!(nal_count(&got), nals + 2);
}

#[test]
fn audio_is_ignored_and_psi_may_span_packets() {
    let bare = bare_clip();
    for prefix in [false, true] {
        let mut ts = TsWriter::new(prefix);
        ts.pat(&[(1, 0x100)]);
        // 300 descriptor bytes on the audio entry push the PMT over two packets.
        ts.pmt(0x100, 1, &[(0x02, 0x101, 0), (0x03, 0x102, 300)]);
        let n = bare.len() / 8000 + 1;
        for (i, part) in bare.chunks(8000).enumerate() {
            ts.pes(0x101, 0xE0, part, 4000);
            ts.pes(0x102, 0xC0, &[0xAA; 500], 300);
            if i == 2 {
                ts.null_packets(3);
            }
        }
        assert!(n > 3);
        ts.null_packets(5);
        ts.out.push(0); // DICOM pads to even length
        assert_eq!(detect(&ts.out), Container::MpegTs);
        assert_eq!(mpeg2(&ts.out).unwrap(), bare, "prefix {prefix}");
    }
}

#[test]
fn first_program_with_the_wanted_codec_wins() {
    let h264 = annex_b(&[SPS, PPS, IDR]);
    let mpeg = bare_clip();
    let mut ts = TsWriter::new(false);
    ts.pat(&[(1, 0x100), (2, 0x200)]);
    ts.pmt(0x100, 1, &[(0x1B, 0x101, 0)]);
    ts.pmt(0x200, 2, &[(0x02, 0x201, 0)]);
    ts.pes(0x101, 0xE0, &h264, 100);
    ts.pes(0x201, 0xE0, &mpeg, 5000);
    assert_eq!(mpeg2(&ts.out).unwrap(), mpeg);
    assert_eq!(&*stream(&ts.out, VideoCodec::H264).unwrap(), &h264[..]);
    match stream(&ts.out, VideoCodec::Hevc) {
        Err(VideoError::NotVideo(t)) => assert!(t.contains("H.264") && t.contains("MPEG-2")),
        r => panic!("{r:?}"),
    }
}

#[test]
fn scrambled_video_is_refused_by_name() {
    let mut ts = TsWriter::new(false);
    ts.pat(&[(1, 0x100)]);
    ts.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    ts.pes(0x101, 0xE0, &bare_clip()[..2000], 1000);
    // Mark the last packet as scrambled with an even key.
    let n = ts.out.len();
    ts.out[n - 188 + 3] |= 0x80;
    match mpeg2(&ts.out) {
        Err(VideoError::Unsupported(t)) => assert!(t.contains("scrambled")),
        r => panic!("{r:?}"),
    }
}

fn ps_pack(stuffing: usize) -> Vec<u8> {
    let mut p = vec![
        0,
        0,
        1,
        0xBA,
        0x44,
        0,
        4,
        0,
        4,
        1,
        0,
        0,
        3,
        0xF8 | stuffing as u8,
    ];
    p.extend(std::iter::repeat_n(0xFF, stuffing));
    p
}

fn ps_pes(id: u8, payload: &[u8], bounded: bool) -> Vec<u8> {
    let len = if bounded { payload.len() + 3 } else { 0 };
    let mut p = vec![0, 0, 1, id];
    p.extend((len as u16).to_be_bytes());
    p.extend([0x80, 0, 0]);
    p.extend_from_slice(payload);
    p
}

#[test]
fn program_stream_with_audio_unbounded_pes_and_padding() {
    let bare = bare_clip();
    let mut ps = Vec::new();
    for (i, part) in bare[..60_000].chunks(20_000).enumerate() {
        ps.extend(ps_pack(i));
        ps.extend([0, 0, 1, 0xBB, 0, 2, 0, 0]); // system header (contents irrelevant)
        ps.extend(ps_pes(0xC0, &[0xAA; 100], true));
        ps.extend(ps_pes(0xE0, part, i % 2 == 0));
    }
    ps.extend([0, 0, 1, 0xB9]);
    ps.push(0);
    assert_eq!(detect(&ps), Container::MpegPs);
    assert_eq!(mpeg2(&ps).unwrap(), &bare[..60_000]);
}

#[test]
fn program_stream_map_names_the_codec() {
    let mut ps = ps_pack(0);
    // Stream map: one entry, 0x1B (H.264) for stream E0.
    ps.extend([
        0, 0, 1, 0xBC, 0, 14, 0xE1, 0xFF, 0, 0, 0, 4, 0x1B, 0xE0, 0, 0, 0, 0, 0, 0,
    ]);
    ps.extend(ps_pes(0xE0, &annex_b(&[SPS, PPS, IDR]), true));
    assert_eq!(
        &*stream(&ps, VideoCodec::H264).unwrap(),
        &annex_b(&[SPS, PPS, IDR])[..]
    );
    assert!(matches!(
        stream(&ps, VideoCodec::Mpeg2),
        Err(VideoError::NotVideo(t)) if t.contains("H.264")
    ));
}

#[test]
fn trailing_zero_byte_does_not_change_anything() {
    let bare = bare_clip();
    for name in [TS, PS, MP4] {
        let mut data = clip(name).data;
        let plain = mpeg2(&data).unwrap();
        data.push(0);
        assert_eq!(mpeg2(&data).unwrap(), plain, "{name}");
    }
    assert_eq!(
        trim_zeros(&mpeg2(&clip(TS).data).unwrap()),
        trim_zeros(&bare)
    );
}

/// A small deterministic generator for the damage tests.
fn xorshift(state: &mut u64) -> u64 {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    *state
}

#[test]
fn damaged_containers_do_not_panic() {
    let files = [
        (TS, VideoCodec::Mpeg2),
        (PS, VideoCodec::Mpeg2),
        (MP4, VideoCodec::Mpeg2),
        (H264_MP4, VideoCodec::H264),
    ];
    let mut state = 0x9E37_79B9_7F4A_7C15u64;
    for (name, codec) in files {
        let data = clip(name).data;
        // The result is never larger than the input could justify (the NAL start codes of
        // an MP4 are the only growth).
        let check = |d: &[u8]| {
            if let Ok(out) = stream(d, codec) {
                assert!(
                    out.len() <= d.len() * 4 + 64,
                    "{name}: {} from {}",
                    out.len(),
                    d.len()
                );
            }
        };
        for len in (0..data.len()).step_by(997) {
            check(&data[..len]);
        }
        for i in 0..2000 {
            let mut d = data.clone();
            // Half the changes land in the headers at either end, where the structure is.
            let at = if i % 2 == 0 {
                xorshift(&mut state) as usize % d.len()
            } else if xorshift(&mut state).is_multiple_of(2) {
                xorshift(&mut state) as usize % 2048.min(d.len())
            } else {
                d.len() - 1 - xorshift(&mut state) as usize % 2048.min(d.len())
            };
            d[at] = xorshift(&mut state) as u8;
            check(&d);
        }
    }
}

// ---- damaged, joined and unusual containers --------------------------------------------------

fn video_ts(bare: &[u8], f: impl FnOnce(&mut TsWriter)) -> TsWriter {
    let mut ts = TsWriter::new(false);
    ts.pat(&[(1, 0x100)]);
    ts.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    f(&mut ts);
    ts.pes(0x101, 0xE0, bare, 1000);
    ts
}

fn packets_of(out: &[u8]) -> Vec<Vec<u8>> {
    out.chunks(188).map(<[u8]>::to_vec).collect()
}

fn pid_of(p: &[u8]) -> u16 {
    (u16::from(p[1] & 0x1F) << 8) | u16::from(p[2])
}

#[test]
fn garbage_between_packets_is_skipped_and_later_data_is_kept() {
    let bare = bare_clip();
    let mut ts = video_ts(&bare[..3000], |_| {});
    ts.out.extend([1, 2, 3, 4, 5, 0x47, 9]); // garbage, with a stray sync byte inside
    let mut more = TsWriter::new(false);
    more.pes(0x101, 0xE0, &bare[3000..6000], 1000);
    ts.out.extend(more.out);
    assert_eq!(mpeg2(&ts.out).unwrap(), &bare[..6000]);
}

#[test]
fn duplicated_packet_with_a_different_pcr_is_dropped() {
    let bare = bare_clip();
    let mut ts = TsWriter::new(false);
    ts.pcr = true;
    ts.pat(&[(1, 0x100)]);
    ts.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    ts.pes(0x101, 0xE0, &bare[..2500], 4000);
    // The duplicate of the first video packet (which carries a PCR) has a newer PCR.
    let all = packets_of(&ts.out);
    let first_video = all.iter().position(|p| pid_of(p) == 0x101).unwrap();
    let mut dup = all[first_video].clone();
    dup[11] ^= 0x55; // inside the PCR
    let mut out = Vec::new();
    for (i, p) in all.iter().enumerate() {
        out.extend(p);
        if i == first_video {
            out.extend(&dup);
        }
    }
    let t = track(&out, VideoCodec::Mpeg2).unwrap();
    assert_eq!(&*t.stream, &bare[..2500]);
    assert_eq!(t.incomplete, None);
}

#[test]
fn pcr_adaptation_fields_do_not_leak_into_the_stream() {
    let bare = bare_clip();
    let mut ts = TsWriter::new(true);
    ts.pcr = true;
    ts.pat(&[(1, 0x100)]);
    ts.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    ts.pes(0x101, 0xE0, &bare[..9000], 3000);
    assert_eq!(mpeg2(&ts.out).unwrap(), &bare[..9000]);
}

#[test]
fn transport_errors_and_continuity_gaps_on_the_video_pid_are_reported() {
    let bare = bare_clip();
    let clean = video_ts(&bare[..8000], |_| {});
    assert_eq!(
        track(&clean.out, VideoCodec::Mpeg2).unwrap().incomplete,
        None
    );

    // transport_error_indicator on a video packet
    let mut tei = clean.out.clone();
    let mid = packets_of(&tei)
        .iter()
        .rposition(|p| pid_of(p) == 0x101)
        .unwrap()
        - 2;
    tei[mid * 188 + 1] |= 0x80;
    let t = track(&tei, VideoCodec::Mpeg2).unwrap();
    assert!(t.incomplete.unwrap().contains("transport error"));

    // a lost packet
    let all = packets_of(&clean.out);
    let victim = all.iter().rposition(|p| pid_of(p) == 0x101).unwrap() - 3;
    let gap: Vec<u8> = all
        .iter()
        .enumerate()
        .filter(|&(i, _)| i != victim)
        .flat_map(|(_, p)| p.clone())
        .collect();
    let t = track(&gap, VideoCodec::Mpeg2).unwrap();
    assert!(t.incomplete.unwrap().contains("lost packets"));

    // The same gap, announced by discontinuity_indicator on the next packet. The writer's
    // PCR option gives the first packet of each PES an adaptation field to carry the flag.
    let mut pcr = TsWriter::new(false);
    pcr.pcr = true;
    pcr.pat(&[(1, 0x100)]);
    pcr.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    pcr.pes(0x101, 0xE0, &bare[..2000], 1000);
    pcr.pes(0x101, 0xE0, &bare[2000..4000], 1000);
    let mut all = packets_of(&pcr.out);
    let video: Vec<usize> = (0..all.len())
        .filter(|&i| pid_of(&all[i]) == 0x101)
        .collect();
    // Drop the last packet of the first PES; the second PES starts with a PCR packet.
    let starts: Vec<usize> = video
        .iter()
        .copied()
        .filter(|&i| all[i][1] & 0x40 != 0)
        .collect();
    let after = starts[1];
    let drop = *video.iter().rev().find(|&&i| i < after).unwrap();
    assert_ne!(all[after][3] & 0x20, 0, "has an adaptation field");
    all.remove(drop);
    let joined = all.concat();
    let t = track(&joined, VideoCodec::Mpeg2).unwrap();
    assert!(t.incomplete.is_some(), "the gap is seen without the flag");
    let after = after - 1;
    all[after][5] |= 0x80;
    let joined = all.concat();
    let t = track(&joined, VideoCodec::Mpeg2).unwrap();
    assert_eq!(
        t.incomplete, None,
        "discontinuity_indicator announces the gap"
    );
}

#[test]
fn scrambled_pes_is_refused_in_ts_and_ps() {
    let bare = bare_clip();
    let mut ts = TsWriter::new(false);
    ts.pat(&[(1, 0x100)]);
    ts.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    ts.pes(0x101, 0xE0, &bare[..2000], 1000);
    let all = packets_of(&ts.out);
    let first = all.iter().position(|p| pid_of(p) == 0x101).unwrap();
    let mut out = ts.out.clone();
    // PES header byte 6 sits right after the 9-byte-less start: 4 header + 0 stuffing + 6.
    let p = &mut out[first * 188..(first + 1) * 188];
    let payload_at = 188 - 184 + usize::from(p[3] & 0x20 != 0) * (1 + p[4] as usize);
    p[payload_at + 6] |= 0x10;
    match mpeg2(&out) {
        Err(VideoError::Unsupported(t)) => assert!(t.contains("scrambled")),
        r => panic!("{r:?}"),
    }

    let mut ps = ps_pack(0);
    let mut pes = ps_pes(0xE0, &bare[..2000], true);
    pes[6] |= 0x10;
    ps.extend(pes);
    match mpeg2(&ps) {
        Err(VideoError::Unsupported(t)) => assert!(t.contains("scrambled")),
        r => panic!("{r:?}"),
    }
}

#[test]
fn damaged_psi_sections_do_not_override_good_repeats() {
    let bare = bare_clip();
    let mut ts = TsWriter::new(false);
    ts.pat(&[(1, 0x100)]);
    ts.pmt(0x100, 1, &[(0x1B, 0x105, 0)]); // wrong stream type, then the damage:
    let last = ts.out.len() - 1;
    ts.out[last] ^= 0x04; // the CRC no longer matches
    ts.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    ts.pes(0x101, 0xE0, &bare[..3000], 1000);
    assert_eq!(mpeg2(&ts.out).unwrap(), &bare[..3000]);
}

#[test]
fn a_pmt_that_moves_the_video_is_followed() {
    let bare = bare_clip();
    let mut ts = TsWriter::new(false);
    ts.pat(&[(1, 0x100)]);
    ts.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    ts.pes(0x101, 0xE0, &bare[..2000], 1000);
    ts.pmt(0x100, 1, &[(0x02, 0x111, 0)]);
    ts.pes(0x111, 0xE0, &bare[2000..4000], 1000);
    assert_eq!(mpeg2(&ts.out).unwrap(), &bare[..4000]);
}

#[test]
fn hostile_program_tables_cost_little() {
    // The PAT lists program 1 a thousand times and a second program whose PMT never comes;
    // then 100,000 PMT packets (about 19 MB) follow. Parsing each per listed program took
    // minutes.
    let mut ts = TsWriter::new(false);
    let mut programs = vec![(1u16, 0x100u16); 1000];
    programs.push((2, 0x200));
    ts.pat(&programs);
    let streams: Vec<(u8, u16, usize)> = (0..30).map(|i| (0x02, 0x101 + i, 0)).collect();
    ts.pmt(0x100, 1, &streams);
    let pmt = ts.out[ts.out.len() - 188..].to_vec();
    for _ in 0..100_000 {
        ts.out.extend(&pmt);
    }
    ts.pes(0x101, 0xE0, &bare_clip()[..3000], 1000);
    let started = std::time::Instant::now();
    // It comes out, so all the tables were gone through.
    assert_eq!(mpeg2(&ts.out).unwrap(), &bare_clip()[..3000]);
    assert!(started.elapsed().as_secs() < 5, "{:?}", started.elapsed());
}

#[test]
fn one_damaged_sync_byte_up_front_is_still_a_transport_stream() {
    let mut data = clip(TS).data;
    data[188] = 0;
    assert_eq!(detect(&data), Container::MpegTs);
    let got = mpeg2(&data).unwrap();
    assert!(got.len() > 100_000);
}

#[test]
fn transport_stream_with_204_byte_packets_is_refused_by_name() {
    let mut data = Vec::new();
    for i in 0..10u8 {
        let mut p = vec![0x47, 0x1F, 0xFF, 0x10 | (i & 15)];
        p.resize(204, 0xFF);
        data.extend(p);
    }
    assert_eq!(detect(&data), Container::Bare);
    match mpeg2(&data) {
        Err(VideoError::Unsupported(t)) => assert!(t.contains("204")),
        r => panic!("{r:?}"),
    }
}

fn ps_mpeg1_pack() -> Vec<u8> {
    // '0010' marker, 12 bytes in all.
    vec![0, 0, 1, 0xBA, 0x21, 0, 1, 0, 1, 0x80, 0xC3, 0x51]
}

fn ps_mpeg1_pes(id: u8, payload: &[u8]) -> Vec<u8> {
    // stuffing, STD buffer, PTS: the three optional parts of an MPEG-1 packet header.
    let mut body = vec![0xFF, 0xFF, 0x40, 0x20, 0x21, 0, 1, 0, 1];
    body.extend_from_slice(payload);
    let mut p = vec![0, 0, 1, id];
    p.extend((body.len() as u16).to_be_bytes());
    p.extend(body);
    p
}

#[test]
fn mpeg1_program_stream_headers() {
    let bare = bare_clip();
    let mut ps = Vec::new();
    for part in bare[..30_000].chunks(10_000) {
        ps.extend(ps_mpeg1_pack());
        ps.extend(ps_mpeg1_pes(0xE0, part));
    }
    ps.extend([0, 0, 1, 0xB9]);
    assert_eq!(mpeg2(&ps).unwrap(), &bare[..30_000]);
}

#[test]
fn joined_program_streams_are_read_to_the_end() {
    let bare = bare_clip();
    let mut ps = Vec::new();
    for part in [&bare[..5000], &bare[5000..9000]] {
        ps.extend(ps_pack(0));
        ps.extend(ps_pes(0xE0, part, true));
        ps.extend([0, 0, 1, 0xB9]);
    }
    assert_eq!(mpeg2(&ps).unwrap(), &bare[..9000]);
}

#[test]
fn program_stream_codec_comes_from_the_map_or_the_first_start_codes() {
    let h264 = annex_b(&[SPS, PPS, IDR]);
    let mpeg = bare_clip();
    // Two video streams and no map: E0 is H.264, E1 is MPEG-2; each request gets its own.
    let mut ps = ps_pack(0);
    ps.extend(ps_pes(0xE0, &h264, true));
    ps.extend(ps_pes(0xE1, &mpeg[..4000], true));
    assert_eq!(mpeg2(&ps).unwrap(), &mpeg[..4000]);
    assert_eq!(stream(&ps, VideoCodec::H264).unwrap(), h264);
    assert!(matches!(
        stream(&ps, VideoCodec::Hevc),
        Err(VideoError::NotVideo(_))
    ));

    // A map entry of a type this crate does not read is named.
    let mut ps = ps_pack(0);
    ps.extend([
        0, 0, 1, 0xBC, 0, 14, 0xE1, 0xFF, 0, 0, 0, 4, 0x10, 0xE0, 0, 0, 0, 0, 0, 0,
    ]);
    ps.extend(ps_pes(0xE0, &mpeg[..4000], true));
    match mpeg2(&ps) {
        Err(VideoError::WrongCodec(t)) => assert!(t.contains("0x10"), "{t}"),
        r => panic!("{r:?}"),
    }
}

#[test]
fn program_stream_damage_is_reported() {
    let bare = bare_clip();
    // A video packet whose header is cut short.
    let mut ps = ps_pack(0);
    ps.extend(ps_pes(0xE0, &bare[..4000], true));
    ps.extend([0, 0, 1, 0xE0, 0, 2, 0x80, 0]); // header claims 2 bytes, needs 3 + more
    ps.extend(ps_pes(0xE0, &bare[4000..8000], true));
    let t = track(&ps, VideoCodec::Mpeg2).unwrap();
    assert_eq!(&*t.stream, &bare[..8000]);
    assert!(t.incomplete.is_some());

    // No video data at all is an error, as in a transport stream.
    let mut empty = ps_pack(0);
    empty.extend(ps_pes(0xC0, &[1, 2, 3], true));
    assert!(matches!(mpeg2(&empty), Err(VideoError::NotVideo(_))));
    let mut hollow = ps_pack(0);
    hollow.extend(ps_pes(0xE0, &[], true));
    assert!(matches!(mpeg2(&hollow), Err(VideoError::NotVideo(_))));
}

fn esds(object: u8, dsi: &[u8]) -> Vec<u8> {
    let mut dec = vec![
        0x04,
        (13 + 2 + dsi.len()) as u8,
        object,
        0x11,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
    ];
    dec.extend([0x05, dsi.len() as u8]);
    dec.extend_from_slice(dsi);
    let mut es = vec![0x03, (3 + dec.len() + 3) as u8, 0, 1, 0];
    es.extend(dec);
    es.extend([0x06, 1, 2]);
    full(b"esds", &es)
}

const SEQ: [u8; 7] = [0, 0, 1, 0xB3, 9, 9, 9];
const PIC: [u8; 6] = [0, 0, 1, 0, 8, 8];

#[test]
fn mp4_decoder_specific_info_supplies_a_missing_sequence_header() {
    let entry = visual_entry(b"mp4v", esds(0x61, &SEQ));
    let mp4 = Mp4::new(
        vec![entry.clone()],
        vec![(1, vec![PIC.to_vec(), PIC.to_vec()])],
    );
    assert_eq!(
        mpeg2(&mp4.build()).unwrap(),
        [SEQ.to_vec(), PIC.to_vec(), PIC.to_vec()].concat()
    );
    // A first sample that has its own header is not given a second one.
    let own = [SEQ.to_vec(), PIC.to_vec()].concat();
    let mp4 = Mp4::new(vec![entry], vec![(1, vec![own.clone()])]);
    assert_eq!(mpeg2(&mp4.build()).unwrap(), own);
}

#[test]
fn mp4_mpeg2_entry_names() {
    for (kind, object) in [(b"mp4v", 0x6A_u8), (b"m2v1", 0x61), (b"mp2v", 0x61)] {
        let child = if kind == b"mp4v" {
            esds(object, &[])
        } else {
            bx(b"btrt", &[0; 12])
        };
        let mp4 = Mp4::new(
            vec![visual_entry(kind, child)],
            vec![(1, vec![PIC.to_vec()])],
        );
        assert_eq!(
            mpeg2(&mp4.build()).unwrap(),
            PIC,
            "{}",
            String::from_utf8_lossy(kind)
        );
    }
    let mp4 = Mp4::new(
        vec![visual_entry(b"encv", bx(b"sinf", &[]))],
        vec![(1, vec![PIC.to_vec()])],
    );
    match mpeg2(&mp4.build()) {
        Err(VideoError::Unsupported(t)) => assert!(t.contains("encrypted")),
        r => panic!("{r:?}"),
    }
}

#[test]
fn error_text_stays_short_with_many_codecs() {
    let entries: Vec<Vec<u8>> = (0..300u32)
        .map(|i| {
            visual_entry(
                &[b'x', b'a' + (i % 26) as u8, b'a' + (i / 26) as u8, b'z'],
                vec![],
            )
        })
        .collect();
    let mp4 = Mp4::new(entries, vec![(1, vec![PIC.to_vec()])]);
    match mpeg2(&mp4.build()) {
        Err(VideoError::NotVideo(t)) => assert!(t.len() < 200, "{} bytes", t.len()),
        r => panic!("{r:?}"),
    }
}

#[test]
fn faststart_mp4_cut_short_keeps_the_samples_it_has() {
    let nal = vec![0x65u8; 96];
    let samples: Vec<Vec<u8>> = (0..6).map(|_| prefixed(4, &[&nal])).collect();
    let mut mp4 = Mp4::new(
        vec![visual_entry(b"avc1", avcc(4, &[SPS], &[PPS]))],
        vec![(1, samples)],
    );
    mp4.faststart = true;
    let whole = mp4.build();
    assert_eq!(track(&whole, VideoCodec::H264).unwrap().incomplete, None);
    let mdat_at = whole.windows(4).position(|w| w == b"mdat").unwrap() + 4;
    // Two whole samples (200 bytes) and 50 bytes of the third: 4 of length, 46 of NAL.
    let cut = &whole[..mdat_at + 250];
    let t = track(cut, VideoCodec::H264).unwrap();
    let mut expected = annex_b(&[SPS, PPS, &nal, &nal]);
    expected.extend([0, 0, 0, 1]);
    expected.extend(&nal[..46]);
    assert_eq!(&*t.stream, &expected[..]);
    let why = t.incomplete.unwrap();
    assert!(why.contains("sample 3 of 6"), "{why}");
    // Cut exactly between samples.
    let t = track(&whole[..mdat_at + 200], VideoCodec::H264).unwrap();
    assert_eq!(&*t.stream, &annex_b(&[SPS, PPS, &nal, &nal])[..]);
    assert!(t.incomplete.unwrap().contains("sample 3 of 6"));
    // Nothing of the samples at all is an error.
    assert!(stream(&whole[..mdat_at], VideoCodec::H264).is_err());
}

// ---- program streams without a map; joins and gaps in transport streams ---------------------

#[test]
fn scrambled_program_stream_without_a_map_is_refused_not_misread() {
    // Ciphertext looks like nothing: the codec cannot be told, and that must not hide the flag.
    let mut state = 0x1234_5678_9ABC_DEF1u64;
    let noise: Vec<u8> = (0..3000).map(|_| xorshift(&mut state) as u8).collect();
    let mut ps = ps_pack(0);
    let mut pes = ps_pes(0xE0, &noise, true);
    pes[6] |= 0x10;
    ps.extend(pes);
    for codec in [VideoCodec::Mpeg2, VideoCodec::H264, VideoCodec::Hevc] {
        match stream(&ps, codec) {
            Err(VideoError::Unsupported(t)) => assert!(t.contains("scrambled"), "{t}"),
            r => panic!("{codec:?}: {r:?}"),
        }
    }
}

fn ps_of_chunks(chunks: &[&[u8]]) -> Vec<u8> {
    let mut ps = Vec::new();
    for c in chunks {
        ps.extend(ps_pack(0));
        ps.extend(ps_pes(0xE0, c, true));
    }
    ps
}

#[test]
fn program_stream_cut_mid_gop_is_still_mpeg2() {
    let hd = clip("mpeg2/hd.m2v").data;
    let chunks: Vec<&[u8]> = hd.chunks(3001).collect();
    for cut in [1, 2, 5, 9, 15] {
        let ps = ps_of_chunks(&chunks[cut..]);
        assert_eq!(mpeg2(&ps).unwrap(), chunks[cut..].concat(), "cut {cut}");
        for codec in [VideoCodec::H264, VideoCodec::Hevc] {
            assert!(
                matches!(stream(&ps, codec), Err(VideoError::NotVideo(_))),
                "cut {cut} as {codec:?}"
            );
        }
    }
}

#[test]
fn mpeg2_slice_codes_are_not_taken_for_h264_or_hevc_headers() {
    // Slice codes 0x27 and 0x40..0x43 look like an SPS and HEVC parameter sets; a picture
    // start code followed by a slice shows what the stream is.
    let payload = [
        0, 0, 1, 0x00, 0x00, 0x0F, 0xFF, 0xF8, 0, 0, 1, 0x01, 9, 9, 0, 0, 1, 0x27, 0x64, 0, 0, 0,
        0, 1, 0x41, 1, 0, 0, 1, 0x42, 1, 5, 0, 0, 1, 0x40, 1, 5,
    ];
    let ps = ps_of_chunks(&[&payload]);
    assert_eq!(mpeg2(&ps).unwrap(), payload);
    assert!(stream(&ps, VideoCodec::H264).is_err());
    assert!(stream(&ps, VideoCodec::Hevc).is_err());
}

#[test]
fn program_stream_codecs_found_late_in_the_stream() {
    // The parameter sets come after plenty of data that is not evidence of anything.
    let filler = vec![0x55u8; 20_000];
    let sps = [0x67u8, 100, 0, 0x1F, 0xAC];
    let h264 = [
        annex_b(&[&[0x41u8, 1, 2, 3][..]]),
        filler.clone(),
        annex_b(&[&sps[..], PPS, IDR]),
    ]
    .concat();
    let ps = ps_of_chunks(&[&h264[..10_000], &h264[10_000..]]);
    assert_eq!(stream(&ps, VideoCodec::H264).unwrap(), h264);
    assert!(mpeg2(&ps).is_err());

    let hevc = [
        filler,
        annex_b(&[
            &[0x40u8, 1, 0xC][..],
            &[0x42, 1, 1][..],
            &[0x44, 1, 0xC0][..],
        ]),
    ]
    .concat();
    let ps = ps_of_chunks(&[&hevc]);
    assert_eq!(stream(&ps, VideoCodec::Hevc).unwrap(), hevc);
    assert!(mpeg2(&ps).is_err());
    // An SPS-looking byte with an unknown profile, and no PPS after it, is not H.264.
    let fake = annex_b(&[&[0x67u8, 1, 2, 3][..], IDR]);
    assert!(stream(&ps_of_chunks(&[&fake]), VideoCodec::H264).is_err());
}

#[test]
fn discontinuity_on_an_adaptation_only_packet_is_announced_for_the_next_payload() {
    let bare = bare_clip();
    let clean = video_ts(&bare[..8000], |_| {});
    let all = packets_of(&clean.out);
    let video: Vec<usize> = (0..all.len())
        .filter(|&i| pid_of(&all[i]) == 0x101)
        .collect();
    let victim = video[video.len() - 4];
    let mut edited: Vec<Vec<u8>> = Vec::new();
    for (i, p) in all.iter().enumerate() {
        if i == victim {
            continue; // lost
        }
        if i == victim + 1 {
            // An adaptation-only packet announcing the break; it carries the counter the
            // payload packet after it will follow.
            let mut a = vec![
                0x47,
                p[1] & 0x1F,
                p[2],
                0x20 | ((p[3] & 15).wrapping_sub(1) & 15),
                183,
                0x80,
            ];
            a[1] = p[1] & 0x1F;
            a.resize(188, 0xFF);
            edited.push(a);
        }
        edited.push(p.clone());
    }
    let joined = edited.concat();
    let t = track(&joined, VideoCodec::Mpeg2).unwrap();
    assert_eq!(t.incomplete, None);
}

#[test]
fn joined_transport_streams_are_not_reported_as_losses() {
    let one = clip(TS).data;
    let joined = [one.clone(), one.clone()].concat();
    let t = track(&joined, VideoCodec::Mpeg2).unwrap();
    assert_eq!(t.incomplete, None);
    let single = mpeg2(&one).unwrap();
    assert_eq!(&*t.stream, &[single.clone(), single].concat()[..]);
}

#[test]
fn program_stream_cut_inside_a_packet_is_incomplete_but_padding_is_not() {
    let bare = bare_clip();
    let ps = ps_of_chunks(&[&bare[..5000], &bare[5000..9000]]);
    let t = track(&ps, VideoCodec::Mpeg2).unwrap();
    assert_eq!(t.incomplete, None);
    let padded = [ps.clone(), vec![0]].concat();
    assert_eq!(track(&padded, VideoCodec::Mpeg2).unwrap().incomplete, None);
    let cut = &ps[..ps.len() - 700];
    let t = track(cut, VideoCodec::Mpeg2).unwrap();
    assert!(t.incomplete.is_some());
    assert!(t.stream.len() < 9000 && t.stream.len() > 5000);
}

// ---- a join or a loss: transport streams where the two look alike ----------------------------

#[test]
fn join_with_the_same_pat_counter_on_both_sides_is_not_a_loss() {
    let bare = bare_clip();
    let a = video_ts(&bare[..3000], |_| {});
    let b = video_ts(&bare[3000..6000], |_| {});
    // Each file has one PAT, so the counter is 0 on both sides of the seam.
    let joined = [a.out, b.out].concat();
    let t = track(&joined, VideoCodec::Mpeg2).unwrap();
    assert_eq!(&*t.stream, &bare[..6000]);
    assert_eq!(t.incomplete, None);
}

#[test]
fn a_burst_that_swallows_a_pat_and_resumes_at_a_pes_start_is_a_loss() {
    let bare = bare_clip();
    let mut ts = TsWriter::new(false);
    ts.pat(&[(1, 0x100)]);
    ts.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    for i in 0..6 {
        ts.pat(&[(1, 0x100)]); // PAT counters 1, 2, 3, ... after the first
        ts.pes(0x101, 0xE0, &bare[i * 1000..(i + 1) * 1000], 1000);
    }
    let all = packets_of(&ts.out);
    assert_eq!(track(&ts.out, VideoCodec::Mpeg2).unwrap().incomplete, None);
    let pats: Vec<usize> = (0..all.len()).filter(|&i| pid_of(&all[i]) == 0).collect();
    // The burst starts in the last video packet of one PES, takes the next PAT and the whole
    // PES after it, and ends at the following PAT: that PAT's counter has jumped, and the video
    // resumes at a PES start.
    let (third, fourth) = (pats[3], pats[4]);
    let first_lost = (0..third)
        .rev()
        .find(|&i| pid_of(&all[i]) == 0x101)
        .unwrap();
    let damaged: Vec<u8> = all
        .iter()
        .enumerate()
        .filter(|&(i, _)| i < first_lost || i >= fourth)
        .flat_map(|(_, p)| p.clone())
        .collect();
    let t = track(&damaged, VideoCodec::Mpeg2).unwrap();
    assert!(t.incomplete.unwrap().contains("lost packets"));
}

/// The video packets of `ts` that `keep` takes by their number, and all others.
fn keep_video(ts: &[u8], keep: impl Fn(usize) -> bool) -> Vec<u8> {
    let mut number = 0;
    let mut out = Vec::new();
    for p in packets_of(ts) {
        if pid_of(&p) == 0x101 {
            number += 1;
            if !keep(number - 1) {
                continue;
            }
        }
        out.extend(p);
    }
    out
}

#[test]
fn a_pes_packet_that_is_shorter_than_it_says_is_a_loss() {
    let bare = bare_clip();
    // Two PES packets of 44 transport packets, the first with a length.
    let ts = video_ts(&[], |ts| ts.pes(0x101, 0xE0, &bare[..16_000], 8000));
    assert_eq!(track(&ts.out, VideoCodec::Mpeg2).unwrap().incomplete, None);
    // 16 lost packets bring the counter back to where it was.
    let burst = keep_video(&ts.out, |n| !(10..26).contains(&n));
    let t = track(&burst, VideoCodec::Mpeg2).unwrap();
    assert!(t.incomplete.unwrap().contains("PES packet"));
    // The file ends inside one.
    let cut = keep_video(&ts.out, |n| n < 40);
    let t = track(&cut, VideoCodec::Mpeg2).unwrap();
    assert!(t.incomplete.unwrap().contains("PES packet"));
    assert!(t.stream.len() > 7000);
}

#[test]
fn data_of_a_new_video_pid_does_not_continue_the_old_pes_packet() {
    let bare = bare_clip();
    let mut ts = TsWriter::new(false);
    ts.pat(&[(1, 0x100)]);
    ts.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    ts.pes(0x101, 0xE0, &bare[..2000], 1000); // the second one has no length
    ts.pmt(0x100, 1, &[(0x02, 0x111, 0)]);
    let mut other = TsWriter::new(false);
    other.pes(0x111, 0xE0, &bare[5000..7000], 1000);
    // Without its first packet, the new stream begins inside a PES packet.
    ts.out.extend(&other.out[188..]);
    let t = track(&ts.out, VideoCodec::Mpeg2).unwrap();
    assert_eq!(&*t.stream, [&bare[..2000], &bare[6000..7000]].concat());
    assert!(t.incomplete.is_some());
}

/// PS3.5 8.2.5 allows packetized elementary streams on their own (MPEG-PES).
#[test]
fn pes_packets_without_a_container_are_unwrapped() {
    let bare = bare_clip();
    // The sequence header lies across the first packets.
    let mut pes: Vec<u8> = bare[..50]
        .chunks(3)
        .flat_map(|part| ps_pes(0xE0, part, true))
        .collect();
    pes.extend(ps_pes(0xE0, &bare[50..], false));
    assert_eq!(mpeg2(&pes).unwrap(), bare);
}

/// A program stream map with one entry per stream: (stream_type, stream_id).
fn ps_map(current: bool, streams: &[(u8, u8)]) -> Vec<u8> {
    let entries = streams.len() as u8 * 4;
    let mut map = vec![0, 0, 1, 0xBC, 0, 10 + entries];
    map.extend([if current { 0xE1 } else { 0x61 }, 0xFF, 0, 0, 0, entries]);
    for &(kind, id) in streams {
        map.extend([kind, id, 0, 0]);
    }
    map.extend([0; 4]); // the CRC, which nothing checks
    map
}

#[test]
fn a_scrambled_stream_of_another_codec_does_not_hide_the_clear_one() {
    let bare = bare_clip();
    let mut scrambled = ps_pes(0xE0, &[0x77; 500], true);
    scrambled[6] |= 0x10;
    for kind in [0x1B, 0x10] {
        let map = ps_map(true, &[(kind, 0xE0), (0x02, 0xE1)]);
        let clear = ps_pes(0xE1, &bare[..4000], true);
        let ps = [ps_pack(0), map, scrambled.clone(), clear].concat();
        assert_eq!(mpeg2(&ps).unwrap(), &bare[..4000]);
        match stream(&ps, VideoCodec::H264) {
            Err(VideoError::Unsupported(t)) if kind == 0x1B => assert!(t.contains("scrambled")),
            Err(VideoError::NotVideo(_)) if kind == 0x10 => {}
            r => panic!("{kind:#x}: {r:?}"),
        }
    }
}

#[test]
fn a_program_stream_map_that_does_not_apply_yet_is_ignored() {
    let bare = bare_clip();
    let next = ps_map(false, &[(0x1B, 0xE0)]);
    let now = ps_map(true, &[(0x02, 0xE0)]);
    let video = ps_pes(0xE0, &bare[..4000], true);
    for maps in [vec![next.clone(), now], vec![next]] {
        let ps = [ps_pack(0), maps.concat(), video.clone()].concat();
        assert_eq!(mpeg2(&ps).unwrap(), &bare[..4000]);
    }
}

#[test]
fn a_program_stream_that_ends_in_a_packet_length_is_incomplete() {
    let bare = bare_clip();
    let ps = ps_of_chunks(&[&bare[..5000]]);
    for rest in [&[0, 0, 1, 0xE0][..], &[0, 0, 1, 0xE0, 4]] {
        let cut = [&ps[..], rest].concat();
        let t = track(&cut, VideoCodec::Mpeg2).unwrap();
        assert_eq!(&*t.stream, &bare[..5000]);
        assert!(t.incomplete.is_some(), "{rest:?}");
    }
}

#[test]
fn mp4_descriptors_stay_inside_their_parent() {
    // The decoder configuration ends after its 13 bytes, and a sibling looks like its child.
    let mut whole = esds(0x61, &SEQ);
    assert_eq!(whole[17..19], [0x04, 22]);
    whole[18] = 13;
    let entry = visual_entry(b"mp4v", whole);
    let mp4 = Mp4::new(vec![entry], vec![(1, vec![PIC.to_vec()])]);
    assert_eq!(mpeg2(&mp4.build()).unwrap(), PIC);
}

#[test]
fn mp4_sample_descriptions_beyond_their_count_do_not_exist() {
    let entry = visual_entry(b"mp4v", esds(0x61, &SEQ));
    let two = Mp4::new(
        vec![entry.clone(), entry.clone()],
        vec![(2, vec![PIC.to_vec()])],
    );
    let mut data = two.build();
    assert!(mpeg2(&data).is_ok());
    let count = data.windows(4).position(|w| w == b"stsd").unwrap() + 8;
    assert_eq!(data[count..count + 4], [0, 0, 0, 2]);
    data[count + 3] = 1;
    assert!(matches!(mpeg2(&data), Err(VideoError::Damaged { .. })));

    // More than anybody has: an error rather than the first few.
    let many = Mp4::new(vec![entry; 257], vec![(1, vec![PIC.to_vec()])]);
    assert!(matches!(
        mpeg2(&many.build()),
        Err(VideoError::Unsupported(_))
    ));
}

#[test]
fn an_encrypted_mp4_track_does_not_hide_a_clear_one() {
    let clear = Mp4::new(
        vec![visual_entry(b"mp4v", esds(0x61, &SEQ))],
        vec![(1, vec![PIC.to_vec()])],
    )
    .build();
    let encrypted = Mp4::new(
        vec![visual_entry(b"encv", Vec::new())],
        vec![(1, vec![PIC.to_vec()])],
    )
    .build();
    match mpeg2(&encrypted) {
        Err(VideoError::Unsupported(t)) => assert!(t.contains("encrypted"), "{t}"),
        r => panic!("{r:?}"),
    }
    // The movie box comes last. Its tracks, the encrypted one first.
    let movie = |data: &[u8]| data.windows(4).position(|w| w == b"moov").unwrap() + 4;
    let tracks = [&encrypted[movie(&encrypted)..], &clear[movie(&clear)..]].concat();
    let both = [&clear[..movie(&clear) - 8], &bx(b"moov", &tracks)].concat();
    assert_eq!(mpeg2(&both).unwrap(), [&SEQ[..], &PIC].concat());
}

#[test]
fn an_mp4_handler_type_is_not_read_from_the_next_box() {
    let mp4 = Mp4::new(
        vec![visual_entry(b"mp4v", esds(0x61, &SEQ))],
        vec![(1, vec![PIC.to_vec()])],
    );
    let mut data = mp4.build();
    // The same bytes as an empty handler box and another one whose body starts with "vide".
    let at = data.windows(4).position(|w| w == b"hdlr").unwrap() - 4;
    data[at + 3] = 8;
    data[at + 8..at + 16].copy_from_slice(&[0, 0, 0, 25, b'f', b'r', b'e', b'e']);
    assert!(matches!(mpeg2(&data), Err(VideoError::NotVideo(_))));
}
