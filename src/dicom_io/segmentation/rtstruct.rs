//! RT Structure Sets (PS3.3 A.19): regions of interest as contours in the patient.
//!
//! [`read_structure_set`] gives a description and all points in one list, [`build_structure_set`] writes an
//! object of the same two. [`structure_set_from_segmentation`] and [`segmentation_from_structure_set`] go
//! from masks to contours and back: pixels become lines along their edges, and a pixel is in a region
//! when its centre is, so that a mask comes back as it was.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::io::{Read, Seek};

use dcmnorm_core::{DataElement, PrimitiveValue, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::DefaultDicomObject;
use serde_json::{json, Value as Json};

use super::shapes::{contours_to_mask, join_holes, mask_to_contours};
use super::write::{color_of, laterality_of, property_type, Algorithm};
use super::*;
use crate::dicom_io::derived_object::{
    check_class, check_offsets, hex_color, identity_json, reference_item, references_of,
    ImageReference, NewObject, ObjectBuildEnv, ObjectKind, PointObjectError, References, Spec,
    SpecResult,
};
use crate::dicom_io::placed_frames_write::{
    frame_counts, geometry_of, name_by_references, name_sources_by_references, put_changes,
    SourceGeometry,
};
use crate::dicom_io::spatial_registration::{
    copy_patient_and_study, ds_value, put_sequence, put_str, put_type2,
};

pub const STRUCTURE_SET_SOP_CLASS_UID: &str = uids::RT_STRUCTURE_SET_STORAGE;

/// Contour Geometric Type (3006,0042).
const CONTOUR_TYPES: [&str; 5] = [
    "POINT",
    "OPEN_PLANAR",
    "OPEN_NONPLANAR",
    "CLOSED_PLANAR",
    "CLOSEDPLANAR_XOR",
];

/// Detached Study Management, retired, but still what C.8.8.5.4 names as the class of a study.
const STUDY_CLASS: &str = "1.2.840.10008.3.1.2.3.1";

/// The longest value that a DS can have in Explicit VR; a longer one is written as UN (PS3.5 6.2.2).
const LONGEST_DS: usize = 65534;

/// A structure set as it was read.
#[derive(Clone, Debug)]
pub struct StructureSet {
    /// What is in it: see "Structure sets" in `docs/cli.md`.
    pub description: Json,
    /// x, y and z of every point in patient coordinates, in millimetres, contour after contour.
    pub points: Vec<f64>,
    /// Where each contour begins, counted in points, and where the last one ends.
    pub offsets: Vec<u32>,
}

/// The numbers of a contour, which may be stored as UN. `None`: not whole points, or no numbers.
fn contour_points(item: &Item) -> Option<Vec<f64>> {
    let element = item.get(tags::CONTOUR_DATA)?;
    let bytes;
    let text = if element.vr() == VR::UN {
        bytes = element.to_bytes().ok()?;
        String::from_utf8_lossy(&bytes)
    } else {
        element.to_str().ok()?
    };
    let points: Option<Vec<f64>> = text
        .split('\\')
        .map(|part| {
            let part = part.trim_matches(|c: char| c == '\0' || c.is_whitespace());
            part.parse::<f64>().ok().filter(|v| v.is_finite())
        })
        .collect();
    points.filter(|points| points.len() % 3 == 0)
}

/// `R\G\B`.
fn display_color(item: &Item) -> Option<[u8; 3]> {
    let values: Option<Vec<u8>> = text_of(item, tags::ROI_DISPLAY_COLOR)?
        .split('\\')
        .map(|v| v.trim().parse().ok())
        .collect();
    values?.try_into().ok()
}

/// Reads an RT Structure Set. What is wrong with parts of it is in the description's `warnings`; a contour
/// whose points can't be read is left out.
pub fn read_structure_set(object: &DefaultDicomObject) -> Result<StructureSet, PointObjectError> {
    check_class(
        object,
        &[STRUCTURE_SET_SOP_CLASS_UID],
        "an RT Structure Set",
    )?;
    let mut warnings: Vec<String> = Vec::new();
    let mut references = References::default();
    let frames = items_of(object, tags::REFERENCED_FRAME_OF_REFERENCE_SEQUENCE);
    let series = frames
        .iter()
        .flat_map(|frame| items_of(frame, tags::RT_REFERENCED_STUDY_SEQUENCE))
        .flat_map(|study| items_of(study, tags::RT_REFERENCED_SERIES_SEQUENCE));
    for series in series {
        let uid = text_of(series, tags::SERIES_INSTANCE_UID);
        for image in items_of(series, tags::CONTOUR_IMAGE_SEQUENCE) {
            references.add(image, uid.as_deref());
        }
    }

    let mut rois: Vec<(i64, Json)> = Vec::new();
    let mut at_number: HashMap<i64, usize> = HashMap::new();
    for (at, item) in items_of(object, tags::STRUCTURE_SET_ROI_SEQUENCE)
        .iter()
        .enumerate()
    {
        let Some(number) = number_of::<i64>(item, tags::ROI_NUMBER) else {
            warnings.push(format!("region {} of the list has no number", at + 1));
            continue;
        };
        if at_number.contains_key(&number) {
            warnings.push(format!("region number {number} is there twice"));
            continue;
        }
        at_number.insert(number, rois.len());
        let identification =
            items_of(item, tags::ROI_DERIVATION_ALGORITHM_IDENTIFICATION_SEQUENCE).first();
        let of_algorithm = |tag| identification.and_then(|item| text_of(item, tag));
        rois.push((
            number,
            json!({
                "number": number,
                "label": text_of(item, tags::ROI_NAME),
                "description": text_of(item, tags::ROI_DESCRIPTION),
                "category": null,
                "type": null,
                "anatomicRegion": null,
                "algorithmType": text_of(item, tags::ROI_GENERATION_ALGORITHM),
                "algorithmName": of_algorithm(tags::ALGORITHM_NAME)
                    .or_else(|| text_of(item, tags::ROI_GENERATION_DESCRIPTION)),
                "algorithmVersion": of_algorithm(tags::ALGORITHM_VERSION),
                "algorithmFamily": identification.map_or(Json::Null, |item| {
                    first_code(item, tags::ALGORITHM_FAMILY_CODE_SEQUENCE)
                }),
                "laterality": null,
                "color": null,
                "trackingId": text_of(item, tags::TRACKING_ID),
                "trackingUid": text_of(item, tags::TRACKING_UID),
                "interpretedType": null,
                "volume": finite::<1>(item, tags::ROI_VOLUME).map(|[v]| v),
                "frameOfReferenceUid": text_of(item, tags::REFERENCED_FRAME_OF_REFERENCE_UID),
                "contours": 0,
            }),
        ));
    }
    if rois.is_empty() {
        warnings.push("it describes no regions".to_owned());
    }

    let mut interpreter = None;
    for item in items_of(object, tags::RTROI_OBSERVATIONS_SEQUENCE) {
        interpreter = interpreter.or_else(|| text_of(item, tags::ROI_INTERPRETER));
        let number = number_of::<i64>(item, tags::REFERENCED_ROI_NUMBER);
        let Some(&at) = number.and_then(|number| at_number.get(&number)) else {
            continue;
        };
        let roi = &mut rois[at].1;
        // The first one that says it counts.
        let mut say = |key: &str, value: Json| {
            if roi[key].is_null() {
                roi[key] = value;
            }
        };
        say(
            "interpretedType",
            json!(text_of(item, tags::RTROI_INTERPRETED_TYPE)),
        );
        say(
            "category",
            first_code(item, tags::SEGMENTED_PROPERTY_CATEGORY_CODE_SEQUENCE),
        );
        say(
            "anatomicRegion",
            first_code(item, tags::ANATOMIC_REGION_SEQUENCE),
        );
        let kinds = items_of(item, tags::RTROI_IDENTIFICATION_CODE_SEQUENCE);
        if let Some(kind) = kinds.first() {
            let modifier = tags::SEGMENTED_PROPERTY_TYPE_MODIFIER_CODE_SEQUENCE;
            say("type", code_json(Some(kind)));
            say("laterality", json!(laterality_of(kind, modifier)));
        }
    }

    let (mut points, mut offsets) = (Vec::new(), vec![0u32]);
    let (mut of_roi, mut types) = (Vec::new(), Vec::new());
    let (mut source, mut source_frame) = (Vec::new(), Vec::new());
    for item in items_of(object, tags::ROI_CONTOUR_SEQUENCE) {
        let number = number_of::<i64>(item, tags::REFERENCED_ROI_NUMBER);
        let known = number.and_then(|number| Some((number, *at_number.get(&number)?)));
        let Some((number, at)) = known else {
            warnings.push("there are contours of a region that isn't described".to_owned());
            continue;
        };
        if rois[at].1["color"].is_null() {
            let lab = || finite::<3>(item, tags::RECOMMENDED_DISPLAY_CIE_LAB_VALUE);
            let color =
                display_color(item).or_else(|| Some(cielab_to_srgb(lab()?.map(|v| v as u16))));
            rois[at].1["color"] = json!(color.map(hex_color));
        }
        let mut read = 0;
        for (i, contour) in items_of(item, tags::CONTOUR_SEQUENCE).iter().enumerate() {
            let what = || format!("contour {} of region {number}", i + 1);
            let own = match contour_points(contour) {
                Some(own) if !own.is_empty() => own,
                _ => {
                    warnings.push(format!("{}: its points can't be read", what()));
                    continue;
                }
            };
            let said = number_of::<usize>(contour, tags::NUMBER_OF_CONTOUR_POINTS);
            if said.is_some_and(|said| said != own.len() / 3) {
                warnings.push(format!("{} hasn't as many points as it says", what()));
            }
            let kind = text_of(contour, tags::CONTOUR_GEOMETRIC_TYPE);
            if !kind.as_deref().is_some_and(|k| CONTOUR_TYPES.contains(&k)) {
                warnings.push(format!("{} is of no known type", what()));
            }
            let image = items_of(contour, tags::CONTOUR_IMAGE_SEQUENCE).first();
            let image_at = image.and_then(|image| references.add(image, None));
            let frame = image.and_then(|image| number_of(image, tags::REFERENCED_FRAME_NUMBER));
            of_roi.push(number);
            types.push(kind);
            source.push(image_at.map_or(-1, |at| at as i64));
            source_frame.push(match image_at {
                Some(_) => frame.map_or(0, |frame: i64| frame.saturating_sub(1).max(0)),
                None => -1,
            });
            points.extend(own);
            let end = u32::try_from(points.len() / 3)
                .map_err(|_| "it has more than 4,294,967,295 points".to_owned())?;
            offsets.push(end);
            read += 1;
        }
        let before = rois[at].1["contours"].as_u64().unwrap_or(0);
        rois[at].1["contours"] = json!(before + read);
    }

    let text = |tag| text_of(object, tag);
    let first_frame = || {
        let of_list = frames
            .iter()
            .find_map(|frame| text_of(frame, tags::FRAME_OF_REFERENCE_UID));
        let of_roi = || {
            let uid =
                |(_, roi): &(i64, Json)| roi["frameOfReferenceUid"].as_str().map(str::to_owned);
            rois.iter().find_map(uid)
        };
        of_list.or_else(of_roi)
    };
    let mut description = identity_json(object);
    for (key, value) in [
        (
            "frameOfReferenceUid",
            json!(text(tags::FRAME_OF_REFERENCE_UID).or_else(first_frame)),
        ),
        ("contentLabel", json!(text(tags::STRUCTURE_SET_LABEL))),
        ("structureSetName", json!(text(tags::STRUCTURE_SET_NAME))),
        (
            "contentDescription",
            json!(text(tags::STRUCTURE_SET_DESCRIPTION)),
        ),
        (
            "contentCreator",
            json!(text(tags::OPERATORS_NAME).or(interpreter)),
        ),
        ("contentDate", json!(text(tags::STRUCTURE_SET_DATE))),
        ("contentTime", json!(text(tags::STRUCTURE_SET_TIME))),
        ("approvalStatus", json!(text(tags::APPROVAL_STATUS))),
        (
            "rois",
            rois.into_iter().map(|(_, roi)| roi).collect::<Json>(),
        ),
        ("references", Json::Array(references.list)),
        (
            "contours",
            json!({ "roi": of_roi, "type": types, "source": source, "sourceFrame": source_frame }),
        ),
        ("warnings", json!(warnings)),
    ] {
        description[key] = value;
    }
    Ok(StructureSet {
        description,
        points,
        offsets,
    })
}

/// Where a frame of a source image lies.
struct ImagePlane {
    source: usize,
    frame: u32,
    position: [f64; 3],
    row: [f64; 3],
    column: [f64; 3],
    normal: [f64; 3],
    spacing: Option<[f64; 2]>,
}

struct ImagePlanes {
    planes: Vec<ImagePlane>,
    /// How far from a plane something is still of it: half the way to the next one.
    reach: f64,
}

impl ImagePlanes {
    fn of(sources: &[Item]) -> SpecResult<Self> {
        let mut planes = Vec::new();
        let mut thickness = None;
        let counts = frame_counts(sources)?;
        for ((source, header), frames) in sources.iter().enumerate().zip(counts) {
            for frame in 0..frames {
                let geometry = SourceGeometry::of(header, frame as usize);
                thickness = thickness.or(geometry.thickness);
                let (Some(position), Some(orientation)) = (geometry.position, geometry.orientation)
                else {
                    continue;
                };
                let Some(normal) = normal_of(orientation) else {
                    continue;
                };
                let (row, column) = halves(orientation);
                planes.push(ImagePlane {
                    source,
                    frame,
                    position,
                    row,
                    column,
                    normal,
                    spacing: geometry.spacing,
                });
            }
        }
        let mut heights: Vec<f64> = planes
            .iter()
            .filter(|plane| dot(plane.normal, planes[0].normal) > 1.0 - 1e-4)
            .map(|plane| dot(plane.position, planes[0].normal))
            .collect();
        heights.sort_by(f64::total_cmp);
        let gaps = heights.windows(2).map(|pair| pair[1] - pair[0]);
        let gap = gaps.filter(|gap| *gap > 1e-3).min_by(f64::total_cmp);
        Ok(ImagePlanes {
            planes,
            reach: gap.or(thickness).unwrap_or(1.0) * 0.5001,
        })
    }

    /// Whether another image lies where `at` does: a moment of a 4D scan.
    fn is_shared(&self, at: usize) -> bool {
        let own = &self.planes[at];
        self.planes.iter().enumerate().any(|(other, plane)| {
            let from = [0, 1, 2].map(|i| plane.position[i] - own.position[i]);
            other != at
                && dot(from, own.normal).abs() < 1e-3
                && dot(plane.normal, own.normal).abs() > 1.0 - 1e-4
        })
    }

    /// The nearest plane that the points lie on, and how far it is; of those of `image` alone when it is
    /// given: a source and its frame.
    fn plane_of(&self, points: &[f64], image: Option<(usize, u32)>) -> Option<(usize, f64)> {
        let mut best: Option<(usize, f64)> = None;
        let wanted = |plane: &ImagePlane| {
            image.is_none_or(|(source, frame)| plane.source == source && plane.frame == frame)
        };
        for (at, plane) in self.planes.iter().enumerate().filter(|(_, p)| wanted(p)) {
            let height = |point: &[f64]| {
                let from = [0, 1, 2].map(|i| point[i] - plane.position[i]);
                dot(from, plane.normal)
            };
            let first = height(&points[..3]);
            if first.abs() > self.reach || best.is_some_and(|(_, far)| first.abs() >= far) {
                continue;
            }
            if points
                .chunks_exact(3)
                .all(|p| (height(p) - first).abs() < 0.1)
            {
                best = Some((at, first.abs()));
            }
        }
        best
    }
}

/// How far the points are from lying in one plane.
fn unevenness(points: &[f64]) -> f64 {
    let point = |at: usize| {
        let at = at % (points.len() / 3) * 3;
        [points[at], points[at + 1], points[at + 2]]
    };
    let count = points.len() / 3;
    let origin = point(0);
    let from = |p: [f64; 3]| [0, 1, 2].map(|i| p[i] - origin[i]);
    // Newell's normal: twice the area as a vector.
    let mut normal = [0.0; 3];
    for at in 0..count {
        let (a, b) = (from(point(at)), from(point(at + 1)));
        for i in 0..3 {
            let (j, k) = ((i + 1) % 3, (i + 2) % 3);
            normal[i] += a[j] * b[k] - a[k] * b[j];
        }
    }
    let length = dot(normal, normal).sqrt();
    if length < 1e-9 {
        return 0.0;
    }
    (0..count)
        .map(|at| (dot(from(point(at)), normal) / length).abs())
        .fold(0.0, f64::max)
}

/// A contour of the description, with what is made of it.
struct NewContour {
    roi: usize,
    kind: &'static str,
    source: Option<(usize, u32)>,
    points: std::ops::Range<usize>,
}

/// One entry for each contour, or `None` when the list isn't there.
fn list_of<'a>(contours: &Spec<'a>, key: &str, count: usize) -> SpecResult<Option<&'a Vec<Json>>> {
    let Some(list) = contours.get(key) else {
        return Ok(None);
    };
    let list = list
        .as_array()
        .ok_or_else(|| format!("{} must be a list", contours.name(key)))?;
    if list.len() != count {
        return Err(format!(
            "{} has {} entries for {count} contours",
            contours.name(key),
            list.len()
        ));
    }
    Ok(Some(list))
}

fn contours_of(
    spec: &Spec,
    numbers: &[u32],
    references: &[ImageReference],
    sources: &[Item],
    points: &[f64],
    offsets: &[u32],
) -> SpecResult<Vec<NewContour>> {
    if !points.len().is_multiple_of(3) || !points.iter().all(|v| v.is_finite() && v.abs() < 1e9) {
        return Err("points must be x, y and z in millimetres of each point".to_owned());
    }
    let count = check_offsets(offsets, points.len() / 3, "points")?;
    let empty = json!({});
    let contours = match spec.part("contours")? {
        Some(contours) => contours,
        None if count == 0 => Spec::new(&empty)?,
        None => return Err(spec.missing("contours")),
    };
    let rois = match list_of(&contours, "roi", count)? {
        Some(rois) => rois,
        None if count == 0 => return Ok(Vec::new()),
        None => return Err(contours.missing("roi")),
    };
    let at_number: HashMap<u64, usize> = numbers
        .iter()
        .enumerate()
        .map(|(at, &number)| (u64::from(number), at))
        .collect();
    let types = list_of(&contours, "type", count)?;
    let given = list_of(&contours, "source", count)?;
    let given_frames = list_of(&contours, "sourceFrame", count)?;
    // Which reference a source image is.
    let of_source: Vec<Option<usize>> = {
        let at_uid: HashMap<&str, usize> = references
            .iter()
            .enumerate()
            .map(|(at, reference)| (reference.sop_instance_uid.as_str(), at))
            .collect();
        let find = |source| {
            let uid = text_of(source, tags::SOP_INSTANCE_UID)?;
            at_uid.get(uid.as_str()).copied()
        };
        sources.iter().map(find).collect()
    };
    let planes = match given {
        None => Some(ImagePlanes::of(sources)?),
        Some(_) => None,
    };
    let mut all = Vec::with_capacity(count);
    let mut kinds_of: Vec<HashSet<&str>> = vec![HashSet::new(); numbers.len()];
    for at in 0..count {
        let refuse = |why: String| Err(format!("contour {at}: {why}"));
        let roi = rois[at].as_u64().and_then(|n| at_number.get(&n).copied());
        let Some(roi) = roi else {
            return refuse(format!("there is no region {}", rois[at]));
        };
        let kind = match types.map(|types| &types[at]) {
            None | Some(Json::Null) => "CLOSED_PLANAR",
            Some(kind) => match CONTOUR_TYPES.iter().find(|k| Some(**k) == kind.as_str()) {
                Some(kind) => kind,
                None => return refuse(format!("{kind} is none of {}", CONTOUR_TYPES.join(", "))),
            },
        };
        kinds_of[roi].insert(kind);
        let mut range = offsets[at] as usize * 3..offsets[at + 1] as usize * 3;
        let closed = matches!(kind, "CLOSED_PLANAR" | "CLOSEDPLANAR_XOR");
        // A closed line doesn't end with its first point again (C.8.8.6.1).
        while closed
            && range.len() > 3
            && points[range.start..range.start + 3] == points[range.end - 3..range.end]
        {
            range.end -= 3;
        }
        let own = &points[range.clone()];
        let long_enough = match kind {
            "POINT" => own.len() == 3,
            "OPEN_PLANAR" | "OPEN_NONPLANAR" => own.len() >= 6,
            _ => own.len() >= 9,
        };
        if !long_enough {
            return refuse(format!("{} points aren't a {kind}", own.len() / 3));
        }
        if kind != "OPEN_NONPLANAR" && unevenness(own) > 0.5 {
            return refuse(format!("a {kind} must lie in one plane"));
        }
        let source = match given {
            Some(given) => match given[at].as_i64() {
                Some(-1) => None,
                Some(source) if source >= 0 && (source as usize) < references.len() => {
                    let frame = given_frames.and_then(|frames| frames[at].as_i64());
                    let frame = frame.unwrap_or(0).max(0);
                    match u32::try_from(frame) {
                        Ok(frame) if frame < u32::MAX => Some((source as usize, frame)),
                        _ => return refuse(format!("there is no frame {frame}")),
                    }
                }
                _ => {
                    return refuse(format!(
                        "source {} is none of the {} references",
                        given[at],
                        references.len()
                    ))
                }
            },
            None => planes.as_ref().and_then(|planes| {
                let plane = &planes.planes[planes.plane_of(own, None)?.0];
                Some((of_source[plane.source]?, plane.frame))
            }),
        };
        all.push(NewContour {
            roi,
            kind,
            source,
            points: range,
        });
    }
    for (kinds, number) in kinds_of.iter().zip(numbers) {
        if kinds.contains("CLOSEDPLANAR_XOR") && kinds.len() > 1 {
            return Err(format!(
                "region {number}: all contours must be CLOSEDPLANAR_XOR when one is"
            ));
        }
    }
    Ok(all)
}

/// `value` with five decimals at most, which are at most 16 characters under 1e9.
fn push_decimal(text: &mut String, value: f64) {
    let whole = (value * 1e5).round() as i64;
    if whole < 0 {
        text.push('-');
    }
    let whole = whole.unsigned_abs();
    let (before, after) = (whole / 100_000, whole % 100_000);
    // Writing to a String can't fail.
    let _ = match after {
        0 => write!(text, "{before}"),
        _ => write!(text, "{before}.{after:05}"),
    };
    if after != 0 {
        text.truncate(text.trim_end_matches('0').len());
    }
}

/// Contour Data of the points, to a hundred-thousandth of a millimetre.
fn put_points(item: &mut Item, points: &[f64]) {
    let mut text = String::with_capacity(points.len() * 9);
    for value in points {
        if !text.is_empty() {
            text.push('\\');
        }
        push_decimal(&mut text, *value);
    }
    let element = if text.len() > LONGEST_DS {
        if !text.len().is_multiple_of(2) {
            text.push(' ');
        }
        let bytes = PrimitiveValue::U8(text.into_bytes().into());
        DataElement::new(tags::CONTOUR_DATA, VR::UN, bytes)
    } else {
        DataElement::new(tags::CONTOUR_DATA, VR::DS, PrimitiveValue::Str(text))
    };
    item.put(element);
}

/// The images of one Frame of Reference, by study and series. Those whose series isn't known can't be
/// listed here.
fn frame_of_reference_item(uid: &str, images: &[&ImageReference], own_study: &str) -> Item {
    type Series<'a> = Vec<(&'a str, Vec<Item>)>;
    let mut studies: Vec<(&str, Series)> = Vec::new();
    // Where each series is in `studies`: thousands of images shouldn't each search for theirs.
    let mut places: HashMap<(&str, &str), (usize, usize)> = HashMap::new();
    for image in images {
        let Some(series) = image.series_instance_uid.as_deref() else {
            continue;
        };
        let study = image.study_instance_uid.as_deref().unwrap_or(own_study);
        let &mut (in_study, at) = places.entry((study, series)).or_insert_with(|| {
            let found = studies.iter().position(|(uid, _)| *uid == study);
            let in_study = found.unwrap_or_else(|| {
                studies.push((study, Vec::new()));
                studies.len() - 1
            });
            studies[in_study].1.push((series, Vec::new()));
            (in_study, studies[in_study].1.len() - 1)
        });
        let item = reference_item(&image.sop_class_uid, &image.sop_instance_uid);
        studies[in_study].1[at].1.push(item);
    }
    let studies: Vec<Item> = studies
        .into_iter()
        .map(|(study, all)| {
            let mut item = reference_item(STUDY_CLASS, study);
            let series = all
                .into_iter()
                .map(|(uid, images)| {
                    let mut item = Item::new_empty();
                    put_str(&mut item, tags::SERIES_INSTANCE_UID, VR::UI, uid);
                    put_sequence(&mut item, tags::CONTOUR_IMAGE_SEQUENCE, images);
                    item
                })
                .collect();
            put_sequence(&mut item, tags::RT_REFERENCED_SERIES_SEQUENCE, series);
            item
        })
        .collect();
    let mut item = Item::new_empty();
    put_str(&mut item, tags::FRAME_OF_REFERENCE_UID, VR::UI, uid);
    if !studies.is_empty() {
        put_sequence(&mut item, tags::RT_REFERENCED_STUDY_SEQUENCE, studies);
    }
    item
}

/// Makes a structure set of a description in the words of [`StructureSet::description`], and of the points
/// of its contours. `sources` are the headers of the images that it is about. A contour whose image the
/// description doesn't name (`contours.source`) is given the one that it lies on.
pub fn build_structure_set(
    spec: &Json,
    sources: &[Item],
    env: &ObjectBuildEnv,
    points: &[f64],
    offsets: &[u32],
) -> Result<DefaultDicomObject, PointObjectError> {
    build(&Spec::new(spec)?, sources, env, points, offsets).map_err(PointObjectError::Invalid)
}

fn build(
    spec: &Spec,
    sources: &[Item],
    env: &ObjectBuildEnv,
    points: &[f64],
    offsets: &[u32],
) -> SpecResult<DefaultDicomObject> {
    let kind = ObjectKind {
        sop_class_uid: STRUCTURE_SET_SOP_CLASS_UID,
        modality: "RTSTRUCT",
        series_number: 9911,
        series_description: "Structure Sets",
    };
    let mut new = NewObject::begin(spec, sources, env, &kind)?;
    let references = references_of(spec, sources)?;
    let of_sources: HashMap<String, String> = sources
        .iter()
        .filter_map(|source| {
            Some((
                text_of(source, tags::SOP_INSTANCE_UID)?,
                text_of(source, tags::FRAME_OF_REFERENCE_UID)?,
            ))
        })
        .collect();
    let first = |tag| sources.first().and_then(|source| text_of(source, tag));
    let own_frame = spec
        .uid("frameOfReferenceUid")?
        .map(str::to_owned)
        .or_else(|| first(tags::FRAME_OF_REFERENCE_UID))
        .ok_or_else(|| {
            "no frameOfReferenceUid: neither the description nor a source image gives it".to_owned()
        })?;

    let rois = spec.parts("rois")?;
    if rois.is_empty() {
        return Err(spec.missing("rois"));
    }
    let mut numbers = Vec::new();
    for roi in &rois {
        let number = roi
            .whole("number", 2_147_483_647)?
            .ok_or_else(|| roi.missing("number"))?;
        if numbers.contains(&number) {
            return Err(format!("{} {number} is there twice", roi.name("number")));
        }
        numbers.push(number);
    }
    let contours = contours_of(spec, &numbers, &references, sources, points, offsets)?;

    // The regions, their contours and what they are: a list each.
    let creator = spec.line("contentCreator", 324)?;
    let mut frames: Vec<String> = vec![own_frame.clone()];
    let (mut described, mut observed, mut drawn) = (Vec::new(), Vec::new(), Vec::new());
    for (at, (roi, number)) in rois.iter().zip(&numbers).enumerate() {
        let number = number.to_string();
        let label = roi.line("label", 64)?.ok_or_else(|| roi.missing("label"))?;
        let frame = roi.uid("frameOfReferenceUid")?.unwrap_or(&own_frame);
        if !frames.iter().any(|known| known == frame) {
            frames.push(frame.to_owned());
        }
        let mut item = Item::new_empty();
        put_str(&mut item, tags::ROI_NUMBER, VR::IS, &number);
        put_str(
            &mut item,
            tags::REFERENCED_FRAME_OF_REFERENCE_UID,
            VR::UI,
            frame,
        );
        put_str(&mut item, tags::ROI_NAME, VR::LO, label);
        if let Some(description) = roi.text("description")? {
            put_str(&mut item, tags::ROI_DESCRIPTION, VR::ST, description);
        }
        if let Some(volume) = roi.number("volume")? {
            let volume = DataElement::new(tags::ROI_VOLUME, VR::DS, ds_value(&[volume]));
            item.put(volume);
        }
        let algorithm = Algorithm::of(roi)?;
        put_str(
            &mut item,
            tags::ROI_GENERATION_ALGORITHM,
            VR::CS,
            algorithm.kind,
        );
        if let Some(name) = algorithm.name {
            put_str(&mut item, tags::ROI_GENERATION_DESCRIPTION, VR::LO, name);
            if algorithm.version.is_some() {
                put_sequence(
                    &mut item,
                    tags::ROI_DERIVATION_ALGORITHM_IDENTIFICATION_SEQUENCE,
                    vec![algorithm.identification(name)],
                );
            }
        }
        if let Some(uid) = roi.uid("trackingUid")? {
            // Each of the two asks for the other.
            let id = roi.text("trackingId")?.unwrap_or(label);
            put_str(&mut item, tags::TRACKING_ID, VR::UT, id);
            put_str(&mut item, tags::TRACKING_UID, VR::UI, uid);
        }
        described.push(item);

        let mut item = Item::new_empty();
        put_str(
            &mut item,
            tags::OBSERVATION_NUMBER,
            VR::IS,
            &(at + 1).to_string(),
        );
        put_str(&mut item, tags::REFERENCED_ROI_NUMBER, VR::IS, &number);
        if let Some(region) = roi.code("anatomicRegion")? {
            put_sequence(&mut item, tags::ANATOMIC_REGION_SEQUENCE, vec![region]);
        }
        if let Some(category) = roi.code("category")? {
            put_sequence(
                &mut item,
                tags::SEGMENTED_PROPERTY_CATEGORY_CODE_SEQUENCE,
                vec![category],
            );
        }
        let modifier = tags::SEGMENTED_PROPERTY_TYPE_MODIFIER_CODE_SEQUENCE;
        if let Some(kind) = property_type(roi, modifier)? {
            put_sequence(
                &mut item,
                tags::RTROI_IDENTIFICATION_CODE_SEQUENCE,
                vec![kind],
            );
        }
        let interpreted = roi.line("interpretedType", 16)?;
        let allowed =
            |b: u8| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_' || b == b' ';
        if interpreted.is_some_and(|text| !text.bytes().all(allowed)) {
            return Err(format!(
                "{} must be of A-Z, 0-9, space and underscore",
                roi.name("interpretedType")
            ));
        }
        put_type2(&mut item, tags::RTROI_INTERPRETED_TYPE, VR::CS, interpreted);
        put_type2(&mut item, tags::ROI_INTERPRETER, VR::PN, creator);
        observed.push(item);

        let mut item = Item::new_empty();
        put_str(&mut item, tags::REFERENCED_ROI_NUMBER, VR::IS, &number);
        if let Some(color) = color_of(roi)? {
            let color = color.map(|v| v.to_string()).join("\\");
            put_str(&mut item, tags::ROI_DISPLAY_COLOR, VR::IS, &color);
        }
        drawn.push((item, Vec::new()));
    }
    for contour in &contours {
        let own = &points[contour.points.clone()];
        let list: &mut Vec<Item> = &mut drawn[contour.roi].1;
        let mut item = Item::new_empty();
        if let Some((source, frame)) = contour.source {
            let reference = &references[source];
            let mut image = reference_item(&reference.sop_class_uid, &reference.sop_instance_uid);
            if frame > 0 || reference.multi_frame == Some(true) {
                let frame = (u64::from(frame) + 1).to_string();
                put_str(&mut image, tags::REFERENCED_FRAME_NUMBER, VR::IS, &frame);
            }
            put_sequence(&mut item, tags::CONTOUR_IMAGE_SEQUENCE, vec![image]);
        }
        put_str(
            &mut item,
            tags::CONTOUR_GEOMETRIC_TYPE,
            VR::CS,
            contour.kind,
        );
        for (tag, number) in [
            (tags::NUMBER_OF_CONTOUR_POINTS, own.len() / 3),
            (tags::CONTOUR_NUMBER, list.len() + 1),
        ] {
            put_str(&mut item, tag, VR::IS, &number.to_string());
        }
        put_points(&mut item, own);
        list.push(item);
    }
    let drawn = drawn
        .into_iter()
        .map(|(mut item, contours)| {
            if !contours.is_empty() {
                put_sequence(&mut item, tags::CONTOUR_SEQUENCE, contours);
            }
            item
        })
        .collect();

    let indicator = first(tags::POSITION_REFERENCE_INDICATOR);
    new.put_frame_of_reference(&own_frame, indicator.as_deref());
    let study = new.study_instance_uid.clone();
    let frame_of = |reference: &ImageReference| of_sources.get(&reference.sop_instance_uid);
    // An image of a Frame of Reference that no region is in is still listed.
    for reference in &references {
        if let Some(frame) = frame_of(reference).filter(|frame| !frames.contains(frame)) {
            frames.push(frame.clone());
        }
    }
    let frames = frames
        .iter()
        .map(|frame| {
            let images: Vec<_> = references
                .iter()
                .filter(|reference| frame_of(reference).unwrap_or(&own_frame) == frame)
                .collect();
            frame_of_reference_item(frame, &images, &study)
        })
        .collect();

    let label = spec.line("contentLabel", 16)?.unwrap_or("CONTOURS");
    let (date, time) = (new.date.clone(), new.time.clone());
    let to = &mut new.object;
    put_type2(to, tags::OPERATORS_NAME, VR::PN, creator);
    put_str(to, tags::STRUCTURE_SET_LABEL, VR::SH, label);
    if let Some(name) = spec.line("structureSetName", 64)? {
        put_str(to, tags::STRUCTURE_SET_NAME, VR::LO, name);
    }
    if let Some(description) = spec.text("contentDescription")? {
        put_str(to, tags::STRUCTURE_SET_DESCRIPTION, VR::ST, description);
    }
    put_str(to, tags::STRUCTURE_SET_DATE, VR::DA, &date);
    put_str(to, tags::STRUCTURE_SET_TIME, VR::TM, &time);
    put_sequence(to, tags::REFERENCED_FRAME_OF_REFERENCE_SEQUENCE, frames);
    put_sequence(to, tags::STRUCTURE_SET_ROI_SEQUENCE, described);
    put_sequence(to, tags::ROI_CONTOUR_SEQUENCE, drawn);
    put_sequence(to, tags::RTROI_OBSERVATIONS_SEQUENCE, observed);
    new.finish(&[
        tags::STRUCTURE_SET_LABEL,
        tags::REFERENCED_FRAME_OF_REFERENCE_SEQUENCE,
        tags::STRUCTURE_SET_ROI_SEQUENCE,
        tags::ROI_CONTOUR_SEQUENCE,
        tags::RTROI_OBSERVATIONS_SEQUENCE,
        tags::FRAME_OF_REFERENCE_UID,
    ])
}

/// The members of a description that belong to one object, and aren't those of one made from it.
const OF_ONE_OBJECT: [&str; 6] = [
    "sopInstanceUid",
    "seriesInstanceUid",
    "contentDate",
    "contentTime",
    "manufacturer",
    "seriesDescription",
];

/// Makes the description of one object into that of another, with `changes`. `known`: what they can't
/// contradict.
pub(super) fn begin_new_object(spec: &mut Json, changes: &Json, known: &Json) -> SpecResult<()> {
    for key in OF_ONE_OBJECT {
        spec[key] = Json::Null;
    }
    put_changes(spec, changes, known)
}

/// The patient, the study and the position reference of an object that another is made from.
pub(super) fn patient_of(header: &Item) -> Item {
    let mut own = Item::new_empty();
    copy_patient_and_study(&mut own, header);
    if let Some(element) = header.get(tags::POSITION_REFERENCE_INDICATOR) {
        own.put(element.clone());
    }
    own
}

/// The segments of `segmentation`, read from `source`, as regions of a structure set: their outlines along
/// the edges of the pixels. A hole is joined to the line around it by a channel of no width. A fractional
/// segment holds what is in it by half or more. `header` is the segmentation's own, `changes` are members
/// of the description of the new object.
pub fn structure_set_from_segmentation<R: Read + Seek + ?Sized>(
    segmentation: &Segmentation,
    source: &mut R,
    changes: &Json,
    header: &Item,
    env: &ObjectBuildEnv,
) -> Result<DefaultDicomObject, SegmentationError> {
    let invalid = |message: String| SegmentationError::Invalid(message);
    if segmentation.layout != Some(FrameLayout::Planes) {
        let why = segmentation.problem.as_deref();
        return Err(invalid(format!(
            "a structure set takes a segmentation of planes in the patient: {}",
            why.unwrap_or("this one lies on an image or a slide")
        )));
    }
    let [down, across] = segmentation
        .pixel_spacing
        .ok_or_else(|| invalid("the segmentation has no Pixel Spacing".to_owned()))?;
    let (columns, rows) = (
        usize::from(segmentation.columns),
        usize::from(segmentation.rows),
    );
    let labels = segmentation.kind == SegmentationKind::LabelMap;
    let background = segmentation.background.unwrap_or(0);
    let half = segmentation.max_fractional_value.unwrap_or(1).div_ceil(2);

    let (mut points, mut offsets) = (Vec::new(), vec![0u32]);
    let (mut of_roi, mut of_source, mut of_frame) = (Vec::new(), Vec::new(), Vec::new());
    for (at, frame) in segmentation.frames.iter().enumerate() {
        let plane = frame.plane.map(|plane| segmentation.planes[plane as usize]);
        let Some(FramePlane::Patient {
            position,
            orientation,
        }) = plane
        else {
            continue;
        };
        let (row, column) = halves(orientation);
        let pixels = segmentation.read_frame(source, at)?;
        let mut masks: Vec<(u16, Vec<u8>)> = Vec::new();
        if labels {
            let values: Vec<u16> = if segmentation.bytes_per_pixel() == 2 {
                let pairs = pixels.chunks_exact(2);
                pairs.map(|p| u16::from_le_bytes([p[0], p[1]])).collect()
            } else {
                pixels.into_iter().map(u16::from).collect()
            };
            let mut present = vec![false; 1 << 16];
            for &value in &values {
                present[usize::from(value)] = true;
            }
            for segment in &segmentation.segments {
                if segment.number != background && present[usize::from(segment.number)] {
                    let mask = values.iter().map(|&v| u8::from(v == segment.number));
                    masks.push((segment.number, mask.collect()));
                }
            }
        } else if let Some(segment) = frame.segment {
            let mask = pixels.iter().map(|&v| u8::from(u16::from(v) >= half));
            masks.push((segment, mask.collect()));
        }
        for (segment, mask) in masks {
            let outlines = mask_to_contours(&mask, columns, rows)
                .and_then(|lines| join_holes(&lines.points, &lines.offsets, &lines.parents))
                .map_err(|error| invalid(error.to_string()))?;
            for line in outlines.offsets.windows(2) {
                let own = &outlines.points[line[0] as usize * 2..line[1] as usize * 2];
                for point in own.chunks_exact(2) {
                    // From the pixels' corners to their centres.
                    let (x, y) = ((point[0] - 0.5) * across, (point[1] - 0.5) * down);
                    points.extend([0, 1, 2].map(|i| position[i] + x * row[i] + y * column[i]));
                }
                let end = u32::try_from(points.len() / 3)
                    .map_err(|_| invalid("there are too many points".to_owned()))?;
                offsets.push(end);
                of_roi.push(segment);
                let (from, of) = frame
                    .sources
                    .first()
                    .map_or((-1, -1), |&(s, f)| (i64::from(s), i64::from(f)));
                of_source.push(from);
                of_frame.push(of);
            }
        }
    }

    let mut spec = segmentation.to_json();
    begin_new_object(&mut spec, changes, &segmentation.known_geometry()).map_err(invalid)?;
    // `changes` name the segments as they are here.
    let segments = spec["segments"].take();
    if spec["rois"].is_null() {
        let is_segment = |segment: &&Json| !labels || segment["number"] != json!(background);
        spec["rois"] = segments
            .as_array()
            .into_iter()
            .flatten()
            .filter(is_segment)
            .cloned()
            .collect();
    }
    spec["contours"] = json!({ "roi": of_roi, "source": of_source, "sourceFrame": of_frame });
    spec["planes"] = Json::Null;
    spec["frames"] = Json::Null;
    name_by_references(&mut spec, &segmentation.images(), &[]).map_err(invalid)?;
    build_structure_set(&spec, &[patient_of(header)], env, &points, &offsets)
        .map_err(|error| invalid(error.to_string()))
}

/// The closed contours of a structure set as a binary segmentation of the images `sources`: a pixel is in
/// a region when its centre is inside. Contours are of the image that they lie on, or nearest to by less
/// than half the way to the next one. Where one region has several lines in one image, a line inside
/// another cuts a hole. The second value says what was left out, in words for a reader. `changes` are members
/// of the new description; where its frames lie follows from the images.
pub fn segmentation_from_structure_set(
    structure_set: &StructureSet,
    sources: &[Item],
    changes: &Json,
    env: &ObjectBuildEnv,
) -> Result<(DefaultDicomObject, Vec<String>), SegmentationError> {
    let invalid = |message: String| SegmentationError::Invalid(message);
    let first = sources
        .first()
        .ok_or_else(|| invalid("there are no images".to_owned()))?;
    let (columns, rows) = number_of::<usize>(first, tags::COLUMNS)
        .zip(number_of::<usize>(first, tags::ROWS))
        .filter(|&(columns, rows)| columns > 0 && rows > 0)
        .ok_or_else(|| invalid("the first image has no size: is it one?".to_owned()))?;
    let planes = ImagePlanes::of(sources).map_err(invalid)?;
    if planes.planes.is_empty() {
        return Err(invalid(
            "the images don't say where they lie in the patient".to_owned(),
        ));
    }
    let description = &structure_set.description;
    let frame = text_of(first, tags::FRAME_OF_REFERENCE_UID);
    let empty = Vec::new();
    let list = |json: &'_ Json| json.as_array().cloned().unwrap_or_default();
    let rois = description["rois"].as_array().unwrap_or(&empty);
    let (of_roi, types) = (
        list(&description["contours"]["roi"]),
        list(&description["contours"]["type"]),
    );
    let at_number: HashMap<i64, usize> = rois
        .iter()
        .enumerate()
        .filter_map(|(at, roi)| Some((roi["number"].as_i64()?, at)))
        .collect();

    let at_uid: HashMap<String, usize> = sources
        .iter()
        .enumerate()
        .filter_map(|(at, source)| Some((text_of(source, tags::SOP_INSTANCE_UID)?, at)))
        .collect();
    let image_of = |at: usize| {
        let of = &description["contours"];
        let named = usize::try_from(of["source"][at].as_i64()?).ok()?;
        let uid = description["references"][named]["sopInstanceUid"].as_str()?;
        let frame = of["sourceFrame"][at].as_u64().unwrap_or(0) as u32;
        Some((*at_uid.get(uid)?, frame))
    };

    // For each region and image the contours on the plane nearest to it, by their distance.
    let mut on_plane: HashMap<(usize, usize), (f64, Vec<usize>)> = HashMap::new();
    let (mut others, mut outside, mut elsewhere) = (0, 0, HashSet::new());
    for at in 0..structure_set.offsets.len().saturating_sub(1) {
        let Some(&roi) = of_roi[at].as_i64().and_then(|n| at_number.get(&n)) else {
            continue;
        };
        if !matches!(
            types[at].as_str(),
            Some("CLOSED_PLANAR" | "CLOSEDPLANAR_XOR")
        ) {
            others += 1;
            continue;
        }
        let of_frame = rois[roi]["frameOfReferenceUid"].as_str();
        if of_frame.is_some() && frame.is_some() && of_frame != frame.as_deref() {
            elsewhere.insert(roi);
            continue;
        }
        let points = structure_set.contour(at);
        // The image that it names, when it lies there; else the nearest, unless several lie there.
        let named = image_of(at).and_then(|image| planes.plane_of(points, Some(image)));
        let Some((plane, far)) = named.or_else(|| planes.plane_of(points, None)) else {
            outside += 1;
            continue;
        };
        if named.is_none() && planes.is_shared(plane) {
            return Err(invalid(format!(
                "contour {at} doesn't name the image that it is of, and several of the images lie there: give those of one moment"
            )));
        }
        let entry = on_plane
            .entry((roi, plane))
            .or_insert_with(|| (far, Vec::new()));
        if far < entry.0 - 0.01 {
            *entry = (far, Vec::new());
        }
        if (far - entry.0).abs() <= 0.01 {
            entry.1.push(at);
        }
    }
    let mut left_out = Vec::new();
    if others > 0 {
        left_out.push(format!(
            "{others} contours are points or open lines, which hold no pixels"
        ));
    }
    if outside > 0 {
        left_out.push(format!("{outside} contours lie on none of the images"));
    }
    if !elsewhere.is_empty() {
        left_out.push(format!(
            "{} regions are in another Frame of Reference than the images",
            elsewhere.len()
        ));
    }

    let mut masks: Vec<(usize, usize, Vec<u8>)> = Vec::new();
    let mut wanted: Vec<_> = on_plane.into_iter().collect();
    wanted.sort_by_key(|(key, _)| *key);
    for ((roi, at), (_, contours)) in wanted {
        let plane = &planes.planes[at];
        let [down, across] = plane
            .spacing
            .ok_or_else(|| invalid("the images have no Pixel Spacing".to_owned()))?;
        let (mut points, mut offsets) = (Vec::new(), vec![0u32]);
        for contour in contours {
            for point in structure_set.contour(contour).chunks_exact(3) {
                let from = [0, 1, 2].map(|i| point[i] - plane.position[i]);
                points.push(dot(from, plane.row) / across + 0.5);
                points.push(dot(from, plane.column) / down + 0.5);
            }
            offsets.push((points.len() / 2) as u32);
        }
        let mask = contours_to_mask(&points, &offsets, columns, rows)
            .map_err(|error| invalid(error.to_string()))?;
        if mask.iter().any(|&v| v != 0) {
            masks.push((roi, at, mask));
        }
    }
    if masks.is_empty() {
        return Err(invalid(format!(
            "no pixel of the images is in a region of the structure set{}",
            left_out
                .iter()
                .map(|why| format!("; {why}"))
                .collect::<String>()
        )));
    }

    // Only the regions that hold pixels, numbered 1, 2, 3.
    let mut spec = json!({
        "frameOfReferenceUid": frame,
        "contentDescription": description["contentDescription"],
        "contentCreator": description["contentCreator"],
    });
    let mut used: Vec<usize> = masks.iter().map(|(roi, ..)| *roi).collect();
    used.dedup();
    if used.len() < rois.len() {
        left_out.push(format!(
            "{} of {} regions hold no pixels of the images",
            rois.len() - used.len(),
            rois.len()
        ));
    }
    let segments = used.iter().enumerate().map(|(at, &roi)| {
        let mut segment = rois[roi].clone();
        if segment["label"].is_null() {
            segment["label"] = json!(format!("Region {}", segment["number"]));
        }
        // A structure set may leave out how a region was made, or name no algorithm.
        let algorithm = segment["algorithmType"].as_str();
        if !matches!(algorithm, Some("SEMIAUTOMATIC" | "AUTOMATIC")) {
            segment["algorithmType"] = json!("MANUAL");
        } else if segment["algorithmName"].is_null() {
            segment["algorithmName"] = json!("unknown");
        }
        segment["number"] = json!(at + 1);
        segment
    });
    spec["segments"] = segments.collect();
    let mut of_plane: Vec<usize> = masks.iter().map(|(_, plane, _)| *plane).collect();
    of_plane.sort_unstable();
    of_plane.dedup();
    let known = geometry_of(sources, FrameLayout::Planes);
    put_changes(&mut spec, changes, &known).map_err(invalid)?;
    spec["type"] = json!("binary");
    spec["layout"] = json!("planes");
    spec["planes"] = of_plane
        .iter()
        .map(|&at| json!({ "source": planes.planes[at].source, "sourceFrame": planes.planes[at].frame }))
        .collect();
    let number = |roi: &usize| used.binary_search(roi).map_or(0, |at| at + 1);
    let place = |plane: &usize| of_plane.binary_search(plane).unwrap_or(0);
    spec["frames"] = json!({
        "segment": masks.iter().map(|(roi, ..)| number(roi)).collect::<Vec<_>>(),
        "plane": masks.iter().map(|(_, plane, _)| place(plane)).collect::<Vec<_>>(),
    });
    name_sources_by_references(&mut spec, sources).map_err(invalid)?;
    let object = build_segmentation(&spec, sources, env, |at| {
        Ok(std::mem::take(&mut masks[at].2))
    })?;
    Ok((object, left_out))
}

impl StructureSet {
    /// x, y and z of the points of contour `at`.
    pub fn contour(&self, at: usize) -> &[f64] {
        &self.points[self.offsets[at] as usize * 3..self.offsets[at + 1] as usize * 3]
    }
}
