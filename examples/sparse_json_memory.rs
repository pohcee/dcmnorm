//! Peak heap while turning the header of a TILED_SPARSE level with many frames into DICOM JSON
//! (the WebAssembly binding's `readJson` path):
//! `cargo run --release --example sparse_json_memory [frames]`. With `TREE=1` the JSON is
//! written through a JSON tree of the whole data set (`write_dicom_json_with_options`), for
//! comparison with `write_dicom_json_owned`.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

struct Counting;
static CURRENT: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(layout) };
        if !p.is_null() {
            let now = CURRENT.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
            PEAK.fetch_max(now, Ordering::Relaxed);
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
        unsafe { System.dealloc(p, layout) };
        CURRENT.fetch_sub(layout.size(), Ordering::Relaxed);
    }
}

#[global_allocator]
static GLOBAL: Counting = Counting;

fn main() {
    let frames: usize = std::env::args()
        .nth(1)
        .and_then(|n| n.parse().ok())
        .unwrap_or(40_000);
    let bytes = header(frames);
    let base = CURRENT.load(Ordering::Relaxed);
    PEAK.store(base, Ordering::Relaxed);
    let started = std::time::Instant::now();
    let json = read_json(&bytes);
    let elapsed = started.elapsed();
    let peak = PEAK.load(Ordering::Relaxed) - base;
    println!(
        "{frames} frames: header {} bytes, JSON {} bytes, peak heap {:.1} MB ({:.0} bytes/frame), {:.0} ms",
        bytes.len(),
        json.len(),
        peak as f64 / 1e6,
        peak as f64 / frames as f64,
        elapsed.as_secs_f64() * 1000.0
    );
}

/// What the WebAssembly binding's `readJson` does with default options.
fn read_json(bytes: &[u8]) -> String {
    use dcmnorm::dicom_io::{
        read_dicom_bytes, write_dicom_json_with_options, DicomJsonBulkDataMode,
        DicomJsonWriteOptions,
    };
    let object = read_dicom_bytes(bytes).unwrap();
    let owned = std::env::var("TREE").is_err();
    let options = DicomJsonWriteOptions {
        bulk_data_mode: DicomJsonBulkDataMode::Uri,
        bulk_data_source: Some(bytes),
        ..Default::default()
    };
    if owned {
        return dcmnorm::dicom_io::write_dicom_json_owned(object, options).unwrap();
    }
    write_dicom_json_with_options(
        &object,
        DicomJsonWriteOptions {
            bulk_data_mode: DicomJsonBulkDataMode::Uri,
            bulk_data_source: Some(bytes),
            ..Default::default()
        },
    )
    .unwrap()
}

/// A TILED_SPARSE level's header as the slide converter writes it: one Per-frame Functional
/// Groups item per frame with its Plane Position (Slide).
fn header(frames: usize) -> Vec<u8> {
    use dcmnorm_core::header::Length;
    use dcmnorm_core::value::DataSetSequence;
    use dcmnorm_core::{DataElement, PrimitiveValue, VR};
    use dcmnorm_dictionary::tags;
    use dcmnorm_object::{FileMetaTableBuilder, InMemDicomObject};
    let meta = FileMetaTableBuilder::new()
        .media_storage_sop_class_uid("1.2.840.10008.5.1.4.1.1.77.1.6")
        .media_storage_sop_instance_uid("1.2.3.4")
        .transfer_syntax("1.2.840.10008.1.2.4.50")
        .build()
        .unwrap();
    let mut object = dcmnorm_object::DefaultDicomObject::new_empty_with_meta(meta);
    let s = |v: &str| PrimitiveValue::Strs(vec![v.to_string()].into());
    object.put(DataElement::new(
        tags::SOP_CLASS_UID,
        VR::UI,
        s("1.2.840.10008.5.1.4.1.1.77.1.6"),
    ));
    object.put(DataElement::new(
        tags::SOP_INSTANCE_UID,
        VR::UI,
        s("1.2.3.4"),
    ));
    object.put(DataElement::new(
        tags::NUMBER_OF_FRAMES,
        VR::IS,
        s(&frames.to_string()),
    ));
    object.put(DataElement::new(
        tags::DIMENSION_ORGANIZATION_TYPE,
        VR::CS,
        s("TILED_SPARSE"),
    ));
    let across = 256usize;
    let items: Vec<InMemDicomObject> = (0..frames)
        .map(|n| {
            let (column, row) = ((n % across) * 256 + 1, (n / across) * 256 + 1);
            let mut position = InMemDicomObject::new_empty();
            position.put(DataElement::new(
                tags::COLUMN_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
                VR::SL,
                PrimitiveValue::I32(vec![column as i32].into()),
            ));
            position.put(DataElement::new(
                tags::ROW_POSITION_IN_TOTAL_IMAGE_PIXEL_MATRIX,
                VR::SL,
                PrimitiveValue::I32(vec![row as i32].into()),
            ));
            position.put(DataElement::new(
                tags::X_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
                VR::DS,
                s(&format!("{:.4}", row as f64 * -0.00025)),
            ));
            position.put(DataElement::new(
                tags::Y_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
                VR::DS,
                s(&format!("{:.4}", column as f64 * -0.00025)),
            ));
            position.put(DataElement::new(
                tags::Z_OFFSET_IN_SLIDE_COORDINATE_SYSTEM,
                VR::DS,
                s("0"),
            ));
            let mut item = InMemDicomObject::new_empty();
            item.put(DataElement::new(
                tags::PLANE_POSITION_SLIDE_SEQUENCE,
                VR::SQ,
                DataSetSequence::new(vec![position], Length::UNDEFINED),
            ));
            item
        })
        .collect();
    object.put(DataElement::new(
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
        VR::SQ,
        DataSetSequence::new(items, Length::UNDEFINED),
    ));
    dcmnorm::dicom_io::write_dicom_bytes(&mut object).unwrap()
}
