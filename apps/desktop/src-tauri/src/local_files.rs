//! The address that shows a file of the computer in the app: an image, a sound, a
//! video or a PDF. The app answers it, in the place of the protocol of Tauri.
//!
//! It is for the page of the app alone:
//! - only a file of an open folder is served, by the path as it is written: a link
//!   of the disk inside the folder works, wherever it leads. A file that the person
//!   opens from outside has its folder opened first. Anything else gets the answer
//!   of a file that is not there, before the disk is looked at;
//! - only media is served, never a page, a script, a style or a text;
//! - an SVG is media and may have a script. `ALONE` lets none run, and puts it in
//!   an origin of its own when it is opened as a page. In an `<img>` the engine
//!   runs no script, and the styles of the image work;
//! - only the page of the app may read the bytes (`Access-Control-Allow-Origin`).
//!
//! The scheme has the same care as the one of the preview, so that its address is
//! not taken for one of the app (`html_preview::registered_name`).

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};

use http_range::HttpRange;
use percent_encoding::percent_decode;
use tauri::http::{header, Request, Response, StatusCode};
use tauri::utils::mime_type::MimeType;

use crate::mcp_server::Registry;

/// The host of a file on Windows, as `serve` gets it: the engine opens
/// `http://<scheme>.<host>` there. It is not one of the preview, which the policy
/// of the window lets into a frame.
const WINDOWS_HOST: &str = "page.localhost";

/// The most that one answer to a range has. The player asks for the rest.
const MAX_RANGE: u64 = 1000 * 1024;

/// The policy of a file that is opened as a page.
const ALONE: &str = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/// See `html_preview::registered_name`. `fileAddress` in media-asset.ts makes the
/// addresses.
pub const fn registered_name() -> &'static str {
    if cfg!(windows) {
        "asset"
    } else {
        "Asset"
    }
}

/// `app` is the origin of the page of the app, the only one that may read.
/// `folders` has the open folders; without it none is open.
pub fn serve(
    request: &Request<Vec<u8>>,
    app: &str,
    folders: Option<&Registry>,
    windows: bool,
) -> Response<Vec<u8>> {
    let builder = Response::builder()
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, app)
        .header(header::CONTENT_SECURITY_POLICY, ALONE)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    let is_open = |path: &str| folders.is_some_and(|folders| in_open_folder(path, folders));
    let answer = match answer(request, &is_open, windows) {
        Ok(answer) => answer,
        Err(status) => {
            return builder
                .status(status)
                .header(header::CONTENT_TYPE, "text/plain")
                .body(Vec::new())
                .unwrap()
        }
    };
    let builder = builder.header(header::CONTENT_TYPE, answer.kind);
    match answer.range {
        Some(range) => builder
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "content-range")
            .header(header::CONTENT_RANGE, range),
        None => builder,
    }
    .header(header::CONTENT_LENGTH, answer.bytes.len())
    .body(answer.bytes)
    .unwrap()
}

struct Answer {
    kind: String,
    range: Option<String>,
    bytes: Vec<u8>,
}

fn answer(
    request: &Request<Vec<u8>>,
    is_open: &dyn Fn(&str) -> bool,
    windows: bool,
) -> Result<Answer, StatusCode> {
    // On Windows the plain host would be an address of the app.
    let host = if windows { WINDOWS_HOST } else { "localhost" };
    if request.uri().host() != Some(host) {
        return Err(StatusCode::NOT_FOUND);
    }
    let path = request.uri().path().as_bytes();
    let path = percent_decode(path.strip_prefix(b"/").unwrap_or(path)).decode_utf8_lossy();
    if !is_open(&path) {
        return Err(StatusCode::NOT_FOUND);
    }
    let file = allowed(Path::new(path.as_ref()));
    let file = file.and_then(|file| File::open(file).map_err(|_| StatusCode::FORBIDDEN));
    // The folder may have been closed meanwhile. No lock is held while a slow disk
    // answers, so that closing a folder does not wait for it.
    if !is_open(&path) {
        return Err(StatusCode::NOT_FOUND);
    }
    let mut file = file?;
    let io = |_| StatusCode::INTERNAL_SERVER_ERROR;
    let length = file.metadata().map_err(io)?.len();
    let mut start = Vec::new();
    (&mut file).take(8192).read_to_end(&mut start).map_err(io)?;
    let kind = media_kind(&start, &path).ok_or(StatusCode::FORBIDDEN)?;

    // More than one range at once may be answered with the whole file.
    let range = match request.headers().get(header::RANGE) {
        Some(range) => HttpRange::parse_bytes(range.as_bytes(), length)
            .map_err(|_| StatusCode::RANGE_NOT_SATISFIABLE)?,
        None => Vec::new(),
    };
    let (first, size) = match range[..] {
        [range] if range.length == 0 => return Err(StatusCode::RANGE_NOT_SATISFIABLE),
        [range] => (range.start, range.length.min(MAX_RANGE)),
        _ => (0, length),
    };
    file.seek(SeekFrom::Start(first)).map_err(io)?;
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(size).read_to_end(&mut bytes).map_err(io)?;
    let last = first + size.max(1) - 1;
    Ok(Answer {
        kind,
        range: (range.len() == 1).then(|| format!("bytes {first}-{last}/{length}")),
        bytes,
    })
}

/// Whether `path`, as it is written, is in one of the open folders. The page makes
/// the address of a file from the path of the folder, so both are written alike.
fn in_open_folder(path: &str, folders: &Registry) -> bool {
    names(path, cfg!(windows)).is_some_and(|path| {
        folders.any_open_folder(|folder| starts_in(&path, folder, cfg!(windows)))
    })
}

fn starts_in(path: &[String], folder: &Path, windows: bool) -> bool {
    let folder = folder.to_str().and_then(|folder| names(folder, windows));
    folder.is_some_and(|folder| path.starts_with(&folder))
}

/// The names of a whole path, the drive or the server of Windows first. None for a
/// path that has a step up or that starts nowhere.
fn names(path: &str, windows: bool) -> Option<Vec<String>> {
    let owned = |name: &str| name.to_owned();
    if !windows {
        let names = path.strip_prefix('/')?.split('/');
        let names = names.filter(|name| !name.is_empty() && *name != ".");
        return names
            .map(|name| (name != "..").then(|| owned(name)))
            .collect();
    }
    // Windows ignores the dots and spaces at the end of a name, and a `:` in it
    // starts another drive or a stream of the file.
    let is_plain = |name: &str| !name.contains(':') && !name.trim_matches(['.', ' ']).is_empty();
    let path = path.replace('/', "\\");
    let whole = path.strip_prefix(r"\\?\");
    let server = match whole {
        Some(whole) => {
            let start = whole.get(..4);
            start
                .filter(|start| start.eq_ignore_ascii_case(r"UNC\"))
                .map(|_| &whole[4..])
        }
        None => path.strip_prefix(r"\\"),
    };
    let (start, rest) = if let Some(server) = server {
        let (server, rest) = server.split_once('\\')?;
        let (share, rest) = rest.split_once('\\').unwrap_or((rest, ""));
        if !is_plain(server) || !is_plain(share) || server == "?" {
            return None;
        }
        (format!(r"\\{server}\{share}").to_lowercase(), rest)
    } else {
        let (drive, rest) = whole.unwrap_or(&path).split_at_checked(2)?;
        let is_drive = drive.ends_with(':') && drive.starts_with(|c: char| c.is_ascii_alphabetic());
        if !is_drive || !rest.starts_with('\\') {
            return None;
        }
        (drive.to_ascii_uppercase(), rest)
    };
    let names = rest.split('\\');
    let names = names.filter(|name| !name.is_empty() && *name != ".");
    std::iter::once(Some(start))
        .chain(names.map(|name| is_plain(name).then(|| owned(name))))
        .collect()
}

/// The file itself, with no link in its path. In a hidden folder it is refused, as
/// Tauri does on the same systems: `read_file_bytes_confined` reads those.
fn allowed(path: &Path) -> Result<PathBuf, StatusCode> {
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err(StatusCode::FORBIDDEN);
    }
    let file = std::fs::canonicalize(path).map_err(|_| StatusCode::NOT_FOUND)?;
    let hidden = |part: Component| part.as_os_str().as_encoded_bytes().starts_with(b".");
    if !file.is_file() || (cfg!(unix) && file.components().any(hidden)) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(file)
}

/// The type of an image, a sound, a video or a PDF; none for anything else.
fn media_kind(start: &[u8], path: &str) -> Option<String> {
    let kind = MimeType::parse(start, path);
    let media = ["image/", "audio/", "video/"];
    let is_media = media.iter().any(|media| kind.starts_with(media));
    (is_media || kind == "application/pdf").then_some(kind)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::RootInput;
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    use tempfile::TempDir;

    const APP: &str = "tauri://localhost";
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n0123456789";
    const SVG: &[u8] = b"<svg xmlns='http://www.w3.org/2000/svg'/>";

    /// Not in a hidden folder, which the name that `tempfile` gives would be.
    fn folder() -> TempDir {
        tempfile::Builder::new().prefix("media").tempdir().unwrap()
    }

    fn write(folder: &TempDir, name: &str, content: &[u8]) -> PathBuf {
        let path = folder.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, content).unwrap();
        path
    }

    /// The folders that the page says are open, by the command that it uses.
    fn open(folders: &[&Path]) -> Registry {
        let registry = Registry::default();
        set_open(&registry, folders);
        registry
    }

    fn set_open(registry: &Registry, folders: &[&Path]) {
        let folders = folders.iter().map(|path| RootInput {
            name: "open".into(),
            path: path.into(),
        });
        registry.replace(folders.collect()).unwrap();
    }

    fn request(address: String, range: Option<&str>) -> Request<Vec<u8>> {
        let mut request = Request::builder().uri(address);
        if let Some(range) = range {
            request = request.header("Range", range);
        }
        request.body(Vec::new()).unwrap()
    }

    fn address(host: &str, path: &Path) -> String {
        let path = utf8_percent_encode(path.to_str().unwrap(), NON_ALPHANUMERIC);
        format!("asset://{host}/{path}")
    }

    fn ask_in(folders: &Registry, path: &Path, range: Option<&str>) -> Response<Vec<u8>> {
        let request = request(address("localhost", path), range);
        serve(&request, APP, Some(folders), false)
    }

    /// With every folder open, for what is not about the folders.
    fn ask_at(host: &str, path: &Path, range: Option<&str>, windows: bool) -> Response<Vec<u8>> {
        let top = path.ancestors().last().filter(|top| top.is_absolute());
        let folders = open(&top.into_iter().collect::<Vec<_>>());
        let request = request(address(host, path), range);
        serve(&request, APP, Some(&folders), windows)
    }

    fn ask(path: &Path, range: Option<&str>) -> Response<Vec<u8>> {
        ask_at("localhost", path, range, false)
    }

    /// All that the page can learn from an answer.
    fn said(response: Response<Vec<u8>>) -> String {
        let (parts, body) = response.into_parts();
        format!("{} {:?} {body:?}", parts.status, parts.headers)
    }

    fn header<'a>(response: &'a Response<Vec<u8>>, name: &str) -> &'a str {
        response
            .headers()
            .get(name)
            .map_or("", |value| value.to_str().unwrap())
    }

    #[test]
    fn media_is_served_whole_with_its_type() {
        let folder = folder();
        let mp4 = b"\0\0\0\x18ftypmp42\0\0\0\0mp42isom";
        for (name, content, kind) in [
            ("photo.png", PNG, "image/png"),
            ("férias de verão #1 100%.png", PNG, "image/png"),
            ("no extension", PNG, "image/png"),
            ("drawing.SVG", SVG, "image/svg+xml"),
            ("icon.ico", b"\0\0\x01\0\x01\0", "image/vnd.microsoft.icon"),
            ("film.mp4", mp4, "video/mp4"),
            ("sound.mp3", b"ID3\x03\0\0\0\0\0\0", "audio/mpeg"),
            ("page.pdf", b"%PDF-1.7\n", "application/pdf"),
            ("late mark.PDF", b"\n\n%PDF-1.7\n", "application/pdf"),
        ] {
            let response = ask(&write(&folder, name, content), None);
            assert_eq!(response.status(), 200, "{name}");
            assert_eq!(header(&response, "content-type"), kind, "{name}");
            assert_eq!(response.body(), content, "{name}");
            assert_eq!(
                header(&response, "content-length"),
                content.len().to_string()
            );
        }
        // Larger than what is read to know the type.
        let large = [PNG, &[7; 3_000_000]].concat();
        let response = ask(&write(&folder, "large.png", &large), None);
        assert!(response.body() == &large);
    }

    #[test]
    fn what_is_not_media_is_refused() {
        let folder = folder();
        let page = b"<!doctype html><title>x</title>";
        for (name, content) in [
            ("page.html", &page[..]),
            ("page.htm", page),
            (
                "page.xhtml",
                b"<html xmlns='http://www.w3.org/1999/xhtml'/>",
            ),
            ("data.xml", b"<?xml version='1.0'?><a/>"),
            ("page.png", page),
            ("page", page),
            ("code.js", b"var a = 1"),
            ("code.mjs", b"export {}"),
            ("style.css", b"a{}"),
            ("data.json", b"{}"),
            ("note.txt", b"text"),
            ("note.md", b"text"),
            ("type.ttf", b"\0\x01\0\0\0"),
            ("empty.png", b""),
        ] {
            for range in [None, Some("bytes=0-1")] {
                let response = ask(&write(&folder, name, content), range);
                assert_eq!(response.status(), 403, "{name}");
                assert!(response.body().is_empty(), "{name}");
            }
        }
        assert_eq!(ask(folder.path(), None).status(), 403);
        assert_eq!(ask(&folder.path().join("gone.png"), None).status(), 404);
        let up = folder.path().join("a/../photo.png");
        write(&folder, "a/b.png", PNG);
        write(&folder, "photo.png", PNG);
        assert_eq!(ask(&up, None).status(), 404);
        assert_eq!(ask(Path::new("photo.png"), None).status(), 404);
    }

    #[test]
    fn a_file_of_an_open_folder_is_served_and_one_outside_is_as_a_missing_one() {
        let disk = folder();
        let inside = write(&disk, "w/deep/photo.png", PNG);
        let second = write(&disk, "v/photo.png", PNG);
        let top = disk.path();
        let folders = open(&[&top.join("w"), &top.join("v")]);
        let missing = said(ask_in(&folders, &top.join("w/gone.png"), None));
        assert!(missing.starts_with("404"), "{missing}");
        for path in [&inside, &second] {
            assert_eq!(ask_in(&folders, path, None).body(), PNG, "{path:?}");
        }
        for name in [
            "photo.png",
            // The name of the folder starts the same.
            "w2/photo.png",
            "w.png",
            "other/w/photo.png",
            // What the disk or the type would refuse says no more.
            "page.html",
            ".hidden/photo.png",
        ] {
            let content: &[u8] = if name == "page.html" { b"<p>" } else { PNG };
            let outside = write(&disk, name, content);
            for range in [None, Some("bytes=0-1"), Some("bytes=99-")] {
                let answer = said(ask_in(&folders, &outside, range));
                assert_eq!(answer, missing, "{name}");
            }
        }
        for path in [top, &top.join("nothing.png")] {
            assert_eq!(said(ask_in(&folders, path, None)), missing, "{path:?}");
        }
        // And the one after them is still served.
        assert_eq!(ask_in(&folders, &inside, Some("bytes=1-3")).body(), b"PNG");
    }

    #[test]
    fn with_no_folder_open_nothing_is_served() {
        let folder = folder();
        let photo = write(&folder, "photo.png", PNG);
        assert_eq!(ask_in(&open(&[]), &photo, None).status(), 404);
        let request = request(address("localhost", &photo), None);
        assert_eq!(serve(&request, APP, None, false).status(), 404);
    }

    #[test]
    fn a_closed_folder_gives_nothing_more_and_the_others_go_on() {
        let disk = folder();
        let closed = write(&disk, "a/photo.png", PNG);
        let kept = write(&disk, "b/photo.png", PNG);
        let (a, b) = (disk.path().join("a"), disk.path().join("b"));
        let folders = open(&[&a, &b]);
        assert_eq!(ask_in(&folders, &closed, None).status(), 200);
        set_open(&folders, &[&b]);
        assert_eq!(ask_in(&folders, &closed, None).status(), 404);
        assert_eq!(ask_in(&folders, &closed, Some("bytes=0-1")).status(), 404);
        assert_eq!(ask_in(&folders, &kept, None).status(), 200);
        set_open(&folders, &[&b, &a]);
        assert_eq!(ask_in(&folders, &closed, None).status(), 200);
    }

    #[test]
    fn a_folder_that_closes_while_the_disk_answers_gives_nothing() {
        let folder = folder();
        let photo = write(&folder, "photo.png", PNG);
        // One that would be served, and one with an answer of its own.
        for path in [photo, write(&folder, "page.html", b"<p>")] {
            let folders = open(&[folder.path()]);
            let is_open = |path: &str| {
                let now = in_open_folder(path, &folders);
                set_open(&folders, &[]);
                now
            };
            let request = request(address("localhost", &path), None);
            let status = answer(&request, &is_open, false).err();
            assert_eq!(status, Some(StatusCode::NOT_FOUND), "{path:?}");
        }
    }

    /// The path counts as it is written, as in a link and in an include.
    #[test]
    fn a_link_of_the_disk_works_from_the_open_folder_alone() {
        let disk = folder();
        let real = write(&disk, "real/photo.png", PNG);
        write(&disk, "w/own.png", PNG);
        let top = disk.path();
        crate::test_links::link_file(&real, top.join("w/one.png"));
        crate::test_links::link_dir(top.join("real"), top.join("w/all"));
        crate::test_links::link_dir(top.join("w"), top.join("by link"));
        let folders = open(&[&top.join("w")]);
        for name in ["w/own.png", "w/one.png", "w/all/photo.png"] {
            assert_eq!(
                ask_in(&folders, &top.join(name), None).status(),
                200,
                "{name}"
            );
        }
        for name in ["real/photo.png", "by link/own.png"] {
            assert_eq!(
                ask_in(&folders, &top.join(name), None).status(),
                404,
                "{name}"
            );
        }
        // A folder that was opened by a link.
        let folders = open(&[&top.join("by link")]);
        for (name, status) in [
            ("by link/own.png", 200),
            ("by link/one.png", 200),
            ("w/own.png", 404),
        ] {
            assert_eq!(
                ask_in(&folders, &top.join(name), None).status(),
                status,
                "{name}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn no_written_form_of_an_address_leaves_the_folder() {
        let disk = folder();
        write(&disk, "w/photo.png", PNG);
        write(&disk, "photo.png", PNG);
        let folders = open(&[&disk.path().join("w")]);
        let top = disk.path().to_str().unwrap();
        for (end, status) in [
            ("/w/photo.png", 200),
            ("%2Fw%2Fphoto.png", 200),
            ("//w///photo.png", 200),
            ("/w/./photo.png", 200),
            ("/w/../photo.png", 404),
            ("/w/%2e%2e/photo.png", 404),
            ("%2Fw%2F..%2Fphoto.png", 404),
            ("/w/%2E%2E%2Fphoto.png", 404),
            ("/w/%252e%252e/photo.png", 404),
            ("/w/..%5Cphoto.png", 404),
            ("/w%5C..%5Cphoto.png", 404),
            ("/w/../w/photo.png", 404),
            ("/w/photo.png%00", 404),
            ("/w%00/../photo.png", 404),
            ("/W/photo.png", 404),
        ] {
            let address = format!("asset://localhost/{top}{end}");
            let answer = serve(&request(address, None), APP, Some(&folders), false);
            assert_eq!(answer.status(), status, "{end}");
        }
        // Relative, and nothing at all.
        for address in [
            "asset://localhost/w/photo.png",
            "asset://localhost/",
            "asset://localhost",
        ] {
            let answer = serve(&request(address.into(), None), APP, Some(&folders), false);
            assert_eq!(answer.status(), 404, "{address}");
        }
    }

    /// `/` or a whole drive can be open too.
    #[test]
    fn a_path_is_in_a_folder_by_whole_names_on_each_system() {
        let inside = |path: &str, folder: &str, windows: bool| {
            names(path, windows).is_some_and(|path| starts_in(&path, Path::new(folder), windows))
        };
        for (path, folder, expected) in [
            ("/w/a.png", "/w", true),
            ("/w/a.png", "/w/", true),
            ("/w/a.png", "/", true),
            ("//a.png", "/", true),
            ("/w2/a.png", "/w", false),
            ("/w", "/w/a", false),
            ("/W/a.png", "/w", false),
            ("w/a.png", "/w", false),
            ("/w/a\\..\\b.png", "/w", true),
            ("/w/C:/a.png", "/w", true),
        ] {
            assert_eq!(inside(path, folder, false), expected, "{path} in {folder}");
        }
        for (path, folder, expected) in [
            // As `fileAddress` joins them.
            (r"C:\w/docs/a.png", r"C:\w", true),
            (r"C:\/a.png", r"C:\", true),
            (r"\\server\share/a.png", r"\\server\share", true),
            (r"\\?\C:\w/a.png", r"\\?\C:\w", true),
            // Another way to write the same drive or server.
            (r"c:\w\a.png", r"C:\w", true),
            (r"\\?\C:\w\a.png", r"C:\w", true),
            (r"C:\w\a.png", r"\\?\C:\w", true),
            (r"\\?\unc\Server\Share\a.png", r"\\server\share", true),
            (r"//server/share/a.png", r"\\server\share", true),
            // Another place.
            (r"D:\w\a.png", r"C:\w", false),
            (r"C:\w2\a.png", r"C:\w", false),
            (r"C:\W\a.png", r"C:\w", false),
            (r"C:\a.png", r"C:\w", false),
            (r"\\server\share2\a.png", r"\\server\share", false),
            (r"\\other\share\a.png", r"\\server\share", false),
            (r"\\server\a.png", r"C:\", false),
            (r"\w\a.png", r"C:\w", false),
            (r"C:w\a.png", r"C:\w", false),
            (r"w\a.png", r"C:\w", false),
            // Steps up, also as Windows reads them, a stream and a device.
            (r"C:\w\..\a.png", r"C:\w", false),
            (r"C:\w/../a.png", r"C:\w", false),
            (r"C:\w\.. \a.png", r"C:\w", false),
            (r"C:\w\...\a.png", r"C:\w", false),
            (r"\\?\C:\w\..\a.png", r"C:\w", false),
            (r"C:\w\a.txt:b.png", r"C:\w", false),
            (r"C:\w\D:\a.png", r"C:\w", false),
            (r"\\.\C:\w\a.png", r"C:\w", false),
            (r"\\?\Volume{1}\w\a.png", r"C:\w", false),
            (r"\??\C:\w\a.png", r"C:\w", false),
            ("", r"C:\w", false),
            ("é", r"C:\w", false),
        ] {
            assert_eq!(inside(path, folder, true), expected, "{path} in {folder}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_hidden_folder_is_refused_also_by_a_link() {
        let folder = folder();
        let hidden = write(&folder, ".docs/photo.png", PNG);
        let shown = write(&folder, "docs.d/photo.png", PNG);
        let link = |name: &str, to: &Path| {
            let link = folder.path().join(name);
            std::os::unix::fs::symlink(to, &link).unwrap();
            link
        };
        assert_eq!(ask(&hidden, None).status(), 403);
        assert_eq!(ask(&link("hidden.png", &hidden), None).status(), 403);
        assert_eq!(ask(&shown, None).status(), 200);
        assert_eq!(ask(&link("shown.png", &shown), None).status(), 200);
        // The type is the one of the file, not of the link.
        let page = write(&folder, "page.html", b"<!doctype html>");
        assert_eq!(ask(&link("page.png", &page), None).status(), 403);
    }

    #[test]
    fn a_player_gets_the_part_that_it_asks_for() {
        let folder = folder();
        let film: Vec<u8> = PNG.iter().copied().cycle().take(2_500_000).collect();
        let path = write(&folder, "film.png", &film);
        for (range, first, last) in [
            ("bytes=0-1", 0, 1),
            ("bytes=5-9", 5, 9),
            ("bytes=2499990-", 2_499_990, 2_499_999),
            ("bytes=2499990-9999999", 2_499_990, 2_499_999),
            ("bytes=-10", 2_499_990, 2_499_999),
            // The player asks again for the rest.
            ("bytes=0-", 0, 1_023_999),
            ("bytes=1024000-", 1_024_000, 2_047_999),
        ] {
            let response = ask(&path, Some(range));
            assert_eq!(response.status(), 206, "{range}");
            assert!(response.body()[..] == film[first..=last], "{range}");
            let expected = format!("bytes {first}-{last}/2500000");
            assert_eq!(header(&response, "content-range"), expected);
            assert_eq!(header(&response, "content-type"), "image/png");
            let size = (last - first + 1).to_string();
            assert_eq!(header(&response, "content-length"), size);
        }
        for range in ["bytes=2500000-", "bytes=9-2", "bytes=x", "lines=1-2"] {
            let response = ask(&path, Some(range));
            assert_eq!(response.status(), 416, "{range}");
            assert!(response.body().is_empty(), "{range}");
        }
        let two = ask(&path, Some("bytes=0-1,5-9"));
        assert_eq!((two.status().as_u16(), two.body().len()), (200, film.len()));
        assert_eq!(header(&two, "content-range"), "");
    }

    #[test]
    fn an_answer_is_for_the_page_of_the_app_and_is_no_page() {
        let folder = folder();
        let svg = write(&folder, "drawing.svg", SVG);
        let gone = folder.path().join("gone.svg");
        for (path, range) in [(&svg, None), (&svg, Some("bytes=0-3")), (&gone, None)] {
            let response = ask(path, range);
            assert_eq!(header(&response, "access-control-allow-origin"), APP);
            assert_eq!(header(&response, "x-content-type-options"), "nosniff");
            let policy = header(&response, "content-security-policy");
            let rules: Vec<_> = policy.split("; ").collect();
            // No `allow-…` after it, and nothing that lets a script or a request out.
            assert!(rules.contains(&"sandbox"), "{policy}");
            assert!(rules.contains(&"default-src 'none'"), "{policy}");
            assert!(!policy.contains("script-src"), "{policy}");
        }
    }

    /// Without these the window of the app shows no preview, or reads no PDF, on Windows.
    #[test]
    fn the_policy_of_the_window_has_the_addresses_of_both_schemes() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        for policy in ["csp", "devCsp"] {
            let allows = |list: &str, address: &str| {
                let sources = config["app"]["security"][policy][list].as_array();
                sources.unwrap().iter().any(|source| {
                    let source = source.as_str().unwrap();
                    match source.strip_prefix("http://*") {
                        Some(end) => address.starts_with("http://") && address.ends_with(end),
                        None => address == source || address.starts_with(&format!("{source}//")),
                    }
                })
            };
            for windows in [true, false] {
                let page = crate::html_preview::origin("0a1b", windows);
                assert!(allows("frame-src", &page), "{policy}: {page}");
                assert!(!allows("connect-src", &page), "{policy}: {page}");
                let file = if windows {
                    format!("http://asset.{WINDOWS_HOST}")
                } else {
                    "asset://localhost".into()
                };
                assert!(allows("connect-src", &file), "{policy}: {file}");
                assert!(!allows("frame-src", &file), "{policy}: {file}");
            }
        }
    }

    /// The plain host is one that Tauri takes for the app on Windows.
    #[test]
    fn a_file_has_one_address_on_each_system() {
        let folder = folder();
        let path = write(&folder, "photo.png", PNG);
        for (host, windows, others) in [
            ("localhost", 404, 200),
            ("page.localhost", 200, 404),
            // The names of the preview.
            ("0a1b.preview.localhost", 404, 404),
            ("preview.localhost", 404, 404),
            ("example", 404, 404),
        ] {
            assert_eq!(ask_at(host, &path, None, true).status(), windows, "{host}");
            assert_eq!(ask_at(host, &path, None, false).status(), others, "{host}");
        }
    }
}
