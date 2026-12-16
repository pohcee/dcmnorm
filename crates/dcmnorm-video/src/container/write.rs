//! Writes MP4 and QuickTime files of one H.264 track. The index comes before the video data, so
//! that a player can start before it has read everything.

use crate::h264::encode::H264Video;

/// The two kinds of movie files, which hold the same video.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MovieFormat {
    Mp4,
    /// QuickTime.
    Mov,
}

impl MovieFormat {
    pub fn mime_type(self) -> &'static str {
        match self {
            MovieFormat::Mp4 => "video/mp4",
            MovieFormat::Mov => "video/quicktime",
        }
    }
}

/// Time counts in at least so many parts of a second. The format allows any number; with this one a
/// place in the movie that is not the start of a frame is exact to a millisecond.
const LEAST_TIME_SCALE: u32 = 1000;

/// A box: its size, its name and what is in it.
fn boxed(kind: &[u8; 4], parts: &[&[u8]]) -> Vec<u8> {
    let size = 8 + parts.iter().map(|p| p.len()).sum::<usize>();
    // Only the video data can be too large for this, and it is not made here.
    let mut out = Vec::with_capacity(size);
    out.extend((size as u32).to_be_bytes());
    out.extend(kind);
    for part in parts {
        out.extend(*part);
    }
    out
}

/// Numbers of 32 bits each, as most boxes hold them.
fn words(values: impl IntoIterator<Item = u32>) -> Vec<u8> {
    values.into_iter().flat_map(u32::to_be_bytes).collect()
}

/// A time in as many bits as the version of its box says.
fn time(value: u64) -> Vec<u8> {
    match u32::try_from(value) {
        Ok(value) => value.to_be_bytes().into(),
        Err(_) => value.to_be_bytes().into(),
    }
}

const MATRIX: [u32; 9] = [0x1_0000, 0, 0, 0, 0x1_0000, 0, 0, 0, 0x4000_0000];

/// The video as a file.
pub(crate) fn movie(video: &H264Video, format: MovieFormat) -> Vec<u8> {
    file(video, format, u32::MAX.into())
}

/// Places in the file beyond `narrow` are written in 64 bits, which a test does not wait for.
fn file(video: &H264Video, format: MovieFormat, narrow: u64) -> Vec<u8> {
    let brands: &[u8] = match format {
        // The main one and its version, then all that the file is compatible with. It is an MP4 file
        // (ISO/IEC 14496-14) and uses nothing but the boxes that the first edition of the base
        // format (14496-12) has, and some that readers may skip.
        MovieFormat::Mp4 => b"mp42\0\0\0\0mp42isom",
        // The version is the date of Apple's specification, in decimal digits: June 2004.
        MovieFormat::Mov => b"qt  \x20\x04\x06\0qt  ",
    };
    let mut out = boxed(b"ftyp", &[brands]);
    let sizes: Vec<usize> = video.frames.iter().map(|f| 4 + f.nal.len()).collect();
    let data: u64 = sizes.iter().map(|&s| s as u64).sum();
    // Large files need wider sizes and places.
    let index = |start: u64, wide: bool| moov(video, format, &sizes, start, wide);
    let mut wide = false;
    let mut start = 0;
    let mut moov = index(0, wide);
    for _ in 0..2 {
        start = (out.len() + moov.len()) as u64 + if wide { 16 } else { 8 };
        wide = start + data > narrow;
        // Its size does not depend on `start`, only on `wide`.
        moov = index(0, wide);
    }
    out.reserve(moov.len() + 16 + data as usize);
    out.extend(index(start, wide));
    if wide {
        out.extend(1u32.to_be_bytes());
        out.extend(b"mdat");
        out.extend((data + 16).to_be_bytes());
    } else {
        out.extend((data as u32 + 8).to_be_bytes());
        out.extend(b"mdat");
    }
    for frame in &video.frames {
        out.extend((frame.nal.len() as u32).to_be_bytes());
        out.extend(&frame.nal);
    }
    out
}

/// The index. `start` is where the video data is in the file.
fn moov(
    video: &H264Video,
    format: MovieFormat,
    sizes: &[usize],
    start: u64,
    wide: bool,
) -> Vec<u8> {
    let rate = video.frame_rate;
    let finer = LEAST_TIME_SCALE.div_ceil(rate.num);
    let (scale, frame) = match rate.den.checked_mul(finer) {
        Some(frame) => (rate.num * finer, frame),
        None => (rate.num, rate.den),
    };
    let duration = sizes.len() as u64 * u64::from(frame);
    let version = u8::from(duration > u32::MAX.into());
    // Two unknown dates come first in three boxes.
    let dates = vec![0; if version == 1 { 16 } else { 8 }];
    let full = |flags: u8| [version, 0, 0, flags];

    let mvhd = boxed(
        b"mvhd",
        &[
            &full(0),
            &dates,
            &scale.to_be_bytes(),
            &time(duration),
            // Normal speed and volume.
            &[0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            &words(MATRIX),
            &[0; 24],
            // The next free track number.
            &2u32.to_be_bytes(),
        ],
    );
    let tkhd = boxed(
        b"tkhd",
        &[
            // Enabled, in the movie.
            &full(3),
            &dates,
            &words([1, 0]),
            &time(duration),
            &[0; 16],
            &words(MATRIX),
            &words([video.width << 16, video.height << 16]),
        ],
    );
    let mdhd = boxed(
        b"mdhd",
        &[
            &full(0),
            &dates,
            &scale.to_be_bytes(),
            &time(duration),
            // "und" for an unknown language, in five bits each.
            &[0x55, 0xC4, 0, 0],
        ],
    );
    // The names of handlers are for people only.
    let hdlr = match format {
        MovieFormat::Mp4 => boxed(b"hdlr", &[&[0; 8], b"vide", &[0; 12], b"Video\0"]),
        // QuickTime counts its names instead of ending them.
        MovieFormat::Mov => boxed(b"hdlr", &[&[0; 4], b"mhlrvide", &[0; 12], b"\x05Video"]),
    };
    let vmhd = boxed(b"vmhd", &[&[0, 0, 0, 1], &[0; 8]]);
    // The data is in this file.
    let url = boxed(b"url ", &[&[0, 0, 0, 1]]);
    let dinf = boxed(b"dinf", &[&boxed(b"dref", &[&words([0, 1]), &url])]);
    let data_handler = match format {
        MovieFormat::Mp4 => Vec::new(),
        // QuickTime wants one for the data, too. It has no name.
        MovieFormat::Mov => boxed(b"hdlr", &[&[0; 4], b"dhlrurl ", &[0; 12], &[0]]),
    };
    let stbl = sample_table(video, format, sizes, (frame, start, wide));
    let minf = boxed(b"minf", &[&vmhd, &data_handler, &dinf, &stbl]);
    let mdia = boxed(b"mdia", &[&mdhd, &hdlr, &minf]);
    let trak = boxed(b"trak", &[&tkhd, &mdia]);
    boxed(b"moov", &[&mvhd, &trak])
}

fn sample_table(
    video: &H264Video,
    format: MovieFormat,
    sizes: &[usize],
    (duration, start, wide): (u32, u64, bool),
) -> Vec<u8> {
    let frames = &video.frames;
    let count = sizes.len() as u32;
    let stsd = boxed(b"stsd", &[&words([0, 1]), &sample_entry(video, format)]);
    let stts = boxed(b"stts", &[&words([0, 1, count, duration])]);
    let stsz = boxed(
        b"stsz",
        &[
            &words([0, 0, count]),
            &words(sizes.iter().map(|&s| s as u32)),
        ],
    );

    // The numbers of the keyframes, from 1 on. Each starts a chunk of data.
    let numbered = frames.iter().zip(1u32..);
    let keys: Vec<u32> = numbered
        .filter(|(f, _)| f.keyframe)
        .map(|(_, n)| n)
        .collect();
    let stss = boxed(
        b"stss",
        &[&words([0, keys.len() as u32]), &words(keys.iter().copied())],
    );

    let mut chunks = Vec::new();
    // Chunk, frames in it and in those after it, description.
    let mut runs: Vec<[u32; 3]> = Vec::new();
    let mut at = start;
    for (n, &key) in keys.iter().enumerate() {
        let end = keys.get(n + 1).copied().unwrap_or(count + 1);
        if wide {
            chunks.extend(at.to_be_bytes());
        } else {
            chunks.extend((at as u32).to_be_bytes());
        }
        let length = end - key;
        if runs.last().is_none_or(|r| r[1] != length) {
            runs.push([n as u32 + 1, length, 1]);
        }
        let sizes = &sizes[key as usize - 1..end as usize - 1];
        at += sizes.iter().map(|&s| s as u64).sum::<u64>();
    }
    let stsc = boxed(
        b"stsc",
        &[
            &words([0, runs.len() as u32]),
            &words(runs.into_iter().flatten()),
        ],
    );
    let kind = if wide { b"co64" } else { b"stco" };
    let places = boxed(kind, &[&words([0, keys.len() as u32]), &chunks]);
    boxed(b"stbl", &[&stsd, &stts, &stss, &stsc, &stsz, &places])
}

/// What a decoder must know before the first frame.
fn sample_entry(video: &H264Video, format: MovieFormat) -> Vec<u8> {
    let (sequence, picture) = (&video.sequence, &video.picture);
    let length = |nal: &[u8]| (nal.len() as u16).to_be_bytes();
    let avcc = boxed(
        b"avcC",
        &[
            // Version 1; profile, constraints and level as in the sequence parameter set.
            &[1],
            &sequence[1..4],
            // NAL units have lengths of four bytes. One sequence parameter set.
            &[0xFF, 0xE1],
            &length(sequence),
            sequence,
            &[1],
            &length(picture),
            picture,
            // 4:2:0 and 8 bits, and no further parameter sets.
            &[0xFD, 0xF8, 0xF8, 0],
        ],
    );
    // Primaries, transfer and matrix of BT.601, as in the stream; MP4 adds that the range is
    // limited.
    let colour = [0, 6, 0, 6, 0, 6];
    let colr = match format {
        MovieFormat::Mp4 => boxed(b"colr", &[b"nclx", &colour, &[0]]),
        MovieFormat::Mov => boxed(b"colr", &[b"nclc", &colour]),
    };
    let pasp = boxed(b"pasp", &[&words([1, 1])]);
    let size = [video.width as u16, video.height as u16].map(u16::to_be_bytes);
    boxed(
        b"avc1",
        &[
            &[0, 0, 0, 0, 0, 0, 0, 1],
            &[0; 16],
            size.as_flattened(),
            // 72 dots an inch, one frame in a sample, no name.
            &words([0x48_0000, 0x48_0000, 0]),
            &[0, 1],
            &[0; 32],
            // 24 bits of colour and no table of them.
            &[0, 24, 0xFF, 0xFF],
            &avcc,
            &colr,
            &pasp,
        ],
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::container::elementary_stream;
    use crate::h264::encode::{encode, H264Config, Level};
    use crate::{from_grey8, Rational, VideoCodec};

    /// 25 frames in three segments.
    fn video() -> H264Video {
        let config = H264Config {
            width: 48,
            height: 34,
            frame_rate: Rational { num: 10, den: 1 },
            quantiser: 20,
            highest_level: Level::L6_2,
        };
        let frame =
            |n: u32| -> Vec<u8> { (0..48 * 34).map(|i| (i * (n + 3) % 251) as u8).collect() };
        encode(&config, 25, &mut |n| from_grey8(&frame(n), 48, 34)).unwrap()
    }

    /// What is in the first box of this name.
    fn inside<'a>(file: &'a [u8], name: &[u8; 4]) -> &'a [u8] {
        let at = file.windows(4).position(|w| w == name).unwrap();
        let size = u32::from_be_bytes(file[at - 4..at].try_into().unwrap()) as usize;
        &file[at + 4..at - 4 + size]
    }

    #[test]
    fn a_large_file_has_places_of_64_bits() {
        let video = video();
        for format in [MovieFormat::Mp4, MovieFormat::Mov] {
            let narrow = movie(&video, format);
            let wide = file(&video, format, 1000);
            let has = |file: &[u8], name: &[u8; 4]| file.windows(4).any(|w| w == name);
            assert!(has(&narrow, b"stco") && !has(&narrow, b"co64"));
            assert!(has(&wide, b"co64") && !has(&wide, b"stco"));
            let streams = [&narrow, &wide].map(|file| {
                let track = elementary_stream(file, VideoCodec::H264).unwrap();
                assert_eq!(track.incomplete, None);
                track.stream.into_owned()
            });
            assert!(streams[0] == streams[1]);

            // The data's size takes 64 bits too, and the places point to keyframes.
            let mdat = wide.windows(4).position(|w| w == b"mdat").unwrap();
            assert_eq!(wide[mdat - 4..mdat], [0, 0, 0, 1]);
            let long = |bytes: &[u8]| u64::from_be_bytes(bytes[..8].try_into().unwrap()) as usize;
            assert_eq!(long(&wide[mdat + 4..]), wide.len() - (mdat - 4));
            let places = &inside(&wide, b"co64")[8..];
            assert_eq!(places.len(), 3 * 8);
            assert_eq!(long(places), mdat + 12);
            let keyframes: Vec<_> = video.frames.iter().filter(|f| f.keyframe).collect();
            for (place, frame) in places.chunks(8).zip(keyframes) {
                assert!(wide[long(place) + 4..].starts_with(&frame.nal));
            }
        }
    }

    /// Players set up their decoder from this alone.
    #[test]
    fn avcc_has_the_parameter_sets() {
        let video = video();
        let file = movie(&video, MovieFormat::Mp4);
        let stream = video.to_stream();
        let rest = &stream[4..];
        let end = |from: &[u8]| from.windows(4).position(|w| w == [0, 0, 0, 1]).unwrap();
        let sequence = &rest[..end(rest)];
        let rest = &rest[sequence.len() + 4..];
        let picture = &rest[..end(rest)];
        // High profile without constraints, at the lowest level.
        assert_eq!(sequence[..4], [0x67, 100, 0, 10]);
        assert_eq!(picture[0], 0x68);
        let mut expected = vec![1, 100, 0, 10, 0xFF, 0xE1, 0, sequence.len() as u8];
        expected.extend(sequence);
        expected.extend([1, 0, picture.len() as u8]);
        expected.extend(picture);
        expected.extend([0xFD, 0xF8, 0xF8, 0]);
        assert_eq!(inside(&file, b"avcC"), expected);
    }
}
