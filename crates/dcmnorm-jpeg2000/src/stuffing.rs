//! Packet headers whose stuffed bits aren't zero.
//!
//! After a byte `FF` in a packet header follows a byte whose first bit carries nothing and must be 0 (T.800 B.10.1).
//! Some encoders write that byte as `80` where the header ends with it. The image is whole, and other decoders ignore
//! the bit, but `j2k` takes it for damage and refuses the image. [`corrected`] clears such bits.
//!
//! The same bytes are ordinary in the packets' data, so the headers have to be read to find them. That also gives the
//! proof that nothing else is wrong: with every packet read, the last one of each tile ends exactly where the tile's
//! data does. A codestream that is cut short or damaged elsewhere doesn't get there, and stays as it is.

use std::borrow::Cow;

use crate::codestream::locate;

/// More components than any DICOM image has: a limit on the work for a header that can't be true.
const MAX_COMPONENTS: usize = 64;
/// Likewise for the code-blocks of a tile.
const MAX_CODE_BLOCKS: u64 = 1 << 22;
const MAX_ZERO_PLANES: u32 = 255;

/// Code-block styles that split a contribution into several lengths, or change its coder. Not read here.
const STYLES_NOT_READ: u8 = 0x01 | 0x04 | 0x40;

/// `fragment` (raw or a JP2 file) with every stuffed bit of its packet headers 0. `None` if there is nothing to
/// correct, or if it can't be proven that nothing else is wrong.
pub(crate) fn corrected(fragment: &[u8]) -> Option<Vec<u8>> {
    let codestream = locate(fragment)?.codestream;
    let start = codestream.as_ptr() as usize - fragment.as_ptr() as usize;
    let wrong: Vec<usize> = stuffed_bytes(codestream)?
        .into_iter()
        .filter(|&at| codestream[at] & 0x80 != 0)
        .collect();
    if wrong.is_empty() {
        return None;
    }
    let mut out = fragment.to_vec();
    for &at in &wrong {
        out[start + at] &= 0x7F;
    }
    tracing::warn!(
        "{} stuffed bit(s) in the packet headers of the JPEG 2000 codestream aren't zero; nothing is missing, so it is decoded as if they were",
        wrong.len()
    );
    Some(out)
}

/// What `read` makes of `fragment`, or of the [`corrected`] one if it refuses that.
pub(crate) fn or_corrected<T, E>(
    fragment: Cow<'_, [u8]>,
    mut read: impl FnMut(&[u8]) -> Result<T, E>,
) -> Result<T, E> {
    read(&fragment).or_else(|error| match corrected(&fragment) {
        Some(corrected) => read(&corrected).map_err(|_| error),
        None => Err(error),
    })
}

/// Where the bytes with a stuffed bit are in a raw codestream. `None` unless every packet header could be read and the
/// packets fill each tile's data exactly.
fn stuffed_bytes(codestream: &[u8]) -> Option<Vec<usize>> {
    let (image, tiles) = read_structure(codestream)?;
    let mut found = Vec::new();
    for (index, parts) in tiles.iter().enumerate() {
        // Packets don't cross from one tile-part to the next, but which tile-part holds how many isn't said.
        let data: Vec<u8> = parts
            .iter()
            .flat_map(|part| &codestream[part.clone()])
            .copied()
            .collect();
        for at in stuffed_in_tile(&image, index as u32, &data)? {
            let mut left = at;
            let part = parts.iter().find(|part| {
                let inside = left < part.len();
                if !inside {
                    left -= part.len();
                }
                inside
            })?;
            found.push(part.start + left);
        }
    }
    Some(found)
}

#[derive(Clone)]
struct Coding {
    levels: u32,
    /// Exponents of the code-blocks' width and height.
    block: (u32, u32),
    /// Those of the precincts, for each resolution level.
    precincts: Vec<(u32, u32)>,
}

struct Component {
    /// XRsiz and YRsiz.
    step: (u32, u32),
    coding: Coding,
}

struct Image {
    /// Left, top, right and bottom, on the reference grid.
    area: [u32; 4],
    tile: (u32, u32),
    tile_origin: (u32, u32),
    tiles_across: u32,
    sop: bool,
    eph: bool,
    progression: u8,
    layers: u32,
    components: Vec<Component>,
}

fn u16_at(data: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes(data.get(at..at + 2)?.try_into().ok()?))
}

fn u32_at(data: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?))
}

/// The part of COD and COC that both have (SPcod, SPcoc).
fn read_coding(own_precincts: bool, data: &[u8]) -> Option<Coding> {
    let &[levels, width, height, style, _transform, ref sizes @ ..] = data else {
        return None;
    };
    if levels > 32 || width > 8 || height > 8 || style & STYLES_NOT_READ != 0 {
        return None;
    }
    let precincts = if own_precincts {
        let sizes = sizes.get(..usize::from(levels) + 1)?;
        let pair = |&size: &u8| (u32::from(size & 15), u32::from(size >> 4));
        sizes.iter().map(pair).collect()
    } else {
        vec![(15, 15); usize::from(levels) + 1]
    };
    Some(Coding {
        levels: u32::from(levels),
        block: (u32::from(width) + 2, u32::from(height) + 2),
        precincts,
    })
}

/// The main header, and where the data of each tile's tile-parts is.
fn read_structure(data: &[u8]) -> Option<(Image, Vec<Vec<std::ops::Range<usize>>>)> {
    let siz = crate::codestream::read_siz(data)?;
    let field = |index: usize| u32_at(data, 8 + 4 * index);
    let area = [field(2)?, field(3)?, field(0)?, field(1)?];
    let (tile, tile_origin) = ((field(4)?, field(5)?), (field(6)?, field(7)?));
    let count = siz.precisions.len();
    if count > MAX_COMPONENTS || tile.0 == 0 || tile.1 == 0 {
        return None;
    }
    let tiles_across = area[2].checked_sub(tile_origin.0)?.div_ceil(tile.0);
    let tiles_down = area[3].checked_sub(tile_origin.1)?.div_ceil(tile.1);
    let tile_count = tiles_across.checked_mul(tiles_down)?;
    if tile_count == 0 || tile_count > 65535 || tile_origin.0 > area[0] || tile_origin.1 > area[1] {
        return None;
    }

    let mut general: Option<(u8, u8, u32, Coding)> = None;
    let mut own: Vec<Option<Coding>> = vec![None; count];
    let mut pos = 2;
    loop {
        let marker = data.get(pos..pos + 2)?;
        if marker == [0xFF, 0x90] {
            break;
        }
        let length = usize::from(u16_at(data, pos + 2)?);
        let segment = data.get(pos + 4..pos + 2 + length)?;
        match marker {
            [0xFF, 0x52] => {
                let &[style, progression, high, low, _mct, ref rest @ ..] = segment else {
                    return None;
                };
                let layers = u32::from(u16::from_be_bytes([high, low]));
                let coding = read_coding(style & 1 != 0, rest)?;
                general = Some((style, progression, layers, coding));
            }
            [0xFF, 0x53] => {
                // Ccoc has two bytes in an image of 257 components or more.
                let &[component, style, ref rest @ ..] = segment else {
                    return None;
                };
                *own.get_mut(usize::from(component))? = Some(read_coding(style & 1 != 0, rest)?);
            }
            // POC and PPM: another order, and headers that are elsewhere.
            [0xFF, 0x5F | 0x60] => return None,
            [0xFF, _] => {}
            _ => return None,
        }
        pos += 2 + length;
    }
    let (style, progression, layers, coding) = general?;
    let mut components = Vec::with_capacity(count);
    for (index, own) in own.into_iter().enumerate() {
        let step = data.get(42 + 3 * index + 1..42 + 3 * index + 3)?;
        if step[0] == 0 || step[1] == 0 {
            return None;
        }
        components.push(Component {
            step: (u32::from(step[0]), u32::from(step[1])),
            coding: own.unwrap_or_else(|| coding.clone()),
        });
    }

    let mut tiles = vec![Vec::new(); tile_count as usize];
    while data.get(pos..pos + 2)? == [0xFF, 0x90] {
        let index = usize::from(u16_at(data, pos + 4)?);
        let length = u32_at(data, pos + 6)? as usize;
        let end = pos.checked_add(length).filter(|&end| end <= data.len())?;
        let mut at = pos + 12;
        while data.get(at..at + 2)? != [0xFF, 0x93] {
            // COD, COC, POC and PPT: as above, for this tile.
            if matches!(data[at..at + 2], [0xFF, 0x52 | 0x53 | 0x5F | 0x61]) || data[at] != 0xFF {
                return None;
            }
            at += 2 + usize::from(u16_at(data, at + 2)?);
        }
        if at + 2 > end {
            return None;
        }
        tiles.get_mut(index)?.push(at + 2..end);
        pos = end;
    }
    if data.get(pos..pos + 2)? != [0xFF, 0xD9] {
        return None;
    }
    let image = Image {
        area,
        tile,
        tile_origin,
        tiles_across,
        sop: style & 2 != 0,
        eph: style & 4 != 0,
        progression,
        layers,
        components,
    };
    Some((image, tiles))
}

/// The code-blocks of one sub-band in one precinct.
struct Band {
    across: u32,
    down: u32,
    inclusion: Tree,
    zero_planes: Tree,
    /// Lblock of each code-block, or 0 before its first inclusion.
    lblock: Vec<u32>,
}

/// One resolution level of one component of a tile.
struct Resolution {
    level: u32,
    component: usize,
    precincts: Vec<Vec<Band>>,
}

fn stuffed_in_tile(image: &Image, index: u32, data: &[u8]) -> Option<Vec<usize>> {
    let mut resolutions = resolutions(image, index)?;
    let mut bits = Bits::new(data);
    let one_precinct = resolutions.iter().all(|r| r.precincts.len() == 1);
    match image.progression {
        // Layer, resolution, component, position.
        0 => {
            resolutions.sort_by_key(|r| (r.level, r.component));
            for layer in 0..image.layers {
                for resolution in &mut resolutions {
                    for precinct in &mut resolution.precincts {
                        read_packet(image, precinct, layer, &mut bits)?;
                    }
                }
            }
        }
        // Resolution, layer, component, position.
        1 => {
            resolutions.sort_by_key(|r| (r.level, r.component));
            for same_level in resolutions.chunk_by_mut(|a, b| a.level == b.level) {
                for layer in 0..image.layers {
                    for resolution in &mut *same_level {
                        for precinct in &mut resolution.precincts {
                            read_packet(image, precinct, layer, &mut bits)?;
                        }
                    }
                }
            }
        }
        // By position: all start at the tile's corner, so with one precinct each the rest of the order is what counts.
        order @ 2..=4 if one_precinct => {
            resolutions.sort_by_key(|r| match order {
                2 => (r.level as usize, r.component),
                _ => (r.component, r.level as usize),
            });
            for resolution in &mut resolutions {
                for layer in 0..image.layers {
                    read_packet(image, &mut resolution.precincts[0], layer, &mut bits)?;
                }
            }
        }
        _ => return None,
    }
    (bits.next == data.len()).then_some(bits.stuffed)
}

/// The resolution levels of a tile that have packets (T.800 B.5 to B.7).
fn resolutions(image: &Image, index: u32) -> Option<Vec<Resolution>> {
    let (column, row) = (index % image.tiles_across, index / image.tiles_across);
    // The tile on the reference grid.
    let edge = |origin: u32, size: u32, number: u32, low: u32, high: u32| {
        let at = u64::from(origin) + u64::from(size) * u64::from(number);
        at.clamp(u64::from(low), u64::from(high))
    };
    let [left, top, right, bottom] = image.area;
    let x = |number| edge(image.tile_origin.0, image.tile.0, number, left, right);
    let y = |number| edge(image.tile_origin.1, image.tile.1, number, top, bottom);
    let tile = [x(column), y(row), x(column + 1), y(row + 1)];

    let mut out = Vec::new();
    let mut code_blocks = 0;
    for (component, of) in image.components.iter().enumerate() {
        let steps = [of.step.0, of.step.1, of.step.0, of.step.1];
        let mut area = [0u64; 4];
        for side in 0..4 {
            area[side] = tile[side].div_ceil(u64::from(steps[side]));
        }
        let levels = of.coding.levels;
        for level in 0..=levels {
            let scaled = area.map(|edge| edge.div_ceil(1 << (levels - level)));
            if scaled[0] >= scaled[2] || scaled[1] >= scaled[3] {
                continue;
            }
            let (width, height) = of.coding.precincts[level as usize];
            let first = (scaled[0] >> width, scaled[1] >> height);
            let last = (
                scaled[2].div_ceil(1 << width),
                scaled[3].div_ceil(1 << height),
            );
            // The three sub-bands of a higher level have half its size, and so have the precincts in them.
            let (bands, depth, half): (&[(u64, u64)], _, _) = if level == 0 {
                (&[(0, 0)], levels, 0)
            } else {
                (&[(1, 0), (0, 1), (1, 1)], levels - level + 1, 1)
            };
            let precinct = (width.checked_sub(half)?, height.checked_sub(half)?);
            let block = (
                of.coding.block.0.min(precinct.0),
                of.coding.block.1.min(precinct.1),
            );
            let mut precincts = Vec::new();
            for down in first.1..last.1 {
                for across in first.0..last.0 {
                    let mut of_precinct = Vec::with_capacity(bands.len());
                    for &(odd_x, odd_y) in bands {
                        let shift = |odd: u64| if depth == 0 { 0 } else { odd << (depth - 1) };
                        let along =
                            |low: u64, high: u64, odd, number: u64, size: u32, block: u32| {
                                let edge = |edge: u64| {
                                    edge.saturating_sub(shift(odd)).div_ceil(1 << depth)
                                };
                                let from = edge(low).max(number << size);
                                let to = edge(high).min((number + 1) << size);
                                if from < to {
                                    to.div_ceil(1 << block) - (from >> block)
                                } else {
                                    0
                                }
                            };
                        let wide = along(area[0], area[2], odd_x, across, precinct.0, block.0);
                        let high = along(area[1], area[3], odd_y, down, precinct.1, block.1);
                        // One more, so that empty precincts count too.
                        code_blocks += wide * high + 1;
                        if code_blocks > MAX_CODE_BLOCKS {
                            return None;
                        }
                        of_precinct.push(Band::new(wide as u32, high as u32));
                    }
                    precincts.push(of_precinct);
                }
            }
            out.push(Resolution {
                level,
                component,
                precincts,
            });
        }
    }
    Some(out)
}

/// Reads one packet's header (B.10) and passes over its data.
fn read_packet(image: &Image, precinct: &mut [Band], layer: u32, bits: &mut Bits) -> Option<()> {
    if image.sop && bits.data.get(bits.next..bits.next + 2) == Some(&[0xFF, 0x91]) {
        bits.next += 6;
    }
    let mut length = 0u64;
    if bits.take(1)? == 1 {
        for band in precinct {
            for row in 0..band.down {
                for column in 0..band.across {
                    length += read_contribution(band, column, row, layer, bits)?;
                }
            }
        }
    }
    bits.end_header()?;
    if image.eph {
        if bits.data.get(bits.next..bits.next + 2)? != [0xFF, 0x92] {
            return None;
        }
        bits.next += 2;
    }
    let left = (bits.data.len() - bits.next) as u64;
    (length <= left).then(|| bits.next += length as usize)
}

/// How many bytes the packet has of a code-block.
fn read_contribution(
    band: &mut Band,
    column: u32,
    row: u32,
    layer: u32,
    bits: &mut Bits,
) -> Option<u64> {
    let index = (row * band.across + column) as usize;
    let included = if band.lblock[index] != 0 {
        bits.take(1)? == 1
    } else {
        band.inclusion.is_below(column, row, layer + 1, bits)?
    };
    if !included {
        return Some(0);
    }
    if band.lblock[index] == 0 {
        if !band
            .zero_planes
            .is_below(column, row, MAX_ZERO_PLANES, bits)?
        {
            return None;
        }
        band.lblock[index] = 3;
    }
    // The number of coding passes (Table B.4): bits, and the number for 0. All ones lead on to the next.
    let mut passes = 0;
    for (count, base) in [(1, 1), (1, 2), (2, 3), (5, 6), (7, 37)] {
        let number = bits.take(count)?;
        passes = number + base;
        if number != (1 << count) - 1 {
            break;
        }
    }
    while bits.take(1)? == 1 {
        band.lblock[index] += 1;
    }
    let width = band.lblock[index] + passes.ilog2();
    (width <= 32).then(|| bits.take(width).map(u64::from))?
}

impl Band {
    fn new(across: u32, down: u32) -> Self {
        Self {
            across,
            down,
            inclusion: Tree::new(across, down),
            zero_planes: Tree::new(across, down),
            lblock: vec![0; (across * down) as usize],
        }
    }
}

/// A tag tree (B.10.2): its levels from the leaves to the root, each with its width and nodes.
struct Tree(Vec<(u32, Vec<Node>)>);

#[derive(Clone, Copy, Default)]
struct Node {
    /// The value is at least this ...
    least: u32,
    /// ... and this it is.
    known: bool,
}

impl Tree {
    fn new(mut across: u32, mut down: u32) -> Self {
        let mut levels = Vec::new();
        while across > 0 && down > 0 {
            levels.push((across, vec![Node::default(); (across * down) as usize]));
            if across * down == 1 {
                break;
            }
            (across, down) = (across.div_ceil(2), down.div_ceil(2));
        }
        Self(levels)
    }

    fn is_below(&mut self, column: u32, row: u32, limit: u32, bits: &mut Bits) -> Option<bool> {
        let mut least = 0;
        let mut below = false;
        for (level, (across, nodes)) in self.0.iter_mut().enumerate().rev() {
            let node = &mut nodes[((row >> level) * *across + (column >> level)) as usize];
            node.least = node.least.max(least);
            while !node.known && node.least < limit {
                if bits.take(1)? == 1 {
                    node.known = true;
                } else {
                    node.least += 1;
                }
            }
            least = node.least;
            below = node.known && node.least < limit;
        }
        Some(below)
    }
}

/// The bits of packet headers (B.10.1), whatever the stuffed ones are.
struct Bits<'a> {
    data: &'a [u8],
    next: usize,
    held: u8,
    left: u32,
    /// Where the bytes with a stuffed bit are.
    stuffed: Vec<usize>,
}

impl<'a> Bits<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            next: 0,
            held: 0,
            left: 0,
            stuffed: Vec::new(),
        }
    }

    fn next_byte(&mut self) -> Option<()> {
        let after_ff = self.held == 0xFF;
        self.held = *self.data.get(self.next)?;
        self.left = 8;
        if after_ff {
            self.stuffed.push(self.next);
            self.left = 7;
        }
        self.next += 1;
        Some(())
    }

    fn take(&mut self, count: u32) -> Option<u32> {
        let mut value = 0;
        for _ in 0..count {
            if self.left == 0 {
                self.next_byte()?;
            }
            self.left -= 1;
            value = value << 1 | u32::from(self.held >> self.left & 1);
        }
        Some(value)
    }

    /// A header doesn't end with `FF`: the byte with the stuffed bit is still part of it.
    fn end_header(&mut self) -> Option<()> {
        if self.held == 0xFF {
            self.next_byte()?;
        }
        (self.held, self.left) = (0, 0);
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codestream::{defect, Defect};
    use crate::htj2k::{decode, decode_into};

    /// Synthetic: a slope with noise, whose code-blocks differ in their lengths.
    fn picture(width: usize, height: usize, components: usize) -> Vec<u8> {
        let mut state = 0x2545_F491u32;
        (0..width * height * components)
            .map(|index| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                let (row, column) = (index / components / width, index / components % width);
                (row / 4 + column / 8 + (state as usize % (3 + row / 16))) as u8
            })
            .collect()
    }

    fn encoded(lossless: bool) -> Vec<u8> {
        let (width, height) = (512, 384);
        let data = picture(width, height, 3);
        let (width, height) = (width as u32, height as u32);
        crate::classic::encode(&data, width, height, 3, 8, false, lossless, 4.0).unwrap()
    }

    /// Every sample has a stuffed bit set in each place in turn: the decoder refuses that, and it is corrected.
    #[test]
    fn a_stuffed_bit_that_is_not_zero_is_no_damage() {
        for (name, whole) in [
            ("lossless", encoded(true)),
            ("lossy", encoded(false)),
            (
                "50 layers",
                include_bytes!("testdata/lrcp-50-layers.j2k").to_vec(),
            ),
            (
                "12 tile-parts",
                include_bytes!("testdata/lrcp-12-tile-parts.j2k").to_vec(),
            ),
        ] {
            let places = stuffed_bytes(&whole).unwrap_or_else(|| panic!("{name}: not read"));
            assert_eq!(corrected(&whole), None, "{name}: nothing to correct");
            let samples = decode(&whole).unwrap();
            let mut all = whole.clone();
            for &at in &places {
                assert_eq!((whole[at - 1], whole[at] & 0x80), (0xFF, 0), "{name}");
                all[at] |= 0x80;
            }
            println!("{name}: {} stuffed bits", places.len());
            if places.is_empty() {
                continue;
            }
            for stream in [&all, &{
                let mut one = whole.clone();
                one[places[places.len() / 2]] |= 0x80;
                one
            }] {
                assert_eq!(corrected(stream).as_ref(), Some(&whole), "{name}");
                assert_eq!(decode(stream).unwrap(), samples, "{name}");
                assert_eq!(defect(stream), None, "{name}");
                let first = &samples.components[0];
                let bytes = if first.precision > 8 { 2 } else { 1 };
                let (width, height) = (first.width, first.height);
                let count = samples.components.len();
                let mut out = vec![0; first.data.len() * count * bytes as usize];
                decode_into(stream, &mut out, bytes, count as u16, width, height).unwrap();
                let mut expected = vec![0; out.len()];
                decode_into(&whole, &mut expected, bytes, count as u16, width, height).unwrap();
                assert!(out == expected, "{name}");
            }
        }
    }

    #[test]
    fn one_in_a_jp2_file_and_without_an_end_marker() {
        let whole = encoded(true);
        let samples = decode(&whole).unwrap();
        let place = stuffed_bytes(&whole).unwrap()[0];
        let mut stream = whole.clone();
        stream[place] |= 0x80;
        assert_eq!(decode(&stream[..stream.len() - 2]).unwrap(), samples);

        let mut file = crate::codestream::JP2_SIGNATURE.to_vec();
        file.extend_from_slice(b"\0\0\0\x14ftypjp2 \0\0\0\0jp2 ");
        file.extend_from_slice(&((stream.len() + 8) as u32).to_be_bytes());
        file.extend_from_slice(b"jp2c");
        let start = file.len();
        file.extend_from_slice(&stream);
        assert_eq!(corrected(&file).unwrap()[start..], whole);
    }

    /// Data that is missing or damaged is never taken for this fault.
    #[test]
    fn what_is_cut_short_stays_refused() {
        let mut stream = encoded(true);
        for place in stuffed_bytes(&stream).unwrap() {
            stream[place] |= 0x80;
        }
        let end = stream.len() - 2;
        let sot = stream.windows(2).position(|m| m == [0xFF, 0x90]).unwrap();
        for cut in [1, 2, 3, 100, end / 3, end / 2, end - sot - 20] {
            // The end marker is there and the tile-part says the new length: only the packets tell.
            let mut short = [&stream[..end - cut], &[0xFF, 0xD9]].concat();
            let length = (end - cut - sot) as u32;
            short[sot + 6..sot + 10].copy_from_slice(&length.to_be_bytes());
            assert_eq!(corrected(&short), None, "{cut} bytes less");
            decode(&short).expect_err("refused");
            assert_eq!(defect(&short), Some(Defect::CompletenessUnknown), "{cut}");
            // Without the new length.
            let short = [&stream[..end - cut], &[0xFF, 0xD9]].concat();
            assert_eq!(corrected(&short), None, "{cut} bytes less");
        }
        // A byte more or less among the data.
        let mut more = stream.clone();
        more.insert(end / 2, 0);
        more[sot + 6..sot + 10].copy_from_slice(&((end + 1 - sot) as u32).to_be_bytes());
        assert_eq!(corrected(&more), None);
    }

    /// Anything may be in a file: no panic, and no endless work.
    #[test]
    fn any_bytes_are_read_or_refused() {
        let whole = include_bytes!("testdata/lrcp-12-tile-parts.j2k");
        for at in 0..whole.len().min(600) {
            for value in [0x00, 0x01, 0x7F, 0x80, 0xFF] {
                let mut stream = whole.to_vec();
                stream[at] = value;
                let _ = corrected(&stream);
            }
        }
        for cut in (0..whole.len()).step_by(7) {
            let _ = corrected(&whole[..cut]);
        }
    }

    /// Not run by itself: `DCMNORM_J2K_DIR` names a folder of whole codestreams, to compare this reader with a
    /// decoder's.
    #[test]
    #[ignore]
    fn reads_the_packets_of_a_folder() {
        let folder = std::env::var("DCMNORM_J2K_DIR").unwrap();
        for entry in std::fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            let data = std::fs::read(&path).unwrap();
            let read = stuffed_bytes(&data).map(|places| {
                let set = places.iter().filter(|&&at| data[at] & 0x80 != 0).count();
                (places.len(), set)
            });
            println!("{read:?} {:?} {}", defect(&data), path.display());
        }
    }
}
