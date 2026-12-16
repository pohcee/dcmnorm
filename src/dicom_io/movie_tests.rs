//! Movies of rendered frames. Nothing here needs FFmpeg.

use std::io::Write;
use std::path::{Path, PathBuf};

use dcmnorm_video::container::{elementary_stream, Container};
use dcmnorm_video::{
    container, decode_frames, from_grey8, from_rgb8, index, Frame, FrameStatus, Limits, Samples,
    VideoCodec,
};

use super::movie::replace_file;
use super::render::{
    render_all_dicom_video_frames, RenderFrameOutput, RenderOutputFormat, RenderPipelineOptions,
};
use super::{
    add_rendered_frame, finish_movie, movie_format_for_path, movie_writer, read_dicom_file,
    render_dicom_movie, write_dicom_video, write_movie_file, MovieFormat, Region,
};

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("test/files")
        .join(name)
}

/// The luma of every frame in a movie file, with its size.
fn decoded(file: &[u8]) -> Vec<Vec<u8>> {
    assert_eq!(container::detect(file), Container::Mp4);
    let track = elementary_stream(file, VideoCodec::H264).unwrap();
    assert_eq!(track.incomplete, None);
    let mut frames = Vec::new();
    let index = index(&track.stream, VideoCodec::H264, &Limits::default()).unwrap();
    let all = 0..index.frame_count();
    decode_frames(&track.stream, &index, all, &mut |_, mut frame| {
        assert_eq!(frame.status, FrameStatus::Good);
        let Samples::U8(luma) = frame.planes.swap_remove(0).samples else {
            unreachable!("the encoder is for 8 bits");
        };
        frames.push(luma);
        Ok(())
    })
    .unwrap();
    frames
}

fn luma(frame: &RenderFrameOutput) -> (Vec<u8>, usize, usize) {
    let (width, height) = (usize::from(frame.width), usize::from(frame.height));
    let converted: Frame = match frame.samples_per_pixel {
        1 => from_grey8(&frame.bytes, width, height),
        _ => from_rgb8(&frame.bytes, width, height),
    }
    .unwrap();
    let Samples::U8(samples) = &converted.planes[0].samples else {
        unreachable!();
    };
    (samples.clone(), width, height)
}

/// The mean difference between a frame and what the movie has of it, which may have one more row
/// and column.
fn error(frame: &RenderFrameOutput, found: &[u8]) -> f64 {
    let (meant, width, height) = luma(frame);
    let stride = width.next_multiple_of(2);
    assert_eq!(found.len(), stride * height.next_multiple_of(2));
    let mut sum = 0;
    for (y, row) in meant.chunks(width).enumerate() {
        let pairs = row.iter().zip(&found[y * stride..]);
        sum += pairs.map(|(a, b)| u64::from(a.abs_diff(*b))).sum::<u64>();
    }
    sum as f64 / meant.len() as f64
}

#[test]
fn a_movie_has_every_frame_in_order() {
    let region = |width, height| Region {
        x: 8,
        y: 16,
        width,
        height,
    };
    for (name, region) in [
        ("video/mpeg2/ipb_closed.dcm", None),
        ("video/mpeg2/ipb_closed.dcm", Some(region(101, 75))),
        ("video/mpeg2/grey.dcm", None),
    ] {
        let object = read_dicom_file(fixture(name)).unwrap();
        let options = RenderPipelineOptions {
            region,
            ..Default::default()
        };
        let frames = render_all_dicom_video_frames(&object, &options).unwrap();
        assert!(frames.len() > 10);
        for format in [MovieFormat::Mp4, MovieFormat::Mov] {
            let file = render_dicom_movie(&object, format, &options, 10.0).unwrap();
            let found = decoded(&file);
            assert_eq!(found.len(), frames.len(), "{name}");
            for (n, (frame, found)) in frames.iter().zip(&found).enumerate() {
                assert!(error(frame, found) < 3.0, "{name} frame {n}");
            }
        }
    }
}

#[test]
fn the_name_of_the_file_sets_its_format() {
    for (name, format) in [
        ("a.mov", MovieFormat::Mov),
        ("a.MOV", MovieFormat::Mov),
        ("a.mp4", MovieFormat::Mp4),
        ("a.mpeg4", MovieFormat::Mp4),
        ("a", MovieFormat::Mp4),
    ] {
        assert_eq!(movie_format_for_path(Path::new(name)), format, "{name}");
    }

    let object = read_dicom_file(fixture("us.dcm")).unwrap();
    let options = RenderPipelineOptions::default();
    let folder = std::env::temp_dir().join(format!("dcmnorm-movie-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    for (name, brand) in [("a.mov", b"qt  "), ("a.mp4", b"mp42")] {
        let path = folder.join(name);
        write_dicom_video(&object, &path, &options, 29.97).unwrap();
        let file = std::fs::read(&path).unwrap();
        assert_eq!(&file[4..12], [b"ftyp", &brand[..]].concat(), "{name}");
    }
    std::fs::remove_dir_all(&folder).unwrap();
}

#[test]
fn a_movie_that_cannot_be_is_an_error_and_leaves_no_file() {
    let object = read_dicom_file(fixture("us.dcm")).unwrap();
    let options = RenderPipelineOptions::default();
    let path = std::env::temp_dir().join(format!("dcmnorm-no-movie-{}.mp4", std::process::id()));
    for fps in [0.0, -1.0, f64::NAN, f64::INFINITY, 5000.0] {
        let error = write_dicom_video(&object, &path, &options, fps).unwrap_err();
        assert!(error.to_string().contains("frame rate"), "{error}");
        assert!(!path.exists());
    }
    let error = finish_movie(movie_writer(16, 16, 25.0, MovieFormat::Mp4).unwrap()).unwrap_err();
    assert!(error.to_string().contains("at least one frame"), "{error}");
    assert!(movie_writer(0, 16, 25.0, MovieFormat::Mp4).is_err());
    assert!(movie_writer(16, 10_000, 25.0, MovieFormat::Mp4).is_err());
}

#[test]
fn frames_that_do_not_fit_are_refused() {
    let mut movie = movie_writer(4, 2, 25.0, MovieFormat::Mp4).unwrap();
    let frame = |samples_per_pixel, length| RenderFrameOutput {
        width: 4,
        height: 2,
        samples_per_pixel,
        bits_allocated: 8,
        format: RenderOutputFormat::Raw,
        bytes: vec![9; length],
        overlays: Vec::new(),
        selected_overlay_index: None,
    };
    assert!(add_rendered_frame(&mut movie, &frame(3, 24)).is_ok());
    assert!(add_rendered_frame(&mut movie, &frame(1, 8)).is_ok());
    assert!(add_rendered_frame(&mut movie, &frame(3, 23)).is_err());
    assert!(add_rendered_frame(&mut movie, &frame(4, 32)).is_err());
    assert_eq!(decoded(&finish_movie(movie).unwrap()).len(), 2);
}

/// One file that is mounted into a container, as `docker run -v` does. It needs a mount, which only
/// works where a user may have a namespace of their own, so elsewhere only the reasons are checked.
#[cfg(target_os = "linux")]
#[test]
fn a_mounted_file_is_written_in_place() {
    use super::movie::can_only_be_written_to;
    const INSIDE: &str = "DCMNORM_TEST_MOUNTED_FILE";
    if let Some(path) = std::env::var_os(INSIDE) {
        write_movie_file(Path::new(&path), b"new").unwrap();
        return;
    }
    for (code, direct) in [(16, true), (18, true), (28, false), (13, false)] {
        let error = std::io::Error::from_raw_os_error(code);
        assert_eq!(can_only_be_written_to(&error), direct, "{error}");
    }
    let folder = std::env::temp_dir().join(format!("dcmnorm-mounted-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let [outside, mounted] = ["outside.mp4", "mounted.mp4"].map(|name| folder.join(name));
    std::fs::write(&outside, b"an earlier one, longer").unwrap();
    std::fs::write(&mounted, b"").unwrap();
    let in_namespace = |script: &str| {
        let mut command = std::process::Command::new("unshare");
        command.args(["-rm", "sh", "-ec", script, "sh"]);
        command.args([&outside, &mounted]);
        command.arg(std::env::current_exe().unwrap());
        command.env(INSIDE, &mounted).output()
    };
    const MOUNT: &str = "mount --bind \"$1\" \"$2\"";
    if in_namespace(MOUNT).is_ok_and(|output| output.status.success()) {
        let run = format!("{MOUNT}; exec \"$3\" a_mounted_file_is_written_in_place");
        let output = in_namespace(&run).unwrap();
        assert!(output.status.success(), "{output:?}");
        assert_eq!(std::fs::read(&outside).unwrap(), b"new");
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 2);
    }
    std::fs::remove_dir_all(&folder).unwrap();
}

/// What was there before is kept until the whole movie is written.
#[test]
fn a_failed_write_changes_nothing() {
    let folder = std::env::temp_dir().join(format!("dcmnorm-full-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let path = folder.join("movie.mp4");
    let names = || std::fs::read_dir(&folder).unwrap().count();
    let mut fill_up = |file: &mut std::fs::File| {
        file.write_all(b"half of it")?;
        Err(std::io::ErrorKind::StorageFull.into())
    };
    assert!(replace_file(&path, &mut fill_up).is_err());
    assert_eq!(names(), 0);
    std::fs::write(&path, b"an earlier movie, longer").unwrap();
    assert!(replace_file(&path, &mut fill_up).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), b"an earlier movie, longer");
    assert_eq!(names(), 1);

    write_movie_file(&path, b"a new one").unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"a new one");
    assert_eq!(names(), 1);
    #[cfg(unix)]
    {
        let link = folder.join("link.mp4");
        std::os::unix::fs::symlink("movie.mp4", &link).unwrap();
        write_movie_file(&link, b"through the link").unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(std::fs::read(&path).unwrap(), b"through the link");
        write_movie_file(Path::new("/dev/null"), b"nowhere").unwrap();
    }
    std::fs::remove_dir_all(&folder).unwrap();
}
