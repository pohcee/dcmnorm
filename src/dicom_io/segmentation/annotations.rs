//! Microscopy Bulk Simple Annotations (PS3.3 A.87): groups of many small shapes on a slide.
//!
//! [`read_annotations`] gives a description and the points of all shapes in one list,
//! [`build_annotations`] writes an object of the same two. A group's shapes are all of one type and
//! follow each other, and the groups do too.

use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::DefaultDicomObject;
use serde_json::{json, Value as Json};

use super::write::{color_of, laterality_of, property_type, put_cielab, Algorithm};
use super::*;
use crate::dicom_io::derived_object::{
    check_class, check_offsets, derived_uid, hex_color, identity_json, put_instance_references,
    put_ul, reference_item, references_of, NewObject, ObjectBuildEnv, ObjectKind, PointObjectError,
    References, Spec, SpecResult,
};
use crate::dicom_io::placed_frames_write::copy_specimen;
use crate::dicom_io::spatial_registration::{code_item, put_sequence, put_str};

pub const ANNOTATIONS_SOP_CLASS_UID: &str = uids::MICROSCOPY_BULK_SIMPLE_ANNOTATIONS_STORAGE;

/// Points nearer to a line than this are on it: far below what a 32-bit coordinate can say.
const TOUCH: f64 = 1e-6;

/// The shapes on a slide as they were read.
#[derive(Clone, Debug)]
pub struct SlideAnnotations {
    /// What is in it: see "Slide annotations" in `docs/cli.md`.
    pub description: Json,
    /// The coordinates of every point, `description.dimensions` each (2 or 3), shape after shape.
    pub points: Vec<f64>,
    /// Where each shape begins, counted in points, and where the last one ends.
    pub offsets: Vec<u32>,
}

/// How many points a shape of a type has, when that is always the same.
fn points_each(graphic_type: &str) -> Option<usize> {
    match graphic_type {
        "POINT" => Some(1),
        "ELLIPSE" | "RECTANGLE" => Some(4),
        _ => None,
    }
}

/// The numbers of an element of VR OF or OD.
pub(super) fn numbers_in(item: &Item, tag: Tag) -> Option<Vec<f64>> {
    let element = item.get(tag)?;
    match element.value().primitive()? {
        PrimitiveValue::F32(values) => Some(values.iter().map(|&v| f64::from(v)).collect()),
        PrimitiveValue::F64(values) => Some(values.to_vec()),
        PrimitiveValue::Empty => Some(Vec::new()),
        _ => {
            // Little-endian bytes of an element whose VR wasn't known.
            let bytes = element.to_bytes().ok()?;
            Some(if tag == tags::DOUBLE_POINT_COORDINATES_DATA {
                let values = bytes.chunks_exact(8);
                let value =
                    |b: &[u8]| f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
                values.map(value).collect()
            } else {
                let values = bytes.chunks_exact(4);
                values
                    .map(|b| f64::from(f32::from_le_bytes([b[0], b[1], b[2], b[3]])))
                    .collect()
            })
        }
    }
}

/// The numbers of an element of VR OL.
pub(super) fn wholes_in(item: &Item, tag: Tag) -> Option<Vec<u32>> {
    let element = item.get(tag)?;
    match element.value().primitive()? {
        PrimitiveValue::U32(values) => Some(values.to_vec()),
        PrimitiveValue::Empty => Some(Vec::new()),
        _ => {
            let bytes = element.to_bytes().ok()?;
            let values = bytes.chunks_exact(4);
            Some(
                values
                    .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                    .collect(),
            )
        }
    }
}

/// Where the shapes of a group begin and the last one ends, counted in points.
fn starts_of(
    group: &Item,
    graphic_type: &str,
    count: usize,
    each: usize,
    warnings: &mut Vec<String>,
    name: &str,
) -> Result<Vec<usize>, String> {
    if let Some(points) = points_each(graphic_type) {
        if !count.is_multiple_of(points) {
            return Err(format!(
                "{count} points aren't shapes of {points} points each"
            ));
        }
        return Ok((0..=count / points).map(|at| at * points).collect());
    }
    let index = wholes_in(group, tags::LONG_PRIMITIVE_POINT_INDEX_LIST)
        .ok_or("it doesn't say where its shapes begin")?;
    // An index is that of a point's first number, from 1. Some count the points instead.
    let whole = |each: usize| {
        let mut starts = Vec::with_capacity(index.len() + 1);
        for &at in &index {
            let at = (at as usize).checked_sub(1)?;
            if !at.is_multiple_of(each) || at / each >= count {
                return None;
            }
            starts.push(at / each);
        }
        starts.push(count);
        let rising = starts.windows(2).all(|pair| pair[0] < pair[1]);
        (starts.first() == Some(&0) && rising).then_some(starts)
    };
    if let Some(starts) = whole(each) {
        return Ok(starts);
    }
    let starts = whole(1).ok_or("where its shapes begin can't be right")?;
    warnings.push(format!(
        "{name}: its index counts points, not their numbers"
    ));
    Ok(starts)
}

/// Reads slide annotations. What is wrong with parts of them is in the description's `warnings`; a group
/// whose shapes can't be read has none.
pub fn read_annotations(object: &DefaultDicomObject) -> Result<SlideAnnotations, PointObjectError> {
    check_class(
        object,
        &[ANNOTATIONS_SOP_CLASS_UID],
        "slide annotations (Microscopy Bulk Simple Annotations)",
    )?;
    let text = |tag| text_of(object, tag);
    let mut warnings: Vec<String> = Vec::new();
    let coordinate_type = text(tags::ANNOTATION_COORDINATE_TYPE);
    let dimensions = match coordinate_type.as_deref() {
        Some("2D") => 2,
        Some("3D") => 3,
        other => {
            return Err(PointObjectError::Invalid(format!(
                "Annotation Coordinate Type {other:?} is neither 2D nor 3D"
            )))
        }
    };
    let mut references = References::default();
    let images = items_of(object, tags::REFERENCED_IMAGE_SEQUENCE);
    for image in images {
        references.add(image, None);
    }
    references.find_series(object);
    if dimensions == 2 && references.list.len() != 1 {
        warnings.push(format!(
            "it names {} images, not the one that its shapes are on",
            references.list.len()
        ));
    }
    let frame = images
        .first()
        .and_then(|image| number_of::<i64>(image, tags::REFERENCED_FRAME_NUMBER))
        .map(|frame| frame.saturating_sub(1).max(0));

    let (mut points, mut offsets) = (Vec::new(), vec![0u32]);
    let mut groups = Vec::new();
    for (at, group) in items_of(object, tags::ANNOTATION_GROUP_SEQUENCE)
        .iter()
        .enumerate()
    {
        let of = |tag| text_of(group, tag);
        let number = number_of::<i64>(group, tags::ANNOTATION_GROUP_NUMBER);
        let name = format!("group {}", number.unwrap_or(at as i64 + 1));
        let graphic_type = of(tags::GRAPHIC_TYPE);
        let common_z = floats_of(group, tags::COMMON_Z_COORDINATE_VALUE)
            .filter(|z| dimensions == 3 && z.iter().all(|z| z.is_finite()));
        let each = if common_z.is_some() { 2 } else { dimensions };
        let first = offsets.len() - 1;

        let double = numbers_in(group, tags::DOUBLE_POINT_COORDINATES_DATA);
        let is_double = double.is_some();
        let own = double.or_else(|| numbers_in(group, tags::POINT_COORDINATES_DATA));
        let read = || -> Result<(), String> {
            let own = own.ok_or("it has no points")?;
            if !own.len().is_multiple_of(each) || own.iter().any(|v| !v.is_finite()) {
                return Err("its points can't be read".to_owned());
            }
            let count = own.len() / each;
            let kind = graphic_type.as_deref().unwrap_or("");
            if !GRAPHIC_TYPES.contains(&kind) {
                return Err(format!("its shapes are of no known type ({kind:?})"));
            }
            let starts = starts_of(group, kind, count, each, &mut warnings, &name)?;
            let before = points.len() / dimensions;
            let last = u32::try_from(before + count).map_err(|_| "it has too many points")?;
            offsets.extend(starts[1..].iter().map(|&start| (before + start) as u32));
            debug_assert_eq!(offsets.last(), Some(&last));
            match &common_z {
                Some(z) => points.extend(own.chunks_exact(2).flat_map(|p| [p[0], p[1], z[0]])),
                None => points.extend(own),
            }
            Ok(())
        };
        if let Err(why) = read() {
            warnings.push(format!("{name}: {why}"));
        }
        let count = offsets.len() - 1 - first;
        let said = number_of::<usize>(group, tags::NUMBER_OF_ANNOTATIONS);
        if said.is_some_and(|said| said != count) {
            warnings.push(format!(
                "{name} says it has {} shapes, it has {count}",
                said.unwrap_or(0)
            ));
        }

        let algorithm = items_of(
            group,
            tags::ANNOTATION_GROUP_ALGORITHM_IDENTIFICATION_SEQUENCE,
        )
        .first();
        let kind = items_of(group, tags::ANNOTATION_PROPERTY_TYPE_CODE_SEQUENCE).first();
        let color = finite::<3>(group, tags::RECOMMENDED_DISPLAY_CIE_LAB_VALUE)
            .map(|lab| hex_color(cielab_to_srgb(lab.map(|v| v as u16))));
        let paths = of(tags::REFERENCED_OPTICAL_PATH_IDENTIFIER)
            .map(|paths| paths.split('\\').map(str::to_owned).collect::<Vec<_>>());
        let measurements = items_of(group, tags::MEASUREMENTS_SEQUENCE)
            .iter()
            .flat_map(|measured| {
                items_of(measured, tags::MEASUREMENT_VALUES_SEQUENCE)
                    .iter()
                    .map(move |values| (measured, values))
            })
            .map(|(measured, values)| {
                let shapes = wholes_in(values, tags::ANNOTATION_INDEX_LIST);
                json!({
                    "type": first_code(measured, tags::CONCEPT_NAME_CODE_SEQUENCE),
                    "unit": first_code(measured, tags::MEASUREMENT_UNITS_CODE_SEQUENCE),
                    "values": numbers_in(values, tags::FLOATING_POINT_VALUES).unwrap_or_default(),
                    "shapes": shapes.map(|shapes| {
                        shapes.iter().map(|&at| i64::from(at) - 1).collect::<Vec<_>>()
                    }),
                })
            })
            .collect::<Vec<_>>();
        groups.push(json!({
            "number": number.unwrap_or(at as i64 + 1),
            "uid": of(tags::ANNOTATION_GROUP_UID),
            "label": of(tags::ANNOTATION_GROUP_LABEL),
            "description": of(tags::ANNOTATION_GROUP_DESCRIPTION),
            "graphicType": graphic_type,
            "shapes": count,
            "firstShape": first,
            "coordinates": if is_double { "double" } else { "float" },
            "category": first_code(group, tags::ANNOTATION_PROPERTY_CATEGORY_CODE_SEQUENCE),
            "type": code_json(kind),
            "laterality": kind.and_then(|kind| {
                laterality_of(kind, tags::ANNOTATION_PROPERTY_TYPE_MODIFIER_CODE_SEQUENCE)
            }),
            "anatomicRegion": first_code(group, tags::ANATOMIC_REGION_SEQUENCE),
            "algorithmType": of(tags::ANNOTATION_GROUP_GENERATION_TYPE),
            "algorithmName": algorithm.and_then(|a| text_of(a, tags::ALGORITHM_NAME)),
            "algorithmVersion": algorithm.and_then(|a| text_of(a, tags::ALGORITHM_VERSION)),
            "algorithmFamily": algorithm.map_or(Json::Null, |a| {
                first_code(a, tags::ALGORITHM_FAMILY_CODE_SEQUENCE)
            }),
            "color": color,
            "opticalPaths": paths,
            "allZPlanes": of(tags::ANNOTATION_APPLIES_TO_ALL_Z_PLANES).map(|yes| yes == "YES"),
            "zPlanes": common_z,
            "measurements": measurements,
        }));
    }
    if groups.is_empty() {
        warnings.push("it has no groups".to_owned());
    }
    let mut description = identity_json(object);
    for (key, value) in [
        (
            "frameOfReferenceUid",
            json!(text(tags::FRAME_OF_REFERENCE_UID)),
        ),
        ("contentLabel", json!(text(tags::CONTENT_LABEL))),
        ("contentDescription", json!(text(tags::CONTENT_DESCRIPTION))),
        ("contentCreator", json!(text(tags::CONTENT_CREATOR_NAME))),
        ("contentDate", json!(text(tags::CONTENT_DATE))),
        ("contentTime", json!(text(tags::CONTENT_TIME))),
        ("dimensions", json!(dimensions)),
        (
            "pixelOrigin",
            json!(text(tags::PIXEL_ORIGIN_INTERPRETATION)),
        ),
        ("frame", json!(frame)),
        ("references", Json::Array(references.list)),
        ("groups", Json::Array(groups)),
        ("warnings", json!(warnings)),
    ] {
        description[key] = value;
    }
    Ok(SlideAnnotations {
        description,
        points,
        offsets,
    })
}

const GRAPHIC_TYPES: [&str; 5] = ["POINT", "POLYLINE", "POLYGON", "ELLIPSE", "RECTANGLE"];

type Point = [f64; 2];

fn minus2(a: Point, b: Point) -> Point {
    [a[0] - b[0], a[1] - b[1]]
}

fn cross2(a: Point, b: Point) -> f64 {
    a[0] * b[1] - a[1] * b[0]
}

fn dot2(a: Point, b: Point) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}

/// Twice the area: greater than 0 is clockwise where y goes down.
fn turn_of(points: &[Point]) -> f64 {
    let origin = points[0];
    let next = points.iter().cycle().skip(1);
    let pairs = points.iter().zip(next);
    pairs
        .map(|(&a, &b)| cross2(minus2(a, origin), minus2(b, origin)))
        .sum()
}

/// How far `p` is to the side of the line from `a` to `b`, 0 when it is on it.
fn side_of(a: Point, b: Point, p: Point) -> f64 {
    let along = minus2(b, a);
    let far = cross2(along, minus2(p, a)) / dot2(along, along).sqrt();
    if far.abs() < TOUCH {
        0.0
    } else {
        far
    }
}

/// Whether two ways through one point, in from `a` and out to `b`, in from `c` and out to `d` (all as
/// directions away from it), go through each other instead of touching.
fn ways_cross(a: Point, b: Point, c: Point, d: Point) -> bool {
    let angle = |v: Point| {
        let own = v[1].atan2(v[0]) - a[1].atan2(a[0]);
        own.rem_euclid(std::f64::consts::TAU)
    };
    let (to, c, d) = (angle(b), angle(c), angle(d));
    (c < to) != (d < to)
}

/// Whether the lines of a closed polygon cross or run along each other (which is what a channel to a
/// hole does). It may touch itself in a point.
fn crosses_itself(points: &[Point]) -> bool {
    let count = points.len();
    let point = |at: usize| points[at % count];
    let extent = |axis: usize| {
        let of = points.iter().map(|p| p[axis]);
        of.clone().fold(f64::MIN, f64::max) - of.fold(f64::MAX, f64::min)
    };
    // From one end to the other, so that only lines at the same place are compared.
    let axis = usize::from(extent(1) > extent(0));
    let low = |at: usize| point(at)[axis].min(point(at + 1)[axis]);
    let high = |at: usize| point(at)[axis].max(point(at + 1)[axis]);
    let mut order: Vec<usize> = (0..count).collect();
    if count > 8 {
        order.sort_unstable_by(|&a, &b| low(a).total_cmp(&low(b)));
    }
    let across = 1 - axis;
    for (at, &i) in order.iter().enumerate() {
        let (a, b) = (point(i), point(i + 1));
        let end = high(i) + TOUCH;
        for &k in &order[at + 1..] {
            if low(k) > end {
                if count > 8 {
                    break;
                }
                continue;
            }
            let (c, d) = (point(k), point(k + 1));
            if a[across].max(b[across]) + TOUCH < c[across].min(d[across])
                || c[across].max(d[across]) + TOUCH < a[across].min(b[across])
            {
                continue;
            }
            let next = (i + 1) % count == k;
            let before = (k + 1) % count == i;
            let (from_c, from_d) = (side_of(a, b, c), side_of(a, b, d));
            if from_c == 0.0 && from_d == 0.0 {
                // On one line: they mustn't share more than a point.
                let along = minus2(b, a);
                let length = dot2(along, along).sqrt();
                let place = |p: Point| dot2(minus2(p, a), along) / length;
                let (c, d) = (place(c), place(d));
                if c.min(d) < length - TOUCH && c.max(d) > TOUCH {
                    return true;
                }
                continue;
            }
            if next || before {
                continue;
            }
            let (from_a, from_b) = (side_of(c, d, a), side_of(c, d, b));
            if from_c * from_d < 0.0 && from_a * from_b < 0.0 {
                return true;
            }
            // One ends on the other. Looked at once for each corner: where the first of its lines does.
            let near = |p: Point, q: Point| {
                let v = minus2(p, q);
                dot2(v, v) < TOUCH * TOUCH
            };
            let on = |p: Point, a: Point, b: Point| {
                let (v, w) = (minus2(p, a), minus2(b, a));
                let along = dot2(v, w);
                along > 0.0 && along < dot2(w, w) && !near(p, a) && !near(p, b)
            };
            let through = |corner: usize, a: Point, b: Point| {
                let p = point(corner);
                let from = point(corner + count - 1);
                ways_cross(
                    minus2(from, p),
                    minus2(point(corner + 1), p),
                    minus2(a, p),
                    minus2(b, p),
                )
            };
            if near(b, d) && through(i + 1, c, point(k + 2)) {
                return true;
            }
            if from_d == 0.0 && on(d, a, b) && through(k + 1, a, b) {
                return true;
            }
            if from_b == 0.0 && on(b, c, d) && through(i + 1, c, d) {
                return true;
            }
        }
    }
    false
}

/// A shape as the standard wants it, or why it isn't one. `clockwise`: the sign of the area of what
/// goes clockwise. Shapes that don't lie in the plane of the slide are left as they are.
fn check_shape(kind: &str, points: &mut Vec<Point>, clockwise: f64) -> Result<(), String> {
    let wanted = |count: usize| match points_each(kind) {
        Some(each) => count == each,
        None if kind == "POLYLINE" => count >= 2,
        None => count >= 3,
    };
    if kind == "POLYGON" {
        // Closed by itself, and no point twice in a row.
        points.dedup();
        while points.len() > 1 && points.first() == points.last() {
            points.pop();
        }
    }
    if !wanted(points.len()) {
        return Err(format!("{} points aren't a {kind}", points.len()));
    }
    let between = |a: Point, b: Point| [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
    let far = |a: Point, b: Point| dot2(minus2(a, b), minus2(a, b)).sqrt();
    match kind {
        "POLYGON" => {
            if crosses_itself(points) {
                return Err(
                    "its lines cross or run along each other: a polygon can't have a hole or a channel to one"
                        .to_owned(),
                );
            }
            if turn_of(points) * clockwise < 0.0 {
                points[1..].reverse();
            }
        }
        "ELLIPSE" => {
            let [a, b, c, d] = [points[0], points[1], points[2], points[3]];
            let (long, short) = (far(a, b), far(c, d));
            let slack = 0.01 * long.max(short) + 0.01;
            if far(between(a, b), between(c, d)) > slack
                || dot2(minus2(b, a), minus2(d, c)).abs() > slack * long.max(short)
            {
                return Err(
                    "an ellipse is the two ends of its long axis and those of its short one"
                        .to_owned(),
                );
            }
            if short > long {
                *points = vec![c, d, a, b];
            }
        }
        "RECTANGLE" => {
            let [a, b, c, d] = [points[0], points[1], points[2], points[3]];
            let (one, other) = (minus2(b, a), minus2(d, a));
            let longest = far(a, b).max(far(a, d));
            let slack = 0.01 * longest + 0.01;
            if far(between(a, c), between(b, d)) > slack || dot2(one, other).abs() > slack * longest
            {
                return Err("a rectangle is its four corners, one after the other".to_owned());
            }
            if turn_of(points) * clockwise < 0.0 {
                points[1..].reverse();
            }
            // Top left first: `clockwise` says whether y goes down.
            let place = |p: &Point| p[0] + p[1] * clockwise;
            let first = (0..4)
                .min_by(|&a, &b| {
                    let (a, b) = (points[a], points[b]);
                    let by_row = (a[1] * clockwise).total_cmp(&(b[1] * clockwise));
                    place(&a).total_cmp(&place(&b)).then(by_row)
                })
                .unwrap_or(0);
            points.rotate_left(first);
        }
        _ => {}
    }
    Ok(())
}

/// Makes slide annotations of a description in the words of [`SlideAnnotations::description`], and of the
/// points of their shapes. `sources` is the header of the image that they are on: the base level of the
/// slide, whose total pixel matrix the points count in.
pub fn build_annotations(
    spec: &Json,
    sources: &[Item],
    env: &ObjectBuildEnv,
    points: &[f64],
    offsets: &[u32],
) -> Result<DefaultDicomObject, PointObjectError> {
    build(&Spec::new(spec)?, sources, env, points, offsets).map_err(PointObjectError::Invalid)
}

/// A yes or no, `None` when it isn't said.
fn yes_or_no(spec: &Spec, key: &str) -> SpecResult<Option<bool>> {
    match spec.get(key) {
        None => Ok(None),
        Some(Json::Bool(yes)) => Ok(Some(*yes)),
        Some(_) => Err(format!("{} must be true or false", spec.name(key))),
    }
}

fn build(
    spec: &Spec,
    sources: &[Item],
    env: &ObjectBuildEnv,
    points: &[f64],
    offsets: &[u32],
) -> SpecResult<DefaultDicomObject> {
    let dimensions = spec.whole("dimensions", 3)?.unwrap_or(2) as usize;
    if dimensions < 2 {
        return Err("dimensions must be 2 (pixels) or 3 (millimetres)".to_owned());
    }
    if !points.len().is_multiple_of(dimensions)
        || !points.iter().all(|v| v.is_finite() && v.abs() < 1e9)
    {
        return Err(format!(
            "points must be {dimensions} numbers for each point"
        ));
    }
    let count = check_offsets(offsets, points.len() / dimensions, "points")?;
    let kind = ObjectKind {
        sop_class_uid: ANNOTATIONS_SOP_CLASS_UID,
        modality: "ANN",
        series_number: 9913,
        series_description: "Slide Annotations",
    };
    let mut new = NewObject::begin(spec, sources, env, &kind)?;
    new.put_content(spec, "ANNOTATIONS")?;
    let references = references_of(spec, sources)?;
    if references.len() > 1 || (references.is_empty() && dimensions == 2) {
        return Err(format!(
            "there are {} references: annotations are on one image, the slide's base level",
            references.len()
        ));
    }
    if dimensions == 3 {
        let first = |tag| sources.first().and_then(|source| text_of(source, tag));
        let uid = spec
            .uid("frameOfReferenceUid")?
            .map(str::to_owned)
            .or_else(|| first(tags::FRAME_OF_REFERENCE_UID))
            .ok_or("no frameOfReferenceUid: neither the description nor the image gives it")?;
        let indicator = first(tags::POSITION_REFERENCE_INDICATOR);
        new.put_frame_of_reference(&uid, indicator.as_deref());
    }
    let to = &mut new.object;
    put_str(
        to,
        tags::ANNOTATION_COORDINATE_TYPE,
        VR::CS,
        if dimensions == 2 { "2D" } else { "3D" },
    );
    let frame = spec.whole("frame", u32::MAX - 1)?;
    let origin =
        spec.text("pixelOrigin")?
            .unwrap_or(if frame.is_some() { "FRAME" } else { "VOLUME" });
    let of_frame = match origin {
        "FRAME" => true,
        "VOLUME" => false,
        _ => return Err("pixelOrigin must be VOLUME or FRAME".to_owned()),
    };
    if dimensions == 2 {
        put_str(to, tags::PIXEL_ORIGIN_INTERPRETATION, VR::CS, origin);
    }
    if let Some(reference) = references.first() {
        let mut image = reference_item(&reference.sop_class_uid, &reference.sop_instance_uid);
        if of_frame && dimensions == 2 {
            let number = u64::from(frame.unwrap_or(0)) + 1;
            put_str(
                &mut image,
                tags::REFERENCED_FRAME_NUMBER,
                VR::IS,
                &number.to_string(),
            );
        }
        put_sequence(to, tags::REFERENCED_IMAGE_SEQUENCE, vec![image]);
    }

    let groups = spec.parts("groups")?;
    if groups.is_empty() {
        return Err(spec.missing("groups"));
    }
    let mut items = Vec::new();
    let mut at = 0;
    for (index, group) in groups.iter().enumerate() {
        let shapes = group
            .whole("shapes", u32::MAX)?
            .ok_or_else(|| group.missing("shapes"))? as usize;
        if shapes == 0 {
            return Err(format!(
                "{} is 0: a group without a shape can't be written",
                group.name("shapes")
            ));
        }
        let end = at + shapes;
        if end > count {
            return Err(format!(
                "the groups have more shapes than the {count} that offsets gives"
            ));
        }
        items.push(group_item(
            group,
            index,
            dimensions,
            points,
            &offsets[at..=end],
            at,
            &new.sop_instance_uid,
        )?);
        at = end;
    }
    if at < count {
        return Err(format!("the groups have {at} of the {count} shapes"));
    }
    let to = &mut new.object;
    put_sequence(to, tags::ANNOTATION_GROUP_SEQUENCE, items);
    if let Some(source) = sources.first() {
        copy_specimen(to, source);
    }
    put_instance_references(to, &references, &new.study_instance_uid);
    new.finish(&[
        tags::ANNOTATION_COORDINATE_TYPE,
        tags::PIXEL_ORIGIN_INTERPRETATION,
        tags::REFERENCED_IMAGE_SEQUENCE,
        tags::ANNOTATION_GROUP_SEQUENCE,
        tags::FRAME_OF_REFERENCE_UID,
    ])
}

/// `before`: how many shapes the groups before it have, for messages.
fn group_item(
    spec: &Spec,
    index: usize,
    dimensions: usize,
    points: &[f64],
    offsets: &[u32],
    before: usize,
    sop_instance_uid: &str,
) -> SpecResult<Item> {
    let mut item = Item::new_empty();
    let number = u16::try_from(index + 1).map_err(|_| "there are too many groups")?;
    crate::dicom_io::derived_object::put_us(&mut item, tags::ANNOTATION_GROUP_NUMBER, number);
    let uid = spec.uid("uid")?.map(str::to_owned);
    let uid = uid.unwrap_or_else(|| derived_uid(sop_instance_uid, &format!("group {number}")));
    put_str(&mut item, tags::ANNOTATION_GROUP_UID, VR::UI, &uid);
    let label = spec
        .line("label", 64)?
        .ok_or_else(|| spec.missing("label"))?;
    put_str(&mut item, tags::ANNOTATION_GROUP_LABEL, VR::LO, label);
    if let Some(text) = spec.text("description")? {
        put_str(&mut item, tags::ANNOTATION_GROUP_DESCRIPTION, VR::UT, text);
    }
    let algorithm = Algorithm::of(spec)?;
    put_str(
        &mut item,
        tags::ANNOTATION_GROUP_GENERATION_TYPE,
        VR::CS,
        algorithm.kind,
    );
    if let Some(name) = algorithm.name {
        put_sequence(
            &mut item,
            tags::ANNOTATION_GROUP_ALGORITHM_IDENTIFICATION_SEQUENCE,
            vec![algorithm.identification(name)],
        );
    }
    if let Some(region) = spec.code("anatomicRegion")? {
        put_sequence(&mut item, tags::ANATOMIC_REGION_SEQUENCE, vec![region]);
    }
    let tissue = || code_item("85756007", "SCT", "Tissue");
    put_sequence(
        &mut item,
        tags::ANNOTATION_PROPERTY_CATEGORY_CODE_SEQUENCE,
        vec![spec.code("category")?.unwrap_or_else(tissue)],
    );
    let modifier = tags::ANNOTATION_PROPERTY_TYPE_MODIFIER_CODE_SEQUENCE;
    put_sequence(
        &mut item,
        tags::ANNOTATION_PROPERTY_TYPE_CODE_SEQUENCE,
        vec![property_type(spec, modifier)?.unwrap_or_else(tissue)],
    );
    if let Some(color) = color_of(spec)? {
        put_cielab(&mut item, color);
    }

    let kind = spec
        .text("graphicType")?
        .ok_or_else(|| spec.missing("graphicType"))?;
    if !GRAPHIC_TYPES.contains(&kind) {
        return Err(format!(
            "{} must be one of {}",
            spec.name("graphicType"),
            GRAPHIC_TYPES.join(", ")
        ));
    }
    let own =
        &points[offsets[0] as usize * dimensions..offsets[offsets.len() - 1] as usize * dimensions];
    let as_float = |v: f64| f64::from(v as f32);
    let double = match spec.text("coordinates")? {
        Some("double") => true,
        Some("float") => false,
        None => own.iter().any(|&v| as_float(v) != v),
        Some(_) => {
            return Err(format!(
                "{} must be float or double",
                spec.name("coordinates")
            ))
        }
    };
    let stored = |v: f64| if double { v } else { as_float(v) };
    // Z is said once when all points have the same one: that isn't a choice.
    let z = (dimensions == 3).then(|| stored(own[2]));
    let common = z.filter(|&z| own.iter().skip(2).step_by(3).all(|&v| stored(v) == z));
    let flat = dimensions == 2 || common.is_some();
    // Where y goes down clockwise has an area over 0; the slide's own y goes up.
    let clockwise = if dimensions == 2 { 1.0 } else { -1.0 };
    let each = if flat { 2 } else { 3 };

    let mut values: Vec<f64> = Vec::with_capacity(own.len());
    let mut starts: Vec<u32> = Vec::new();
    let mut shape: Vec<Point> = Vec::new();
    for (at, pair) in offsets.windows(2).enumerate() {
        let start = u32::try_from(values.len() + 1).map_err(|_| "there are too many points")?;
        starts.push(start);
        let of_shape = &points[pair[0] as usize * dimensions..pair[1] as usize * dimensions];
        let refuse = |why: String| {
            let name = spec.name("shapes");
            let group = name.trim_end_matches(".shapes");
            format!("shape {} ({group}): {why}", before + at)
        };
        if flat {
            shape.clear();
            let tuples = of_shape.chunks_exact(dimensions);
            shape.extend(tuples.map(|p| [stored(p[0]), stored(p[1])]));
            check_shape(kind, &mut shape, clockwise).map_err(refuse)?;
            values.extend(shape.iter().flatten());
        } else {
            // Out of the slide's plane only the number of points is looked at.
            let mut plain: Vec<Point> = (0..of_shape.len() / 3).map(|i| [i as f64, 0.0]).collect();
            let same = of_shape.len() >= 6 && of_shape[..3] == of_shape[of_shape.len() - 3..];
            let closing = usize::from(kind == "POLYGON" && same);
            plain.truncate(plain.len() - closing);
            let count = plain.len();
            let fits = match points_each(kind) {
                Some(each) => count == each,
                None => count >= if kind == "POLYLINE" { 2 } else { 3 },
            };
            if !fits {
                return Err(refuse(format!("{count} points aren't a {kind}")));
            }
            values.extend(of_shape[..count * 3].iter().map(|&v| stored(v)));
        }
    }
    debug_assert!(values.len().is_multiple_of(each));
    let shapes = starts.len();
    put_ul(&mut item, tags::NUMBER_OF_ANNOTATIONS, vec![shapes as u32]);
    put_str(&mut item, tags::GRAPHIC_TYPE, VR::CS, kind);

    let paths = match spec.get("opticalPaths") {
        None => None,
        Some(paths) => {
            let list = paths.as_array().map(Vec::as_slice).unwrap_or(&[]);
            let names: Option<Vec<&str>> = list.iter().map(Json::as_str).collect();
            let is_name = |name: &&str| {
                let length = name.trim().len();
                (1..=16).contains(&length) && !name.contains('\\')
            };
            let names = names.filter(|names| !names.is_empty() && names.iter().all(is_name));
            let names = names.ok_or_else(|| {
                format!(
                    "{} must be identifiers of optical paths",
                    spec.name("opticalPaths")
                )
            })?;
            Some(names.join("\\"))
        }
    };
    put_str(
        &mut item,
        tags::ANNOTATION_APPLIES_TO_ALL_OPTICAL_PATHS,
        VR::CS,
        if paths.is_none() { "YES" } else { "NO" },
    );
    if let Some(paths) = paths {
        put_str(
            &mut item,
            tags::REFERENCED_OPTICAL_PATH_IDENTIFIER,
            VR::SH,
            &paths,
        );
    }
    let all_z = yes_or_no(spec, "allZPlanes")?;
    if dimensions == 3 || all_z.is_some() {
        put_str(
            &mut item,
            tags::ANNOTATION_APPLIES_TO_ALL_Z_PLANES,
            VR::CS,
            if all_z == Some(true) { "YES" } else { "NO" },
        );
    }
    if let Some(z) = common {
        // Several planes are only known from the description, which then has this one first.
        let given = spec.get("zPlanes").and_then(Json::as_array);
        let given: Option<Vec<f64>> = given.and_then(|z| z.iter().map(Json::as_f64).collect());
        let planes = given
            .filter(|planes| planes.first().is_some_and(|&first| stored(first) == z))
            .unwrap_or_else(|| vec![z]);
        item.put(DataElement::new(
            tags::COMMON_Z_COORDINATE_VALUE,
            VR::FD,
            PrimitiveValue::F64(planes.into()),
        ));
    }
    if double {
        item.put(DataElement::new(
            tags::DOUBLE_POINT_COORDINATES_DATA,
            VR::OD,
            PrimitiveValue::F64(values.into()),
        ));
    } else {
        put_of(&mut item, tags::POINT_COORDINATES_DATA, &values);
    }
    if points_each(kind).is_none() {
        put_ol(&mut item, tags::LONG_PRIMITIVE_POINT_INDEX_LIST, starts);
    }
    put_measurements(&mut item, spec, shapes)?;
    Ok(item)
}

pub(super) fn put_of(item: &mut Item, tag: Tag, values: &[f64]) {
    let values: Vec<f32> = values.iter().map(|&v| v as f32).collect();
    item.put(DataElement::new(
        tag,
        VR::OF,
        PrimitiveValue::F32(values.into()),
    ));
}

pub(super) fn put_ol(item: &mut Item, tag: Tag, values: Vec<u32>) {
    let value = PrimitiveValue::U32(values.into());
    item.put(DataElement::new(tag, VR::OL, value));
}

fn put_measurements(item: &mut Item, spec: &Spec, shapes: usize) -> SpecResult<()> {
    let mut items = Vec::new();
    for measured in spec.parts("measurements")? {
        let code = |key| measured.code(key)?.ok_or_else(|| measured.missing(key));
        let refuse = |key: &str, wanted: &str| format!("{} must be {wanted}", measured.name(key));
        let list = |key: &str| {
            let list = measured.get(key).and_then(Json::as_array);
            list.ok_or_else(|| refuse(key, "a list"))
        };
        // JSON has no NaN: null is a shape without this measure.
        let values: Option<Vec<f64>> = list("values")?
            .iter()
            .map(|value| match value {
                Json::Null => Some(f64::NAN),
                value => value.as_f64(),
            })
            .collect();
        let values = values.ok_or_else(|| refuse("values", "numbers"))?;
        let mut own = Item::new_empty();
        put_of(&mut own, tags::FLOATING_POINT_VALUES, &values);
        let mut wanted = shapes;
        if measured.get("shapes").is_some() {
            let of: Option<Vec<u32>> = list("shapes")?
                .iter()
                .map(|at| {
                    let at = at.as_u64().filter(|&at| at < shapes as u64)?;
                    Some(at as u32 + 1)
                })
                .collect();
            let of = of.ok_or_else(|| refuse("shapes", "shapes of the group, from 0"))?;
            wanted = of.len();
            put_ol(&mut own, tags::ANNOTATION_INDEX_LIST, of);
        }
        if values.len() != wanted || values.is_empty() {
            return Err(refuse("values", &format!("{wanted} numbers")));
        }
        let mut item = Item::new_empty();
        put_sequence(
            &mut item,
            tags::CONCEPT_NAME_CODE_SEQUENCE,
            vec![code("type")?],
        );
        put_sequence(
            &mut item,
            tags::MEASUREMENT_UNITS_CODE_SEQUENCE,
            vec![code("unit")?],
        );
        put_sequence(&mut item, tags::MEASUREMENT_VALUES_SEQUENCE, vec![own]);
        items.push(item);
    }
    if !items.is_empty() {
        put_sequence(item, tags::MEASUREMENTS_SEQUENCE, items);
    }
    Ok(())
}
