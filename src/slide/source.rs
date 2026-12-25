//! Random access to a slide file's bytes.
//!
//! Every reader in [`crate::slide`] goes through [`SlideSource`], never through the file system,
//! so the same code runs on a native file ([`FileSource`]), on bytes in memory ([`BytesSource`])
//! and in a browser worker, where the WebAssembly binding supplies a `readAt(offset, length)`
//! callback.

use std::io;

/// Positional reads from a slide file of a known size.
pub trait SlideSource {
    /// The file's size in bytes.
    fn size(&self) -> u64;

    /// Reads exactly `length` bytes starting at `offset`. A read past the end is an error
    /// ([`io::ErrorKind::UnexpectedEof`]).
    fn read_at(&self, offset: u64, length: usize) -> io::Result<Vec<u8>>;
}

impl<T: SlideSource + ?Sized> SlideSource for Box<T> {
    fn size(&self) -> u64 {
        (**self).size()
    }
    fn read_at(&self, offset: u64, length: usize) -> io::Result<Vec<u8>> {
        (**self).read_at(offset, length)
    }
}

impl<T: SlideSource + ?Sized> SlideSource for &T {
    fn size(&self) -> u64 {
        (**self).size()
    }
    fn read_at(&self, offset: u64, length: usize) -> io::Result<Vec<u8>> {
        (**self).read_at(offset, length)
    }
}

pub(crate) fn check_range(size: u64, offset: u64, length: usize) -> io::Result<()> {
    match offset.checked_add(length as u64) {
        Some(end) if end <= size => Ok(()),
        _ => Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            format!("read of {length} bytes at offset {offset} is past the end of the file ({size} bytes)"),
        )),
    }
}

/// A slide held in memory.
pub struct BytesSource {
    bytes: Vec<u8>,
}

impl BytesSource {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self { bytes }
    }
}

impl SlideSource for BytesSource {
    fn size(&self) -> u64 {
        self.bytes.len() as u64
    }
    fn read_at(&self, offset: u64, length: usize) -> io::Result<Vec<u8>> {
        check_range(self.size(), offset, length)?;
        let start = offset as usize;
        Ok(self.bytes[start..start + length].to_vec())
    }
}

/// A slide file on disk, read with positional reads (no shared cursor).
#[cfg(not(target_arch = "wasm32"))]
pub struct FileSource {
    file: std::sync::Mutex<std::fs::File>,
    size: u64,
}

#[cfg(not(target_arch = "wasm32"))]
impl FileSource {
    pub fn open(path: impl AsRef<std::path::Path>) -> io::Result<Self> {
        let file = std::fs::File::open(path)?;
        let size = file.metadata()?.len();
        Ok(Self {
            file: std::sync::Mutex::new(file),
            size,
        })
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl SlideSource for FileSource {
    fn size(&self) -> u64 {
        self.size
    }
    fn read_at(&self, offset: u64, length: usize) -> io::Result<Vec<u8>> {
        use std::io::{Read, Seek, SeekFrom};
        check_range(self.size, offset, length)?;
        let mut buffer = vec![0u8; length];
        let mut file = self
            .file
            .lock()
            .map_err(|_| io::Error::other("slide file lock poisoned"))?;
        file.seek(SeekFrom::Start(offset))?;
        file.read_exact(&mut buffer)?;
        Ok(buffer)
    }
}
