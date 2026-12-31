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
    let answer = match answer(request, folders, &is_open, windows) {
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
    folders: Option<&Registry>,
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
    // A link inside an open folder can name a network place: read each part as
    // a link itself, before `canonicalize` makes the computer contact it. The
    // parts up to the open folder that covers the path are not read: the person
    // opened that folder on purpose, also through a link to the network.
    let skip = folders.map_or(0, |folders| covering_skip(&path, folders));
    if has_unopened_network_link(Path::new(path.as_ref()), skip, is_open) {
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

/// How many parts of `path` are the open folder that covers it, as
/// `Path::components` counts them: the folder itself, which was opened on
/// purpose. Zero when no open folder covers it.
fn covering_skip(path: &str, folders: &Registry) -> usize {
    let Some(path_names) = names(path, cfg!(windows)) else {
        return 0;
    };
    let best = std::cell::Cell::new(0usize);
    folders.any_open_folder(|folder| {
        if let Some(folder_names) = folder
            .to_str()
            .and_then(|folder| names(folder, cfg!(windows)))
        {
            if path_names.starts_with(&folder_names) && folder_names.len() > best.get() {
                best.set(folder_names.len());
            }
        }
        false
    });
    // `components` also counts the root, which is no name: `/` alone, or the bar
    // after a drive or a server.
    match best.get() {
        0 => 0,
        names => names + 1,
    }
}

pub(crate) fn starts_in(path: &[String], folder: &Path, windows: bool) -> bool {
    let folder = folder.to_str().and_then(|folder| names(folder, windows));
    folder.is_some_and(|folder| path.starts_with(&folder))
}

/// The names of a whole path, the drive or the server of Windows first. None for a
/// path that has a step up or that starts nowhere.
pub(crate) fn names(path: &str, windows: bool) -> Option<Vec<String>> {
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

/// The network place that `target`, as a link itself writes it, names, in one
/// spelling: `\\server\share\...`. None for a drive, a local device place, or
/// anything that is not a network place. Pure in the text: no disk is looked at,
/// so a server is never contacted to find out.
pub(crate) fn network_target(target: &str) -> Option<String> {
    let path = target.replace('/', "\\");
    // `read_link` can also give `\??\UNC\...`: one bar, then the same place.
    if let Some(rest) = path.strip_prefix(r"\??\") {
        if rest
            .get(..4)
            .is_some_and(|head| head.eq_ignore_ascii_case(r"UNC\"))
        {
            return network_place(&rest[4..]).map(|place| format!(r"\\{place}"));
        }
        return None;
    }
    if let Some(rest) = path.strip_prefix(r"\\?\") {
        if rest
            .get(..4)
            .is_some_and(|head| head.eq_ignore_ascii_case(r"UNC\"))
        {
            return network_place(&rest[4..]).map(|place| format!(r"\\{place}"));
        }
        return None;
    }
    if path.starts_with(r"\\.\") {
        return None;
    }
    network_place(path.strip_prefix(r"\\")?).map(|place| format!(r"\\{place}"))
}

fn network_place(rest: &str) -> Option<String> {
    let (server, rest) = rest.split_once('\\')?;
    let (share, rest) = rest.split_once('\\').unwrap_or((rest, ""));
    if server.is_empty() || share.is_empty() || server == "?" {
        return None;
    }
    Some(if rest.is_empty() {
        format!(r"{server}\{share}")
    } else {
        format!(r"{server}\{share}\{rest}")
    })
}

/// Whether `target`, as a link itself writes it, is a network place that no open
/// folder covers. A mapped drive is a drive letter, not a network place in the
/// text, and a network place that an open folder covers keeps its pictures.
#[cfg(test)]
pub(crate) fn unopened_network_target(target: &str, is_open: &dyn Fn(&str) -> bool) -> bool {
    network_target(target).is_some_and(|target| !is_open(&target))
}

/// The path as it is written, with `.` and `..` taken out by hand: no disk is
/// looked at, and a `..` never goes back from the target of a link.
fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            _ => out.push(part.as_os_str()),
        }
    }
    out
}

/// How many links one path may follow before it is refused: a circle of
/// links never ends, and a chain longer than this is not a folder's picture.
const MAX_LINK_TURNS: usize = 40;

/// Whether some part of `path` is a link whose target is a network place that no
/// open folder covers. Each part is read as a link itself (`symlink_metadata`,
/// `read_link`), before `canonicalize` or an open follows it, so the computer is
/// never made to contact a server that is not of an open folder. The first
/// `skip` parts (the open folder that covers the path, opened on purpose) are
/// not read. After a
/// link, the walk goes on from its target, with the rest of the path behind
/// it: a link to a local place that is itself a link to the network, or that
/// has one in its parents, is caught before anything behind it is followed.
pub(crate) fn has_unopened_network_link(
    path: &Path,
    skip: usize,
    is_open: &dyn Fn(&str) -> bool,
) -> bool {
    walk_links(path, skip, is_open, 0)
}

fn walk_links(path: &Path, skip: usize, is_open: &dyn Fn(&str) -> bool, depth: usize) -> bool {
    if depth > MAX_LINK_TURNS {
        return true;
    }
    let components: Vec<Component> = path.components().collect();
    let mut prefix = PathBuf::new();
    for (index, part) in components.iter().enumerate() {
        prefix.push(part.as_os_str());
        if index < skip {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&prefix) else {
            break;
        };
        if !meta.file_type().is_symlink() {
            continue;
        }
        let Ok(target) = std::fs::read_link(&prefix) else {
            continue;
        };
        let raw = target.to_string_lossy().into_owned();
        let mut next = if target.is_absolute() || network_target(&raw).is_some() {
            target
        } else {
            let parent = prefix.parent().unwrap_or_else(|| Path::new(""));
            normalize_lexical(&parent.join(&target))
        };
        // A network place that no open folder covers is refused here. In one that
        // is covered, a link can still lead to another server: the walk goes on.
        if network_target(&next.to_string_lossy()).is_some_and(|place| !is_open(&place)) {
            return true;
        }
        for rest in &components[index + 1..] {
            next.push(rest.as_os_str());
        }
        return walk_links(&next, 0, is_open, depth + 1);
    }
    false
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
            let status = answer(&request, Some(&folders), &is_open, false).err();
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
    fn a_name_with_a_colon_backslash_or_percent_letters_reads_that_file() {
        let folder = folder();
        let folders = open(&[folder.path()]);
        for (name, mark) in [
            ("docs/a:b.png", b"colon".as_slice()),
            ("docs/a\\b.png", b"backslash".as_slice()),
            ("docs/50%5c.png", b"percent-5c".as_slice()),
            ("docs/50%2f.png", b"percent-2f".as_slice()),
        ] {
            let content = [PNG, mark].concat();
            let path = write(&folder, name, &content);
            let answer = ask_in(&folders, &path, None);
            assert_eq!(answer.status(), 200, "{name}");
            assert_eq!(answer.into_body(), content, "{name}");
        }
        // An encoded `..` is never a step out of the folder (and a name that
        // starts with a dot is refused by the asset protocol).
        let encoded = write(&folder, "docs/..%2F..%2Fa.png", PNG);
        assert_eq!(ask_in(&folders, &encoded, None).status(), 403);
        // A drive letter is never opened as a name in the folder.
        for name in ["C:secret.png", "C:/secret.png"] {
            let path = folder.path().join(name);
            let request = request(address("localhost", &path), None);
            assert_eq!(serve(&request, APP, Some(&folders), false).status(), 404, "{name}");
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

    /// The text of a target only: no disk is looked at, and a network name in
    /// these cases is made up and is never contacted.
    #[test]
    fn a_network_target_is_unopened_only_when_no_open_folder_covers_it() {
        let open = |target: &str| {
            let target = names(target, true);
            target.is_some_and(|target| {
                [r"\\server\share\open", r"C:\open"]
                    .iter()
                    .any(|folder| starts_in(&target, Path::new(folder), true))
            })
        };
        for (target, expected) in [
            (r"\\server\share\open\photo.png", false),
            (r"\\server\share\other\photo.png", true),
            (r"\\other\share\photo.png", true),
            (r"\\?\UNC\server\share\open\photo.png", false),
            (r"\\?\UNC\server\share\other\photo.png", true),
            (r"\??\UNC\server\share\open\photo.png", false),
            (r"\??\UNC\server\share\other\photo.png", true),
            (r"\??\C:\open\photo.png", false),
            ("//server/share/other/photo.png", true),
            (r"C:\open\photo.png", false),
            // A mapped drive is a drive letter in the text.
            (r"Z:\other\photo.png", false),
            (r"\\?\C:\open\photo.png", false),
            (r"\\.\pipe\x", false),
            (r"\\server", false),
            (r"..\photo.png", false),
            ("photo.png", false),
        ] {
            assert_eq!(unopened_network_target(target, &open), expected, "{target}");
        }
    }

    /// A link whose target is written as a network place. On Linux the place
    /// itself is a file whose name holds the bars, so `canonicalize` would
    /// serve it today: the link is read itself, and refused before that.
    #[cfg(unix)]
    #[test]
    fn a_link_to_a_network_place_is_refused_before_it_is_followed() {
        let disk = folder();
        let top = disk.path();
        // The place as the link writes it, and the file that it names. Its
        // name holds the bars, so it is one file in `w`, not a network place.
        let place = concat!("\\\\", "fake-server\\", "share\\", "photo.png");
        let dir_target = concat!("\\\\", "fake-server\\", "share");
        let file_place = PathBuf::from(format!("{}/w/{}", top.display(), place));
        std::fs::write(&file_place, PNG).unwrap_or_else(|_| {
            std::fs::create_dir_all(top.join("w")).unwrap();
            std::fs::write(&file_place, PNG).unwrap();
        });
        // The same place as a folder, through a link to it.
        let dir_place = PathBuf::from(format!("{}/w/{}", top.display(), dir_target));
        std::fs::create_dir_all(&dir_place).unwrap();
        std::fs::write(dir_place.join("photo.png"), PNG).unwrap();
        // A link to a local place behaves as today.
        let real = write(&disk, "real/photo.png", PNG);
        std::os::unix::fs::symlink(place, top.join("w/link.png")).unwrap();
        std::os::unix::fs::symlink(dir_target, top.join("w/all")).unwrap();
        std::os::unix::fs::symlink(&real, top.join("w/local.png")).unwrap();
        let folders = open(&[&top.join("w")]);
        for name in ["w/link.png", "w/all/photo.png"] {
            assert_eq!(
                ask_in(&folders, &top.join(name), None).status(),
                404,
                "{name}"
            );
        }
        assert_eq!(
            ask_in(&folders, &top.join("w/local.png"), None).status(),
            200
        );
    }

    /// A chain of links, a link in a parent of the target, a circle, and a
    /// chain that is all local. The walk follows each target, so the last
    /// link of a chain is read before anything behind it.
    #[cfg(unix)]
    #[test]
    fn a_chain_of_links_is_followed_to_the_network_place() {
        let disk = folder();
        let top = disk.path();
        let net = concat!("\\\\", "fake-server\\", "share\\", "photo.png");
        std::fs::create_dir_all(top.join("w")).unwrap();
        std::fs::create_dir_all(top.join("real")).unwrap();
        // The file the last link of the chain names, where its target
        // resolves: following the chain would serve it.
        std::fs::write(
            PathBuf::from(format!("{}/real/{}", top.display(), net)),
            PNG,
        )
        .unwrap();
        std::fs::write(PathBuf::from(format!("{}/w/{}", top.display(), net)), PNG).unwrap();
        // w/first -> ../real/second, real/second -> <network place>.
        write(&disk, "real/photo.png", PNG);
        std::os::unix::fs::symlink(net, top.join("real/second")).unwrap();
        std::os::unix::fs::symlink("../real/second", top.join("w/first")).unwrap();
        // w/via -> ../real, and real/inner -> <network place>: a link in a
        // parent of the target.
        std::os::unix::fs::symlink(net, top.join("real/inner")).unwrap();
        std::os::unix::fs::symlink("../real", top.join("w/via")).unwrap();
        // w/one <-> w/two: a circle.
        std::os::unix::fs::symlink("two", top.join("w/one")).unwrap();
        std::os::unix::fs::symlink("one", top.join("w/two")).unwrap();
        // w/a -> ../real/photo.png, all local.
        std::os::unix::fs::symlink("../real/photo.png", top.join("w/a")).unwrap();
        let folders = open(&[&top.join("w")]);
        for name in ["w/first", "w/via/inner", "w/one", "w/two"] {
            assert_eq!(
                ask_in(&folders, &top.join(name), None).status(),
                404,
                "{name}"
            );
        }
        assert_eq!(ask_in(&folders, &top.join("w/a"), None).status(), 200);
    }

    /// The open folder itself was opened through a link to a network place:
    /// the parts up to it are not looked at, also when its parent is such a
    /// link.
    #[cfg(unix)]
    #[test]
    fn an_open_folder_through_a_network_link_keeps_its_pictures() {
        let disk = folder();
        let top = disk.path();
        let net_dir = concat!("\\\\", "fake-server\\", "share");
        // The folder as the link writes it, and the pictures in it.
        let place = PathBuf::from(format!("{}/{}", top.display(), net_dir));
        std::fs::create_dir_all(place.join("sub")).unwrap();
        std::fs::write(place.join("photo.png"), PNG).unwrap();
        std::fs::write(place.join("sub/photo.png"), PNG).unwrap();
        // w -> <network place>, and the folder opened is w, then w/sub.
        std::os::unix::fs::symlink(net_dir, top.join("w")).unwrap();
        let folders = open(&[&top.join("w")]);
        assert_eq!(
            ask_in(&folders, &top.join("w/photo.png"), None).status(),
            200
        );
        let folders = open(&[&top.join("w/sub")]);
        assert_eq!(
            ask_in(&folders, &top.join("w/sub/photo.png"), None).status(),
            200
        );
    }

    /// The parts of the open folder are left out as `components` counts them, on
    /// each system: one less, and a folder that is a link to the network is read.
    #[test]
    fn the_open_folder_is_left_out_of_the_walk_whole() {
        let disk = folder();
        let outer = disk.path().join("w");
        let inner = outer.join("sub");
        std::fs::create_dir_all(&inner).unwrap();
        let count = |path: &Path| path.components().count();
        let skip = |folders: &Registry, path: &Path| covering_skip(path.to_str().unwrap(), folders);
        let folders = open(&[&outer]);
        assert_eq!(skip(&folders, &inner.join("photo.png")), count(&outer));
        assert_eq!(skip(&folders, &disk.path().join("photo.png")), 0);
        // The nearest folder counts, also when an outer one is open.
        let folders = open(&[&outer, &inner]);
        assert_eq!(skip(&folders, &inner.join("photo.png")), count(&inner));
    }

    /// A real junction or link on Windows, asked through the walk itself:
    /// the server does not exist, so a serve answer of 404 would come with or
    /// without the wall. `read_link` gives the target as written, and the
    /// walk refuses it without anything behind it being followed. Skipped,
    /// with a message, when the system does not allow a link.
    #[cfg(windows)]
    #[test]
    fn a_junction_to_a_network_place_is_refused_by_the_walk() {
        let disk = folder();
        let top = disk.path().join("w");
        std::fs::create_dir_all(&top).unwrap();
        let link = top.join("link.png");
        let made = std::os::windows::fs::symlink_file(r"\\fake-server\share\photo.png", &link)
            .or_else(|_| std::os::windows::fs::symlink_dir(r"\\fake-server\share", &link));
        if let Err(error) = made {
            eprintln!("skipped: the system does not allow a link: {error}");
            return;
        }
        let no_open = |_: &str| false;
        assert!(has_unopened_network_link(&link, 0, &no_open));
        // A link to a local place is followed as today.
        let real = write(&disk, "real/photo.png", PNG);
        let local = top.join("local.png");
        std::os::windows::fs::symlink_file(&real, &local).unwrap();
        assert!(!has_unopened_network_link(&local, 0, &no_open));
    }
}
