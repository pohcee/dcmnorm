//! TIFF and BigTIFF directory parsing (both byte orders), through a [`SlideSource`].
//!
//! [`TiffFile::open`] reads the header and walks the IFD chain, following SubIFDs (tag 330), and
//! keeps every entry's value. [`TiffImage`] is the view of one IFD a slide reader needs: size,
//! tiling or strips, compression, photometric interpretation, JPEG tables. Nothing here knows
//! about any vendor's format; those readers (and any future TIFF-based one) build on these two
//! types.
//!
//! One TIFF variant is read here because it changes how directories are laid out: Hamamatsu
//! NDPI, a classic TIFF (12-byte entries, 32-bit offsets in them) that grows past 4 GiB. Its
//! header's first-directory offset is 8 bytes, each directory's next-directory offset is 8
//! bytes, and after that pointer come 4 bytes per entry holding the high 32 bits of the entry's
//! value or value offset (an inline LONG with a nonzero high word is a 64-bit value; ASCII values
//! are never inline). A classic TIFF is read this way when its 8-byte first offset points to a
//! directory holding the NDPI format tag (65420), as OpenSlide detects it.

use std::collections::{BTreeMap, HashSet};

use super::source::SlideSource;
use super::SlideError;

pub const TAG_NEW_SUBFILE_TYPE: u16 = 254;
pub const TAG_IMAGE_WIDTH: u16 = 256;
pub const TAG_IMAGE_LENGTH: u16 = 257;
pub const TAG_BITS_PER_SAMPLE: u16 = 258;
pub const TAG_COMPRESSION: u16 = 259;
pub const TAG_PHOTOMETRIC: u16 = 262;
pub const TAG_IMAGE_DESCRIPTION: u16 = 270;
pub const TAG_MAKE: u16 = 271;
pub const TAG_MODEL: u16 = 272;
pub const TAG_STRIP_OFFSETS: u16 = 273;
pub const TAG_SAMPLES_PER_PIXEL: u16 = 277;
pub const TAG_ROWS_PER_STRIP: u16 = 278;
pub const TAG_STRIP_BYTE_COUNTS: u16 = 279;
pub const TAG_X_RESOLUTION: u16 = 282;
pub const TAG_Y_RESOLUTION: u16 = 283;
pub const TAG_PLANAR_CONFIGURATION: u16 = 284;
pub const TAG_RESOLUTION_UNIT: u16 = 296;
pub const TAG_SOFTWARE: u16 = 305;
pub const TAG_DATE_TIME: u16 = 306;
pub const TAG_PREDICTOR: u16 = 317;
pub const TAG_TILE_WIDTH: u16 = 322;
pub const TAG_TILE_LENGTH: u16 = 323;
pub const TAG_TILE_OFFSETS: u16 = 324;
pub const TAG_TILE_BYTE_COUNTS: u16 = 325;
pub const TAG_SUB_IFDS: u16 = 330;
pub const TAG_SAMPLE_FORMAT: u16 = 339;
pub const TAG_JPEG_TABLES: u16 = 347;
pub const TAG_YCBCR_SUBSAMPLING: u16 = 530;
pub const TAG_XMP: u16 = 700;
pub const TAG_ICC_PROFILE: u16 = 34675;
/// Hamamatsu NDPI format flag: present (1) in every NDPI directory.
pub const TAG_NDPI_FORMAT: u16 = 65420;

/// Most IFDs a file may hold (top level and SubIFDs together); a guard against loops and
/// corrupt files.
const MAX_IFDS: usize = 4096;
/// Most entries one IFD may hold.
const MAX_ENTRIES: u64 = 4096;
/// Largest single entry value read (64 MiB): the offset array of a level of 8 million tiles
/// (BigTIFF) fits.
const MAX_VALUE_BYTES: u64 = 64 * 1024 * 1024;
/// Most entry value bytes read from one file, all directories together (256 MiB): a guard
/// against a small file whose many entries point at the same large range.
const MAX_TOTAL_VALUE_BYTES: u64 = 256 * 1024 * 1024;
/// Largest tile or strip read (256 MiB).
const MAX_BLOCK_BYTES: u64 = 256 * 1024 * 1024;

/// One entry's values, widened.
#[derive(Clone, Debug, PartialEq)]
pub enum TiffValue {
    /// BYTE, SBYTE and UNDEFINED.
    Bytes(Vec<u8>),
    /// ASCII, NUL terminators kept.
    Ascii(Vec<u8>),
    /// SHORT, LONG, LONG8, IFD, IFD8.
    Unsigned(Vec<u64>),
    /// SSHORT, SLONG, SLONG8.
    Signed(Vec<i64>),
    /// RATIONAL, SRATIONAL, FLOAT, DOUBLE.
    Float(Vec<f64>),
}

/// One image file directory, with the IFDs its SubIFDs entry points to.
#[derive(Clone, Debug)]
pub struct Ifd {
    /// Byte offset of the directory in the file.
    pub offset: u64,
    pub entries: BTreeMap<u16, TiffValue>,
    pub sub_ifds: Vec<Ifd>,
}

impl Ifd {
    pub fn unsigned(&self, tag: u16) -> Option<u64> {
        self.unsigned_all(tag)
            .and_then(|values| values.first().copied())
    }

    pub fn unsigned_all(&self, tag: u16) -> Option<Vec<u64>> {
        match self.entries.get(&tag)? {
            TiffValue::Unsigned(values) => Some(values.clone()),
            TiffValue::Bytes(values) => Some(values.iter().map(|&v| u64::from(v)).collect()),
            TiffValue::Signed(values) => values.iter().map(|&v| u64::try_from(v).ok()).collect(),
            _ => None,
        }
    }

    pub fn float(&self, tag: u16) -> Option<f64> {
        match self.entries.get(&tag)? {
            TiffValue::Float(values) => values.first().copied(),
            TiffValue::Unsigned(values) => values.first().map(|&v| v as f64),
            TiffValue::Signed(values) => values.first().map(|&v| v as f64),
            _ => None,
        }
    }

    /// An ASCII entry as text (up to the first NUL), invalid UTF-8 replaced.
    pub fn ascii(&self, tag: u16) -> Option<String> {
        let bytes = match self.entries.get(&tag)? {
            TiffValue::Ascii(bytes) | TiffValue::Bytes(bytes) => bytes,
            _ => return None,
        };
        let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
        Some(String::from_utf8_lossy(&bytes[..end]).into_owned())
    }

    pub fn bytes(&self, tag: u16) -> Option<&[u8]> {
        match self.entries.get(&tag)? {
            TiffValue::Bytes(bytes) | TiffValue::Ascii(bytes) => Some(bytes),
            _ => None,
        }
    }

    pub fn description(&self) -> String {
        self.ascii(TAG_IMAGE_DESCRIPTION).unwrap_or_default()
    }
}

/// A parsed TIFF or BigTIFF file's directory tree.
#[derive(Clone, Debug)]
pub struct TiffFile {
    pub big_tiff: bool,
    /// Hamamatsu NDPI layout (64-bit offsets in a classic TIFF; see the module notes).
    pub ndpi: bool,
    pub little_endian: bool,
    /// The top-level IFD chain, in file order.
    pub ifds: Vec<Ifd>,
}

/// Whether `head` starts like a TIFF (classic or BigTIFF, either byte order).
pub fn is_tiff_magic(head: &[u8]) -> bool {
    matches!(
        head.get(0..4),
        Some([b'I', b'I', 42, 0])
            | Some([b'M', b'M', 0, 42])
            | Some([b'I', b'I', 43, 0])
            | Some([b'M', b'M', 0, 43])
    )
}

struct Reader<'a> {
    source: &'a dyn SlideSource,
    little: bool,
    big: bool,
    /// Entry value bytes read so far (see [`MAX_TOTAL_VALUE_BYTES`]).
    value_bytes: std::cell::Cell<u64>,
    ndpi: bool,
}

impl Reader<'_> {
    fn u16(&self, b: &[u8]) -> u16 {
        let a = [b[0], b[1]];
        if self.little {
            u16::from_le_bytes(a)
        } else {
            u16::from_be_bytes(a)
        }
    }
    fn u32(&self, b: &[u8]) -> u32 {
        let a = [b[0], b[1], b[2], b[3]];
        if self.little {
            u32::from_le_bytes(a)
        } else {
            u32::from_be_bytes(a)
        }
    }
    fn u64(&self, b: &[u8]) -> u64 {
        let a: [u8; 8] = b[0..8].try_into().expect("8 bytes");
        if self.little {
            u64::from_le_bytes(a)
        } else {
            u64::from_be_bytes(a)
        }
    }

    fn read(&self, offset: u64, length: usize) -> Result<Vec<u8>, SlideError> {
        self.source
            .read_at(offset, length)
            .map_err(|error| SlideError::Io(format!("reading the TIFF directory: {error}")))
    }

    fn read_ifd(&self, offset: u64) -> Result<(Ifd, u64), SlideError> {
        let (count_size, entry_size, next_size) = if self.big {
            (8, 20, 8)
        } else if self.ndpi {
            (2, 12, 8)
        } else {
            (2, 12, 4)
        };
        let head = self.read(offset, count_size)?;
        let count = if self.big {
            self.u64(&head)
        } else {
            u64::from(self.u16(&head))
        };
        if count > MAX_ENTRIES {
            return Err(SlideError::Format(format!(
                "TIFF directory at offset {offset} claims {count} entries"
            )));
        }
        let body_offset = offset.checked_add(count_size as u64).ok_or_else(|| {
            SlideError::Format(format!("TIFF directory offset {offset} is out of range"))
        })?;
        let body_length = count as usize * entry_size + next_size;
        let body = self.read(body_offset, body_length)?;
        // NDPI: the high 32 bits of every entry's value or offset follow the next pointer.
        let high_words = if self.ndpi {
            let high_offset = body_offset.checked_add(body_length as u64).ok_or_else(|| {
                SlideError::Format(format!("TIFF directory offset {offset} is out of range"))
            })?;
            let bytes = self.read(high_offset, count as usize * 4)?;
            bytes
                .chunks_exact(4)
                .map(|c| u64::from(self.u32(c)))
                .collect()
        } else {
            Vec::new()
        };
        let mut entries = BTreeMap::new();
        for index in 0..count as usize {
            let entry = &body[index * entry_size..(index + 1) * entry_size];
            let tag = self.u16(&entry[0..2]);
            let kind = self.u16(&entry[2..4]);
            let (value_count, inline) = if self.big {
                (self.u64(&entry[4..12]), &entry[12..20])
            } else {
                (u64::from(self.u32(&entry[4..8])), &entry[8..12])
            };
            let Some(size) = type_size(kind) else {
                continue; // an unknown type: skip the entry, as readers are told to
            };
            let total = value_count.saturating_mul(size);
            if total > MAX_VALUE_BYTES {
                return Err(SlideError::Format(format!(
                    "TIFF tag {tag} holds {total} bytes, more than this reader accepts"
                )));
            }
            let high = high_words.get(index).copied().unwrap_or(0);
            let is_inline = total <= inline.len() as u64 && !(self.ndpi && kind == 2);
            if is_inline && high != 0 {
                // NDPI: an inline LONG / SLONG whose high word is set is a 64-bit value
                let low = u64::from(self.u32(inline));
                let value = match kind {
                    4 | 13 if value_count == 1 => TiffValue::Unsigned(vec![low | (high << 32)]),
                    9 if value_count == 1 => TiffValue::Signed(vec![(low | (high << 32)) as i64]),
                    _ => {
                        return Err(SlideError::Format(format!(
                            "NDPI tag {tag} (type {kind}) has a high word but is no single LONG"
                        )))
                    }
                };
                entries.insert(tag, value);
                continue;
            }
            if !is_inline {
                let read = self.value_bytes.get().saturating_add(total);
                if read > MAX_TOTAL_VALUE_BYTES {
                    return Err(SlideError::Format(
                        "the TIFF's directories hold more data than this reader accepts".into(),
                    ));
                }
                self.value_bytes.set(read);
            }
            let raw = if is_inline {
                inline[..total as usize].to_vec()
            } else {
                let at = if self.big {
                    self.u64(inline)
                } else {
                    u64::from(self.u32(inline)) | (high << 32)
                };
                self.read(at, total as usize)?
            };
            entries.insert(tag, self.decode_value(kind, size as usize, &raw));
        }
        let next_bytes = &body[count as usize * entry_size..];
        let next = if self.big || self.ndpi {
            self.u64(next_bytes)
        } else {
            u64::from(self.u32(next_bytes))
        };
        Ok((
            Ifd {
                offset,
                entries,
                sub_ifds: Vec::new(),
            },
            next,
        ))
    }

    /// Whether a directory read the NDPI way at `offset` lists the NDPI format tag. Reads only
    /// the entry headers, so a classic TIFF's bytes taken for an offset cost little.
    fn ndpi_directory_at(&self, offset: u64) -> bool {
        if offset == 0 || offset.saturating_add(2) > self.source.size() {
            return false;
        }
        let Ok(head) = self.read(offset, 2) else {
            return false;
        };
        let count = u64::from(self.u16(&head));
        if count == 0 || count > MAX_ENTRIES {
            return false;
        }
        let Ok(body) = self.read(offset + 2, count as usize * 12) else {
            return false;
        };
        body.chunks_exact(12)
            .any(|entry| self.u16(&entry[0..2]) == TAG_NDPI_FORMAT)
    }

    fn decode_value(&self, kind: u16, size: usize, raw: &[u8]) -> TiffValue {
        let chunks = raw.chunks_exact(size);
        match kind {
            1 | 6 | 7 => TiffValue::Bytes(raw.to_vec()),
            2 => TiffValue::Ascii(raw.to_vec()),
            3 => TiffValue::Unsigned(chunks.map(|c| u64::from(self.u16(c))).collect()),
            4 | 13 => TiffValue::Unsigned(chunks.map(|c| u64::from(self.u32(c))).collect()),
            16 | 18 => TiffValue::Unsigned(chunks.map(|c| self.u64(c)).collect()),
            8 => TiffValue::Signed(chunks.map(|c| i64::from(self.u16(c) as i16)).collect()),
            9 => TiffValue::Signed(chunks.map(|c| i64::from(self.u32(c) as i32)).collect()),
            17 => TiffValue::Signed(chunks.map(|c| self.u64(c) as i64).collect()),
            5 => TiffValue::Float(
                chunks
                    .map(|c| {
                        let (n, d) = (self.u32(&c[0..4]), self.u32(&c[4..8]));
                        if d == 0 {
                            0.0
                        } else {
                            f64::from(n) / f64::from(d)
                        }
                    })
                    .collect(),
            ),
            10 => TiffValue::Float(
                chunks
                    .map(|c| {
                        let (n, d) = (self.u32(&c[0..4]) as i32, self.u32(&c[4..8]) as i32);
                        if d == 0 {
                            0.0
                        } else {
                            f64::from(n) / f64::from(d)
                        }
                    })
                    .collect(),
            ),
            11 => TiffValue::Float(
                chunks
                    .map(|c| f64::from(f32::from_bits(self.u32(c))))
                    .collect(),
            ),
            12 => TiffValue::Float(chunks.map(|c| f64::from_bits(self.u64(c))).collect()),
            _ => TiffValue::Bytes(raw.to_vec()),
        }
    }
}

fn type_size(kind: u16) -> Option<u64> {
    Some(match kind {
        1 | 2 | 6 | 7 => 1,
        3 | 8 => 2,
        4 | 9 | 11 | 13 => 4,
        5 | 10 | 12 | 16 | 17 | 18 => 8,
        _ => return None,
    })
}

impl TiffFile {
    /// Reads the header and every IFD (top-level chain and SubIFDs).
    pub fn open(source: &dyn SlideSource) -> Result<Self, SlideError> {
        let size = source.size();
        if size < 8 {
            return Err(SlideError::NotASlide(
                "the file is too small to be a TIFF".into(),
            ));
        }
        let head = source
            .read_at(0, 16.min(size as usize))
            .map_err(|error| SlideError::Io(error.to_string()))?;
        if !is_tiff_magic(&head) {
            return Err(SlideError::NotASlide("not a TIFF file".into()));
        }
        let little = head[0] == b'I';
        let mut reader = Reader {
            source,
            little,
            big: false,
            value_bytes: std::cell::Cell::new(0),
            ndpi: false,
        };
        let version = reader.u16(&head[2..4]);
        reader.big = version == 43;
        let first = if reader.big {
            if head.len() < 16 || reader.u16(&head[4..6]) != 8 {
                return Err(SlideError::Format("unsupported BigTIFF header".into()));
            }
            reader.u64(&head[8..16])
        } else {
            // NDPI: the first offset is 8 bytes; taken so only when it leads to an NDPI directory
            let wide = (head.len() >= 12).then(|| reader.u64(&head[4..12]));
            match wide {
                Some(offset) if reader.ndpi_directory_at(offset) => {
                    reader.ndpi = true;
                    offset
                }
                _ => u64::from(reader.u32(&head[4..8])),
            }
        };
        let ifds = match read_chain(&reader, first) {
            Err(_) if reader.ndpi => {
                // an NDPI-tagged directory in a file not laid out the NDPI way: read it classic
                reader.ndpi = false;
                read_chain(&reader, first & 0xFFFF_FFFF)?
            }
            other => other?,
        };
        if ifds.is_empty() {
            return Err(SlideError::Format("the TIFF has no image directory".into()));
        }
        Ok(Self {
            big_tiff: reader.big,
            ndpi: reader.ndpi,
            little_endian: little,
            ifds,
        })
    }
}

/// The top-level directory chain from `first`, SubIFDs included.
fn read_chain(reader: &Reader<'_>, first: u64) -> Result<Vec<Ifd>, SlideError> {
    let mut seen = HashSet::new();
    let mut ifds = Vec::new();
    let mut next = first;
    while next != 0 {
        if !seen.insert(next) || seen.len() > MAX_IFDS {
            return Err(SlideError::Format("the TIFF directory chain loops".into()));
        }
        let (mut ifd, following) = reader.read_ifd(next)?;
        read_sub_ifds(reader, &mut ifd, &mut seen, 0)?;
        ifds.push(ifd);
        next = following;
    }
    Ok(ifds)
}

fn read_sub_ifds(
    reader: &Reader<'_>,
    ifd: &mut Ifd,
    seen: &mut HashSet<u64>,
    depth: usize,
) -> Result<(), SlideError> {
    if depth > 4 {
        return Ok(());
    }
    let Some(offsets) = ifd.unsigned_all(TAG_SUB_IFDS) else {
        return Ok(());
    };
    for offset in offsets {
        if offset == 0 || !seen.insert(offset) || seen.len() > MAX_IFDS {
            continue;
        }
        let (mut sub, _) = reader.read_ifd(offset)?;
        read_sub_ifds(reader, &mut sub, seen, depth + 1)?;
        ifd.sub_ifds.push(sub);
    }
    Ok(())
}

/// TIFF compression schemes this reader handles.
pub const COMPRESSION_NONE: u16 = 1;
pub const COMPRESSION_LZW: u16 = 5;
pub const COMPRESSION_OLD_JPEG: u16 = 6;
pub const COMPRESSION_JPEG: u16 = 7;
pub const COMPRESSION_ADOBE_DEFLATE: u16 = 8;
pub const COMPRESSION_PACKBITS: u16 = 32773;
pub const COMPRESSION_DEFLATE: u16 = 32946;
/// Aperio JPEG 2000, YCbCr components (no MCT in the codestream).
pub const COMPRESSION_APERIO_J2K_YCBCR: u16 = 33003;
/// Aperio JPEG 2000, RGB components.
pub const COMPRESSION_APERIO_J2K_RGB: u16 = 33005;
/// JPEG 2000 as other writers tag it.
pub const COMPRESSION_JPEG2000: u16 = 34712;

/// One IFD as an image: its size, its tiles or strips and how they are coded.
#[derive(Clone, Debug)]
pub struct TiffImage {
    /// Position of the IFD: top-level index, then SubIFD indexes.
    pub path: Vec<usize>,
    pub width: u32,
    pub height: u32,
    /// Tile size; for a stripped image the strip (full width x RowsPerStrip).
    pub tile_width: u32,
    pub tile_height: u32,
    pub tiled: bool,
    /// One per tile (or strip), row-major; with PlanarConfiguration 2 one block per sample.
    pub offsets: Vec<u64>,
    pub byte_counts: Vec<u64>,
    pub compression: u16,
    pub photometric: u16,
    pub samples_per_pixel: u16,
    pub bits_per_sample: u16,
    pub planar_separate: bool,
    pub predictor: u16,
    pub sample_format: u16,
    pub jpeg_tables: Option<Vec<u8>>,
    pub ycbcr_subsampling: (u16, u16),
    pub new_subfile_type: u64,
    pub description: String,
    pub icc_profile: Option<Vec<u8>>,
    /// Set when this image stands for one sample of a multi-sample MINISBLACK image (an
    /// OME-TIFF whose channels are the samples of one directory): only that sample is read, as
    /// a one-sample (MONOCHROME2) image.
    pub channel: Option<u16>,
}

impl TiffImage {
    pub fn from_ifd(ifd: &Ifd, path: Vec<usize>) -> Result<Self, SlideError> {
        let width = ifd.unsigned(TAG_IMAGE_WIDTH).unwrap_or(0);
        let height = ifd.unsigned(TAG_IMAGE_LENGTH).unwrap_or(0);
        if width == 0 || height == 0 || width > u64::from(u32::MAX) || height > u64::from(u32::MAX)
        {
            return Err(SlideError::Format(format!(
                "TIFF image {path:?} has no usable size ({width} x {height})"
            )));
        }
        let (width, height) = (width as u32, height as u32);
        let tiled = ifd.entries.contains_key(&TAG_TILE_WIDTH);
        let (tile_width, tile_height, offsets, byte_counts) = if tiled {
            (
                ifd.unsigned(TAG_TILE_WIDTH)
                    .and_then(|v| u32::try_from(v).ok())
                    .unwrap_or(0),
                ifd.unsigned(TAG_TILE_LENGTH)
                    .and_then(|v| u32::try_from(v).ok())
                    .unwrap_or(0),
                ifd.unsigned_all(TAG_TILE_OFFSETS).unwrap_or_default(),
                ifd.unsigned_all(TAG_TILE_BYTE_COUNTS).unwrap_or_default(),
            )
        } else {
            let rows = ifd
                .unsigned(TAG_ROWS_PER_STRIP)
                .unwrap_or(u64::from(height))
                .min(u64::from(height)) as u32;
            (
                width,
                rows,
                ifd.unsigned_all(TAG_STRIP_OFFSETS).unwrap_or_default(),
                ifd.unsigned_all(TAG_STRIP_BYTE_COUNTS).unwrap_or_default(),
            )
        };
        if tile_width == 0 || tile_height == 0 {
            return Err(SlideError::Format(format!(
                "TIFF image {path:?} has a zero tile size"
            )));
        }
        let samples_per_pixel = ifd.unsigned(TAG_SAMPLES_PER_PIXEL).unwrap_or(1) as u16;
        let planar_separate =
            ifd.unsigned(TAG_PLANAR_CONFIGURATION) == Some(2) && samples_per_pixel > 1;
        // checked: on 32-bit targets (wasm) a corrupt size could wrap the product
        let expected = (width.div_ceil(tile_width) as usize)
            .checked_mul(height.div_ceil(tile_height) as usize)
            .and_then(|tiles| {
                tiles.checked_mul(if planar_separate {
                    samples_per_pixel as usize
                } else {
                    1
                })
            })
            .ok_or_else(|| SlideError::Format(format!("TIFF image {path:?} has too many tiles")))?;
        if offsets.len() < expected || byte_counts.len() < offsets.len().min(expected) {
            return Err(SlideError::Format(format!(
                "TIFF image {path:?} lists {} of its {expected} tile/strip offsets",
                offsets.len().min(byte_counts.len())
            )));
        }
        let subsampling = ifd.unsigned_all(TAG_YCBCR_SUBSAMPLING).unwrap_or_default();
        Ok(Self {
            path,
            width,
            height,
            tile_width,
            tile_height,
            tiled,
            offsets,
            byte_counts,
            compression: ifd.unsigned(TAG_COMPRESSION).unwrap_or(1) as u16,
            photometric: ifd
                .unsigned(TAG_PHOTOMETRIC)
                .unwrap_or(if samples_per_pixel >= 3 { 2 } else { 1 })
                as u16,
            samples_per_pixel,
            bits_per_sample: ifd.unsigned(TAG_BITS_PER_SAMPLE).unwrap_or(1) as u16,
            planar_separate,
            predictor: ifd.unsigned(TAG_PREDICTOR).unwrap_or(1) as u16,
            sample_format: ifd.unsigned(TAG_SAMPLE_FORMAT).unwrap_or(1) as u16,
            jpeg_tables: ifd.bytes(TAG_JPEG_TABLES).map(<[u8]>::to_vec),
            ycbcr_subsampling: (
                subsampling.first().copied().unwrap_or(2) as u16,
                subsampling.get(1).copied().unwrap_or(2) as u16,
            ),
            new_subfile_type: ifd.unsigned(TAG_NEW_SUBFILE_TYPE).unwrap_or(0),
            description: ifd.description(),
            icc_profile: ifd.bytes(TAG_ICC_PROFILE).map(<[u8]>::to_vec),
            channel: None,
        })
    }

    pub fn tiles_across(&self) -> u32 {
        self.width.div_ceil(self.tile_width)
    }

    pub fn tiles_down(&self) -> u32 {
        self.height.div_ceil(self.tile_height)
    }

    /// Index into `offsets` of tile (column, row) of sample plane `plane` (0 unless planar).
    pub fn tile_index(&self, column: u32, row: u32, plane: u16) -> Option<usize> {
        if column >= self.tiles_across() || row >= self.tiles_down() {
            return None;
        }
        let per_plane = self.tiles_across() as usize * self.tiles_down() as usize;
        Some(
            plane as usize * per_plane
                + row as usize * self.tiles_across() as usize
                + column as usize,
        )
    }

    /// The sample plane a tile's data is read from: the channel's plane when the image is one
    /// channel of a planar (PlanarConfiguration 2) image, else 0.
    pub fn data_plane(&self) -> u16 {
        match self.channel {
            Some(channel) if self.planar_separate => channel,
            _ => 0,
        }
    }

    /// Whether the tile at `index` has no data (offset or byte count 0): a sparse TIFF.
    pub fn tile_missing(&self, index: usize) -> bool {
        self.offsets.get(index).copied().unwrap_or(0) == 0
            || self.byte_counts.get(index).copied().unwrap_or(0) == 0
    }

    /// The stored (still compressed) bytes of the tile or strip at `index`.
    pub fn read_block(
        &self,
        source: &dyn SlideSource,
        index: usize,
    ) -> Result<Vec<u8>, SlideError> {
        let (offset, count) = (
            self.offsets.get(index).copied().unwrap_or(0),
            self.byte_counts.get(index).copied().unwrap_or(0),
        );
        if offset == 0 || count == 0 {
            return Err(SlideError::MissingTile);
        }
        if count > MAX_BLOCK_BYTES {
            return Err(SlideError::Format(format!(
                "tile {index} claims {count} bytes"
            )));
        }
        source
            .read_at(offset, count as usize)
            .map_err(|error| SlideError::Io(format!("reading tile {index}: {error}")))
    }

    /// Rows held by strip/tile row `row` (the last one may be short for a strip).
    pub fn block_rows(&self, row: u32) -> u32 {
        if self.tiled {
            self.tile_height
        } else {
            self.tile_height.min(self.height - row * self.tile_height)
        }
    }
}
