mod common;

use common::clip;
use dcmnorm_video::container::{detect, elementary_stream, Container};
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

fn mpeg2(data: &[u8]) -> Result<Vec<u8>, VideoError> {
    elementary_stream(data, VideoCodec::Mpeg2).map(|c| c.into_owned())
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
}

impl Mp4 {
    fn new(entries: Vec<Vec<u8>>, chunks: Vec<(u32, Vec<Vec<u8>>)>) -> Self {
        Mp4 {
            entries,
            chunks,
            co64: false,
        }
    }

    fn build(&self) -> Vec<u8> {
        let ftyp = bx(b"ftyp", b"isom\0\0\0\0isom");
        let mdat_start = ftyp.len() as u64 + 8;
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
        [ftyp, bx(b"mdat", &mdat), bx(b"moov", &trak)].concat()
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

const SPS: &[u8] = &[0x67, 1, 2, 3];
const PPS: &[u8] = &[0x68, 9];
const IDR: &[u8] = &[0x65, 1, 2, 3, 4];

// Transport stream writer.
struct TsWriter {
    out: Vec<u8>,
    cc: std::collections::HashMap<u16, u8>,
    prefix: bool,
}

impl TsWriter {
    fn new(prefix: bool) -> Self {
        TsWriter {
            out: Vec::new(),
            cc: Default::default(),
            prefix,
        }
    }

    /// Splits `payload` over packets of `pid`, padding the last with adaptation-field stuffing.
    fn write(&mut self, pid: u16, payload: &[u8]) {
        let mut first = true;
        let mut rest = payload;
        while first || !rest.is_empty() {
            let take = rest.len().min(184);
            let (chunk, tail) = rest.split_at(take);
            let cc = self.cc.entry(pid).or_insert(0);
            let pad = 184 - chunk.len();
            let mut p = vec![
                0x47,
                (u8::from(first) << 6) | (pid >> 8) as u8,
                pid as u8,
                (if pad == 0 { 0x10 } else { 0x30 }) | *cc,
            ];
            *cc = (*cc + 1) & 15;
            if pad > 0 {
                p.push((pad - 1) as u8);
                if pad > 1 {
                    p.push(0);
                    p.extend(std::iter::repeat_n(0xFF, pad - 2));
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
        s.extend([0; 4]); // CRC is not checked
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
    let got = elementary_stream(&bare, VideoCodec::Mpeg2).unwrap();
    assert!(matches!(got, std::borrow::Cow::Borrowed(_)));
    assert_eq!(detect(&clip(TS).data), Container::MpegTs);
    assert_eq!(detect(&clip(PS).data), Container::MpegPs);
    assert_eq!(detect(&clip(MP4).data), Container::Mp4);
    assert_eq!(detect(&clip(H264_MP4).data), Container::Mp4);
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
        let err = elementary_stream(&clip(name).data, VideoCodec::H264).unwrap_err();
        match err {
            VideoError::NotVideo(text) => assert!(text.contains("MPEG-2"), "{name}: {text}"),
            e => panic!("{name}: {e:?}"),
        }
    }
    let err = elementary_stream(&clip(H264_MP4).data, VideoCodec::Mpeg2).unwrap_err();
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
        let got = elementary_stream(&data, VideoCodec::H264).unwrap();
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
        let got = elementary_stream(&data, VideoCodec::H264).unwrap();
        assert_eq!(&*got, &annex_b(&[SPS, PPS, IDR, IDR])[..], "ls {ls}");
    }
    // A 3-byte length field is not a size the formats allow here.
    let mp4 = Mp4::new(
        vec![visual_entry(b"avc1", avcc(3, &[SPS], &[PPS]))],
        vec![(1, vec![prefixed(3, &[IDR])])],
    );
    assert!(matches!(
        elementary_stream(&mp4.build(), VideoCodec::H264),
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
    let got = elementary_stream(&data, VideoCodec::Hevc).unwrap();
    assert_eq!(&*got, &annex_b(&[vps, sps, pps, idr, idr])[..]);
    assert!(elementary_stream(&data, VideoCodec::H264).is_err());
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
    let got = elementary_stream(&data, VideoCodec::H264).unwrap();
    assert_eq!(
        &*got,
        &annex_b(&[SPS, PPS, IDR, sps2, pps2, IDR, IDR, IDR])[..]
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
    assert!(matches!(
        elementary_stream(&huge, VideoCodec::H264),
        Err(VideoError::Damaged { .. })
    ));
    // Many 1-byte samples (cheap in the table) are bounded by the file length as well.
    let mut many = good.clone();
    many[at + 4..at + 8].copy_from_slice(&1u32.to_be_bytes());
    many[at + 8..at + 12].copy_from_slice(&u32::MAX.to_be_bytes());
    assert!(elementary_stream(&many, VideoCodec::H264).is_err());
    // A table that says it has more entries than bytes.
    let mut lies = good.clone();
    lies[at + 4..at + 8].copy_from_slice(&0u32.to_be_bytes());
    lies[at + 8..at + 12].copy_from_slice(&u32::MAX.to_be_bytes());
    assert!(elementary_stream(&lies, VideoCodec::H264).is_err());
    // Chunk offset beyond the file.
    let mut far = good.clone();
    let co = find(b"stco") + 4 + 4; // count, then the first offset
    far[co + 4..co + 8].copy_from_slice(&u32::MAX.to_be_bytes());
    assert!(elementary_stream(&far, VideoCodec::H264).is_err());
    // Four chunks all pointing at the same 200 bytes: each sample is inside the file, but
    // together they claim more than the file holds.
    let mut shared = Mp4::new(
        vec![visual_entry(b"avc1", avcc(4, &[SPS], &[PPS]))],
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
    match elementary_stream(&shared, VideoCodec::H264) {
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
    match elementary_stream(&data, VideoCodec::H264) {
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
    let got = elementary_stream(&data, VideoCodec::H264).unwrap();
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
    assert_eq!(
        &*elementary_stream(&ts.out, VideoCodec::H264).unwrap(),
        &h264[..]
    );
    match elementary_stream(&ts.out, VideoCodec::Hevc) {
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

#[test]
fn lost_sync_and_repeated_packets_do_not_corrupt_the_stream() {
    let bare = bare_clip();
    let mut ts = TsWriter::new(false);
    ts.pat(&[(1, 0x100)]);
    ts.pmt(0x100, 1, &[(0x02, 0x101, 0)]);
    ts.pes(0x101, 0xE0, &bare[..3000], 3000);
    // Duplicate the last packet (legal retransmission), then garbage, then the rest.
    let last = ts.out[ts.out.len() - 188..].to_vec();
    ts.out.extend(&last);
    ts.out.extend([1, 2, 3, 4, 5]);
    let mut more = TsWriter::new(false);
    more.cc.insert(0x101, 100 & 15); // continuity is not enforced
    more.write(0x101, &[1, 2, 3]); // not a PES start: dropped
    ts.out.extend(more.out);
    let got = mpeg2(&ts.out).unwrap();
    assert_eq!(got, &bare[..3000]);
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
        &*elementary_stream(&ps, VideoCodec::H264).unwrap(),
        &annex_b(&[SPS, PPS, IDR])[..]
    );
    assert!(matches!(
        elementary_stream(&ps, VideoCodec::Mpeg2),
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
            if let Ok(out) = elementary_stream(d, codec) {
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
