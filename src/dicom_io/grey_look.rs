//! What becomes of a grey image whose pixels are stored the way they are to be shown, after which
//! there are no stored grey values any more: grey video to H.264, which has only colour, and rendered
//! pixels that go back into a DICOM object.

use dcmnorm_core::Tag;
#[cfg(feature = "video-codec")]
use dcmnorm_core::{header::Header, DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::tags;
use dcmnorm_object::InMemDicomObject;

#[cfg(feature = "video-codec")]
pub(super) use look::{has_window, GreyLook, Window};

#[cfg(feature = "video-codec")]
mod look {
    use dcmnorm_core::header::HasLength;
    use dcmnorm_core::Tag;
    use dcmnorm_dictionary::tags;
    use dcmnorm_object::DefaultDicomObject;

    use super::super::render::{
        apply_modality_lut, apply_voi_lut, map_window_strict, read_lut_from_sequence,
        resolve_default_window, resolve_grayscale_invert,
    };

    /// One entry for each value of 8 bits.
    type Table = [u8; 256];

    /// What became of the file's window or VOI LUT. `blanked` counts the frames that it shows next to
    /// nothing of, out of `pictures`: frames with nothing but an even ground don't count.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(in super::super) enum Window {
        /// There is none.
        Absent,
        /// There is something, but not two numbers or a table.
        Unusable,
        /// It is used for every frame.
        Applied { blanked: u32, pictures: u32 },
        /// It is used for none.
        Ignored { blanked: u32, pictures: u32 },
        /// Frames have windows of their own, which are used, but not for those `blanked`.
        PerFrame { blanked: u32 },
    }

    /// How bright each stored value of an 8-bit grey video is to be shown, from black to white,
    /// going by what the object says: modality LUT or rescaling, VOI LUT or window, and whether it
    /// is inverted.
    pub(in super::super) struct GreyLook {
        /// One for each frame, or a single one for all.
        tables: Vec<Table>,
        pub(in super::super) window: Window,
    }

    /// How one frame can be shown.
    struct Choice {
        /// The whole range of what can be stored.
        full: Table,
        windowed: Option<Windowed>,
    }

    struct Windowed {
        /// Centre and width. A VOI LUT has none: there is only one in a file.
        key: Option<(f64, f64)>,
        table: Table,
        /// The values that the window does not cut off.
        inside: [bool; 256],
    }

    /// Whether the object says which of its values to show, for any of its frames.
    pub(in super::super) fn has_window(object: &DefaultDicomObject) -> bool {
        let grouped = |groups: Tag| {
            let items = object.get(groups).and_then(|e| e.items());
            let mut items = items.into_iter().flatten();
            items.any(|item| item.get(tags::FRAME_VOILUT_SEQUENCE).is_some())
        };
        let given = |tag: Tag| object.get(tag).is_some_and(|e| !e.value().is_empty());
        given(tags::WINDOW_CENTER)
            || given(tags::VOILUT_SEQUENCE)
            || grouped(tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE)
            || grouped(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
    }

    impl GreyLook {
        /// `stored(n)` gives the values of frame `n`, without bits above BitsStored.
        ///
        /// Like the renderer this does not use a window that shows next to nothing of a frame. But
        /// where the frames share a window, the renderer's choice for each of them would have the
        /// look jump from one to the next, so there most of the frames decide.
        pub(in super::super) fn of<'a>(
            object: &DefaultDicomObject,
            frames: u32,
            stored: &dyn Fn(u32) -> &'a [u8],
        ) -> Self {
            // Without groups for each frame, every frame is to be shown alike.
            let each = object
                .get(tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE)
                .is_some();
            let count = if each { frames.max(1) as usize } else { 1 };
            let choices: Vec<Choice> = (0..count).map(|n| Choice::of(object, n)).collect();
            if choices.iter().all(|choice| choice.windowed.is_none()) {
                let window = if has_window(object) {
                    Window::Unusable
                } else {
                    Window::Absent
                };
                return GreyLook {
                    tables: choices.iter().map(|choice| choice.full).collect(),
                    window,
                };
            }

            let (mut all_pixels, mut all_inside) = (0u64, 0u64);
            let (mut blanked, mut pictures) = (0, 0);
            let mut useless = vec![false; count];
            for n in 0..frames {
                let mut held = [0u64; 256];
                for &value in stored(n) {
                    held[usize::from(value)] += 1;
                }
                let Choice { full, windowed } = &choices[n as usize % count];
                let seen = see(&held, full, windowed.as_ref());
                pictures += u32::from(seen != Seen::NoPicture);
                if seen == Seen::Blanked {
                    blanked += 1;
                    useless[n as usize % count] = true;
                }
                if let Some(windowed) = windowed {
                    all_pixels += sum(&held);
                    all_inside += windowed.count_inside(&held);
                }
            }

            let key = |choice: &Choice| choice.windowed.as_ref().map(|windowed| windowed.key);
            let one = choices.iter().all(|choice| key(choice) == key(&choices[0]));
            let ignored = if pictures == 0 {
                // All that there is may be too faint to tell from noise. The renderer's rule
                // (`apply_voi_window`) keeps it from becoming black or white.
                all_inside * 100 < all_pixels
            } else if one {
                blanked * 2 > pictures
            } else {
                blanked == pictures
            };
            let window = if ignored {
                Window::Ignored { blanked, pictures }
            } else if one {
                Window::Applied { blanked, pictures }
            } else {
                Window::PerFrame { blanked }
            };
            let tables = choices.iter().zip(useless).map(|(choice, useless)| {
                let windowed = choice.windowed.as_ref();
                match windowed.filter(|_| !ignored && (one || !useless)) {
                    Some(windowed) => windowed.table,
                    None => choice.full,
                }
            });
            GreyLook {
                tables: tables.collect(),
                window,
            }
        }

        pub(in super::super) fn table(&self, frame: u32) -> &Table {
            &self.tables[frame as usize % self.tables.len()]
        }
    }

    /// What a window makes of a frame.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Seen {
        /// There is nothing but the ground, and perhaps noise.
        NoPicture,
        Picture,
        /// There is a picture, but with the window next to nothing of it.
        Blanked,
    }

    /// How many pixels there are of each value.
    type Counts = [u64; 256];

    fn sum(counts: &Counts) -> u64 {
        counts.iter().sum()
    }

    /// Those that `table` shows more than noise brighter or darker than their most common value,
    /// the ground. Small things on an even ground are what counts in many videos, so this asks what
    /// differs from the ground, and not how much of the frame that is.
    fn standing_out(counts: &Counts, table: &Table, ground: usize) -> Counts {
        const NOISE: u8 = 8;
        std::array::from_fn(|value| {
            if table[value].abs_diff(table[ground]) > NOISE {
                counts[value]
            } else {
                0
            }
        })
    }

    fn most_common(counts: &Counts) -> usize {
        (0..256).max_by_key(|&n| counts[n]).unwrap_or(0)
    }

    fn see(held: &Counts, full: &Table, windowed: Option<&Windowed>) -> Seen {
        // 0.02% of the frame. Fewer are dust.
        let few = (sum(held) / 5000).max(16);
        let ground = most_common(held);
        let picture = standing_out(held, full, ground);
        if sum(&picture) < few {
            return Seen::NoPicture;
        }
        let Some(windowed) = windowed else {
            return Seen::Picture;
        };
        let is_lost = |counts: &Counts, ground: usize| {
            let left = sum(&standing_out(counts, &windowed.table, ground));
            left < few || left * 100 < sum(counts)
        };
        // The outline alone, such as that of tissue which is all white on black, is not the picture,
        // unless it had no shades to begin with.
        let ground_of_picture = most_common(&picture);
        let shades = standing_out(&picture, full, ground_of_picture);
        let no_shades_left = || {
            is_lost(&shades, ground_of_picture)
                || windowed.count_inside(&picture) * 100 < sum(&picture)
        };
        if is_lost(&picture, ground) || sum(&shades) >= few && no_shades_left() {
            Seen::Blanked
        } else {
            Seen::Picture
        }
    }

    impl Windowed {
        fn count_inside(&self, counts: &Counts) -> u64 {
            let inside = counts.iter().zip(self.inside).filter(|(_, inside)| *inside);
            inside.map(|(count, _)| count).sum()
        }
    }

    impl Choice {
        fn of(object: &DefaultDicomObject, frame: usize) -> Self {
            let bits = object
                .get(tags::BITS_STORED)
                .and_then(|e| e.uint16().ok())
                .filter(|bits| (1..8).contains(bits));
            let most = bits.map_or(255, |bits| (1usize << bits) - 1);
            let mut values: Vec<f64> = (0..=most).map(|value| value as f64).collect();
            apply_modality_lut(object, frame, &mut values);

            let photometric = object.get(tags::PHOTOMETRIC_INTERPRETATION);
            let photometric = photometric
                .and_then(|e| e.to_str().ok())
                .unwrap_or_default();
            let invert = resolve_grayscale_invert(object, photometric.trim());
            let table = |shown: &[u8]| -> Table {
                std::array::from_fn(|value| {
                    let shown = shown[value.min(most)];
                    if invert {
                        255 - shown
                    } else {
                        shown
                    }
                })
            };

            let low = values.iter().copied().fold(f64::INFINITY, f64::min);
            let high = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            let range = (high - low).max(f64::MIN_POSITIVE);
            let full = values
                .iter()
                .map(|v| ((v - low) / range * 255.0).round() as u8);
            let full: Vec<u8> = full.collect();

            let windowed = match read_lut_from_sequence(object, tags::VOILUT_SEQUENCE) {
                Some(lut) => Some(Windowed {
                    key: None,
                    table: table(&apply_voi_lut(&values, &lut)),
                    inside: [true; 256],
                }),
                None => match resolve_default_window(object, frame) {
                    (Some(center), Some(width)) => {
                        let half = (width - 1.0) / 2.0;
                        let within = center - 0.5 - half..=center - 0.5 + half;
                        Some(Windowed {
                            key: Some((center, width)),
                            table: table(&map_window_strict(&values, center, width)),
                            inside: std::array::from_fn(|v| within.contains(&values[v.min(most)])),
                        })
                    }
                    _ => None,
                },
            };
            Choice {
                full: table(&full),
                windowed,
            }
        }
    }
}

/// Attributes of an image that speak of stored grey values: which of them to show and how, what they
/// measure, which of them are padding, and how often each occurs (PS3.3). Also the colour that a
/// display gives them, and an ICC profile, which grey is shown without.
#[allow(deprecated)] // Old files have the retired ones.
const ABOUT_STORED_VALUES: [Tag; 55] = [
    tags::RESCALE_INTERCEPT,
    tags::RESCALE_SLOPE,
    tags::RESCALE_TYPE,
    tags::MODALITY_LUT_SEQUENCE,
    tags::WINDOW_CENTER,
    tags::WINDOW_WIDTH,
    tags::WINDOW_CENTER_WIDTH_EXPLANATION,
    tags::VOILUT_FUNCTION,
    tags::VOILUT_SEQUENCE,
    tags::PRESENTATION_LUT_SHAPE,
    tags::PRESENTATION_LUT_SEQUENCE,
    tags::ILLUMINATION,
    tags::REFLECTED_AMBIENT_LIGHT,
    // What they measure.
    tags::REAL_WORLD_VALUE_MAPPING_SEQUENCE,
    tags::PIXEL_INTENSITY_RELATIONSHIP,
    tags::PIXEL_INTENSITY_RELATIONSHIP_SIGN,
    tags::PIXEL_INTENSITY_RELATIONSHIP_LUT_SEQUENCE,
    tags::DOSE_GRID_SCALING,
    tags::PIXEL_VALUE_MAPPING_TO_CODED_CONCEPT_SEQUENCE,
    // Subtracting a mask is arithmetic on them.
    tags::MASK_SUBTRACTION_SEQUENCE,
    tags::RECOMMENDED_VIEWING_MODE,
    tags::MASK_VISIBILITY_PERCENTAGE,
    tags::FRAME_PIXEL_SHIFT_SEQUENCE,
    // Padding, extremes and counts.
    tags::PIXEL_PADDING_VALUE,
    tags::PIXEL_PADDING_RANGE_LIMIT,
    tags::SMALLEST_IMAGE_PIXEL_VALUE,
    tags::LARGEST_IMAGE_PIXEL_VALUE,
    tags::SMALLEST_PIXEL_VALUE_IN_SERIES,
    tags::LARGEST_PIXEL_VALUE_IN_SERIES,
    tags::SMALLEST_IMAGE_PIXEL_VALUE_IN_PLANE,
    tags::LARGEST_IMAGE_PIXEL_VALUE_IN_PLANE,
    tags::SMALLEST_VALID_PIXEL_VALUE,
    tags::LARGEST_VALID_PIXEL_VALUE,
    tags::HISTOGRAM_SEQUENCE,
    // The colour that a display gives them.
    tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
    tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
    tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
    tags::ALPHA_PALETTE_COLOR_LOOKUP_TABLE_DESCRIPTOR,
    tags::PALETTE_COLOR_LOOKUP_TABLE_UID,
    tags::RED_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    tags::GREEN_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    tags::BLUE_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    tags::ALPHA_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    tags::SEGMENTED_RED_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    tags::SEGMENTED_GREEN_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    tags::SEGMENTED_BLUE_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    tags::SEGMENTED_ALPHA_PALETTE_COLOR_LOOKUP_TABLE_DATA,
    tags::STORED_VALUE_COLOR_RANGE_SEQUENCE,
    tags::DATA_FRAME_ASSIGNMENT_SEQUENCE,
    tags::BLENDING_LUT1_SEQUENCE,
    tags::BLENDING_LUT2_SEQUENCE,
    tags::ENHANCED_PALETTE_COLOR_LOOKUP_TABLE_SEQUENCE,
    tags::PALETTE_COLOR_LOOKUP_TABLE_SEQUENCE,
    tags::ICC_PROFILE,
    tags::COLOR_SPACE,
];

/// The same in an item of a functional group, or of a sequence that holds such things among others.
const ABOUT_STORED_VALUES_IN_ITEMS: [Tag; 16] = [
    tags::FRAME_VOILUT_SEQUENCE,
    tags::PIXEL_VALUE_TRANSFORMATION_SEQUENCE,
    // In ImageDataTypeSequence.
    tags::ZERO_VELOCITY_PIXEL_VALUE,
    // In SequenceOfUltrasoundRegions, whose places and lengths stay true.
    tags::PIXEL_COMPONENT_ORGANIZATION,
    tags::PIXEL_COMPONENT_MASK,
    tags::PIXEL_COMPONENT_RANGE_START,
    tags::PIXEL_COMPONENT_RANGE_STOP,
    tags::PIXEL_COMPONENT_PHYSICAL_UNITS,
    tags::PIXEL_COMPONENT_DATA_TYPE,
    tags::NUMBER_OF_TABLE_BREAK_POINTS,
    tags::TABLE_OF_X_BREAK_POINTS,
    tags::TABLE_OF_Y_BREAK_POINTS,
    tags::NUMBER_OF_TABLE_ENTRIES,
    tags::TABLE_OF_PIXEL_VALUES,
    tags::TABLE_OF_PARAMETER_VALUES,
    tags::PIXEL_VALUE_MAPPING_CODE_SEQUENCE,
];

/// The sequences whose items are looked through. Others, such as an icon, have pixels of their own or
/// describe other images.
const HOLDERS: [Tag; 5] = [
    tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
    tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
    tags::SEQUENCE_OF_ULTRASOUND_REGIONS,
    tags::FRAME_DISPLAY_SEQUENCE,
    tags::OPTICAL_PATH_SEQUENCE,
];

fn items_of(
    object: &mut InMemDicomObject,
    tag: Tag,
) -> impl Iterator<Item = &mut InMemDicomObject> {
    let items = object.get_mut(tag).and_then(|element| element.items_mut());
    items.into_iter().flatten()
}

/// Removes what speaks of the stored values of a grey image. If it stayed, a reader would apply it
/// once more, or measure the wrong things.
pub(super) fn forget_stored_values(object: &mut InMemDicomObject) {
    for tag in ABOUT_STORED_VALUES {
        object.remove_element(tag);
    }
    for holder in HOLDERS {
        for item in items_of(object, holder) {
            forget_in_item(item);
            for item in items_of(item, tags::IMAGE_DATA_TYPE_SEQUENCE) {
                forget_in_item(item);
            }
        }
    }
}

fn forget_in_item(item: &mut InMemDicomObject) {
    for tag in ABOUT_STORED_VALUES
        .iter()
        .chain(&ABOUT_STORED_VALUES_IN_ITEMS)
    {
        item.remove_element(*tag);
    }
}

/// Makes the attributes of a grey image those of a colour one.
#[cfg(feature = "video-codec")]
pub(super) fn become_colour(object: &mut InMemDicomObject) {
    forget_stored_values(object);
    let three = PrimitiveValue::from(3u16);
    object.put(DataElement::new(tags::SAMPLES_PER_PIXEL, VR::US, three));
    mark_true_colour(object);
    for holder in [
        tags::SHARED_FUNCTIONAL_GROUPS_SEQUENCE,
        tags::PER_FRAME_FUNCTIONAL_GROUPS_SEQUENCE,
    ] {
        for group in items_of(object, holder) {
            // Each modality has a sequence of its own for this, such as MRImageFrameTypeSequence.
            let sequences: Vec<Tag> = group.iter().map(|element| element.tag()).collect();
            for tag in sequences {
                items_of(group, tag).for_each(mark_true_colour);
            }
        }
    }
}

/// Enhanced images say how grey they are.
#[cfg(feature = "video-codec")]
fn mark_true_colour(item: &mut InMemDicomObject) {
    if item.get(tags::PIXEL_PRESENTATION).is_some() {
        let value = PrimitiveValue::from("TRUE_COLOR");
        item.put(DataElement::new(tags::PIXEL_PRESENTATION, VR::CS, value));
    }
}

/// The SOP Classes whose images have one sample per pixel only, by PS3.3 2026e: the enumerated values
/// of SamplesPerPixel and PhotometricInterpretation in the modules of each IOD, and its own
/// constraints. Each is without the prefix that they share.
#[cfg(feature = "video-codec")]
const GREY_ONLY: [&str; 48] = [
    "1", "1.1", "1.1.1", "1.2", "1.2.1", "1.3", "1.3.1", // CR, DX, mammography, intra-oral
    "2", "2.1", "2.2", "2.3", "2.4", "2.5", // CT
    "4", "4.1", "4.4", // MR, but not Enhanced MR Color
    "6.2", // Enhanced US Volume
    "7.1", "7.2", "7.3", // Multi-frame Single Bit, Grayscale Byte, Grayscale Word SC
    "12.1", "12.1.1", "12.2", "12.2.1", // XA, XRF
    "13.1.1", "13.1.2", "13.1.3", "13.1.4", "13.1.5", // X-Ray 3D, breast
    "14.1", "14.2", // Intravascular OCT
    "20",   // NM
    "30", "66.4", "66.7", "66.8", // Parametric map, segmentations
    "77.1.5.4", "77.1.5.7", "77.1.5.8", "81.1", "82.1", // Ophthalmic OCT and maps
    "128", "128.1", "130", // PET
    "481.1", "481.2", "481.23", "481.24", // RT Image, RT Dose, enhanced RT images
];

#[cfg(feature = "video-codec")]
pub(super) fn allows_grey_only(sop_class: &str) -> bool {
    sop_class
        .strip_prefix("1.2.840.10008.5.1.4.1.1.")
        .is_some_and(|class| GREY_ONLY.contains(&class))
}
