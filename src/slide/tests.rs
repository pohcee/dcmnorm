//! Slide reading and conversion, on synthetic files written by `test_support` (no slide files
//! are checked in). Each format's test checks the layout, tile bytes, extras and vendor
//! metadata, and that the DICOM conversion describes and renders as the source does.

use std::path::{Path, PathBuf};

use super::codec::{self, *};
use super::test_support::*;
use super::tiff::*;
use super::*;
use crate::dicom_io::{
    describe_wsi_layout_files, generate_uid, render_wsi_files, Region, RenderOutputFormat,
    WsiExtraKind, WsiRenderOptions, WsiTileLayout,
};

fn open_bytes(bytes: Vec<u8>, name: &str) -> Result<Slide, SlideError> {
    open_slide(Box::new(BytesSource::new(bytes)), name)
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dcmnorm-slide-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn convert_to_dir(slide: &Slide, name: &str, encoding: RawTileEncoding) -> (PathBuf, Vec<PathBuf>) {
    convert_with(slide, name, encoding, &[])
}

/// [`convert_to_dir`] with more caller attributes.
fn convert_with(
    slide: &Slide,
    name: &str,
    encoding: RawTileEncoding,
    extra: &[(&str, &str)],
) -> (PathBuf, Vec<PathBuf>) {
    let dir = temp_dir(name);
    let mut sink = DirectorySink::new(&dir).unwrap();
    let uid = generate_uid;
    let mut options = SlideConvertOptions::new(&uid);
    options.raw_encoding = encoding;
    options.attributes = vec![
        ("PatientName".into(), "Test^Slide".into()),
        ("PatientID".into(), "P1".into()),
        ("StudyInstanceUID".into(), "1.2.3.4".into()),
        ("AccessionNumber".into(), "A1".into()),
    ];
    options.attributes.extend(
        extra
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string())),
    );
    let written = convert_slide(slide, &options, &mut sink).unwrap();
    assert_eq!(written.len(), sink.files.len());
    (dir, sink.files)
}

/// Renders the base level of the converted files, whole, as raw samples.
fn render_base(files: &[PathBuf], width: u32, height: u32) -> Vec<u8> {
    let mut options = WsiRenderOptions {
        level: Some(0),
        ..WsiRenderOptions::default()
    };
    options.render.region = Some(Region {
        x: 0,
        y: 0,
        width,
        height,
    });
    let out = render_wsi_files(files, RenderOutputFormat::Raw, &options).unwrap();
    assert_eq!(
        (u32::from(out.frame.width), u32::from(out.frame.height)),
        (width, height)
    );
    out.frame.bytes
}

fn header_of(path: &Path) -> dcmnorm_object::DefaultDicomObject {
    crate::dicom_io::read_dicom_file(path).unwrap()
}

fn text(object: &dcmnorm_object::InMemDicomObject, tag: dcmnorm_core::Tag) -> String {
    object
        .get(tag)
        .and_then(|e| e.to_str().ok())
        .map(|s| s.trim_end_matches(['\0', ' ']).to_string())
        .unwrap_or_default()
}

const APERIO_HEAD: &str = "Aperio Image Library v12.0.0\r\n";

/// An Aperio SVS: two JPEG levels, an LZW thumbnail, an LZW label and a JPEG macro.
fn build_svs(rgb_components: bool, big: bool, little: bool) -> (Vec<u8>, Pixels, Pixels, Pixels) {
    let base = rgb_pattern(600, 400, 0);
    let level1 = halve(&base);
    let thumb = halve(&halve(&base));
    let label = rgb_pattern(120, 80, 3);
    let macro_image = rgb_pattern(200, 80, 5);
    let photometric = if rgb_components { 2 } else { 6 };
    let level = |image: &Pixels, description: String| {
        let (tables, tiles) = jpeg_tiles(image, 256, rgb_components);
        let mut entries = tiled_entries(
            image.width,
            image.height,
            256,
            COMPRESSION_JPEG,
            photometric,
            3,
            8,
        );
        entries.push((TAG_JPEG_TABLES, Val::Undefined(tables)));
        entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(description)));
        TestIfd {
            entries,
            blocks: tiles,
            tiled: true,
            sub_ifds: vec![],
        }
    };
    let lzw_strip = |image: &Pixels, description: String| {
        let mut entries = strip_entries(image.width, image.height, COMPRESSION_LZW, 2, 3);
        entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(description)));
        TestIfd {
            entries,
            blocks: vec![Some(lzw_encode(&image.data))],
            tiled: false,
            sub_ifds: vec![],
        }
    };
    let mut macro_entries = strip_entries(
        macro_image.width,
        macro_image.height,
        COMPRESSION_JPEG,
        6,
        3,
    );
    macro_entries.push((
        TAG_IMAGE_DESCRIPTION,
        Val::Ascii(format!("{APERIO_HEAD}macro 200x80")),
    ));
    let ifds = vec![
        level(
            &base,
            format!("{APERIO_HEAD}600x400 [0,0 600x400] (256x256) JPEG/RGB Q=92|AppMag = 20|StripeWidth = 2040|ScanScope ID = SS1234|Filename = label-and-macro|Date = 12/29/21|Time = 09:59:15|MPP = 0.5"),
        ),
        lzw_strip(&thumb, format!("{APERIO_HEAD}600x400 -> 150x100 - |AppMag = 20|MPP = 0.5")),
        level(&level1, format!("{APERIO_HEAD}600x400 -> 300x200 - |AppMag = 20|MPP = 0.5")),
        lzw_strip(&label, format!("{APERIO_HEAD}label 120x80")),
        TestIfd {
            entries: macro_entries,
            blocks: vec![Some(encode_jpeg(&macro_image.data, 200, 80, false))],
            tiled: false,
            sub_ifds: vec![],
        },
    ];
    (write_tiff(&ifds, big, little), base, thumb, label)
}

#[test]
fn aperio_svs_jpeg_levels_extras_and_conversion() {
    let (bytes, base, thumb, label) = build_svs(false, false, true);
    let slide = open_bytes(bytes, "case.svs").unwrap();
    assert_eq!(slide.format, SlideFormat::AperioSvs);
    let json = slide_layout_json(&slide);
    let levels = json["levels"].as_array().unwrap();
    assert_eq!(levels.len(), 2);
    let l0 = &levels[0]["level"];
    assert_eq!(l0["totalColumns"], 600);
    assert_eq!(l0["transferSyntaxUid"], TS_JPEG_BASELINE);
    assert_eq!(l0["photometricInterpretation"], "YBR_FULL_422");
    assert_eq!(l0["pixelSpacingMm"], serde_json::json!([0.0005, 0.0005]));
    assert_eq!(levels[0]["tiles"]["tilesAcross"], 3);
    assert_eq!(levels[0]["tiles"]["tilesDown"], 2);
    assert_eq!(
        levels[1]["level"]["pixelSpacingMm"],
        serde_json::json!([0.001, 0.001])
    );
    assert_eq!(levels[1]["level"]["imageType"][3], "RESAMPLED");
    let kinds: Vec<&str> = json["extras"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["THUMBNAIL", "LABEL", "OVERVIEW"]);
    let vendor = &json["vendor"];
    assert_eq!(vendor["format"], "aperio-svs");
    assert_eq!(vendor["mppX"], 0.5);
    assert_eq!(vendor["objectivePower"], 20.0);
    assert_eq!(vendor["scanner"], "SS1234");
    assert_eq!(vendor["acquisitionDateTime"], "20211229095915");
    assert_eq!(vendor["properties"]["StripeWidth"], "2040");

    // a tile is a complete JPEG of the source tile
    let tile = slide.read_tile(0, 1, 1, 0).unwrap();
    assert_eq!(tile.transfer_syntax_uid, TS_JPEG_BASELINE);
    let (pixels, spp, w, h) = decode_jpeg_pixels(&tile.data, false).unwrap();
    assert_eq!((spp, w, h), (3, 256, 256));
    assert!(mean_abs_diff(&pixels, &tile_of(&base, 1, 1, 256, 256, 1)) < 6.0);
    assert!(slide.read_tile(0, 3, 0, 0).is_err());

    // extras: LZW thumbnail and label exactly, JPEG macro passed through
    let thumbnail = slide.read_extra(0).unwrap();
    assert_eq!(
        thumbnail.pixel_format.transfer_syntax_uid,
        TS_EXPLICIT_VR_LITTLE_ENDIAN
    );
    assert_eq!(thumbnail.data, thumb.data);
    assert_eq!(slide.read_extra(1).unwrap().data, label.data);
    let macro_image = slide.read_extra(2).unwrap();
    assert_eq!(
        macro_image.pixel_format.transfer_syntax_uid,
        TS_JPEG_BASELINE
    );
    assert_eq!((macro_image.columns, macro_image.rows), (200, 80));

    // conversion
    let (dir, files) = convert_to_dir(&slide, "svs", RawTileEncoding::Native);
    let names: Vec<String> = files
        .iter()
        .map(|f| f.file_name().unwrap().to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        names,
        [
            "level-0.dcm",
            "level-1.dcm",
            "thumbnail.dcm",
            "label.dcm",
            "overview.dcm"
        ]
    );
    let layout = describe_wsi_layout_files(&files).unwrap();
    // the THUMBNAIL instance is a (small) level in DICOM
    assert_eq!(layout.levels.len(), 3);
    assert!(layout.skipped.is_empty(), "{:?}", layout.skipped);
    assert_eq!(
        layout.levels[0].tiles,
        WsiTileLayout::Full {
            tiles_across: 3,
            tiles_down: 2
        }
    );
    assert_eq!(
        layout.levels[0].level.pixel_spacing_mm,
        Some([0.0005, 0.0005])
    );
    assert_eq!(layout.levels[0].level.transfer_syntax_uid, TS_JPEG_BASELINE);
    assert_eq!(
        layout
            .extras
            .iter()
            .map(|e| e.kind.clone())
            .collect::<Vec<_>>(),
        [WsiExtraKind::Label, WsiExtraKind::Overview]
    );
    let first = header_of(&files[0]);
    use dcmnorm_dictionary::tags;
    assert_eq!(
        text(&first, tags::SOP_CLASS_UID),
        convert::VL_WHOLE_SLIDE_MICROSCOPY_IMAGE_STORAGE
    );
    assert_eq!(text(&first, tags::PATIENT_NAME), "Test^Slide");
    assert_eq!(text(&first, tags::STUDY_INSTANCE_UID), "1.2.3.4");
    assert_eq!(
        text(&first, tags::IMAGE_TYPE),
        "ORIGINAL\\PRIMARY\\VOLUME\\NONE"
    );
    assert_eq!(text(&first, tags::MANUFACTURER), "Aperio");
    assert_eq!(text(&first, tags::LOSSY_IMAGE_COMPRESSION), "01");
    let series: Vec<String> = files
        .iter()
        .map(|f| text(&header_of(f), tags::SERIES_INSTANCE_UID))
        .collect();
    assert!(series.iter().all(|s| s == &series[0]));
    let rendered = render_base(&files, 600, 400);
    assert!(mean_abs_diff(&rendered, &base.data) < 6.0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn aperio_rgb_jpeg_gets_an_adobe_marker_bigtiff_big_endian() {
    let (bytes, base, _, _) = build_svs(true, true, false);
    let slide = open_bytes(bytes, "rgb.svs").unwrap();
    let layout = slide.layout();
    assert_eq!(layout.levels[0].level.photometric_interpretation, "RGB");
    let tile = slide.read_tile(0, 0, 0, 0).unwrap();
    let info = jpeg_info(&tile.data).unwrap();
    assert!(info.has_adobe);
    // a decoder that knows nothing of TIFF now decodes the samples as RGB
    let (pixels, _, _, _) = decode_jpeg_pixels(&tile.data, false).unwrap();
    assert!(mean_abs_diff(&pixels, &tile_of(&base, 0, 0, 256, 256, 1)) < 4.0);
    let (dir, files) = convert_to_dir(&slide, "svs-rgb", RawTileEncoding::Native);
    let rendered = render_base(&files, 600, 400);
    assert!(mean_abs_diff(&rendered, &base.data) < 4.0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn aperio_jpeg2000_tiles_are_codestreams() {
    let base = rgb_pattern(300, 200, 1);
    let mut tiles = Vec::new();
    for row in 0..base.height.div_ceil(128) {
        for column in 0..base.width.div_ceil(128) {
            let data = tile_of(&base, column, row, 128, 128, 1);
            tiles.push(Some(
                dcmnorm_jpeg2000::classic::encode(&data, 128, 128, 3, 8, false, true, 1.0).unwrap(),
            ));
        }
    }
    let mut entries = tiled_entries(300, 200, 128, COMPRESSION_APERIO_J2K_RGB, 2, 3, 8);
    entries.push((
        TAG_IMAGE_DESCRIPTION,
        Val::Ascii(format!(
            "{APERIO_HEAD}300x200 (128x128) J2K/KDU Q=70|AppMag = 40|MPP = 0.25"
        )),
    ));
    let bytes = write_tiff(
        &[TestIfd {
            entries,
            blocks: tiles,
            tiled: true,
            sub_ifds: vec![],
        }],
        false,
        true,
    );
    let slide = open_bytes(bytes, "j2k.svs").unwrap();
    let level = &slide.layout().levels[0].level;
    assert!(level
        .transfer_syntax_uid
        .starts_with("1.2.840.10008.1.2.4.9"));
    let tile = slide.read_tile(0, 2, 1, 0).unwrap();
    assert_eq!(&tile.data[0..2], &[0xFF, 0x4F]);
    let (dir, files) = convert_to_dir(&slide, "svs-j2k", RawTileEncoding::Native);
    let rendered = render_base(&files, 300, 200);
    assert!(mean_abs_diff(&rendered, &base.data) < 1.0);
    std::fs::remove_dir_all(dir).unwrap();
}

/// A generic pyramidal TIFF: deflate + horizontal predictor base, SubIFD levels, the second
/// level LZW and planar.
fn build_generic(little: bool) -> (Vec<u8>, Pixels) {
    let base = rgb_pattern(520, 300, 2);
    let level1 = halve(&base);
    let deflate = |data: &[u8]| {
        use std::io::Write;
        let mut encoder =
            flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    };
    let predicted = |mut data: Vec<u8>, width: usize| {
        for row in data.chunks_exact_mut(width * 3) {
            for i in (3..row.len()).rev() {
                row[i] = row[i].wrapping_sub(row[i - 3]);
            }
        }
        data
    };
    let mut tiles = Vec::new();
    for row in 0..base.height.div_ceil(128) {
        for column in 0..base.width.div_ceil(128) {
            tiles.push(Some(deflate(&predicted(
                tile_of(&base, column, row, 128, 128, 1),
                128,
            ))));
        }
    }
    let mut entries = tiled_entries(520, 300, 128, COMPRESSION_ADOBE_DEFLATE, 2, 3, 8);
    entries.push((TAG_PREDICTOR, Val::Short(vec![2])));
    entries.push((TAG_X_RESOLUTION, Val::Rational(vec![(20_000, 1)])));
    entries.push((TAG_Y_RESOLUTION, Val::Rational(vec![(20_000, 1)])));
    entries.push((TAG_RESOLUTION_UNIT, Val::Short(vec![3])));
    entries.push((TAG_MAKE, Val::Ascii("Example Scanner Co".into())));
    // planar LZW level
    let mut planar_tiles = Vec::new();
    for plane in 0..3 {
        for row in 0..level1.height.div_ceil(128) {
            for column in 0..level1.width.div_ceil(128) {
                let tile = tile_of(&level1, column, row, 128, 128, 1);
                let plane_bytes: Vec<u8> = tile.chunks_exact(3).map(|p| p[plane]).collect();
                planar_tiles.push(Some(lzw_encode(&plane_bytes)));
            }
        }
    }
    let mut planar_entries =
        tiled_entries(level1.width, level1.height, 128, COMPRESSION_LZW, 2, 3, 8);
    planar_entries.retain(|(tag, _)| *tag != TAG_PLANAR_CONFIGURATION);
    planar_entries.push((TAG_PLANAR_CONFIGURATION, Val::Short(vec![2])));
    planar_entries.push((TAG_NEW_SUBFILE_TYPE, Val::Long(vec![1])));
    let ifd = TestIfd {
        entries,
        blocks: tiles,
        tiled: true,
        sub_ifds: vec![TestIfd {
            entries: planar_entries,
            blocks: planar_tiles,
            tiled: true,
            sub_ifds: vec![],
        }],
    };
    (write_tiff(&[ifd], false, little), base)
}

#[test]
fn generic_tiff_raw_tiles_round_trip_exactly() {
    for little in [true, false] {
        let (bytes, base) = build_generic(little);
        let slide = open_bytes(bytes, "pyramid.tif").unwrap();
        assert_eq!(slide.format, SlideFormat::GenericTiff);
        assert_eq!(slide.levels.len(), 2);
        assert_eq!(slide.vendor.mpp_x, Some(0.5));
        assert_eq!(slide.vendor.vendor.as_deref(), Some("Example Scanner Co"));
        let tile = slide.read_tile(0, 4, 2, 0).unwrap();
        assert_eq!(tile.transfer_syntax_uid, TS_EXPLICIT_VR_LITTLE_ENDIAN);
        assert_eq!(tile.data, tile_of(&base, 4, 2, 128, 128, 1));
        let level1 = halve(&base);
        assert_eq!(
            slide.read_tile(1, 1, 0, 0).unwrap().data,
            tile_of(&level1, 1, 0, 128, 128, 1)
        );
    }
    let (bytes, base) = build_generic(true);
    let slide = open_bytes(bytes, "pyramid.tif").unwrap();
    let (dir, files) = convert_to_dir(&slide, "generic", RawTileEncoding::Native);
    assert_eq!(render_base(&files, 520, 300), base.data);
    let first = header_of(&files[0]);
    assert_eq!(
        text(&first, dcmnorm_dictionary::tags::LOSSY_IMAGE_COMPRESSION),
        "00"
    );
    std::fs::remove_dir_all(dir).unwrap();
    // raw tiles to lossless HTJ2K and JPEG 2000: still exact
    for (encoding, ts) in [
        (RawTileEncoding::Htj2kLossless, "1.2.840.10008.1.2.4.201"),
        (RawTileEncoding::Jpeg2000Lossless, TS_JPEG2000_LOSSLESS),
    ] {
        let (dir, files) = convert_to_dir(&slide, "generic-j2k", encoding);
        let layout = describe_wsi_layout_files(&files).unwrap();
        assert_eq!(layout.levels[0].level.transfer_syntax_uid, ts);
        assert_eq!(render_base(&files, 520, 300), base.data);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn ome_tiff_channels_are_optical_paths() {
    let ch: Vec<Pixels> = vec![grey16_pattern(300, 200, 7), grey16_pattern(300, 200, 13)];
    let channel_ifd = |image: &Pixels, description: Option<String>| {
        let level = |image: &Pixels| {
            let mut tiles = Vec::new();
            for row in 0..image.height.div_ceil(128) {
                for column in 0..image.width.div_ceil(128) {
                    tiles.push(Some(tile_of(image, column, row, 128, 128, 2)));
                }
            }
            (
                tiled_entries(image.width, image.height, 128, COMPRESSION_NONE, 1, 1, 16),
                tiles,
            )
        };
        let (mut entries, blocks) = level(image);
        if let Some(description) = description {
            entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(description)));
        }
        let half = Pixels {
            width: image.width / 2,
            height: image.height / 2,
            samples: 1,
            data: {
                let mut d = Vec::new();
                for y in 0..image.height / 2 {
                    for x in 0..image.width / 2 {
                        let at = ((2 * y * image.width + 2 * x) * 2) as usize;
                        d.extend_from_slice(&image.data[at..at + 2]);
                    }
                }
                d
            },
        };
        let (sub_entries, sub_blocks) = level(&half);
        TestIfd {
            entries,
            blocks,
            tiled: true,
            sub_ifds: vec![TestIfd {
                entries: sub_entries,
                blocks: sub_blocks,
                tiled: true,
                sub_ifds: vec![],
            }],
        }
    };
    let xml = r#"<?xml version="1.0" encoding="UTF-8"?><OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06" Creator="test writer"><Instrument ID="Instrument:0"><Objective ID="Objective:0" NominalMagnification="20.0"/></Instrument><Image ID="Image:0" Name="slide"><AcquisitionDate>2022-03-04T05:06:07</AcquisitionDate><Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint16" SizeX="300" SizeY="200" SizeC="2" SizeZ="1" SizeT="1" PhysicalSizeX="0.325" PhysicalSizeY="0.325"><Channel ID="Channel:0:0" Name="DAPI" SamplesPerPixel="1"/><Channel ID="Channel:0:1" Name="FITC" SamplesPerPixel="1"/><TiffData IFD="0" PlaneCount="2"/></Pixels></Image><Image ID="Image:1" Name="label"><Pixels ID="Pixels:1" DimensionOrder="XYCZT" Type="uint8" SizeX="64" SizeY="32" SizeC="1" SizeZ="1" SizeT="1"><Channel ID="Channel:1:0" SamplesPerPixel="1"/><TiffData IFD="2" PlaneCount="1"/></Pixels></Image></OME>"#;
    let label = TestIfd {
        entries: strip_entries(64, 32, COMPRESSION_PACKBITS, 1, 1),
        blocks: vec![Some({
            // PackBits literal runs of 64 bytes
            let mut out = Vec::new();
            for y in 0..32u8 {
                out.push(63);
                out.extend((0..64u8).map(|x| x.wrapping_mul(3).wrapping_add(y)));
            }
            out
        })],
        tiled: false,
        sub_ifds: vec![],
    };
    let bytes = write_tiff(
        &[
            channel_ifd(&ch[0], Some(xml.to_string())),
            channel_ifd(&ch[1], None),
            label,
        ],
        true,
        true,
    );
    let slide = open_bytes(bytes, "multi.ome.tif").unwrap();
    assert_eq!(slide.format, SlideFormat::OmeTiff);
    let json = slide_layout_json(&slide);
    assert_eq!(json["opticalPaths"].as_array().unwrap().len(), 2);
    assert_eq!(json["opticalPaths"][1]["description"], "FITC");
    assert_eq!(json["levels"].as_array().unwrap().len(), 2);
    assert_eq!(json["levels"][0]["level"]["opticalPaths"], 2);
    assert_eq!(json["levels"][0]["level"]["numberOfFrames"], 3 * 2 * 2);
    assert_eq!(
        json["levels"][0]["level"]["photometricInterpretation"],
        "MONOCHROME2"
    );
    assert_eq!(json["vendor"]["mppX"], 0.325);
    assert_eq!(json["vendor"]["objectivePower"], 20.0);
    assert_eq!(json["vendor"]["acquisitionDateTime"], "20220304050607");
    assert_eq!(json["extras"][0]["kind"], "LABEL");
    assert_eq!(
        slide.read_tile(0, 1, 1, 1).unwrap().data,
        tile_of(&ch[1], 1, 1, 128, 128, 2)
    );
    let label_image = slide.read_extra(0).unwrap();
    assert_eq!(label_image.data[64 + 1], 3u8.wrapping_add(1));
    let (dir, files) = convert_to_dir(&slide, "ome", RawTileEncoding::Native);
    let layout = describe_wsi_layout_files(&files).unwrap();
    assert_eq!(layout.optical_paths.len(), 2);
    assert_eq!(layout.levels[0].level.optical_paths, 2);
    assert_eq!(layout.levels[0].level.number_of_frames, 12);
    let first = header_of(&files[0]);
    assert_eq!(
        first
            .get(dcmnorm_dictionary::tags::BITS_ALLOCATED)
            .unwrap()
            .uint16()
            .unwrap(),
        16
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn philips_sparse_level_and_xml_label() {
    use base64::Engine;
    let base = rgb_pattern(512, 384, 4);
    let (tables, mut tiles) = jpeg_tiles(&base, 256, false);
    // the scanner left out an empty tile
    tiles[3] = None;
    let label_pixels: Vec<u8> = (0..64 * 32).map(|i| (i % 251) as u8).collect();
    let label_jpeg = encode_jpeg_grey(&label_pixels, 64, 32);
    let xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8" ?><DataObject ObjectType="DPUfsImport"><Attribute Name="DICOM_MANUFACTURER" Group="0x0008" Element="0x0070" PMSVR="IString">PHILIPS</Attribute><Attribute Name="DICOM_SOFTWARE_VERSIONS" Group="0x0018" Element="0x1020" PMSVR="IStringArray">&quot;1.6.5&quot; &quot;20111209_R44&quot;</Attribute><Attribute Name="PIM_DP_SCANNED_IMAGES" Group="0x301D" Element="0x1003" PMSVR="IDataObjectArray"><Array><DataObject ObjectType="DPScannedImage"><Attribute Name="PIM_DP_IMAGE_TYPE" Group="0x301D" Element="0x1004" PMSVR="IString">WSI</Attribute><Attribute Name="PIIM_PIXEL_DATA_REPRESENTATION_SEQUENCE" Group="0x1001" Element="0x8B01" PMSVR="IDataObjectArray"><Array><DataObject ObjectType="PixelDataRepresentation"><Attribute Name="DICOM_PIXEL_SPACING" Group="0x0028" Element="0x0030" PMSVR="IDoubleArray">&quot;0.000250&quot; &quot;0.000250&quot;</Attribute></DataObject></Array></Attribute></DataObject><DataObject ObjectType="DPScannedImage"><Attribute Name="PIM_DP_IMAGE_TYPE" Group="0x301D" Element="0x1004" PMSVR="IString">LABELIMAGE</Attribute><Attribute Name="PIM_DP_IMAGE_DATA" Group="0x301D" Element="0x1005" PMSVR="IString">{}</Attribute></DataObject></Array></Attribute></DataObject>"#,
        base64::engine::general_purpose::STANDARD.encode(&label_jpeg)
    );
    let mut entries = tiled_entries(512, 384, 256, COMPRESSION_JPEG, 6, 3, 8);
    entries.push((TAG_JPEG_TABLES, Val::Undefined(tables)));
    entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(xml)));
    let level1 = halve(&base);
    let (tables1, tiles1) = jpeg_tiles(&level1, 256, false);
    let mut entries1 = tiled_entries(256, 192, 256, COMPRESSION_JPEG, 6, 3, 8);
    entries1.push((TAG_JPEG_TABLES, Val::Undefined(tables1)));
    let bytes = write_tiff(
        &[
            TestIfd {
                entries,
                blocks: tiles,
                tiled: true,
                sub_ifds: vec![],
            },
            TestIfd {
                entries: entries1,
                blocks: tiles1,
                tiled: true,
                sub_ifds: vec![],
            },
        ],
        false,
        true,
    );
    let slide = open_bytes(bytes, "philips.tiff").unwrap();
    assert_eq!(slide.format, SlideFormat::PhilipsTiff);
    assert_eq!(slide.vendor.vendor.as_deref(), Some("PHILIPS"));
    assert_eq!(slide.vendor.mpp_x, Some(0.25));
    let layout = slide.layout();
    match &layout.levels[0].tiles {
        WsiTileLayout::Sparse { frames } => {
            assert_eq!(frames.len(), 3);
            assert!(!frames.iter().any(|f| f.column_px == 256 && f.row_px == 256));
        }
        other => panic!("expected sparse, got {other:?}"),
    }
    assert!(matches!(layout.levels[1].tiles, WsiTileLayout::Full { .. }));
    assert!(matches!(
        slide.read_tile(0, 1, 1, 0),
        Err(SlideError::MissingTile)
    ));
    assert_eq!(layout.extras.len(), 1);
    assert_eq!(layout.extras[0].kind, WsiExtraKind::Label);
    let label = slide.read_extra(0).unwrap();
    assert_eq!(label.data, label_jpeg);
    assert_eq!(label.pixel_format.photometric_interpretation, "MONOCHROME2");
    let (dir, files) = convert_to_dir(&slide, "philips", RawTileEncoding::Native);
    let described = describe_wsi_layout_files(&files).unwrap();
    assert!(described.skipped.is_empty(), "{:?}", described.skipped);
    match &described.levels[0].tiles {
        WsiTileLayout::Sparse { frames } => {
            assert_eq!(frames.len(), 3);
            assert_eq!((frames[2].column_px, frames[2].row_px), (0, 256));
        }
        other => panic!("expected sparse, got {other:?}"),
    }
    // the missing tile renders as background (white)
    let rendered = render_base(&files, 512, 384);
    let at = ((300 * 512 + 300) * 3) as usize;
    assert_eq!(&rendered[at..at + 3], &[255, 255, 255]);
    let at = ((10 * 512 + 10) * 3) as usize;
    assert!(mean_abs_diff(&rendered[at..at + 3], &base.data[at..at + 3]) < 12.0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn leica_scn_main_image_and_macro() {
    let base = rgb_pattern(600, 400, 6);
    let level1 = halve(&base);
    let overview = rgb_pattern(256, 120, 7);
    let jpeg_level = |image: &Pixels, description: Option<String>| {
        let (tables, tiles) = jpeg_tiles(image, 256, false);
        let mut entries = tiled_entries(image.width, image.height, 256, COMPRESSION_JPEG, 6, 3, 8);
        entries.push((TAG_JPEG_TABLES, Val::Undefined(tables)));
        if let Some(description) = description {
            entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(description)));
        }
        TestIfd {
            entries,
            blocks: tiles,
            tiled: true,
            sub_ifds: vec![],
        }
    };
    let xml = r#"<?xml version="1.0"?><scn xmlns="http://www.leica-microsystems.com/scn/2010/10/01"><collection name="slide" uuid="u0" sizeX="25000000" sizeY="76000000"><barcode>ABC123</barcode><image name="macro" uuid="u1"><creationDate>2013-05-01T10:11:12.00Z</creationDate><device model="Leica SCN400;Leica SCN" version="1.4.0.10664 2012/05/10 13:29:07;1.4.0.10664"/><pixels sizeX="256" sizeY="120"><dimension sizeX="256" sizeY="120" r="0" ifd="0"/></pixels><view sizeX="25000000" sizeY="76000000" offsetX="0" offsetY="0" spacingZ="0"/><scanSettings><objectiveSettings><objective>1.25</objective></objectiveSettings></scanSettings></image><image name="main" uuid="u2"><creationDate>2013-05-01T10:20:30.00Z</creationDate><device model="Leica SCN400;Leica SCN" version="1.4.0.10664"/><pixels sizeX="600" sizeY="400"><dimension sizeX="600" sizeY="400" r="0" ifd="1"/><dimension sizeX="300" sizeY="200" r="1" ifd="2"/></pixels><view sizeX="300000" sizeY="200000" offsetX="1000" offsetY="2000" spacingZ="0"/><scanSettings><objectiveSettings><objective>20</objective></objectiveSettings><illuminationSettings><illuminationSource>brightfield</illuminationSource></illuminationSettings></scanSettings></image></collection></scn>"#;
    let bytes = write_tiff(
        &[
            jpeg_level(&overview, Some(xml.to_string())),
            jpeg_level(&base, None),
            jpeg_level(&level1, None),
        ],
        true,
        true,
    );
    let slide = open_bytes(bytes, "slide.scn").unwrap();
    assert_eq!(slide.format, SlideFormat::LeicaScn);
    assert_eq!(slide.levels.len(), 2);
    assert_eq!(slide.levels[0].width(), 600);
    assert!((slide.vendor.mpp_x.unwrap() - 0.5).abs() < 1e-9);
    assert_eq!(slide.vendor.objective_power, Some(20.0));
    assert_eq!(
        slide.vendor.scanner.as_deref(),
        Some("Leica SCN400;Leica SCN")
    );
    assert_eq!(
        slide.vendor.acquisition_datetime.as_deref(),
        Some("20130501102030")
    );
    assert_eq!(slide.extras.len(), 1);
    assert_eq!(slide.extras[0].kind, WsiExtraKind::Overview);
    // the macro is one padded tile: decoded and cropped to its size
    let macro_image = slide.read_extra(0).unwrap();
    assert_eq!((macro_image.columns, macro_image.rows), (256, 120));
    assert_eq!(
        macro_image.pixel_format.transfer_syntax_uid,
        TS_EXPLICIT_VR_LITTLE_ENDIAN
    );
    assert!(mean_abs_diff(&macro_image.data, &overview.data) < 6.0);
    let (dir, files) = convert_to_dir(&slide, "scn", RawTileEncoding::Native);
    let rendered = render_base(&files, 600, 400);
    assert!(mean_abs_diff(&rendered, &base.data) < 6.0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn ventana_bif_levels_overview_and_thumbnail() {
    let base = rgb_pattern(512, 256, 8);
    let level1 = halve(&base);
    let strip = |image: &Pixels, description: &str| {
        let mut entries = strip_entries(image.width, image.height, COMPRESSION_LZW, 2, 3);
        entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(description.into())));
        TestIfd {
            entries,
            blocks: vec![Some(lzw_encode(&image.data))],
            tiled: false,
            sub_ifds: vec![],
        }
    };
    let level = |image: &Pixels, description: &str, xmp: Option<&str>| {
        let (tables, tiles) = jpeg_tiles(image, 256, false);
        let mut entries = tiled_entries(image.width, image.height, 256, COMPRESSION_JPEG, 6, 3, 8);
        entries.push((TAG_JPEG_TABLES, Val::Undefined(tables)));
        entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(description.into())));
        if let Some(xmp) = xmp {
            entries.push((TAG_XMP, Val::Undefined(xmp.as_bytes().to_vec())));
        }
        TestIfd {
            entries,
            blocks: tiles,
            tiled: true,
            sub_ifds: vec![],
        }
    };
    let xmp = r#"<?xml version="1.0" encoding="utf-8"?><EncodeInfo Ver="2"><SlideInfo><iScan Magnification="40" ScanRes="0.25" ScannerModel="VENTANA DP 200" BuildDate="05/07/2021 14:22:01" UnitNumber="DP200-1"/></SlideInfo><AoiInfo><TileJointInfo FlagJoined="1" Direction="RIGHT" Tile1="1" Tile2="2" OverlapX="3" OverlapY="0"/></AoiInfo></EncodeInfo>"#;
    let bytes = write_tiff(
        &[
            // DP 200 writes "Label_Image" (older scanners "Label Image"): the whole slide
            strip(&rgb_pattern(100, 60, 1), "Label_Image"),
            strip(&rgb_pattern(160, 80, 2), "Thumbnail"),
            level(&base, "level=0 mag=40 quality=90", Some(xmp)),
            level(&level1, "level=1 mag=20 quality=90", None),
        ],
        false,
        true,
    );
    let slide = open_bytes(bytes, "slide.bif").unwrap();
    assert_eq!(slide.format, SlideFormat::VentanaBif);
    assert_eq!(slide.levels.len(), 2);
    assert_eq!(slide.vendor.mpp_x, Some(0.25));
    assert_eq!(slide.vendor.objective_power, Some(40.0));
    assert_eq!(slide.vendor.scanner.as_deref(), Some("VENTANA DP 200"));
    assert_eq!(
        slide.vendor.acquisition_datetime.as_deref(),
        Some("20210507142201")
    );
    let kinds: Vec<WsiExtraKind> = slide.extras.iter().map(|e| e.kind.clone()).collect();
    // the BIF label image is a photograph of the whole slide (overview); Thumbnail a thumbnail
    assert_eq!(kinds, [WsiExtraKind::Overview, WsiExtraKind::Thumbnail]);
    let (dir, files) = convert_to_dir(&slide, "bif", RawTileEncoding::Native);
    assert_eq!(files.len(), 4);
    let rendered = render_base(&files, 512, 256);
    assert!(mean_abs_diff(&rendered, &base.data) < 6.0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn detection_from_head_bytes_and_refusals() {
    let (svs, _, _, _) = build_svs(false, false, true);
    assert_eq!(
        detect_slide_format(&svs, "anything.tif"),
        Some("aperio-svs")
    );
    assert_eq!(
        detect_slide_format(&svs[..16], "case.svs"),
        Some("aperio-svs")
    );
    assert_eq!(detect_slide_format(&svs[..16], "case.tiff"), Some("tiff"));
    assert_eq!(
        detect_slide_format(&svs[..16], "case.ndpi"),
        Some("hamamatsu-ndpi")
    );
    assert_eq!(detect_slide_format(&svs[..16], "case.mrxs"), None);
    assert_eq!(detect_slide_format(b"\0\0\0\0DICM", "x.dcm"), None);
    // a dual-personality DICOM-TIFF file (TIFF header in the preamble) is DICOM
    let mut dual = svs.clone();
    dual[128..132].copy_from_slice(b"DICM");
    assert_eq!(detect_slide_format(&dual, "slide.svs"), None);
    assert!(matches!(
        open_bytes(dual, "slide.svs"),
        Err(SlideError::NotASlide(_))
    ));
    // an NDPI-tagged TIFF with no pyramid level (no source lens) is no slide
    let mut entries = tiled_entries(256, 256, 256, COMPRESSION_NONE, 1, 1, 8);
    entries.push((65420, Val::Long(vec![1])));
    let ndpi = write_tiff(
        &[TestIfd {
            entries,
            blocks: vec![Some(vec![0; 256 * 256])],
            tiled: true,
            sub_ifds: vec![],
        }],
        false,
        true,
    );
    assert!(matches!(
        open_bytes(ndpi, "x.tif"),
        Err(SlideError::NotASlide(_))
    ));
    // a TIFF with no tiled image is not a slide
    let plain = write_tiff(
        &[TestIfd {
            entries: strip_entries(4, 4, COMPRESSION_NONE, 1, 1),
            blocks: vec![Some(vec![0; 16])],
            tiled: false,
            sub_ifds: vec![],
        }],
        false,
        true,
    );
    assert!(matches!(
        open_bytes(plain, "photo.tif"),
        Err(SlideError::NotASlide(_))
    ));
    assert!(matches!(
        open_bytes(b"not a tiff at all".to_vec(), "x"),
        Err(SlideError::NotASlide(_))
    ));
}

#[test]
fn lzw_and_packbits() {
    // "A" alone: ClearCode, 65, EOI in 9-bit codes
    assert_eq!(lzw_decode(&[0x80, 0x10, 0x60, 0x20], 1).unwrap(), b"A");
    assert_eq!(lzw_encode(b"A"), vec![0x80, 0x10, 0x60, 0x20]);
    // long enough to widen to 12 bits and clear the table
    let data: Vec<u8> = (0..60_000u32)
        .map(|i| ((i * 7919) % 251) as u8 ^ ((i / 300) as u8))
        .collect();
    assert_eq!(lzw_decode(&lzw_encode(&data), data.len()).unwrap(), data);
    let runs: Vec<u8> = (0..20_000u32).map(|i| (i / 97) as u8).collect();
    assert_eq!(lzw_decode(&lzw_encode(&runs), runs.len()).unwrap(), runs);
    assert_eq!(
        packbits_decode(&[0xFE, 0xAA, 0x02, 0x80, 0x00, 0x2A], 6),
        vec![0xAA, 0xAA, 0xAA, 0x80, 0x00, 0x2A]
    );
}

#[test]
fn jpeg_tables_merge_into_a_complete_stream() {
    let image = rgb_pattern(64, 64, 0);
    let full = encode_jpeg(&image.data, 64, 64, false);
    let (tables, tile) = split_tables(&full);
    assert!(jpeg_info(&tile).is_some());
    let merged = merge_jpeg_tables(Some(&tables), &tile);
    let (a, _, _, _) = decode_jpeg_pixels(&merged, false).unwrap();
    let (b, _, _, _) = decode_jpeg_pixels(&full, false).unwrap();
    assert_eq!(a, b);
    let marked = mark_jpeg_rgb(merged.clone());
    assert!(jpeg_info(&marked).unwrap().has_adobe);
    assert_eq!(mark_jpeg_rgb(marked.clone()), marked);
    let _ = codec::j2k_codestream(&[]);
}

/// Clears the MCT flag of a codestream's main-header COD segment.
fn clear_main_header_mct(codestream: &mut [u8]) {
    let mut pos = 2;
    loop {
        let marker = codestream[pos + 1];
        let length = usize::from(u16::from_be_bytes([
            codestream[pos + 2],
            codestream[pos + 3],
        ]));
        if marker == 0x52 {
            codestream[pos + 8] = 0;
            return;
        }
        assert_ne!(marker, 0x90, "no COD in the main header");
        pos += 2 + length;
    }
}

#[test]
fn aperio_33003_full_resolution_ycbcr_tiles_become_ybr_ict() {
    // An irreversible codestream of RGB with the MCT flag cleared decodes to the YCbCr the
    // ICT made of it: what Aperio stores under compression 33003 (when chroma is not
    // subsampled).
    let base = rgb_pattern(256, 128, 4);
    let mut tiles = Vec::new();
    for column in 0..2 {
        let data = tile_of(&base, column, 0, 128, 128, 1);
        let mut codestream =
            dcmnorm_jpeg2000::classic::encode(&data, 128, 128, 3, 8, false, false, 3.0).unwrap();
        assert_eq!(
            dcmnorm_jpeg2000::codestream::uses_mct(&codestream),
            Some(true)
        );
        clear_main_header_mct(&mut codestream);
        tiles.push(Some(codestream));
    }
    // the tile as stored decodes to YCbCr, not RGB
    let (stored, _, _, _) = decode_j2k_pixels(tiles[0].as_ref().unwrap(), false).unwrap();
    assert!(mean_abs_diff(&stored, &tile_of(&base, 0, 0, 128, 128, 1)) > 20.0);
    let mut entries = tiled_entries(256, 128, 128, COMPRESSION_APERIO_J2K_YCBCR, 2, 3, 8);
    entries.push((
        TAG_IMAGE_DESCRIPTION,
        Val::Ascii(format!(
            "{APERIO_HEAD}256x128 (128x128) J2K/YUV16 Q=70|MPP = 0.25"
        )),
    ));
    let bytes = write_tiff(
        &[TestIfd {
            entries,
            blocks: tiles,
            tiled: true,
            sub_ifds: vec![],
        }],
        false,
        true,
    );
    let slide = open_bytes(bytes, "ycbcr.svs").unwrap();
    assert_eq!(
        slide.levels[0].pixel_format.photometric_interpretation,
        "YBR_ICT"
    );
    let tile = slide.read_tile(0, 1, 0, 0).unwrap();
    assert_eq!(
        dcmnorm_jpeg2000::codestream::uses_mct(&tile.data),
        Some(true)
    );
    let (decoded, _, _, _) = decode_j2k_pixels(&tile.data, false).unwrap();
    assert!(mean_abs_diff(&decoded, &tile_of(&base, 1, 0, 128, 128, 1)) < 4.0);
    let (dir, files) = convert_to_dir(&slide, "svs-33003", RawTileEncoding::Native);
    assert_eq!(
        text(
            &header_of(&files[0]),
            dcmnorm_dictionary::tags::PHOTOMETRIC_INTERPRETATION
        ),
        "YBR_ICT"
    );
    let rendered = render_base(&files, 256, 128);
    assert!(mean_abs_diff(&rendered, &base.data) < 4.0);
    std::fs::remove_dir_all(dir).unwrap();

    // left alone: chroma subsampled in the codestream (Aperio's usual 33003), or MCT already on
    let mut codestream = dcmnorm_jpeg2000::classic::encode(
        &tile_of(&base, 0, 0, 128, 128, 1),
        128,
        128,
        3,
        8,
        false,
        false,
        3.0,
    )
    .unwrap();
    let with_mct = codestream.clone();
    assert!(!aperio_ycbcr_as_ict(&mut with_mct.clone()));
    clear_main_header_mct(&mut codestream);
    let mut subsampled = codestream.clone();
    subsampled[4 + 38 + 3 + 1] = 2; // XRsiz of the second component
    assert!(!aperio_ycbcr_as_ict(&mut subsampled));
    assert!(aperio_ycbcr_as_ict(&mut codestream));
    assert_eq!(codestream, with_mct);
    assert!(!aperio_ycbcr_as_ict(&mut codestream[..20].to_vec()));
}

#[test]
fn trestle_tiff_is_refused() {
    let mut entries = tiled_entries(256, 256, 256, COMPRESSION_NONE, 2, 3, 8);
    entries.push((
        TAG_IMAGE_DESCRIPTION,
        Val::Ascii("Background Color=E6E6E6;Objective Power=10;OverlapsXY= 64 64".into()),
    ));
    entries.push((
        TAG_SOFTWARE,
        Val::Ascii("MedScan v3.4.2.1 - Release".into()),
    ));
    let bytes = write_tiff(
        &[TestIfd {
            entries,
            blocks: vec![Some(vec![0; 256 * 256 * 3])],
            tiled: true,
            sub_ifds: vec![],
        }],
        false,
        true,
    );
    assert!(matches!(
        open_bytes(bytes, "CMU-1.tif"),
        Err(SlideError::Unsupported(_))
    ));
}

#[test]
fn converted_instances_have_the_wsi_iod_conditional_attributes() {
    use dcmnorm_dictionary::tags;
    let (bytes, _, _, _) = build_svs(false, false, true);
    let slide = open_bytes(bytes, "case.svs").unwrap();
    let (dir, files) = convert_to_dir(&slide, "svs-iod", RawTileEncoding::Native);
    let level = header_of(&files[0]);
    // lossy: Lossy Image Compression Ratio with the method
    let ratio: f64 = text(&level, tags::LOSSY_IMAGE_COMPRESSION_RATIO)
        .parse()
        .unwrap();
    assert!(ratio > 1.0, "ratio {ratio}");
    assert_eq!(
        text(&level, tags::LOSSY_IMAGE_COMPRESSION_METHOD),
        "ISO_10918_1"
    );
    // VOLUME: Imaged Volume Depth and, in Pixel Measures, Slice Thickness
    assert!(level.get(tags::IMAGED_VOLUME_DEPTH).is_some());
    let shared = &level
        .get(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE)
        .unwrap()
        .items()
        .unwrap()[0];
    let measures = &shared
        .get(tags::PIXEL_MEASURES_SEQUENCE)
        .unwrap()
        .items()
        .unwrap()[0];
    assert!(measures.get(tags::SLICE_THICKNESS).is_some());
    // colour: an ICC profile even though the file has none (sRGB)
    let path = &level
        .get(tags::OPTICAL_PATH_SEQUENCE)
        .unwrap()
        .items()
        .unwrap()[0];
    #[cfg(feature = "render")]
    assert!(
        path.get(tags::ICC_PROFILE)
            .unwrap()
            .to_bytes()
            .unwrap()
            .len()
            > 128
    );
    #[cfg(not(feature = "render"))]
    let _ = path;
    // label: the Slide Label module's type 2 attributes
    let label = files
        .iter()
        .map(|f| header_of(f))
        .find(|o| text(o, tags::IMAGE_TYPE).contains("LABEL"))
        .unwrap();
    assert!(label.get(tags::LABEL_TEXT).is_some());
    assert!(label.get(tags::BARCODE_VALUE).is_some());
    assert!(label.get(tags::IMAGED_VOLUME_DEPTH).is_none());
    std::fs::remove_dir_all(dir).unwrap();

    // MONOCHROME2: Rescale Intercept 0 and Rescale Slope 1
    let grey = grey16_pattern(256, 128, 5);
    let tiles = (0..2)
        .map(|column| Some(tile_of(&grey, column, 0, 128, 128, 2)))
        .collect();
    let bytes = write_tiff(
        &[TestIfd {
            entries: tiled_entries(256, 128, 128, COMPRESSION_NONE, 1, 1, 16),
            blocks: tiles,
            tiled: true,
            sub_ifds: vec![],
        }],
        false,
        true,
    );
    let slide = open_bytes(bytes, "grey.tif").unwrap();
    // no resolution in the file: Pixel Spacing (type 1) can't be written, so it is refused
    // unless the caller gives it
    let uid = generate_uid;
    let options = SlideConvertOptions::new(&uid);
    let mut sink = DirectorySink::new(temp_dir("grey-no-spacing")).unwrap();
    let error = convert_slide(&slide, &options, &mut sink).unwrap_err();
    assert!(
        matches!(&error, SlideError::Unsupported(m) if m.contains("PixelSpacing")),
        "{error}"
    );
    let (dir, files) = convert_with(
        &slide,
        "grey-iod",
        RawTileEncoding::Native,
        &[("PixelSpacing", "0.0005\\0.00025")],
    );
    let level = header_of(&files[0]);
    let shared = &level
        .get(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE)
        .unwrap()
        .items()
        .unwrap()[0];
    let measures = &shared
        .get(tags::PIXEL_MEASURES_SEQUENCE)
        .unwrap()
        .items()
        .unwrap()[0];
    assert_eq!(text(measures, tags::PIXEL_SPACING), "0.0005\\0.00025");
    // the caller's spacing is the levels' alone, not a top-level attribute
    assert!(level.get(tags::PIXEL_SPACING).is_none());
    assert!(level.get(tags::IMAGED_VOLUME_WIDTH).is_some());
    assert_eq!(text(&level, tags::PRESENTATION_LUT_SHAPE), "IDENTITY");
    assert_eq!(text(&level, tags::RESCALE_INTERCEPT), "0");
    assert_eq!(text(&level, tags::RESCALE_SLOPE), "1");
    assert!(level.get(tags::LOSSY_IMAGE_COMPRESSION_RATIO).is_none());
    std::fs::remove_dir_all(dir).unwrap();
}

/// A classic little-endian TIFF from raw IFD entries `(tag, type, count, value or offset)`,
/// with `data` placed after the header (at offset 8) and the IFD after it.
fn raw_tiff(entries: &[(u16, u16, u32, u32)], data: &[u8]) -> Vec<u8> {
    let mut out = b"II\x2a\x00".to_vec();
    let ifd = 8 + data.len() as u32 + (data.len() as u32 % 2);
    out.extend_from_slice(&ifd.to_le_bytes());
    out.extend_from_slice(data);
    if data.len() % 2 == 1 {
        out.push(0);
    }
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    for &(tag, kind, count, value) in entries {
        out.extend_from_slice(&tag.to_le_bytes());
        out.extend_from_slice(&kind.to_le_bytes());
        out.extend_from_slice(&count.to_le_bytes());
        out.extend_from_slice(&value.to_le_bytes());
    }
    out.extend_from_slice(&0u32.to_le_bytes());
    out
}

#[test]
fn hostile_tiff_structures_are_errors_not_panics_or_huge_allocations() {
    // a 4 G x 4 G image of 1 x 1 tiles with one offset
    let grid = raw_tiff(
        &[
            (TAG_IMAGE_WIDTH, 4, 1, u32::MAX),
            (TAG_IMAGE_LENGTH, 4, 1, u32::MAX),
            (TAG_TILE_WIDTH, 4, 1, 1),
            (TAG_TILE_LENGTH, 4, 1, 1),
            (TAG_TILE_OFFSETS, 4, 1, 8),
            (TAG_TILE_BYTE_COUNTS, 4, 1, 1),
        ],
        &[0],
    );
    assert!(open_bytes(grid, "grid.tif").is_err());
    // many entries pointing at the same megabyte: refused once the reads add up
    let mut entries: Vec<(u16, u16, u32, u32)> =
        (0..300u16).map(|i| (1000 + i, 7, 1 << 20, 8)).collect();
    entries.sort_by_key(|e| e.0);
    let repeated = raw_tiff(&entries, &vec![0u8; 1 << 20]);
    assert!(matches!(
        TiffFile::open(&BytesSource::new(repeated)),
        Err(SlideError::Format(_))
    ));
    // an IFD offset past the end, and one at u64::MAX in a BigTIFF
    let mut past = raw_tiff(&[(TAG_IMAGE_WIDTH, 4, 1, 1)], &[]);
    past[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
    assert!(open_bytes(past, "x.tif").is_err());
    let mut big = b"II\x2b\x00\x08\x00\x00\x00".to_vec();
    big.extend_from_slice(&u64::MAX.to_le_bytes());
    assert!(open_bytes(big, "x.tif").is_err());
    // an Aperio label claiming 60000 x 60000: the extra is refused before any allocation
    let (svs, _, _, _) = build_svs(false, false, true);
    let slide = open_bytes(svs, "case.svs").unwrap();
    let label_index = slide
        .extras
        .iter()
        .position(|e| e.kind == WsiExtraKind::Label)
        .unwrap();
    let mut huge = slide;
    if let SlideExtraSource::Image(image) = &mut huge.extras[label_index].source {
        image.width = 60_000;
        image.height = 60_000;
        image.tile_width = 60_000;
        image.tile_height = 60_000;
    }
    assert!(matches!(
        huge.read_extra(label_index),
        Err(SlideError::Unsupported(_))
    ));
}

#[test]
fn hostile_xml_numbers_do_not_panic() {
    // OME: IFD and plane counts at u64::MAX
    let xml = r#"<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06"><Image ID="Image:0" Name="slide"><Pixels SizeX="256" SizeY="256" SizeC="18446744073709551615" SizeZ="18446744073709551615" SizeT="2"><TiffData IFD="18446744073709551615" PlaneCount="18446744073709551615"/><TiffData PlaneCount="18446744073709551615"/></Pixels></Image><Image ID="Image:1" Name="x"><Pixels SizeC="3"/></Image></OME>"#;
    let mut entries = tiled_entries(256, 256, 256, COMPRESSION_NONE, 1, 1, 8);
    entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(xml.into())));
    let ome = write_tiff(
        &[TestIfd {
            entries: entries.clone(),
            blocks: vec![Some(vec![0; 256 * 256])],
            tiled: true,
            sub_ifds: vec![],
        }],
        false,
        true,
    );
    let _ = open_bytes(ome, "x.ome.tif");
    // Leica: a dimension's IFD far past the file's, sizes that overflow when multiplied
    let xml = r#"<scn xmlns="http://www.leica-microsystems.com/scn/2010/10/01"><collection sizeX="1" sizeY="1"><image><pixels sizeX="18446744073709551615" sizeY="18446744073709551615"><dimension sizeX="256" sizeY="256" r="0" ifd="99999999999"/></pixels><view sizeX="1000" sizeY="1000"/></image></collection></scn>"#;
    entries.retain(|(tag, _)| *tag != TAG_IMAGE_DESCRIPTION);
    entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(xml.into())));
    let scn = write_tiff(
        &[TestIfd {
            entries,
            blocks: vec![Some(vec![0; 256 * 256])],
            tiled: true,
            sub_ifds: vec![],
        }],
        false,
        true,
    );
    let _ = open_bytes(scn, "x.scn");
}

#[test]
fn corrupted_slide_files_never_panic() {
    // Deterministic byte corruption of synthetic files of every format's structure: opening,
    // describing and reading every tile and extra must return errors, never panic.
    let (svs, _, _, _) = build_svs(false, false, true);
    let (svs_big, _, _, _) = build_svs(true, true, false);
    let (generic, _) = build_generic(true);
    let mut state = 0x2545_F491_4F6C_DD1Du64;
    let mut next = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    let mut opened = 0;
    for source in [svs, svs_big, generic] {
        for _ in 0..150 {
            let mut bytes = source.clone();
            let flips = 1 + next() % 8;
            for _ in 0..flips {
                // mostly the directories (written last) and the header
                let at = if next() % 4 == 0 {
                    (next() % 16) as usize
                } else {
                    bytes.len() - 1 - (next() % 2048.min(bytes.len() as u64 - 1)) as usize
                };
                bytes[at] = match next() % 3 {
                    0 => next() as u8,
                    1 => 0xFF,
                    _ => 0,
                };
            }
            let Ok(slide) = open_bytes(bytes, "fuzz.svs") else {
                continue;
            };
            opened += 1;
            let _ = slide_layout_json(&slide);
            for level in 0..slide.levels.len() {
                let l = &slide.levels[level];
                for row in 0..l.tiles_down().min(4) {
                    for column in 0..l.tiles_across().min(4) {
                        let _ = slide.read_tile(level, column, row, 0);
                    }
                }
            }
            for extra in 0..slide.extras.len() {
                let _ = slide.read_extra(extra);
            }
        }
    }
    // the corruption must leave enough files openable for the reads to be exercised
    assert!(opened > 50, "only {opened} corrupted files opened");
}

// ------------------------------------------------------------------------------------------
// Hamamatsu NDPI
// ------------------------------------------------------------------------------------------

/// One NDPI level directory: a JPEG of `image` with a restart marker every `restart` MCUs and
/// (unless `record` is false) its interval starts in McuStarts.
fn ndpi_level(
    image: &Pixels,
    lens: f32,
    subsampled: bool,
    restart: u16,
    record: bool,
) -> (NdpiIfd, Vec<u8>) {
    let jpeg = encode_jpeg_restart(
        &image.data,
        image.width,
        image.height,
        image.samples,
        subsampled,
        restart,
    );
    let mut entries = ndpi_entries(image, lens);
    if restart > 0 && record {
        entries.push((
            ndpi::TAG_MCU_STARTS,
            Val::Long(restart_interval_starts(&jpeg)),
        ));
    }
    (
        NdpiIfd {
            entries,
            strip: jpeg.clone(),
        },
        jpeg,
    )
}

fn ndpi_entries(image: &Pixels, lens: f32) -> Vec<(u16, Val)> {
    vec![
        (TAG_IMAGE_WIDTH, Val::Long(vec![image.width])),
        (TAG_IMAGE_LENGTH, Val::Long(vec![image.height])),
        (
            TAG_BITS_PER_SAMPLE,
            Val::Short(vec![8; image.samples as usize]),
        ),
        (TAG_COMPRESSION, Val::Short(vec![COMPRESSION_JPEG])),
        (
            TAG_PHOTOMETRIC,
            Val::Short(vec![if image.samples == 1 { 1 } else { 2 }]),
        ),
        (TAG_MAKE, Val::Ascii("Hamamatsu".into())),
        (TAG_MODEL, Val::Ascii("C13220".into())),
        (TAG_SAMPLES_PER_PIXEL, Val::Short(vec![image.samples])),
        (TAG_ROWS_PER_STRIP, Val::Long(vec![image.height])),
        // 0.25 um per pixel: 40000 pixels per cm
        (TAG_X_RESOLUTION, Val::Rational(vec![(40000, 1)])),
        (TAG_Y_RESOLUTION, Val::Rational(vec![(40000, 1)])),
        (TAG_RESOLUTION_UNIT, Val::Short(vec![3])),
        (TAG_SOFTWARE, Val::Ascii("NDP.scan 3.2.4".into())),
        (TAG_DATE_TIME, Val::Ascii("2024:03:05 10:11:12".into())),
        (TAG_NDPI_FORMAT, Val::Long(vec![1])),
        (ndpi::TAG_SOURCE_LENS, Val::Float(vec![lens])),
        (
            ndpi::TAG_X_OFFSET_FROM_SLIDE_CENTRE,
            Val::SLong(vec![-1200]),
        ),
        (ndpi::TAG_Y_OFFSET_FROM_SLIDE_CENTRE, Val::SLong(vec![3400])),
        (ndpi::TAG_FOCAL_PLANE, Val::SLong(vec![0])),
        (ndpi::TAG_REFERENCE, Val::Ascii("REF-1".into())),
        (ndpi::TAG_SCANNER_SERIAL, Val::Ascii("SN0042".into())),
        (
            ndpi::TAG_PROPERTY_MAP,
            Val::Ascii("NDP.S/N=SN0042\r\nObjective.Lens.Magnificant=20\r\nEmpty=\r\n".into()),
        ),
    ]
}

/// Decodes a JPEG to 8-bit samples.
fn decode(jpeg: &[u8]) -> (Vec<u8>, usize, usize, usize) {
    let (pixels, spp, w, h) = codec::decode_jpeg_pixels(jpeg, false).unwrap();
    (pixels, spp as usize, w as usize, h as usize)
}

/// Checks every tile of a cut level against the same region of the whole JPEG decoded:
/// returns the largest mean difference of a tile (0 when they decode identically).
fn check_cut_tiles(slide: &Slide, level: usize, whole: &[u8]) -> f64 {
    let lv = &slide.levels[level];
    let (full, spp, fw, fh) = decode(whole);
    assert_eq!((fw, fh), (lv.width() as usize, lv.height() as usize));
    let mut worst = 0.0f64;
    for row in 0..lv.tiles_down() {
        for column in 0..lv.tiles_across() {
            let tile = slide.read_tile(level, column, row, 0).unwrap().data;
            let info = jpeg_info(&tile).unwrap();
            assert_eq!(
                (u32::from(info.width), u32::from(info.height)),
                (lv.tile_width(), lv.tile_height())
            );
            assert!(tile.ends_with(&[0xFF, 0xD9]));
            let (pixels, tspp, tw, th) = decode(&tile);
            assert_eq!(
                (tspp, tw, th),
                (spp, lv.tile_width() as usize, lv.tile_height() as usize)
            );
            let (x0, y0) = (column as usize * tw, row as usize * th);
            let (mut a, mut b) = (Vec::new(), Vec::new());
            for y in 0..th.min(fh - y0) {
                let w = tw.min(fw - x0);
                a.extend_from_slice(&pixels[y * tw * spp..(y * tw + w) * spp]);
                b.extend_from_slice(
                    &full[((y0 + y) * fw + x0) * spp..((y0 + y) * fw + x0 + w) * spp],
                );
            }
            worst = worst.max(mean_abs_diff(&a, &b));
        }
    }
    worst
}

#[test]
fn ndpi_levels_are_cut_at_restart_markers() {
    // 1000 x 600 4:2:0: 63 x 38 MCUs of 16 x 16, a restart every 7 MCUs (9 per row). Tiles of
    // 5 x 35 intervals (560 x 560) leave the last column and row to padding.
    let base = rgb_pattern(1000, 600, 3);
    let level1 = halve(&base); // 500 x 300: 32 MCUs per row, a restart every 8
    let level2 = halve(&level1); // 250 x 150: no restart markers, decoded whole
    let (base_ifd, base_jpeg) = ndpi_level(&base, 20.0, true, 7, true);
    let (level1_ifd, level1_jpeg) = ndpi_level(&level1, 20.0, true, 8, false); // scanned
    let (level2_ifd, _) = ndpi_level(&level2, 20.0, true, 0, true);
    let other_plane = {
        let (mut ifd, _) = ndpi_level(&base, 20.0, true, 7, true);
        for entry in &mut ifd.entries {
            if entry.0 == ndpi::TAG_FOCAL_PLANE {
                entry.1 = Val::SLong(vec![2]);
            }
        }
        ifd
    };
    let macro_image = rgb_pattern(300, 100, 9);
    let (macro_ifd, macro_jpeg) = ndpi_level(&macro_image, -1.0, true, 0, false);
    let (map_ifd, _) = ndpi_level(&rgb_pattern(64, 32, 1), -2.0, true, 0, false);
    let file = write_ndpi(
        &[
            base_ifd,
            other_plane,
            level1_ifd,
            level2_ifd,
            macro_ifd,
            map_ifd,
        ],
        12,
    )
    .to_vec();
    assert_eq!(
        detect_slide_format(&file, "slide.ndpi"),
        Some("hamamatsu-ndpi")
    );
    let slide = open_bytes(file.clone(), "slide.ndpi").unwrap();
    assert_eq!(slide.format, SlideFormat::HamamatsuNdpi);
    assert_eq!(slide.levels.len(), 3);
    let sizes: Vec<(u32, u32, u32, u32)> = slide
        .levels
        .iter()
        .map(|l| (l.width(), l.height(), l.tile_width(), l.tile_height()))
        .collect();
    assert_eq!(
        sizes,
        [
            (1000, 600, 560, 560),
            (500, 300, 512, 304),
            (250, 150, 250, 250)
        ]
    );
    assert_eq!(
        slide.levels[0].pixel_format.transfer_syntax_uid,
        TS_JPEG_BASELINE
    );
    assert_eq!(
        slide.levels[0].pixel_format.photometric_interpretation,
        "YBR_FULL_422"
    );
    assert!(slide.levels[0].strip.as_ref().unwrap().is_cut());
    assert!(!slide.levels[2].strip.as_ref().unwrap().is_cut());
    assert_eq!(
        slide.levels[2].pixel_format.transfer_syntax_uid,
        TS_EXPLICIT_VR_LITTLE_ENDIAN
    );
    let skipped: Vec<usize> = slide.skipped.iter().map(|(i, _)| *i).collect();
    assert_eq!(skipped, [1, 5]);
    // 4:2:0 tiles differ from the whole image's decode only where chroma is interpolated
    // across a tile edge
    assert!(check_cut_tiles(&slide, 0, &base_jpeg) < 1.0);
    assert!(check_cut_tiles(&slide, 1, &level1_jpeg) < 1.0);
    // the decoded level is the level's pixels
    let (full, _, _, _) = decode(&ndpi_level(&level2, 20.0, true, 0, true).1);
    let tile = slide.read_tile(2, 0, 0, 0).unwrap().data;
    assert_eq!(tile.len(), 250 * 250 * 3);
    assert_eq!(&tile[..250 * 150 * 3], &full[..]);
    assert!(tile[250 * 150 * 3..].iter().all(|&b| b == 255));
    // macro
    assert_eq!(slide.extras.len(), 1);
    assert_eq!(slide.extras[0].kind, WsiExtraKind::Overview);
    let extra = slide.read_extra(0).unwrap();
    assert_eq!(extra.data, macro_jpeg);
    assert_eq!(
        extra.pixel_format.photometric_interpretation,
        "YBR_FULL_422"
    );
    // metadata
    let vendor = &slide.vendor;
    assert_eq!(vendor.vendor.as_deref(), Some("Hamamatsu"));
    assert_eq!(vendor.scanner.as_deref(), Some("C13220"));
    assert_eq!(vendor.scanner_serial.as_deref(), Some("SN0042"));
    assert_eq!(vendor.software.as_deref(), Some("NDP.scan 3.2.4"));
    assert_eq!(vendor.objective_power, Some(20.0));
    assert!((vendor.mpp_x.unwrap() - 0.25).abs() < 1e-9);
    assert_eq!(
        vendor.acquisition_datetime.as_deref(),
        Some("20240305101112")
    );
    let property = |key: &str| {
        vendor
            .properties
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    };
    assert_eq!(property("NDP.S/N"), Some("SN0042"));
    assert_eq!(property("XOffsetFromSlideCentre"), Some("-1200"));
    assert_eq!(property("Reference"), Some("REF-1"));
    assert_eq!(property("Empty"), None);
    let layout = slide_layout_json(&slide);
    assert_eq!(layout["vendor"]["format"], "hamamatsu-ndpi");
    // conversion: the tiles go in as they are; the result renders as the source
    let (dir, files) = convert_to_dir(&slide, "ndpi", RawTileEncoding::Native);
    assert_eq!(files.len(), 4);
    let rendered = render_base(&files, 1000, 600);
    assert!(mean_abs_diff(&rendered, &base.data) < 6.0);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn ndpi_444_and_grey_tiles_decode_identically() {
    // no chroma subsampling: every tile decodes to exactly the whole image's pixels
    let rgb = rgb_pattern(700, 430, 5); // 88 x 54 MCUs of 8 x 8, a restart every 11
    let grey = {
        let mut p = rgb_pattern(330, 270, 6);
        p.data = p.data.chunks(3).map(|c| c[0] / 2 + c[2] / 2).collect();
        p.samples = 1;
        p
    };
    let (rgb_ifd, rgb_jpeg) = ndpi_level(&rgb, 40.0, false, 11, true);
    let (grey_ifd, grey_jpeg) = ndpi_level(&grey, 40.0, false, 7, true); // 42 MCUs per row
    let file = write_ndpi(&[rgb_ifd], 12).to_vec();
    let slide = open_bytes(file, "x.ndpi").unwrap();
    // 4:4:4 YCbCr lossy JPEG is YBR_FULL_422 too: the only YCbCr value the WSI IOD allows with
    // lossy JPEG; the stream's sampling factors govern decoding
    assert_eq!(
        slide.levels[0].pixel_format.photometric_interpretation,
        "YBR_FULL_422"
    );
    assert_eq!(
        (slide.levels[0].tile_width(), slide.levels[0].tile_height()),
        (528, 432)
    );
    assert_eq!(check_cut_tiles(&slide, 0, &rgb_jpeg), 0.0);
    let file = write_ndpi(&[grey_ifd], 12).to_vec();
    let slide = open_bytes(file, "x.tif").unwrap();
    assert_eq!(slide.format, SlideFormat::HamamatsuNdpi);
    assert_eq!(
        slide.levels[0].pixel_format.photometric_interpretation,
        "MONOCHROME2"
    );
    assert_eq!(check_cut_tiles(&slide, 0, &grey_jpeg), 0.0);
}

#[test]
fn ndpi_bad_mcu_starts_fall_back_to_a_scan() {
    let image = rgb_pattern(512, 256, 2);
    let (mut ifd, jpeg) = ndpi_level(&image, 20.0, false, 8, true);
    for entry in &mut ifd.entries {
        if entry.0 == ndpi::TAG_MCU_STARTS {
            if let Val::Long(starts) = &mut entry.1 {
                starts[3] += 5; // no longer after a restart marker
                let last = starts.len() - 1;
                starts[last] += 1;
            }
        }
    }
    let slide = open_bytes(write_ndpi(&[ifd], 12).to_vec(), "x.ndpi").unwrap();
    assert_eq!(check_cut_tiles(&slide, 0, &jpeg), 0.0);
}

#[test]
fn ndpi_offsets_past_4_gib() {
    let base = rgb_pattern(640, 384, 4);
    let level1 = halve(&base);
    let ifds = |_: ()| {
        let (a, _) = ndpi_level(&base, 20.0, true, 8, true);
        let (b, _) = ndpi_level(&level1, 20.0, true, 4, true);
        let (c, _) = ndpi_level(&rgb_pattern(200, 80, 1), -1.0, true, 0, false);
        vec![a, b, c]
    };
    let small = open_bytes(write_ndpi(&ifds(()), 12).to_vec(), "x.ndpi").unwrap();
    // the same file with everything but its header past 5 GiB, held sparsely
    let far = 5u64 << 30;
    let sparse = write_ndpi(&ifds(()), far);
    let tiff = TiffFile::open(&sparse).unwrap();
    assert!(tiff.ndpi);
    assert!(tiff.ifds[0].offset > far);
    assert!(tiff.ifds[0].unsigned(TAG_STRIP_OFFSETS).unwrap() >= far);
    assert_eq!(
        tiff.ifds[0].ascii(TAG_MODEL).as_deref(),
        Some("C13220"),
        "an out-of-line value past 4 GiB"
    );
    let big = open_slide(Box::new(sparse), "x.ndpi").unwrap();
    assert_eq!(big.levels.len(), 2);
    assert_eq!(big.vendor.scanner.as_deref(), Some("C13220"));
    for level in 0..2 {
        let lv = &big.levels[level];
        for row in 0..lv.tiles_down() {
            for column in 0..lv.tiles_across() {
                assert_eq!(
                    big.read_tile(level, column, row, 0).unwrap(),
                    small.read_tile(level, column, row, 0).unwrap()
                );
            }
        }
    }
    assert_eq!(big.read_extra(0).unwrap(), small.read_extra(0).unwrap());
}

#[test]
fn corrupted_ndpi_files_never_panic() {
    // As corrupted_slide_files_never_panic, for NDPI: the directories with their 64-bit high
    // words, and the level JPEGs' headers, restart markers and McuStarts.
    let base = rgb_pattern(400, 240, 5);
    let level1 = halve(&base);
    let (base_ifd, _) = ndpi_level(&base, 20.0, true, 5, true);
    let (level1_ifd, _) = ndpi_level(&level1, 20.0, false, 5, false);
    let (macro_ifd, _) = ndpi_level(&rgb_pattern(120, 40, 2), -1.0, true, 0, false);
    let source = write_ndpi(&[base_ifd, level1_ifd, macro_ifd], 12).to_vec();
    let mut state = 0x9E37_79B9_7F4A_7C15u64;
    let mut next = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    let mut opened = 0;
    for _ in 0..400 {
        let mut bytes = source.clone();
        let flips = 1 + next() % 8;
        for _ in 0..flips {
            let at = match next() % 4 {
                0 => (next() % 16) as usize,
                1 => (next() % bytes.len() as u64) as usize,
                _ => bytes.len() - 1 - (next() % 2048.min(bytes.len() as u64 - 1)) as usize,
            };
            bytes[at] = match next() % 3 {
                0 => next() as u8,
                1 => 0xFF,
                _ => 0,
            };
        }
        let Ok(slide) = open_bytes(bytes, "fuzz.ndpi") else {
            continue;
        };
        opened += 1;
        let _ = slide_layout_json(&slide);
        for level in 0..slide.levels.len() {
            let l = &slide.levels[level];
            for row in 0..l.tiles_down().min(4) {
                for column in 0..l.tiles_across().min(4) {
                    let _ = slide.read_tile(level, column, row, 0);
                }
            }
        }
        for extra in 0..slide.extras.len() {
            let _ = slide.read_extra(extra);
        }
    }
    assert!(opened > 50, "only {opened} corrupted files opened");
}

#[test]
fn caller_attributes_cannot_replace_identifiers_or_pixel_geometry() {
    for key in [
        "SOPInstanceUID",
        "(0008,0018)",
        "00080018",
        "0008,0016",
        "MediaStorageSOPInstanceUID",
        "(0002,0010)",
        "Rows",
        "(0028,0011)",
        "NumberOfFrames",
        "TotalPixelMatrixColumns",
    ] {
        assert!(super::convert::is_protected_attribute(key), "{key}");
    }
    for key in [
        "PatientID",
        "(0010,0020)",
        "SpecimenDescriptionSequence[0].SpecimenIdentifier",
        "ContainerIdentifier",
    ] {
        assert!(!super::convert::is_protected_attribute(key), "{key}");
    }
}

#[test]
fn xml_entities_after_a_long_run_of_ampersands() {
    let text = format!("{}&amp;x", "&".repeat(100_000));
    let out = super::xml::unescape(&text);
    assert!(out.ends_with("&x"));
    assert_eq!(out.len(), 100_000 + 2);
}

// ---------------------------------------------------------------------------------------------
// output conformance: photometric, pixel spacing, ICC, tile checks, Extended Offset Table
// ---------------------------------------------------------------------------------------------

/// X/YResolution of 0.5 µm per pixel (20,000 pixels per cm).
fn with_resolution(mut entries: Vec<(u16, Val)>) -> Vec<(u16, Val)> {
    entries.push((TAG_X_RESOLUTION, Val::Rational(vec![(20_000, 1)])));
    entries.push((TAG_Y_RESOLUTION, Val::Rational(vec![(20_000, 1)])));
    entries.push((TAG_RESOLUTION_UNIT, Val::Short(vec![3])));
    entries
}

fn tiled_raw(image: &Pixels, tile: u32, photometric: u16, bits: u16) -> TestIfd {
    let bytes = usize::from(bits / 8);
    let mut blocks = Vec::new();
    for row in 0..image.height.div_ceil(tile) {
        for column in 0..image.width.div_ceil(tile) {
            blocks.push(Some(tile_of(image, column, row, tile, tile, bytes)));
        }
    }
    TestIfd {
        entries: with_resolution(tiled_entries(
            image.width,
            image.height,
            tile,
            COMPRESSION_NONE,
            photometric,
            image.samples,
            bits,
        )),
        blocks,
        tiled: true,
        sub_ifds: vec![],
    }
}

/// A sink that keeps each instance in memory, patching only when told it may.
#[derive(Default)]
struct MemorySink {
    patchable: bool,
    files: Vec<Vec<u8>>,
    patches: usize,
}

impl SlideSink for MemorySink {
    fn begin(&mut self, _: &SlideInstanceInfo) -> std::io::Result<()> {
        self.files.push(Vec::new());
        Ok(())
    }
    fn write(&mut self, chunk: &[u8]) -> std::io::Result<()> {
        self.files.last_mut().unwrap().extend_from_slice(chunk);
        Ok(())
    }
    fn end(&mut self) -> std::io::Result<()> {
        Ok(())
    }
    fn can_patch(&self) -> bool {
        self.patchable
    }
    fn patch(&mut self, offset: u64, bytes: &[u8]) -> std::io::Result<()> {
        assert!(self.patchable);
        self.patches += 1;
        let file = self.files.last_mut().unwrap();
        let at = offset as usize;
        file[at..at + bytes.len()].copy_from_slice(bytes);
        Ok(())
    }
}

/// Converts with deterministic UIDs and time into a [`MemorySink`].
fn convert_in_memory(slide: &Slide, patchable: bool) -> MemorySink {
    let next = std::cell::Cell::new(0u32);
    let uid = || {
        next.set(next.get() + 1);
        format!("1.2.826.0.1.3680043.10.999.{}", next.get())
    };
    let mut options = SlideConvertOptions::new(&uid);
    options.now = Some("20260102030405".into());
    let mut sink = MemorySink {
        patchable,
        ..Default::default()
    };
    convert_slide(slide, &options, &mut sink).unwrap();
    sink
}

fn eot_of(bytes: &[u8]) -> Option<(Vec<u64>, Vec<u64>)> {
    let object = crate::dicom_io::read_dicom_bytes(bytes).unwrap();
    let table = |tag| object.get(tag).map(|e| e.to_multi_int::<u64>().unwrap());
    Some((
        table(dcmnorm_dictionary::tags::EXTENDED_OFFSET_TABLE)?,
        table(dcmnorm_dictionary::tags::EXTENDED_OFFSET_TABLE_LENGTHS)?,
    ))
}

fn index_of(bytes: &[u8], use_offset_tables: bool) -> crate::dicom_io::FrameIndex {
    crate::dicom_io::index_frames(
        &mut std::io::Cursor::new(bytes),
        &crate::dicom_io::IndexFramesOptions {
            use_offset_tables,
            ..Default::default()
        },
    )
    .unwrap()
}

#[test]
fn min_is_white_samples_become_monochrome2_exactly() {
    use dcmnorm_dictionary::tags;
    let grey8 = Pixels {
        width: 256,
        height: 128,
        samples: 1,
        data: (0..256 * 128).map(|i: u32| (i * 7 % 251) as u8).collect(),
    };
    let grey16 = grey16_pattern(256, 128, 37);
    for (image, bits) in [(&grey8, 8u16), (&grey16, 16)] {
        let bytes = write_tiff(&[tiled_raw(image, 128, 0, bits)], false, true);
        let slide = open_bytes(bytes, "white.tif").unwrap();
        assert_eq!(
            slide.levels[0].pixel_format.photometric_interpretation,
            "MONOCHROME2"
        );
        let stored = tile_of(image, 1, 0, 128, 128, usize::from(bits / 8));
        let inverted: Vec<u8> = if bits == 8 {
            stored.iter().map(|v| 255 - v).collect()
        } else {
            stored
                .chunks_exact(2)
                .flat_map(|c| (u16::MAX - u16::from_le_bytes([c[0], c[1]])).to_le_bytes())
                .collect()
        };
        assert_eq!(
            slide.read_tile(0, 1, 0, 0).unwrap().data,
            inverted,
            "{bits}"
        );
        let (dir, files) = convert_to_dir(&slide, "min-is-white", RawTileEncoding::Native);
        let level = header_of(&files[0]);
        assert_eq!(
            text(&level, tags::PHOTOMETRIC_INTERPRETATION),
            "MONOCHROME2"
        );
        assert_eq!(text(&level, tags::PRESENTATION_LUT_SHAPE), "IDENTITY");
        std::fs::remove_dir_all(dir).unwrap();
    }
    // compressed MinIsWhite tiles can't be inverted without recoding them: refused
    let grey_jpeg = encode_jpeg_grey(&grey8.data[..128 * 128], 128, 128);
    let mut entries = with_resolution(tiled_entries(128, 128, 128, COMPRESSION_JPEG, 0, 1, 8));
    entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii("x".into())));
    let bytes = write_tiff(
        &[TestIfd {
            entries,
            blocks: vec![Some(grey_jpeg)],
            tiled: true,
            sub_ifds: vec![],
        }],
        false,
        true,
    );
    let error = open_bytes(bytes, "white-jpeg.tif").unwrap_err();
    assert!(error.to_string().contains("MinIsWhite"), "{error}");
}

#[test]
fn extras_get_their_own_icc_profile_or_srgb_and_names_are_anchored() {
    use dcmnorm_dictionary::tags;
    let slide_icc = b"slide scanner profile bytes".to_vec();
    let overview_icc = b"overview camera profile".to_vec();
    let base = rgb_pattern(512, 256, 1);
    let mut base_ifd = tiled_raw(&base, 128, 2, 8);
    base_ifd
        .entries
        .push((TAG_ICC_PROFILE, Val::Undefined(slide_icc.clone())));
    let half = halve(&base);
    // a reduced copy whose description only mentions a label: a level, not an extra
    let mut half_ifd = tiled_raw(&half, 128, 2, 8);
    half_ifd.entries.push((
        TAG_IMAGE_DESCRIPTION,
        Val::Ascii("Reduced copy (labelled by the scanner)".into()),
    ));
    let strip = |image: &Pixels, description: &str, icc: Option<&Vec<u8>>| {
        let mut entries = strip_entries(image.width, image.height, COMPRESSION_NONE, 2, 3);
        entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(description.into())));
        if let Some(icc) = icc {
            entries.push((TAG_ICC_PROFILE, Val::Undefined(icc.clone())));
        }
        TestIfd {
            entries,
            blocks: vec![Some(image.data.clone())],
            tiled: false,
            sub_ifds: vec![],
        }
    };
    let bytes = write_tiff(
        &[
            base_ifd,
            half_ifd,
            strip(&rgb_pattern(60, 40, 2), "Label_Image", None),
            strip(&rgb_pattern(90, 40, 3), "macro image", Some(&overview_icc)),
            strip(&halve(&half), "Thumbnail", None),
        ],
        false,
        true,
    );
    let slide = open_bytes(bytes, "icc.tif").unwrap();
    assert_eq!(slide.levels.len(), 2, "the 'labelled' copy is a level");
    let kinds: Vec<WsiExtraKind> = slide.extras.iter().map(|e| e.kind.clone()).collect();
    assert_eq!(
        kinds,
        [
            WsiExtraKind::Label,
            WsiExtraKind::Overview,
            WsiExtraKind::Thumbnail
        ]
    );
    let (dir, files) = convert_to_dir(&slide, "icc", RawTileEncoding::Native);
    let icc_of = |kind: &str| -> Option<Vec<u8>> {
        let object = files
            .iter()
            .map(|f| header_of(f))
            .find(|o| text(o, tags::IMAGE_TYPE).split('\\').nth(2) == Some(kind))
            .unwrap();
        let path = &object
            .get(tags::OPTICAL_PATH_SEQUENCE)
            .unwrap()
            .items()
            .unwrap()[0];
        path.get(tags::ICC_PROFILE).map(|e| {
            let mut bytes = e.to_bytes().unwrap().to_vec();
            bytes.truncate(bytes.len() - usize::from(bytes.last() == Some(&0)));
            bytes
        })
    };
    let padded = |mut b: Vec<u8>| {
        b.truncate(b.len() - usize::from(b.last() == Some(&0)));
        b
    };
    assert_eq!(icc_of("VOLUME"), Some(padded(slide_icc.clone())));
    assert_eq!(icc_of("THUMBNAIL"), Some(padded(slide_icc.clone())));
    assert_eq!(icc_of("OVERVIEW"), Some(padded(overview_icc.clone())));
    let label = icc_of("LABEL");
    assert_ne!(label, Some(padded(slide_icc.clone())));
    #[cfg(feature = "render")]
    assert!(label.is_some_and(|icc| icc.len() > 128), "sRGB");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_level_mixing_tile_codings_is_refused() {
    let base = rgb_pattern(512, 256, 4);
    type Tiles = Vec<Option<Vec<u8>>>;
    let build = |replace: &dyn Fn(&mut Tiles)| {
        let (tables, mut tiles) = jpeg_tiles(&base, 128, false);
        replace(&mut tiles);
        let mut entries = with_resolution(tiled_entries(512, 256, 128, COMPRESSION_JPEG, 6, 3, 8));
        entries.push((TAG_JPEG_TABLES, Val::Undefined(tables)));
        let bytes = write_tiff(
            &[TestIfd {
                entries,
                blocks: tiles,
                tiled: true,
                sub_ifds: vec![],
            }],
            false,
            true,
        );
        let slide = open_bytes(bytes, "mixed.tif").unwrap();
        let uid = generate_uid;
        let options = SlideConvertOptions::new(&uid);
        let mut sink = MemorySink::default();
        convert_slide(&slide, &options, &mut sink).map(|_| ())
    };
    assert_eq!(build(&|_| {}), Ok(()));
    // a tile of another size
    let error = build(&|tiles| {
        let small = tile_of(&base, 1, 0, 64, 64, 1);
        tiles[1] = Some(encode_jpeg(&small, 64, 64, false));
    })
    .unwrap_err();
    assert!(error.to_string().contains("tile (1, 0)"), "{error}");
    // a tile of other chroma subsampling (4:4:4 among 4:2:0)
    let error = build(&|tiles| {
        let tile = tile_of(&base, 2, 1, 128, 128, 1);
        tiles[6] = Some(encode_jpeg(&tile, 128, 128, true));
    })
    .unwrap_err();
    assert!(
        matches!(&error, SlideError::Unsupported(m) if m.contains("mixes")),
        "{error}"
    );
}

#[test]
fn ome_channels_stored_as_samples_are_optical_paths() {
    // three uint8 channels as the samples of one MINISBLACK directory, planar and contiguous
    let image = rgb_pattern(300, 200, 7);
    let channel = |k: usize| -> Pixels {
        Pixels {
            width: image.width,
            height: image.height,
            samples: 1,
            data: image.data.iter().skip(k).step_by(3).copied().collect(),
        }
    };
    let xml = r#"<?xml version="1.0" encoding="UTF-8"?><OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06"><Image ID="Image:0" Name="slide"><Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint8" SizeX="300" SizeY="200" SizeC="3" SizeZ="1" SizeT="1" PhysicalSizeX="0.5" PhysicalSizeY="0.5"><Channel ID="Channel:0:0" Name="DAPI" SamplesPerPixel="1"/><Channel ID="Channel:0:1" Name="FITC" SamplesPerPixel="1"/><Channel ID="Channel:0:2" Name="TRITC" SamplesPerPixel="1"/><TiffData IFD="0" PlaneCount="1"/></Pixels></Image></OME>"#;
    // as tifffile writes it: one Channel for all three samples
    let one_channel = r#"<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06"><Image ID="Image:0" Name="Image0"><Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint8" SizeX="300" SizeY="200" SizeC="3" SizeZ="1" SizeT="1" Interleaved="false" PhysicalSizeX="0.5" PhysicalSizeY="0.5"><Channel ID="Channel:0:0" SamplesPerPixel="3" Name="DAPI"><LightPath/></Channel><TiffData IFD="0" PlaneCount="1"/></Pixels></Image></OME>"#;
    for (planar, xml) in [
        (true, xml),
        (false, xml),
        (true, one_channel),
        (false, one_channel),
    ] {
        let per_channel = xml.contains("TRITC");
        let mut blocks = Vec::new();
        if planar {
            for k in 0..3 {
                let plane = channel(k);
                for row in 0..2 {
                    for column in 0..3 {
                        blocks.push(Some(tile_of(&plane, column, row, 128, 128, 1)));
                    }
                }
            }
        } else {
            for row in 0..2 {
                for column in 0..3 {
                    blocks.push(Some(tile_of(&image, column, row, 128, 128, 1)));
                }
            }
        }
        let mut entries = tiled_entries(300, 200, 128, COMPRESSION_NONE, 1, 3, 8);
        entries.retain(|(tag, _)| *tag != TAG_PLANAR_CONFIGURATION);
        entries.push((
            TAG_PLANAR_CONFIGURATION,
            Val::Short(vec![if planar { 2 } else { 1 }]),
        ));
        entries.push((TAG_IMAGE_DESCRIPTION, Val::Ascii(xml.into())));
        let bytes = write_tiff(
            &[TestIfd {
                entries,
                blocks,
                tiled: true,
                sub_ifds: vec![],
            }],
            false,
            true,
        );
        let slide = open_bytes(bytes, "channels.ome.tif").unwrap();
        assert_eq!(slide.optical_paths.len(), 3, "planar {planar}");
        if per_channel {
            assert_eq!(slide.optical_paths[2].description.as_deref(), Some("TRITC"));
        }
        assert!(!slide.optical_paths[0].brightfield);
        assert_eq!(slide.levels[0].images.len(), 3);
        assert_eq!(
            slide.levels[0].pixel_format.photometric_interpretation,
            "MONOCHROME2"
        );
        for k in 0..3 {
            assert_eq!(
                slide.read_tile(0, 2, 1, k).unwrap().data,
                tile_of(&channel(k), 2, 1, 128, 128, 1),
                "planar {planar} channel {k}"
            );
        }
        let (dir, files) = convert_to_dir(&slide, "ome-samples", RawTileEncoding::Native);
        let layout = describe_wsi_layout_files(&files).unwrap();
        assert_eq!(layout.optical_paths.len(), 3);
        assert_eq!(layout.levels[0].level.optical_paths, 3);
        assert_eq!(layout.levels[0].level.number_of_frames, 3 * 3 * 2);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[test]
fn levels_get_an_extended_offset_table_the_frame_index_uses() {
    let (bytes, _, _, _) = build_svs(false, false, true);
    let slide = open_bytes(bytes, "case.svs").unwrap();
    // a sink that patches: every multi-frame encapsulated level has one
    let patched = convert_in_memory(&slide, true);
    assert!(patched.patches >= 2);
    let level0 = &patched.files[0];
    let (offsets, lengths) = eot_of(level0).expect("an Extended Offset Table");
    let frames = slide.levels[0].tiles_across() as usize * slide.levels[0].tiles_down() as usize;
    assert_eq!(offsets.len(), frames);
    let index = index_of(level0, true);
    assert_eq!(index.method, Some(crate::dicom_io::FrameIndexMethod::Eot));
    assert!(index.complete);
    // the spans it gives are the ones a walk of the fragments finds
    let scanned = index_of(level0, false);
    assert_eq!(
        scanned.method,
        Some(crate::dicom_io::FrameIndexMethod::Scan)
    );
    assert_eq!(index.spans, scanned.spans);
    // a span is the frame's item, header included: at its offset from the first item, 8 bytes
    // plus the frame padded to even length
    let spans = index.spans.clone().unwrap();
    for (k, &(start, length)) in spans.iter().enumerate() {
        assert_eq!(start - spans[0].0, offsets[k], "frame {k}");
        assert_eq!(length, 8 + lengths[k] + lengths[k] % 2, "frame {k}");
    }
    // the Basic Offset Table stays empty (PS3.5 A.4)
    let pixel = index.value_offset as usize;
    assert_eq!(
        &level0[pixel..pixel + 8],
        &[0xFE, 0xFF, 0x00, 0xE0, 0, 0, 0, 0]
    );
    // without patching, a level of few frames goes without, as before
    let plain = convert_in_memory(&slide, false);
    assert!(eot_of(&plain.files[0]).is_none());
    // single-frame extras never have one
    assert!(eot_of(patched.files.last().unwrap()).is_none());
}

#[test]
fn a_level_of_many_frames_gets_the_same_table_without_patching() {
    // 1024 tiles of 16 x 16: read twice when the sink can't patch, and the result is the same
    // file a patching sink gets
    let base = rgb_pattern(512, 512, 8);
    let (tables, tiles) = jpeg_tiles(&base, 16, false);
    let mut entries = with_resolution(tiled_entries(512, 512, 16, COMPRESSION_JPEG, 6, 3, 8));
    entries.push((TAG_JPEG_TABLES, Val::Undefined(tables)));
    let bytes = write_tiff(
        &[TestIfd {
            entries,
            blocks: tiles,
            tiled: true,
            sub_ifds: vec![],
        }],
        false,
        true,
    );
    let slide = open_bytes(bytes, "many.tif").unwrap();
    assert_eq!(
        slide.levels[0].tiles_across() * slide.levels[0].tiles_down(),
        EOT_PREPASS_MIN_FRAMES as u32
    );
    let patched = convert_in_memory(&slide, true);
    let read_twice = convert_in_memory(&slide, false);
    assert_eq!(read_twice.patches, 0);
    assert!(eot_of(&read_twice.files[0]).is_some());
    assert!(
        patched.files[0] == read_twice.files[0],
        "same bytes either way"
    );
    assert_eq!(
        index_of(&read_twice.files[0], true).method,
        Some(crate::dicom_io::FrameIndexMethod::Eot)
    );
}
