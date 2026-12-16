//! MP4 and QuickTime movies of rendered frames, with our own H.264 encoder.

#[cfg(not(target_arch = "wasm32"))]
use std::io::Write;

use dcmnorm_object::DefaultDicomObject;
#[cfg(not(target_arch = "wasm32"))]
use dcmnorm_object::WriteError;
pub use dcmnorm_video::movie::{MovieFormat, MovieWriter};
use dcmnorm_video::{Rational, VideoError};

use super::render::{for_each_video_frame, RenderFrameOutput, RenderPipelineOptions};
#[cfg(not(target_arch = "wasm32"))]
use super::streaming_transcode::TempOutputFile;
use super::types::RenderError;
use crate::perf;

fn video_error(error: VideoError) -> RenderError {
    RenderError::Video(match error {
        VideoError::InvalidInput(text) => text,
        other => other.to_string(),
    })
}

/// A movie of frames that the caller draws: `add_rgb` each, then `finish`. What [`MovieWriter`]
/// does, for a frame rate that is an ordinary number. 29.97 is taken to mean 30000/1001, and so on.
pub fn movie_writer(
    width: u32,
    height: u32,
    fps: f64,
    format: MovieFormat,
) -> Result<MovieWriter, RenderError> {
    let rate = Rational::frame_rate(fps).ok_or_else(|| {
        RenderError::Video(format!(
            "the frame rate must be from 0.001 to 1000 frames a second, not {fps}"
        ))
    })?;
    MovieWriter::new(width, height, rate, format).map_err(video_error)
}

/// Adds one rendered 8-bit frame, grey or RGB.
pub fn add_rendered_frame(
    movie: &mut MovieWriter,
    frame: &RenderFrameOutput,
) -> Result<(), RenderError> {
    match frame.samples_per_pixel {
        1 => movie.add_grey(&frame.bytes),
        3 => movie.add_rgb(&frame.bytes),
        other => {
            return Err(RenderError::Video(format!(
                "a movie takes frames of 1 or 3 samples per pixel, not {other}"
            )))
        }
    }
    .map_err(video_error)
}

/// Ends the movie and returns the file.
pub fn finish_movie(movie: MovieWriter) -> Result<Vec<u8>, RenderError> {
    movie.finish().map_err(video_error)
}

/// Renders every frame of `object` (`options.frame_index` is ignored) to a movie file in memory.
/// Frames are encoded as they are rendered, so only a few of them are held.
pub fn render_dicom_movie(
    object: &DefaultDicomObject,
    format: MovieFormat,
    options: &RenderPipelineOptions,
    fps: f64,
) -> Result<Vec<u8>, RenderError> {
    let _scope = perf::scope("render.render_dicom_movie");
    // A rate that cannot be is found before the work of rendering.
    movie_writer(16, 16, fps, format)?;
    let mut movie = None;
    for_each_video_frame(object, options, &mut |frame| {
        let movie = match &mut movie {
            Some(movie) => movie,
            None => movie.insert(movie_writer(
                u32::from(frame.width),
                u32::from(frame.height),
                fps,
                format,
            )?),
        };
        add_rendered_frame(movie, &frame)
    })?;
    finish_movie(movie.ok_or_else(|| RenderError::Video("no frames rendered".to_owned()))?)
}

/// The format for a file of this name: QuickTime for `.mov`, MP4 for anything else.
pub fn movie_format_for_path(path: &std::path::Path) -> MovieFormat {
    match path.extension() {
        Some(extension) if extension.eq_ignore_ascii_case("mov") => MovieFormat::Mov,
        _ => MovieFormat::Mp4,
    }
}

/// Writes a finished movie to `path`. If that fails, as on a full disk, a file that was there before
/// is still the same, and no half of a movie is left behind.
///
/// That takes a second file in the same folder, which then takes the place of the first. Where it
/// can't (a folder that may not be written to, a file that is mounted on its own, a device) the movie
/// is written straight to `path`, and failing then can leave a part of it.
#[cfg(not(target_arch = "wasm32"))]
pub fn write_movie_file(path: &std::path::Path, movie: &[u8]) -> std::io::Result<()> {
    replace_file(path, &mut |file| file.write_all(movie))
}

/// Has `write` fill a file beside `path`, which then takes its place.
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn replace_file(
    path: &std::path::Path,
    write: &mut dyn FnMut(&mut std::fs::File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    // Through a link, it is the file that gets replaced.
    let target = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    let held = std::fs::symlink_metadata(&target).ok();
    if held.as_ref().is_some_and(|held| !held.is_file()) {
        // A device or a pipe has to stay what it is.
        return write(&mut std::fs::File::create(&target)?);
    }
    if held.is_some() {
        // Renaming would get around the write protection of a file.
        std::fs::OpenOptions::new().write(true).open(&target)?;
    }
    let mut beside = match TempOutputFile::create_next_to(&target) {
        Ok(beside) => beside,
        Err(WriteError::Io { source, .. })
            if held.is_some() && source.kind() == std::io::ErrorKind::PermissionDenied =>
        {
            // The file may be written to, but nothing may be added to its folder.
            return write(&mut std::fs::File::create(&target)?);
        }
        Err(error) => return Err(plain(error)),
    };
    write(beside.file_mut())?;
    match beside.persist(&target).map_err(plain) {
        // A single file that is mounted into a container can't be replaced, only written to.
        Err(error) if held.is_some() && can_only_be_written_to(&error) => {
            write(&mut std::fs::File::create(&target)?)
        }
        done => done,
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(super) fn can_only_be_written_to(error: &std::io::Error) -> bool {
    use std::io::ErrorKind::{CrossesDevices, ResourceBusy};
    matches!(error.kind(), ResourceBusy | CrossesDevices)
}

#[cfg(not(target_arch = "wasm32"))]
fn plain(error: WriteError) -> std::io::Error {
    match error {
        WriteError::Io { source, .. } => source,
        other => std::io::Error::other(other.to_string()),
    }
}

/// Renders every frame of `object` to a movie file at `output_path`, see [`render_dicom_movie`]
/// and [`movie_format_for_path`]. Nothing is written if that fails.
#[cfg(not(target_arch = "wasm32"))]
pub fn write_dicom_video(
    object: &DefaultDicomObject,
    output_path: &std::path::Path,
    options: &RenderPipelineOptions,
    fps: f64,
) -> Result<(), RenderError> {
    let movie = render_dicom_movie(object, movie_format_for_path(output_path), options, fps)?;
    write_movie_file(output_path, &movie).map_err(|error| {
        RenderError::Video(format!("cannot write {}: {error}", output_path.display()))
    })
}
