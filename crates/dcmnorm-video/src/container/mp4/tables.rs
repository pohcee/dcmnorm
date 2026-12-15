//! Sample tables (`stsc`, `stsz`, `stco`/`co64`): where each sample lies, and the assembly of
//! the bare stream from them.

use std::ops::Range;

use super::boxes;
use super::entries::{Description, SEQUENCE_HEADER};
use crate::container::{be32, be64, damaged, note_loss, START_CODE};
use crate::VideoError;

/// Whether `count` entries of `entry` bytes fit after a `header` in a table of `len` bytes.
/// Done in u64 and by division so a count near `u32::MAX` cannot overflow, even where `usize`
/// is 32 bits.
fn fits(len: usize, header: u64, entry: u64, count: u64) -> bool {
    (len as u64)
        .checked_sub(header)
        .is_some_and(|room| count <= room / entry)
}

/// Sample table boxes (bodies, version/flags first).
struct Tables<'a> {
    stsc: &'a [u8],
    stsz: &'a [u8],
    chunk_offsets: &'a [u8],
    wide_offsets: bool,
}

impl Tables<'_> {
    /// Field of a `stsc` entry; entry layout is validated by `read_samples` before use.
    fn stsc(&self, i: usize, field: usize) -> u32 {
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

/// The samples of the track, and what the file lost: samples lying beyond the end of the file
/// (a download cut short) end the stream there with a note, the part of the cut sample that is
/// present included.
pub(super) fn read_samples(
    data: &[u8],
    stbl: &Range<usize>,
    descriptions: &[Description],
) -> Result<(Vec<u8>, Option<String>), VideoError> {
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
    let sample_count = u64::from(be32(tables.stsz, 8).ok_or_else(short)?);
    let constant_size = be32(tables.stsz, 4).ok_or_else(short)?;
    if constant_size == 0 && !fits(tables.stsz.len(), 12, 4, sample_count) {
        return Err(short());
    }
    let chunks = u64::from(be32(tables.chunk_offsets, 4).ok_or_else(short)?);
    let offset_size = if tables.wide_offsets { 8 } else { 4 };
    if !fits(tables.chunk_offsets.len(), 8, offset_size, chunks) {
        return Err(short());
    }
    let runs = u64::from(be32(tables.stsc, 4).ok_or_else(short)?);
    if !fits(tables.stsc.len(), 8, 12, runs) {
        return Err(short());
    }
    if sample_count == 0 || runs == 0 {
        return Err(damaged("MP4: video track has no samples"));
    }
    // Chunk and run counts are backed by table bytes, so they fit usize. The sample count is
    // backed by them only for a per-sample size table; for a constant size it is just a number,
    // and the bytes taken are counted against the file as the samples are read.
    let (sample_count, chunks, runs) = (sample_count as usize, chunks as usize, runs as usize);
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

    let file_len = data.len() as u64;
    let mut out = Vec::new();
    let mut incomplete = None;
    // Distinct samples cannot hold more bytes than the file; chunks pointing several samples at
    // the same bytes would multiply the output, so the bytes taken are counted against the file.
    let mut taken = 0u64;
    // Parameter sets written so far: bounded by the file as well (descriptions alternating
    // between one-sample chunks repeat them).
    let mut prefix_taken = 0u64;
    let mut current: Option<usize> = None;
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
            let end = offset.checked_add(size).ok_or_else(|| {
                damaged(format!("MP4: sample {} lies outside the file", sample + 1))
            })?;
            let cut = end > file_len;
            let bytes: &[u8] = if offset < file_len {
                &data[offset as usize..end.min(file_len) as usize]
            } else {
                &[]
            };
            if cut {
                note_loss(&mut incomplete, || {
                    format!(
                        "the MP4 file ends in sample {} of {sample_count}",
                        sample + 1
                    )
                });
                if bytes.is_empty() {
                    break 'chunks;
                }
            }
            taken += bytes.len() as u64;
            if taken > file_len {
                return Err(damaged(
                    "MP4: sample sizes add up to more than the file holds",
                ));
            }
            if current != Some(desc_index) {
                current = Some(desc_index);
                let skip =
                    description.prefix_is_sequence_header && bytes.starts_with(&SEQUENCE_HEADER);
                if !skip {
                    prefix_taken += description.prefix.len() as u64;
                    if prefix_taken > file_len {
                        return Err(damaged(
                            "MP4: parameter sets repeat more than the file holds",
                        ));
                    }
                    out.extend_from_slice(&description.prefix);
                }
            }
            if description.length_size == 0 {
                out.extend_from_slice(bytes);
            } else {
                append_nals(bytes, description.length_size, &mut out, cut).ok_or_else(|| {
                    damaged(format!("MP4: sample {} has a bad NAL length", sample + 1))
                })?;
            }
            if cut {
                break 'chunks;
            }
            offset = end;
            sample += 1;
        }
    }
    if sample != sample_count && incomplete.is_none() {
        return Err(damaged(
            "MP4: the sample table lists more samples than its chunks hold",
        ));
    }
    if out.is_empty() {
        return Err(damaged("MP4: none of the video samples are in the file"));
    }
    Ok((out, incomplete))
}

fn push_nal(out: &mut Vec<u8>, nal: &[u8]) {
    if !nal.is_empty() {
        out.extend_from_slice(&START_CODE);
        out.extend_from_slice(nal);
    }
}

/// Length-prefixed NAL units to Annex B. `None` when a length overruns the sample; a sample cut
/// by the end of the file (`lenient`) keeps whatever of its last NAL is there.
fn append_nals(sample: &[u8], length_size: usize, out: &mut Vec<u8>, lenient: bool) -> Option<()> {
    let mut at = 0usize;
    while at < sample.len() {
        let Some(field) = sample.get(at..at + length_size) else {
            return lenient.then_some(());
        };
        let len = field.iter().fold(0usize, |n, &b| n << 8 | b as usize);
        at += length_size;
        match at.checked_add(len).and_then(|end| sample.get(at..end)) {
            Some(nal) => push_nal(out, nal),
            None if lenient => {
                push_nal(out, &sample[at..]);
                return Some(());
            }
            None => return None,
        }
        at += len;
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::fits;

    #[test]
    fn table_counts_cannot_overflow() {
        // 3 + u32::MAX overflowed a 32-bit usize; as u64 and by division it cannot.
        assert!(!fits(100, 12, 4, u64::from(u32::MAX)));
        assert!(!fits(11, 12, 4, 0)); // not even the header
        assert!(fits(12, 12, 4, 0));
        assert!(fits(12 + 4 * 7, 12, 4, 7));
        assert!(!fits(12 + 4 * 7 - 1, 12, 4, 7));
        assert!(!fits(usize::MAX, 8, 8, u64::MAX));
    }
}
