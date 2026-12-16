//! `registration_memory_bytes` is an upper bound on what a registration allocates: measured with a
//! counting allocator, so this file holds one test.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use dcmnorm::dicom_io::{
    estimate_translation, plan_volume_from_geometry, register_rigid_monitored,
    registration_memory_bytes, Initialization, MetricChoice, RegistrationMonitor,
    RegistrationOptions, SliceStackGeometry, TranslationOptions, Volume,
};

struct Counting;

static USED: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

// SAFETY: every call goes to the system allocator as it came.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let used = USED.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
        PEAK.fetch_max(used, Ordering::Relaxed);
        System.alloc(layout)
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        USED.fetch_sub(layout.size(), Ordering::Relaxed);
        System.dealloc(pointer, layout)
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// The most memory `work` held at a time, on top of what was held before.
fn peak(work: impl FnOnce()) -> u64 {
    let before = USED.load(Ordering::Relaxed);
    PEAK.store(before, Ordering::Relaxed);
    work();
    (PEAK.load(Ordering::Relaxed) - before) as u64
}

struct NoClock;

impl RegistrationMonitor for NoClock {
    fn elapsed(&self) -> Duration {
        Duration::ZERO
    }
}

/// A body with an off-centre cavity that changes from slice to slice, moved by `shift` mm.
fn volume(size: u16, slices: u16, modality: &str, shift: f64) -> Volume {
    let spacing = 400.0 / f64::from(size);
    let plan = plan_volume_from_geometry(&SliceStackGeometry {
        rows: size,
        cols: size,
        row_vector: [1.0, 0.0, 0.0],
        col_vector: [0.0, 1.0, 0.0],
        positions: (0..slices)
            .map(|k| [-200.0, -200.0, f64::from(k) * 2.5])
            .collect(),
        row_spacing_mm: spacing,
        col_spacing_mm: spacing,
    })
    .unwrap();
    let mut samples = Vec::new();
    for position in &plan.positions {
        let z = position[2] - shift;
        let radius = 40.0 + 20.0 * (z / 30.0).sin();
        for row in 0..size {
            for col in 0..size {
                let x = position[0] + f64::from(col) * spacing - shift;
                let y = position[1] + f64::from(row) * spacing - shift;
                let body = (x / 170.0).powi(2) + (y / 120.0).powi(2) < 1.0;
                let cavity = (x - 60.0).powi(2) + (y + 10.0).powi(2) < radius * radius;
                samples.push(match (body, cavity) {
                    (true, false) => 40.0,
                    (true, true) => -800.0,
                    _ => -1000.0,
                });
            }
        }
    }
    plan.build_volume(samples, Some(modality.to_owned()))
        .unwrap()
}

#[test]
fn a_registration_allocates_no_more_than_said() {
    let fixed = volume(256, 100, "CT", 0.0);
    let same = volume(200, 120, "CT", 8.0);
    let other = volume(200, 120, "MR", 8.0);

    let bound = registration_memory_bytes(&fixed, &same, None);
    let used = peak(|| {
        estimate_translation(&fixed, &same, &TranslationOptions::default()).unwrap();
    });
    println!("estimate: {used} of {bound}");
    assert!(used <= bound, "estimate: {used} > {bound}");

    let defaults = RegistrationOptions::default();
    let every_voxel = RegistrationOptions {
        max_samples: 100_000_000,
        initialization: Initialization::Multi,
        levels_mm: vec![4.0, 2.0],
        max_iterations: 2,
        ..defaults.clone()
    };
    let full_resolution = RegistrationOptions {
        levels_mm: vec![1.5],
        max_memory_bytes: u64::MAX,
        max_iterations: 2,
        ..defaults.clone()
    };
    let mutual_information = RegistrationOptions {
        metric: MetricChoice::MattesMi,
        histogram_bins: 256,
        levels_mm: vec![4.0],
        max_iterations: 2,
        ..defaults.clone()
    };
    for (name, moving, options) in [
        ("defaults", &same, &defaults),
        ("every voxel, several starts", &same, &every_voxel),
        ("full resolution", &same, &full_resolution),
        ("mutual information", &other, &mutual_information),
    ] {
        let bound = registration_memory_bytes(&fixed, moving, Some(options));
        let used = peak(|| {
            register_rigid_monitored(&fixed, moving, options, &NoClock).unwrap();
        });
        println!("{name}: {used} of {bound}");
        assert!(used <= bound, "{name}: {used} > {bound}");
    }

    // A cap that nothing reaches is no need, and nothing overflows.
    let uncapped = RegistrationOptions {
        max_memory_bytes: u64::MAX,
        ..defaults.clone()
    };
    assert_eq!(
        registration_memory_bytes(&fixed, &same, Some(&uncapped)),
        registration_memory_bytes(&fixed, &same, Some(&defaults)),
    );
    let huge = RegistrationOptions {
        levels_mm: vec![1e-300, f64::NAN, 1e300],
        max_samples: usize::MAX,
        max_memory_bytes: u64::MAX,
        ..defaults
    };
    assert!(registration_memory_bytes(&fixed, &same, Some(&huge)) > 1 << 30);
}
