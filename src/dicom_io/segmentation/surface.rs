//! Surface Segmentation Storage (PS3.3 A.57): segments as surfaces of triangles in the patient.
//!
//! [`read_surface_segmentation`] gives a description, the points and the triangles of all surfaces in
//! one list each, ready to be drawn; [`build_surface_segmentation`] writes an object of the same three.

use dcmnorm_core::{DataElement, PrimitiveValue, Tag, VR};
use dcmnorm_dictionary::{tags, uids};
use dcmnorm_object::DefaultDicomObject;
use serde_json::{json, Value as Json};

use super::annotations::{numbers_in, put_ol, wholes_in};
use super::write::{color_of, put_cielab, put_segment_description, srgb_to_cielab};
use super::*;
use crate::dicom_io::derived_object::{
    check_class, hex_color, identity_json, put_instance_references, put_ul, put_us, reference_item,
    references_of, NewObject, ObjectBuildEnv, ObjectKind, PointObjectError, References, Spec,
    SpecResult,
};
use crate::dicom_io::spatial_registration::{code_item, put_sequence, put_str};

pub const SURFACE_SEGMENTATION_SOP_CLASS_UID: &str = uids::SURFACE_SEGMENTATION_STORAGE;

/// The surfaces of a file as they were read.
#[derive(Clone, Debug)]
pub struct SurfaceSegmentation {
    /// What is in it: see "Surface segmentations" in `docs/cli.md`.
    pub description: Json,
    /// x, y and z of every point in the patient (millimetres), surface after surface.
    pub points: Vec<f32>,
    /// The corners of every triangle as numbers of points, counted from 0 through all surfaces.
    /// Anticlockwise as seen from outside.
    pub triangles: Vec<u32>,
}

/// Whether triangles close, and whether they are a surface everywhere.
struct Shape {
    /// Every edge belongs to as many triangles in one direction as in the other.
    closed: bool,
    /// And to two at all, and the triangles of every corner make one ring around it.
    manifold: bool,
    /// Six times the volume inside; less than 0 when the triangles face inwards.
    volume: f64,
}

/// `triangles` count from `first`, the first of `points` that is theirs.
fn shape_of(points: &[f32], triangles: &[u32], first: usize) -> Shape {
    let corner = |at: u32| {
        let at = (first + at as usize) * 3;
        [0, 1, 2].map(|i| f64::from(points[at + i]))
    };
    // From a corner of its own: far away ones would cost digits.
    let from = triangles.first().map_or([0.0; 3], |&at| corner(at));
    let volume = triangles
        .chunks_exact(3)
        .map(|t| {
            let [a, b, c] = [0, 1, 2].map(|i| {
                let place = corner(t[i]);
                [0, 1, 2].map(|k| place[k] - from[k])
            });
            a[0] * (b[1] * c[2] - b[2] * c[1])
                + a[1] * (b[2] * c[0] - b[0] * c[2])
                + a[2] * (b[0] * c[1] - b[1] * c[0])
        })
        .sum::<f64>();
    let next = |edge: usize| if edge % 3 == 2 { edge - 2 } else { edge + 1 };
    // Each edge as the lower corner, the higher one, and which of all it is.
    let mut edges: Vec<(u64, u32)> = (0..triangles.len())
        .map(|edge| {
            let (a, b) = (triangles[edge], triangles[next(edge)]);
            (u64::from(a.min(b)) << 32 | u64::from(a.max(b)), edge as u32)
        })
        .collect();
    edges.sort_unstable();
    let mut twin = vec![0u32; triangles.len()];
    let (mut closed, mut manifold) = (!triangles.is_empty(), true);
    for same in edges.chunk_by(|a, b| a.0 == b.0) {
        // As often there as back: then no side has a rim.
        let there = |edge: u32| triangles[edge as usize] < triangles[next(edge as usize)];
        let count = same.iter().filter(|(_, edge)| there(*edge)).count();
        if count * 2 != same.len() {
            (closed, manifold) = (false, false);
            break;
        }
        if let [(_, a), (_, b)] = *same {
            (twin[a as usize], twin[b as usize]) = (b, a);
        } else {
            manifold = false;
        }
    }
    manifold &= closed;
    if manifold {
        // Around each corner from triangle to triangle: one round has to meet all of them.
        let mut met = vec![false; triangles.len()];
        let mut seen = std::collections::HashSet::new();
        for start in 0..triangles.len() {
            if met[start] {
                continue;
            }
            if !seen.insert(triangles[start]) {
                manifold = false;
                break;
            }
            let mut edge = start;
            while !met[edge] {
                met[edge] = true;
                edge = next(twin[edge] as usize);
            }
        }
    }
    Shape {
        closed,
        manifold,
        volume,
    }
}

/// Lists of 16-bit numbers, retired in 2016 when they became too short.
const OLD_TRIANGLES: Tag = Tag(0x0066, 0x0023);
const OLD_EDGES: Tag = Tag(0x0066, 0x0024);
const OLD_PRIMITIVE: Tag = Tag(0x0066, 0x0029);

/// The 16-bit numbers of an element of VR OW.
fn words_in(item: &Item, tag: Tag) -> Option<Vec<u32>> {
    let element = item.get(tag)?;
    match element.value().primitive()? {
        PrimitiveValue::U16(values) => Some(values.iter().map(|&v| u32::from(v)).collect()),
        _ => {
            let bytes = element.to_bytes().ok()?;
            let words = bytes.chunks_exact(2);
            Some(
                words
                    .map(|b| u32::from(u16::from_le_bytes([b[0], b[1]])))
                    .collect(),
            )
        }
    }
}

/// The first of the two that has something in it.
fn index_list(item: &Item, long: Tag, short: Tag) -> Vec<u32> {
    let filled = |list: Option<Vec<u32>>| list.filter(|list| !list.is_empty());
    filled(wholes_in(item, long))
        .or_else(|| filled(words_in(item, short)))
        .unwrap_or_default()
}

/// The triangles of a Surface Mesh Primitives item, their points counted from 1.
fn triangles_of(mesh: &Item) -> Result<Vec<u32>, String> {
    let mut triangles = index_list(mesh, tags::LONG_TRIANGLE_POINT_INDEX_LIST, OLD_TRIANGLES);
    // An odd number of 16-bit numbers may have been filled up with a 0.
    if triangles.len() % 3 == 1 && triangles.last() == Some(&0) {
        triangles.pop();
    }
    if !triangles.len().is_multiple_of(3) {
        return Err("its triangles don't have three corners each".to_owned());
    }
    for (tag, strip) in [
        (tags::TRIANGLE_STRIP_SEQUENCE, true),
        (tags::TRIANGLE_FAN_SEQUENCE, false),
        (tags::FACET_SEQUENCE, false),
    ] {
        for item in items_of(mesh, tag) {
            let mut list = index_list(item, tags::LONG_PRIMITIVE_POINT_INDEX_LIST, OLD_PRIMITIVE);
            if list.last() == Some(&0) {
                list.pop();
            }
            for i in 2..list.len() {
                triangles.extend(match (strip, i % 2 == 0) {
                    (false, _) => [list[0], list[i - 1], list[i]],
                    (true, true) => [list[i - 2], list[i - 1], list[i]],
                    (true, false) => [list[i - 1], list[i - 2], list[i]],
                });
            }
        }
    }
    Ok(triangles)
}

/// Reads a surface segmentation. What is wrong with parts of it is in the description's `warnings`; a
/// surface that can't be read has no triangles.
pub fn read_surface_segmentation(
    object: &DefaultDicomObject,
) -> Result<SurfaceSegmentation, PointObjectError> {
    check_class(
        object,
        &[SURFACE_SEGMENTATION_SOP_CLASS_UID],
        "a surface segmentation",
    )?;
    let text = |tag| text_of(object, tag);
    let mut warnings = Vec::new();
    let segments = segments_of(object, &mut warnings);
    let mut references = References::default();
    // Which segment each surface is of, and its item there.
    let mut owners: HashMap<i64, (u16, &Item)> = HashMap::new();
    for item in items_of(object, tags::SEGMENT_SEQUENCE) {
        let Some(number) = number_of::<u16>(item, tags::SEGMENT_NUMBER) else {
            continue;
        };
        for part in items_of(item, tags::REFERENCED_SURFACE_SEQUENCE) {
            if let Some(surface) = number_of::<i64>(part, tags::REFERENCED_SURFACE_NUMBER) {
                owners.entry(surface).or_insert((number, part));
            }
        }
    }

    let (mut points, mut triangles): (Vec<f32>, Vec<u32>) = (Vec::new(), Vec::new());
    let mut surfaces = Vec::new();
    let mut of_segment: HashMap<u16, Vec<i64>> = HashMap::new();
    for (at, surface) in items_of(object, tags::SURFACE_SEQUENCE).iter().enumerate() {
        let of = |tag| text_of(surface, tag);
        let number = number_of::<i64>(surface, tags::SURFACE_NUMBER).unwrap_or(at as i64 + 1);
        let (first_point, first_triangle) = (points.len() / 3, triangles.len() / 3);
        let part = |tag| items_of(surface, tag).first();
        let mut read = || -> Result<Shape, String> {
            let given = part(tags::SURFACE_POINTS_SEQUENCE);
            let own = given
                .and_then(|given| numbers_in(given, tags::POINT_COORDINATES_DATA))
                .ok_or("it has no points")?;
            if !own.len().is_multiple_of(3) || own.iter().any(|v| !v.is_finite()) {
                return Err("its points can't be read".to_owned());
            }
            let count = own.len() / 3;
            let said =
                given.and_then(|given| number_of::<usize>(given, tags::NUMBER_OF_SURFACE_POINTS));
            if said.is_some_and(|said| said != count) {
                warnings.push(format!(
                    "surface {number} says it has {} points, it has {count}",
                    said.unwrap_or(0)
                ));
            }
            u32::try_from(first_point + count).map_err(|_| "it has too many points")?;
            let mesh = part(tags::SURFACE_MESH_PRIMITIVES_SEQUENCE);
            let mut own_triangles = mesh.map_or(Ok(Vec::new()), triangles_of)?;
            if own_triangles
                .iter()
                .any(|&at| at == 0 || at as usize > count)
            {
                return Err("its triangles have corners that aren't there".to_owned());
            }
            let has_lines = mesh.is_some_and(|mesh| {
                !index_list(mesh, tags::LONG_EDGE_POINT_INDEX_LIST, OLD_EDGES).is_empty()
                    || !items_of(mesh, tags::LINE_SEQUENCE).is_empty()
            });
            if has_lines {
                warnings.push(format!("surface {number} has lines, which are left out"));
            }
            own_triangles.iter_mut().for_each(|at| *at -= 1);
            points.extend(own.into_iter().map(|v| v as f32));
            let shape = shape_of(&points, &own_triangles, first_point);
            triangles.extend(own_triangles.iter().map(|at| at + first_point as u32));
            Ok(shape)
        };
        let shape = read()
            .map_err(|why| warnings.push(format!("surface {number}: {why}")))
            .ok();
        let owner = owners.get(&number);
        if let Some((segment, _)) = owner {
            of_segment.entry(*segment).or_default().push(number);
        } else {
            warnings.push(format!("surface {number} is of no segment"));
        }
        let sources: Vec<usize> = owner
            .map(|(_, part)| items_of(part, tags::SEGMENT_SURFACE_SOURCE_INSTANCE_SEQUENCE))
            .into_iter()
            .flatten()
            .filter_map(|source| references.add(source, None))
            .collect();
        let algorithm = owner.and_then(|(_, part)| {
            let tag = tags::SEGMENT_SURFACE_GENERATION_ALGORITHM_IDENTIFICATION_SEQUENCE;
            items_of(part, tag).first()
        });
        let color = finite::<3>(surface, tags::RECOMMENDED_DISPLAY_CIE_LAB_VALUE)
            .map(|lab| hex_color(cielab_to_srgb(lab.map(|v| v as u16))));
        let closed = shape.filter(|shape| shape.closed);
        let processed = of(tags::SURFACE_PROCESSING).as_deref() == Some("YES");
        surfaces.push(json!({
            "number": number,
            "segment": owner.map(|(segment, _)| segment),
            "comments": of(tags::SURFACE_COMMENTS),
            "points": points.len() / 3 - first_point,
            "firstPoint": first_point,
            "triangles": triangles.len() / 3 - first_triangle,
            "firstTriangle": first_triangle,
            "finiteVolume": of(tags::FINITE_VOLUME),
            "manifold": of(tags::MANIFOLD),
            "volume": closed.map(|shape| shape.volume.abs() / 6000.0),
            "color": color,
            "opacity": finite::<1>(surface, tags::RECOMMENDED_PRESENTATION_OPACITY).map(|v| v[0]),
            "presentation": of(tags::RECOMMENDED_PRESENTATION_TYPE),
            "processing": processed
                .then(|| of(tags::SURFACE_PROCESSING_DESCRIPTION).unwrap_or_default()),
            "algorithmName": algorithm.and_then(|a| text_of(a, tags::ALGORITHM_NAME)),
            "algorithmVersion": algorithm.and_then(|a| text_of(a, tags::ALGORITHM_VERSION)),
            "algorithmFamily": algorithm.map_or(Json::Null, |a| {
                first_code(a, tags::ALGORITHM_FAMILY_CODE_SEQUENCE)
            }),
            "sources": sources,
        }));
    }
    if surfaces.is_empty() {
        warnings.push("it has no surfaces".to_owned());
    }
    references.find_series(object);
    let segments: Vec<Json> = segments
        .iter()
        .map(|segment| {
            let mut words = segment.to_json();
            let own = of_segment.get(&segment.number).cloned().unwrap_or_default();
            if segment.color.is_none() {
                let of_own = |surface: &&Json| surface["segment"] == json!(segment.number);
                let first = surfaces.iter().find(of_own);
                words["color"] = first.map_or(Json::Null, |surface| surface["color"].clone());
            }
            words["surfaces"] = json!(own);
            words
        })
        .collect();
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
        ("segments", Json::Array(segments)),
        ("surfaces", Json::Array(surfaces)),
        ("references", Json::Array(references.list)),
        ("warnings", json!(warnings)),
    ] {
        description[key] = value;
    }
    Ok(SurfaceSegmentation {
        description,
        points,
        triangles,
    })
}

/// Makes a surface segmentation of a description in the words of [`SurfaceSegmentation::description`],
/// and of the points and triangles of its surfaces. `sources` are the headers of the images that they were
/// made from.
pub fn build_surface_segmentation(
    spec: &Json,
    sources: &[Item],
    env: &ObjectBuildEnv,
    points: &[f32],
    triangles: &[u32],
) -> Result<DefaultDicomObject, PointObjectError> {
    build(&Spec::new(spec)?, sources, env, points, triangles).map_err(PointObjectError::Invalid)
}

/// A segment that is being written.
struct Segment {
    number: u32,
    item: Item,
    color: Option<[u8; 3]>,
    /// What it says of each of its surfaces.
    surfaces: Vec<Item>,
}

fn build(
    spec: &Spec,
    sources: &[Item],
    env: &ObjectBuildEnv,
    points: &[f32],
    triangles: &[u32],
) -> SpecResult<DefaultDicomObject> {
    if !points.len().is_multiple_of(3) || !points.iter().all(|v| v.is_finite()) {
        return Err("points must be three numbers for each point".to_owned());
    }
    if !triangles.len().is_multiple_of(3) {
        return Err("triangles must be three numbers of points for each triangle".to_owned());
    }
    let kind = ObjectKind {
        sop_class_uid: SURFACE_SEGMENTATION_SOP_CLASS_UID,
        modality: "SEG",
        series_number: 9912,
        series_description: "Surface Segmentations",
    };
    let mut new = NewObject::begin(spec, sources, env, &kind)?;
    new.put_content(spec, "SURFACES")?;
    let references = references_of(spec, sources)?;
    let first = |tag| sources.first().and_then(|source| text_of(source, tag));
    let frame = spec
        .uid("frameOfReferenceUid")?
        .map(str::to_owned)
        .or_else(|| first(tags::FRAME_OF_REFERENCE_UID))
        .ok_or("no frameOfReferenceUid: neither the description nor a source image gives it")?;
    new.put_frame_of_reference(&frame, first(tags::POSITION_REFERENCE_INDICATOR).as_deref());

    let segments = spec.parts("segments")?;
    if segments.is_empty() {
        return Err(spec.missing("segments"));
    }
    let mut described: Vec<Segment> = Vec::new();
    for segment in &segments {
        let number = segment
            .whole("number", 65535)?
            .ok_or_else(|| segment.missing("number"))?;
        if described.iter().any(|known| known.number == number) {
            return Err(format!(
                "{} {number} is there twice",
                segment.name("number")
            ));
        }
        let mut item = Item::new_empty();
        put_us(&mut item, tags::SEGMENT_NUMBER, number as u16);
        put_segment_description(&mut item, segment)?;
        // It is the surfaces that have a colour.
        item.remove_element(tags::RECOMMENDED_DISPLAY_CIE_LAB_VALUE);
        described.push(Segment {
            number,
            item,
            color: color_of(segment)?,
            surfaces: Vec::new(),
        });
    }

    let surfaces = spec.parts("surfaces")?;
    if surfaces.is_empty() {
        return Err(spec.missing("surfaces"));
    }
    let mut items = Vec::new();
    let (mut from_point, mut from_triangle) = (0, 0);
    for (at, surface) in surfaces.iter().enumerate() {
        let count = |key: &str| {
            surface
                .whole(key, u32::MAX)?
                .ok_or_else(|| surface.missing(key))
        };
        let (to_point, to_triangle) = (
            from_point + count("points")? as usize,
            from_triangle + count("triangles")? as usize,
        );
        if to_point > points.len() / 3 || to_triangle > triangles.len() / 3 {
            return Err(format!(
                "the surfaces have more than the {} points and {} triangles that there are",
                points.len() / 3,
                triangles.len() / 3
            ));
        }
        let segment = surface
            .whole("segment", 65535)?
            .ok_or_else(|| surface.missing("segment"))?;
        let owner = described
            .iter_mut()
            .find(|known| known.number == segment)
            .ok_or_else(|| {
                format!(
                    "{} is {segment}, which isn't among the segments",
                    surface.name("segment")
                )
            })?;
        let number = at as u32 + 1;
        owner
            .surfaces
            .push(reference_of_surface(surface, number, &references)?);
        items.push(surface_item(
            surface,
            number,
            owner.color,
            points,
            from_point..to_point,
            &triangles[from_triangle * 3..to_triangle * 3],
        )?);
        (from_point, from_triangle) = (to_point, to_triangle);
    }
    if from_point < points.len() / 3 || from_triangle < triangles.len() / 3 {
        return Err(format!(
            "the surfaces have {from_point} of the {} points and {from_triangle} of the {} triangles",
            points.len() / 3,
            triangles.len() / 3
        ));
    }
    let described = described
        .into_iter()
        .map(|segment| {
            let Segment {
                number,
                mut item,
                surfaces: own,
                ..
            } = segment;
            if own.is_empty() {
                return Err(format!("segment {number} has no surface"));
            }
            put_ul(&mut item, tags::SURFACE_COUNT, vec![own.len() as u32]);
            put_sequence(&mut item, tags::REFERENCED_SURFACE_SEQUENCE, own);
            Ok(item)
        })
        .collect::<SpecResult<Vec<_>>>()?;
    let to = &mut new.object;
    put_sequence(to, tags::SEGMENT_SEQUENCE, described);
    put_ul(to, tags::NUMBER_OF_SURFACES, vec![items.len() as u32]);
    put_sequence(to, tags::SURFACE_SEQUENCE, items);
    put_instance_references(to, &references, &new.study_instance_uid);
    new.finish(&[
        tags::SEGMENT_SEQUENCE,
        tags::NUMBER_OF_SURFACES,
        tags::SURFACE_SEQUENCE,
        tags::FRAME_OF_REFERENCE_UID,
    ])
}

/// What a segment says of one of its surfaces: how it was made, and from which images.
fn reference_of_surface(
    surface: &Spec,
    number: u32,
    references: &[crate::dicom_io::derived_object::ImageReference],
) -> SpecResult<Item> {
    let mut item = Item::new_empty();
    put_ul(&mut item, tags::REFERENCED_SURFACE_NUMBER, vec![number]);
    let mut algorithm = Item::new_empty();
    let family = surface
        .code("algorithmFamily")?
        .unwrap_or_else(|| code_item("123103", "DCM", "Edge Detection"));
    put_sequence(
        &mut algorithm,
        tags::ALGORITHM_FAMILY_CODE_SEQUENCE,
        vec![family],
    );
    for (key, tag, default) in [
        ("algorithmName", tags::ALGORITHM_NAME, "Surface extraction"),
        ("algorithmVersion", tags::ALGORITHM_VERSION, "unknown"),
    ] {
        let text = surface.line(key, 64)?.unwrap_or(default);
        put_str(&mut algorithm, tag, VR::LO, text);
    }
    put_sequence(
        &mut item,
        tags::SEGMENT_SURFACE_GENERATION_ALGORITHM_IDENTIFICATION_SEQUENCE,
        vec![algorithm],
    );
    let all = || (0..references.len() as i64).collect();
    let sources = surface
        .indices("sources")?
        .unwrap_or_else(all)
        .into_iter()
        .map(|at| {
            let reference = usize::try_from(at).ok().and_then(|at| references.get(at));
            let reference = reference.ok_or_else(|| {
                format!("{}: there is no reference {at}", surface.name("sources"))
            })?;
            Ok(reference_item(
                &reference.sop_class_uid,
                &reference.sop_instance_uid,
            ))
        })
        .collect::<SpecResult<Vec<_>>>()?;
    put_sequence(
        &mut item,
        tags::SEGMENT_SURFACE_SOURCE_INSTANCE_SEQUENCE,
        sources,
    );
    Ok(item)
}

fn put_float(item: &mut Item, tag: Tag, value: f32) {
    item.put(DataElement::new(tag, VR::FL, PrimitiveValue::from(value)));
}

fn surface_item(
    surface: &Spec,
    number: u32,
    of_segment: Option<[u8; 3]>,
    points: &[f32],
    range: std::ops::Range<usize>,
    triangles: &[u32],
) -> SpecResult<Item> {
    let refuse = |why: &str| format!("surface {number}: {why}");
    if range.is_empty() {
        return Err(refuse("it has no points"));
    }
    let mut own: Vec<u32> = Vec::with_capacity(triangles.len());
    for &at in triangles {
        if !range.contains(&(at as usize)) {
            return Err(refuse(&format!(
                "a triangle has point {at}, its points are {} to {}",
                range.start,
                range.end - 1
            )));
        }
        own.push(at - range.start as u32);
    }
    let shape = shape_of(points, &own, range.start);
    let has_volume = shape.closed && shape.volume != 0.0;
    if has_volume && shape.volume < 0.0 {
        // Their fronts have to face outwards.
        own.chunks_exact_mut(3).for_each(|t| t.swap(1, 2));
    }

    let mut item = Item::new_empty();
    put_ul(&mut item, tags::SURFACE_NUMBER, vec![number]);
    if let Some(comments) = surface.text("comments")? {
        put_str(&mut item, tags::SURFACE_COMMENTS, VR::LT, comments);
    }
    let processing = surface.text("processing")?;
    put_str(
        &mut item,
        tags::SURFACE_PROCESSING,
        VR::CS,
        if processing.is_some() { "YES" } else { "NO" },
    );
    if let Some(processing) = processing {
        put_float(&mut item, tags::SURFACE_PROCESSING_RATIO, 1.0);
        put_str(
            &mut item,
            tags::SURFACE_PROCESSING_DESCRIPTION,
            VR::LO,
            processing,
        );
        put_sequence(
            &mut item,
            tags::SURFACE_PROCESSING_ALGORITHM_IDENTIFICATION_SEQUENCE,
            Vec::new(),
        );
    }
    let color = color_of(surface)?.or(of_segment).unwrap_or([192; 3]);
    // The lightness is what a grey display shows.
    let grey = srgb_to_cielab(color)[0];
    put_us(&mut item, tags::RECOMMENDED_DISPLAY_GRAYSCALE_VALUE, grey);
    put_cielab(&mut item, color);
    let opacity = surface.number("opacity")?.unwrap_or(1.0);
    if !(0.0..=1.0).contains(&opacity) {
        return Err(format!("{} must be from 0 to 1", surface.name("opacity")));
    }
    put_float(
        &mut item,
        tags::RECOMMENDED_PRESENTATION_OPACITY,
        opacity as f32,
    );
    let default = if own.is_empty() { "POINTS" } else { "SURFACE" };
    let presentation = surface.text("presentation")?.unwrap_or(default);
    if !matches!(presentation, "SURFACE" | "WIREFRAME" | "POINTS") {
        return Err(format!(
            "{} must be SURFACE, WIREFRAME or POINTS",
            surface.name("presentation")
        ));
    }
    put_str(
        &mut item,
        tags::RECOMMENDED_PRESENTATION_TYPE,
        VR::CS,
        presentation,
    );
    // That it doesn't pass through itself isn't looked at.
    let yes = |yes: bool| if yes { "YES" } else { "NO" };
    put_str(&mut item, tags::FINITE_VOLUME, VR::CS, yes(has_volume));
    put_str(&mut item, tags::MANIFOLD, VR::CS, yes(shape.manifold));

    let mut given = Item::new_empty();
    let count = range.len() as u32;
    put_ul(&mut given, tags::NUMBER_OF_SURFACE_POINTS, vec![count]);
    let own_points = points[range.start * 3..range.end * 3].to_vec();
    given.put(DataElement::new(
        tags::POINT_COORDINATES_DATA,
        VR::OF,
        PrimitiveValue::F32(own_points.into()),
    ));
    put_sequence(&mut item, tags::SURFACE_POINTS_SEQUENCE, vec![given]);
    put_sequence(&mut item, tags::SURFACE_POINTS_NORMALS_SEQUENCE, Vec::new());
    let mut mesh = Item::new_empty();
    // Points without triangles are a cloud.
    let vertices = if own.is_empty() {
        (1..=count).collect()
    } else {
        Vec::new()
    };
    put_ol(&mut mesh, tags::LONG_VERTEX_POINT_INDEX_LIST, vertices);
    put_ol(&mut mesh, tags::LONG_EDGE_POINT_INDEX_LIST, Vec::new());
    own.iter_mut().for_each(|at| *at += 1);
    put_ol(&mut mesh, tags::LONG_TRIANGLE_POINT_INDEX_LIST, own);
    for tag in [
        tags::TRIANGLE_STRIP_SEQUENCE,
        tags::TRIANGLE_FAN_SEQUENCE,
        tags::LINE_SEQUENCE,
        tags::FACET_SEQUENCE,
    ] {
        put_sequence(&mut mesh, tag, Vec::new());
    }
    put_sequence(
        &mut item,
        tags::SURFACE_MESH_PRIMITIVES_SEQUENCE,
        vec![mesh],
    );
    Ok(item)
}

/// How often the steps of the voxels are rounded off.
#[cfg(not(target_arch = "wasm32"))]
const SMOOTHING: u32 = 10;

/// The segments of `segmentation`, read from `source`, as closed surfaces, one for each segment. A
/// fractional segment holds what is in it by half or more. `header` is the segmentation's own, `changes` are
/// members of the description of the new object. The second value says what was left out, in words for a
/// reader.
#[cfg(not(target_arch = "wasm32"))]
pub fn surface_segmentation_from_segmentation<R: Read + Seek + ?Sized>(
    segmentation: &Segmentation,
    source: &mut R,
    changes: &Json,
    header: &Item,
    env: &ObjectBuildEnv,
) -> Result<(DefaultDicomObject, Vec<String>), SegmentationError> {
    let invalid = |message: String| SegmentationError::Invalid(message);
    let background = match segmentation.kind {
        SegmentationKind::LabelMap => Some(segmentation.background.unwrap_or(0)),
        _ => None,
    };
    let numbers: Vec<u16> = segmentation
        .segments
        .iter()
        .map(|segment| segment.number)
        .filter(|&number| Some(number) != background)
        .collect();
    // All at once where they don't overlap.
    let whole = (segmentation.max_fractional_value.is_none() && numbers.len() > 1)
        .then(|| segmentation.read_volume(source, &[]).ok())
        .flatten();
    let (mut points, mut triangles) = (Vec::new(), Vec::new());
    let (mut surfaces, mut left_out) = (Vec::new(), Vec::new());
    for &number in &numbers {
        let own;
        let volume = match &whole {
            Some(volume) => volume,
            None => {
                own = segmentation.read_volume(source, &[number])?;
                &own
            }
        };
        let is = |yes: bool| u8::from(yes);
        let mask: Vec<u8> = match &volume.samples {
            SegmentationSamples::Labels8(values) => {
                values.iter().map(|&v| is(u16::from(v) == number)).collect()
            }
            SegmentationSamples::Labels16(values) => {
                values.iter().map(|&v| is(v == number)).collect()
            }
            SegmentationSamples::Fraction(values) => values.iter().map(|&v| is(v >= 0.5)).collect(),
        };
        let g = &volume.geometry;
        let way = [0, 1, 2].map(|i| {
            [
                g.row_dir[i] * g.col_spacing_mm,
                g.col_dir[i] * g.row_spacing_mm,
                g.normal_dir[i] * g.step_mm,
                g.origin[i],
            ]
        });
        let size = [volume.dims.0, volume.dims.1, volume.dims.2].map(|v| v as usize);
        let mesh = shapes::mask_to_mesh(&mask, size, &way, SMOOTHING)
            .map_err(|error| invalid(format!("segment {number}: {error}")))?;
        if mesh.triangles.is_empty() {
            left_out.push(format!("segment {number} is empty: it has no surface"));
            continue;
        }
        let first = u32::try_from(points.len() / 3)
            .ok()
            .filter(|first| {
                first
                    .checked_add((mesh.positions.len() / 3) as u32)
                    .is_some()
            })
            .ok_or_else(|| invalid("the surfaces have too many points".to_owned()))?;
        surfaces.push(json!({
            "segment": number,
            "points": mesh.positions.len() / 3,
            "triangles": mesh.triangles.len() / 3,
            "algorithmName": "Marching cubes",
            "algorithmVersion": env!("CARGO_PKG_VERSION"),
            "processing": format!("Taubin smoothing, {SMOOTHING} times"),
        }));
        points.extend(mesh.positions);
        triangles.extend(mesh.triangles.into_iter().map(|at| at + first));
    }
    if surfaces.is_empty() {
        return Err(invalid(
            "all its segments are empty: there is no surface".to_owned(),
        ));
    }

    let mut spec = segmentation.to_json();
    super::rtstruct::begin_new_object(&mut spec, changes, &segmentation.known_geometry())
        .map_err(invalid)?;
    let has_surface = |segment: &Json| {
        surfaces
            .iter()
            .any(|surface| surface["segment"] == segment["number"])
    };
    if let Some(segments) = spec["segments"].as_array_mut() {
        segments.retain(has_surface);
    }
    spec["surfaces"] = json!(surfaces);
    let own = super::rtstruct::patient_of(header);
    build_surface_segmentation(&spec, &[own], env, &points, &triangles)
        .map(|object| (object, left_out))
        .map_err(|error| invalid(error.to_string()))
}
