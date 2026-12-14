//! index_frames on a virtual 5 GiB encapsulated file: reads stay bounded in size and count, and offsets past 4 GiB
//! are exact.
use super::frame_index::{index_frames, IndexFramesOptions};
use super::test_support::{encapsulated_part10_ts, BotMode};
use std::io::{Read, Seek, SeekFrom};

const WINDOW: usize = 4 << 20;

/// `prefix`, then `count` copies of `item`, then a sequence delimiter item. Nothing is stored but the two small parts.
struct VirtualFile {
    prefix: Vec<u8>,
    item: Vec<u8>,
    count: u64,
    pos: u64,
    largest_read: usize,
    reads: u64,
    bytes_read: u64,
}

impl VirtualFile {
    fn len(&self) -> u64 {
        self.prefix.len() as u64 + self.item.len() as u64 * self.count + 8
    }
}

impl Read for VirtualFile {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = (buf.len() as u64).min(self.len().saturating_sub(self.pos)) as usize;
        let mut done = 0;
        while done < n {
            let at = self.pos + done as u64;
            let p = self.prefix.len() as u64;
            let body = self.item.len() as u64 * self.count;
            // The longest run of one kind of byte from `at`: copy it whole.
            let chunk = if at < p {
                &self.prefix[at as usize..]
            } else if at < p + body {
                &self.item[((at - p) % self.item.len() as u64) as usize..]
            } else {
                &[0xFE, 0xFF, 0xDD, 0xE0, 0, 0, 0, 0][(at - p - body) as usize..]
            };
            let take = chunk.len().min(n - done);
            buf[done..done + take].copy_from_slice(&chunk[..take]);
            done += take;
        }
        self.pos += n as u64;
        self.largest_read = self.largest_read.max(n);
        self.reads += 1;
        self.bytes_read += n as u64;
        Ok(n)
    }
}

impl Seek for VirtualFile {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        self.pos = match to {
            SeekFrom::Start(p) => p,
            SeekFrom::End(d) => (self.len() as i64 + d) as u64,
            SeekFrom::Current(d) => (self.pos as i64 + d) as u64,
        };
        Ok(self.pos)
    }
}

#[test]
fn a_five_gib_file_is_indexed_with_bounded_reads_and_exact_offsets() {
    let count: u64 = 5 * 1024; // 5 GiB of 1 MiB fragments, one per frame
    let frames: Vec<Vec<Vec<u8>>> = (0..count).map(|_| vec![vec![0xFF, 0xD8]]).collect();
    let small = encapsulated_part10_ts("1.2.840.10008.1.2.4.50", &frames, BotMode::Empty, false);
    let bot = small
        .windows(4)
        .position(|w| w == [0xFE, 0xFF, 0x00, 0xE0])
        .unwrap();
    let bot_len = u32::from_le_bytes(small[bot + 4..bot + 8].try_into().unwrap()) as usize;
    let prefix = small[..bot + 8 + bot_len].to_vec();
    let fragment = vec![0xAB_u8; 1 << 20];
    let mut item = vec![0xFE, 0xFF, 0x00, 0xE0];
    item.extend_from_slice(&(fragment.len() as u32).to_le_bytes());
    item.extend_from_slice(&fragment);
    let mut source = VirtualFile {
        prefix: prefix.clone(),
        item: item.clone(),
        count,
        pos: 0,
        largest_read: 0,
        reads: 0,
        bytes_read: 0,
    };
    assert!(source.len() > 5 * (1 << 30));
    let options = IndexFramesOptions::default();
    assert_eq!(options.window, WINDOW);
    let index = index_frames(&mut source, &options).unwrap();
    let spans = index.spans.expect("spans");
    assert_eq!(spans.len() as u64, count);
    let last = spans.last().unwrap();
    assert!(last.0 > u32::MAX as u64, "offset past 4 GiB: {}", last.0);
    assert_eq!(
        last.0,
        prefix.len() as u64 + item.len() as u64 * (count - 1)
    );
    assert_eq!(last.1, item.len() as u64);
    assert!(
        source.largest_read <= WINDOW,
        "a read larger than the 4 MiB window: {}",
        source.largest_read
    );
    // The file is streamed once, in whole windows: never re-read, and never in small reads (one per fragment
    // header would be thousands of tiny reads on a slide with tens of thousands of tiles).
    assert!(
        source.bytes_read <= source.len(),
        "read {} bytes of a {} byte file",
        source.bytes_read,
        source.len()
    );
    let windows = source.len().div_ceil(WINDOW as u64);
    assert!(
        source.reads <= windows + 16,
        "{} reads for {windows} windows",
        source.reads
    );
}
