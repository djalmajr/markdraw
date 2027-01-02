//! Opening a file in the program the system chose for it.
//!
//! A document can come from another person, so a click must never run a
//! program: the page asks this command, and this command opens a path only
//! when the real file (after the links of the disk) is a normal file — or,
//! for the Apple packages, a folder — whose real name ends in one type of
//! a closed list. There is no parameter that turns the rule off.
//!
//! The path is read by `reply_link::destination`, the same one that
//! decides where a link of a reply leads: it follows links of the disk,
//! gives the real plain path (without the `\\?\` of Windows), and does
//! not look at a drive or a server that no open folder is on. The type
//! is read before the question about what is outside, so nobody is
//! asked to open what will not open. The starter that runs the program
//! is injected, so a test never opens a real program.

use serde::Serialize;
use std::io::{self, ErrorKind};
use std::path::Path;

/// The names of a system, for the pure rule: the tests run on Linux and
/// still decide the names of Windows.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum NameSystem {
    Unix,
    Windows,
}

const THIS_SYSTEM: NameSystem = if cfg!(windows) {
    NameSystem::Windows
} else {
    NameSystem::Unix
};

const OFFICE: &[&str] = &[
    "doc", "docx", "odt", "rtf", "xls", "xlsx", "ods", "csv", "tsv", "ppt", "pptx", "odp", "epub",
    "pdf",
];
/// Apple packages: a file, or a folder on a Mac.
const APPLE: &[&str] = &["pages", "numbers", "key"];
const TEXT_AND_DATA: &[&str] = &[
    "txt", "log", "json", "yaml", "yml", "toml", "xml", "md", "markdown", "adoc", "asciidoc",
    "html", "htm",
];
const PICTURES: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico", "heic", "heif", "tiff",
    "tif", "psd",
];
const SOUND: &[&str] = &["mp3", "wav", "ogg", "opus", "flac", "m4a", "aac", "wma"];
const VIDEO: &[&str] = &["mp4", "webm", "mov", "mkv", "avi", "m4v"];
const PACKAGES: &[&str] = &["zip", "7z", "tar", "gz"];

/// The extension of a name, as written: the text after the last `.` of
/// the last part. None when there is no dot, or the dot is the first
/// letter, or nothing follows it. Trailing dots and spaces are not taken
/// away: Windows takes them away, and what is opened would then be a
/// different name than the one checked.
fn extension_of(name: &str) -> Option<String> {
    let last = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let dot = last.rfind('.')?;
    if dot == 0 || dot + 1 >= last.len() {
        return None;
    }
    Some(last[dot + 1..].to_ascii_lowercase())
}

/// Whether a name can be opened, by its extension alone. A directory is
/// decided by the caller: only the Apple packages may be folders.
pub fn is_openable_name(name: &str, system: NameSystem) -> bool {
    if name.is_empty() || name.contains('\0') || name.to_ascii_lowercase().contains("%00") {
        return false;
    }
    let last = name.rsplit(['/', '\\']).next().unwrap_or(name);
    // An argument that looks like an option would be read as one by the opener.
    if last.starts_with('-') || last.starts_with('+') {
        return false;
    }
    // Nothing visible in a notice, and nothing that moves the text around it.
    if last
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'))
    {
        return false;
    }
    // A stream of NTFS (`a.xlsx:other`, `a.exe::$DATA`) is another file,
    // and on Windows a `:` anywhere names a drive or a stream.
    if last.contains(':') || (matches!(system, NameSystem::Windows) && name.contains(':')) {
        return false;
    }
    if matches!(system, NameSystem::Windows) {
        let stem = last.split('.').next().unwrap_or("").to_ascii_uppercase();
        // Windows takes the small ¹, ² and ³ for the numbers of a port too.
        let port = ["COM", "LPT"].iter().any(|kind| {
            stem.strip_prefix(kind).is_some_and(|number| {
                let mut number = number.chars();
                matches!(number.next(), Some('1'..='9' | '¹' | '²' | '³'))
                    && number.next().is_none()
            })
        });
        if port || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
            return false;
        }
    }
    let Some(extension) = extension_of(name) else {
        return false;
    };
    [
        OFFICE,
        APPLE,
        TEXT_AND_DATA,
        PICTURES,
        SOUND,
        VIDEO,
        PACKAGES,
    ]
    .iter()
    .any(|group| group.contains(&extension.as_str()))
}

/// Whether an Apple package may be a folder. Every other type is a file.
pub fn is_apple_package(name: &str) -> bool {
    extension_of(name).is_some_and(|extension| APPLE.contains(&extension.as_str()))
}

/// Percent-decode a path, as bytes first: a `%00` is a NUL, and a bad
/// sequence is an error, never a different file. `+` stays a `+`.
/// Only a `file://` address is decoded; a plain path is taken as written.
fn percent_decode(path: &str) -> io::Result<String> {
    let mut bytes = Vec::with_capacity(path.len());
    let mut chars = path.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '%' {
            let pair: String = chars.by_ref().take(2).collect();
            if pair.len() != 2 {
                return Err(io::Error::from(ErrorKind::InvalidInput));
            }
            let byte = u8::from_str_radix(&pair, 16)
                .map_err(|_| io::Error::from(ErrorKind::InvalidInput))?;
            bytes.push(byte);
        } else {
            let mut buf = [0u8; 4];
            bytes.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
        }
    }
    let decoded = String::from_utf8(bytes).map_err(|_| io::Error::from(ErrorKind::InvalidInput))?;
    if decoded.contains('\0') {
        return Err(io::Error::from(ErrorKind::InvalidInput));
    }
    Ok(decoded)
}

/// A `file://` address to a plain path, or None when it names a host.
/// `file://localhost/` and `file:///` are the disk itself. A plain path
/// is returned as written, never decoded.
fn file_link_to_path(link: &str) -> io::Result<Option<String>> {
    if !link.to_ascii_lowercase().starts_with("file://") {
        return Ok(Some(link.to_string()));
    }
    let rest = &link[7..];
    let host_end = rest.find(['/', '\\']).unwrap_or(rest.len());
    let host = &rest[..host_end];
    if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
        return Ok(None);
    }
    let decoded = percent_decode(&rest[host_end..])?;
    Ok(Some(crate::reply_link::without_address_slash(decoded)))
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum OpenDefaultResult {
    Opened,
    NotThere,
    NotAFile,
    Type,
    Outside,
    Network,
    NoProgram,
    Failed,
    /// A call sent again after a page reload: the first one already opened
    /// (or refused) the file, and this one does nothing at all.
    Duplicate,
}

/// The answer: what happened, and the real path of the file, when the
/// disk was looked at. None when it was not (a server that is not open,
/// or a malformed address).
#[derive(Serialize, Clone, PartialEq, Eq, Debug)]
pub struct OpenDefaultAnswer {
    pub result: OpenDefaultResult,
    pub path: Option<String>,
}

fn make_answer(result: OpenDefaultResult, path: Option<String>) -> OpenDefaultAnswer {
    OpenDefaultAnswer { result, path }
}

fn file_name_of(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// The decision, and the opening, with the starter injected. Production
/// passes `child_env::open_file` (or the opener plugin outside the
/// AppImage); a test passes a fake that records the path.
fn decide_and_open<F>(
    roots: &[String],
    base: Option<usize>,
    link: &str,
    approved: &[String],
    start: &F,
) -> OpenDefaultAnswer
where
    F: Fn(&Path) -> io::Result<()>,
{
    let plain_link = match file_link_to_path(link) {
        Ok(Some(plain_link)) => plain_link,
        Ok(None) => return make_answer(OpenDefaultResult::Network, None),
        Err(_) => return make_answer(OpenDefaultResult::Failed, None),
    };
    let Some(found) = crate::reply_link::destination(roots, base, &[plain_link], approved) else {
        return make_answer(OpenDefaultResult::Failed, None);
    };
    let path = Some(found.path.clone());
    if !found.looked {
        // A drive that no open folder is on is asked about, by its real
        // path; a server that is not open is refused, with no contact.
        // `follow` did not follow links into it, so `found.path` is the
        // path as written, on that volume.
        let drive = crate::reply_link::volume(Path::new(&found.path)).is_some_and(|volume| {
            volume.len() == 1
                && volume
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphabetic)
        });
        if !drive {
            return make_answer(OpenDefaultResult::Network, None);
        }
        // Nobody is asked to open what will not open. Without a path in the
        // answer, no button leads to a drive that was not looked at.
        if !is_openable_name(file_name_of(&found.path), THIS_SYSTEM) {
            return make_answer(OpenDefaultResult::Type, None);
        }
        return make_answer(OpenDefaultResult::Outside, path);
    }
    if found.failed {
        return make_answer(OpenDefaultResult::Failed, path);
    }
    if !found.exists {
        return make_answer(OpenDefaultResult::NotThere, path);
    }
    let name = file_name_of(&found.path);
    if found.folder && !is_apple_package(name) {
        return make_answer(OpenDefaultResult::NotAFile, path);
    }
    // The type before the question: a program outside is refused at once.
    if !is_openable_name(name, THIS_SYSTEM) {
        return make_answer(OpenDefaultResult::Type, path);
    }
    if !found.inside && !approved.contains(&found.path) {
        return make_answer(OpenDefaultResult::Outside, path);
    }
    // Open the real plain path that was checked, never the one the
    // page gave.
    match start(Path::new(&found.path)) {
        Ok(()) => make_answer(OpenDefaultResult::Opened, path),
        // The file can go while the person answers: then it is not the program that lacks.
        Err(error) if error.kind() == ErrorKind::NotFound => {
            let is_there = Path::new(&found.path).exists();
            let result = if is_there {
                OpenDefaultResult::NoProgram
            } else {
                OpenDefaultResult::NotThere
            };
            make_answer(result, path)
        }
        Err(_) => make_answer(OpenDefaultResult::Failed, path),
    }
}

/// The error of the system stays as it is: it says when there is no program.
fn why_it_did_not_start(error: tauri_plugin_opener::Error) -> io::Error {
    match error {
        tauri_plugin_opener::Error::Io(error) => error,
        error => io::Error::other(error.to_string()),
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenDefaultRequest {
    pub roots: Vec<String>,
    pub base: Option<usize>,
    pub link: String,
    pub approved: Vec<String>,
}

#[tauri::command]
pub async fn open_in_default_app<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
    calls: tauri::State<'_, crate::OnceCalls>,
    request: OpenDefaultRequest,
    call_id: Option<String>,
) -> Result<OpenDefaultAnswer, String> {
    if webview.label() != "main" {
        return Err("Not allowed".into());
    }
    // A re-sent call (same `call_id`, after a page reload) does nothing: the
    // first one already opened or refused the file. A call with no id (an
    // older page) still runs.
    if let Some(id) = &call_id {
        if !id.is_empty() && !calls.0.claim(id) {
            return Ok(make_answer(OpenDefaultResult::Duplicate, None));
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        // The program does not get the variables of the package: in the
        // AppImage `child_env` starts it, and only outside the AppImage
        // does the opener plugin start it, as `ai_mcp_oauth` does.
        let start = |real: &Path| -> io::Result<()> {
            if let Some(opened) = crate::child_env::open_file(real) {
                return opened;
            }
            use tauri_plugin_opener::OpenerExt;
            app.opener()
                .open_path(real.to_string_lossy().into_owned(), None::<&str>)
                .map_err(why_it_did_not_start)
        };
        decide_and_open(
            &request.roots,
            request.base,
            &request.link,
            &request.approved,
            &start,
        )
    })
    .await
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_links::link_file;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use tauri::Manager;
    use tempfile::TempDir;

    #[test]
    fn a_re_sent_open_answers_duplicate_and_starts_nothing() {
        let app = tauri::test::mock_builder()
            .manage(crate::OnceCalls::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let calls = app.state::<crate::OnceCalls>();
        assert!(calls.0.claim("call-1"), "the first call took the id");
        let answer = tauri::async_runtime::block_on(open_in_default_app(
            app.handle().clone(),
            window.as_ref().clone(),
            calls,
            OpenDefaultRequest {
                roots: vec![],
                base: None,
                link: "docs/report.xlsx".into(),
                approved: vec![],
            },
            Some("call-1".into()),
        ));
        assert_eq!(
            answer,
            Ok(make_answer(OpenDefaultResult::Duplicate, None)),
            "a re-send opens nothing and answers as nothing happened"
        );
    }

    #[test]
    fn every_group_of_the_closed_list_opens() {
        for name in [
            // office
            "a.doc",
            "a.docx",
            "a.odt",
            "a.rtf",
            "a.xls",
            "a.xlsx",
            "a.ods",
            "a.csv",
            "a.tsv",
            "a.ppt",
            "a.pptx",
            "a.odp",
            "a.epub",
            "a.pdf",
            "A.XLSX",
            // Apple packages
            "a.pages",
            "a.numbers",
            "a.key",
            // text and data
            "a.txt",
            "a.log",
            "a.json",
            "a.yaml",
            "a.yml",
            "a.toml",
            "a.xml",
            "a.md",
            "a.markdown",
            "a.adoc",
            "a.asciidoc",
            "a.html",
            "a.htm",
            // pictures
            "a.png",
            "a.jpg",
            "a.jpeg",
            "a.gif",
            "a.webp",
            "a.bmp",
            "a.svg",
            "a.avif",
            "a.ico",
            "a.heic",
            "a.tiff",
            "a.psd",
            // sound and video
            "a.mp3",
            "a.wav",
            "a.ogg",
            "a.opus",
            "a.flac",
            "a.m4a",
            "a.aac",
            "a.wma",
            "a.mp4",
            "a.webm",
            "a.mov",
            "a.mkv",
            "a.avi",
            "a.m4v",
            // packages
            "a.zip",
            "a.7z",
            "a.tar",
            "a.gz",
        ] {
            assert!(is_openable_name(name, NameSystem::Unix), "{name}");
            assert!(is_openable_name(name, NameSystem::Windows), "{name}");
        }
    }

    #[test]
    fn what_is_not_in_the_list_is_refused() {
        for name in [
            "a.exe",
            "a.dll",
            "a.py",
            "a.js",
            "a.sh",
            "a.bat",
            "a.ps1",
            "a.com",
            "a.scr",
            "a.docm",
            "a.xlsm",
            "a.pptm",
            "a.dotm",
            "a.xltm",
            "a.desktop",
            "a.lnk",
            "a.url",
            "a.webloc",
            "a.msi",
            "a.dmg",
            "a.iso",
            "a.bin",
            "a",
            "noext",
            ".xlsx",
            "a.",
            "a.unk",
            "planilha.xlsx.exe",
            "a.xlsx.exe",
            "a.exe.xlsx.bak",
        ] {
            assert!(!is_openable_name(name, NameSystem::Unix), "{name}");
            assert!(!is_openable_name(name, NameSystem::Windows), "{name}");
        }
    }

    #[test]
    fn windows_takes_the_end_away_so_those_names_are_refused() {
        for name in ["a.xlsx.", "a.xlsx ", "a.exe.", "a.exe ", "a.xlsx.."] {
            assert!(!is_openable_name(name, NameSystem::Windows), "{name}");
            assert!(!is_openable_name(name, NameSystem::Unix), "{name}");
        }
        // A trailing space inside a longer name is not the end of it.
        assert!(is_openable_name("my file.xlsx", NameSystem::Windows));
    }

    #[test]
    fn streams_and_encodings_do_not_hide_the_type() {
        for name in [
            "a.xlsx:other",
            "a.exe::$DATA",
            "a.xlsx::$DATA",
            "a%00.xlsx",
            "a.xlsx%00.exe",
            "a.xlsx%00",
            "CON.txt",
            "con.docx",
            "COM1.txt",
            "COM¹.txt",
            "lpt9.tar.gz",
            "LPT9.xlsx",
            "NUL.md",
            "AUX.json",
        ] {
            assert!(!is_openable_name(name, NameSystem::Windows), "{name}");
        }
        // The same letters are an ordinary file where the system allows them.
        assert!(is_openable_name("CON.txt", NameSystem::Unix));
        // A colon in a folder is not the name of the file.
        assert!(!is_openable_name("C:\\work\\a.xlsx", NameSystem::Windows));
        assert!(is_openable_name("a/b/c.xlsx", NameSystem::Unix));
    }

    #[test]
    fn a_leading_dash_is_not_an_option() {
        assert!(!is_openable_name("-a.xlsx", NameSystem::Unix));
        assert!(!is_openable_name("-x", NameSystem::Windows));
        assert!(is_openable_name("a-1.xlsx", NameSystem::Unix));
    }

    struct Disk {
        _dir: TempDir,
        top: PathBuf,
    }

    fn disk() -> Disk {
        let dir = TempDir::new().unwrap();
        let top = crate::reply_link::plain(&std::fs::canonicalize(dir.path()).unwrap());
        for file in [
            "vault/docs/report.xlsx",
            "vault/docs/note.md",
            "vault/evil.exe",
            "other/secret.xlsx",
            "other/secret.exe",
            "vault/50%.xlsx",
            "vault/a%20b.xlsx",
            "vault/a b.xlsx",
            "vault/relatório 2024.xlsx",
        ] {
            let path = top.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "x").unwrap();
        }
        Disk { _dir: dir, top }
    }

    impl Disk {
        fn at(&self, path: &str) -> String {
            // With the slashes of the system, as a real path comes.
            let path: PathBuf = self.top.join(path).components().collect();
            path.to_string_lossy().into_owned()
        }
        /// The same as an address: `/tmp/x`, and `/C:/x` on Windows.
        fn address(&self, path: &str) -> String {
            format!(
                "/{}",
                self.at(path).replace('\\', "/").trim_start_matches('/')
            )
        }
        fn roots(&self) -> Vec<String> {
            vec![self.at("vault")]
        }
    }

    /// Records the path the starter got, and answers as told.
    struct Starter {
        got: Mutex<Option<PathBuf>>,
        answer: Mutex<Option<io::Error>>,
    }

    impl Starter {
        fn ok() -> Self {
            Self {
                got: Mutex::new(None),
                answer: Mutex::new(None),
            }
        }
        fn start(&self, path: &Path) -> io::Result<()> {
            *self.got.lock().unwrap() = Some(path.to_path_buf());
            match self.answer.lock().unwrap().take() {
                Some(error) => Err(error),
                None => Ok(()),
            }
        }
        fn called(&self) -> Option<PathBuf> {
            self.got.lock().unwrap().clone()
        }
    }

    fn go(disk: &Disk, link: &str, approved: &[String]) -> (OpenDefaultAnswer, Starter) {
        let starter = Starter::ok();
        let answer = decide_and_open(&disk.roots(), Some(0), link, approved, &|p| {
            starter.start(p)
        });
        (answer, starter)
    }

    #[test]
    fn an_inside_spreadsheet_opens_the_real_path_once() {
        let disk = disk();
        let (answer, starter) = go(&disk, "docs/report.xlsx", &[]);
        assert_eq!(
            answer,
            make_answer(
                OpenDefaultResult::Opened,
                Some(disk.at("vault/docs/report.xlsx"))
            )
        );
        assert_eq!(
            starter.called(),
            Some(PathBuf::from(disk.at("vault/docs/report.xlsx")))
        );
    }

    #[test]
    fn a_whole_path_and_a_parent_step_open_inside() {
        let disk = disk();
        let (answer, _) = go(&disk, &disk.at("vault/docs/report.xlsx"), &[]);
        assert_eq!(answer.result, OpenDefaultResult::Opened);
        let (answer, _) = go(&disk, "../vault/docs/report.xlsx", &[]);
        assert_eq!(answer.result, OpenDefaultResult::Opened);
    }

    #[test]
    fn a_link_to_a_program_is_refused_by_type_with_its_real_path() {
        let disk = disk();
        link_file(disk.at("vault/evil.exe"), disk.at("vault/docs/fake.xlsx"));
        let (answer, starter) = go(&disk, "docs/fake.xlsx", &[]);
        assert_eq!(
            answer,
            make_answer(OpenDefaultResult::Type, Some(disk.at("vault/evil.exe")))
        );
        assert_eq!(starter.called(), None);
    }

    #[test]
    fn a_link_to_a_spreadsheet_opens_the_target() {
        let disk = disk();
        link_file(
            disk.at("vault/docs/report.xlsx"),
            disk.at("vault/docs/alias.xlsx"),
        );
        let (answer, starter) = go(&disk, "docs/alias.xlsx", &[]);
        assert_eq!(answer.result, OpenDefaultResult::Opened);
        assert_eq!(
            starter.called(),
            Some(PathBuf::from(disk.at("vault/docs/report.xlsx")))
        );
    }

    #[test]
    fn outside_is_asked_with_the_real_path_and_approved_opens_it() {
        let disk = disk();
        let (answer, starter) = go(&disk, "../other/secret.xlsx", &[]);
        assert_eq!(
            answer,
            make_answer(
                OpenDefaultResult::Outside,
                Some(disk.at("other/secret.xlsx"))
            )
        );
        assert_eq!(starter.called(), None);
        // Approved by its real path, and only by it.
        let (answer, _) = go(
            &disk,
            "../other/secret.xlsx",
            &[disk.at("vault/docs/note.md")],
        );
        assert_eq!(answer.result, OpenDefaultResult::Outside);
        let (answer, starter) = go(
            &disk,
            "../other/secret.xlsx",
            &[disk.at("other/secret.xlsx")],
        );
        assert_eq!(answer.result, OpenDefaultResult::Opened);
        assert_eq!(
            starter.called(),
            Some(PathBuf::from(disk.at("other/secret.xlsx")))
        );
    }

    #[test]
    fn a_program_outside_is_refused_at_once() {
        let disk = disk();
        let (answer, starter) = go(&disk, "../other/secret.exe", &[]);
        assert_eq!(answer.result, OpenDefaultResult::Type);
        assert_eq!(
            answer.path.as_deref(),
            Some(disk.at("other/secret.exe").as_str())
        );
        assert_eq!(starter.called(), None);
    }

    #[test]
    fn a_folder_with_the_name_of_a_root_is_outside() {
        let disk = disk();
        std::fs::create_dir_all(disk.at("vault-2")).unwrap();
        std::fs::write(disk.at("vault-2/report.xlsx"), "x").unwrap();
        let (answer, _) = go(&disk, "../vault-2/report.xlsx", &[]);
        assert_eq!(answer.result, OpenDefaultResult::Outside);
    }

    #[test]
    fn missing_and_not_a_file_and_bad_starters() {
        let disk = disk();
        let (answer, _) = go(&disk, "docs/nope.xlsx", &[]);
        assert_eq!(
            answer,
            make_answer(
                OpenDefaultResult::NotThere,
                Some(disk.at("vault/docs/nope.xlsx"))
            )
        );
        let (answer, _) = go(&disk, "docs", &[]);
        assert_eq!(answer.result, OpenDefaultResult::NotAFile);
        // An Apple package may be a folder.
        std::fs::create_dir_all(disk.at("vault/docs/bundle.pages")).unwrap();
        let (answer, _) = go(&disk, "docs/bundle.pages", &[]);
        assert_eq!(answer.result, OpenDefaultResult::Opened);
        let no_program = Starter::ok();
        *no_program.answer.lock().unwrap() = Some(io::Error::from(ErrorKind::NotFound));
        let result = decide_and_open(&disk.roots(), Some(0), "docs/report.xlsx", &[], &|p| {
            no_program.start(p)
        });
        assert_eq!(result.result, OpenDefaultResult::NoProgram);
        let failed = Starter::ok();
        *failed.answer.lock().unwrap() = Some(io::Error::from(ErrorKind::PermissionDenied));
        let result = decide_and_open(&disk.roots(), Some(0), "docs/report.xlsx", &[], &|p| {
            failed.start(p)
        });
        assert_eq!(result.result, OpenDefaultResult::Failed);
    }

    #[test]
    fn a_file_that_goes_while_the_person_answers_is_told_as_gone() {
        let disk = disk();
        let answer = decide_and_open(&disk.roots(), Some(0), "docs/report.xlsx", &[], &|path| {
            std::fs::remove_file(path).unwrap();
            Err(io::Error::from(ErrorKind::NotFound))
        });
        assert_eq!(answer.result, OpenDefaultResult::NotThere);
    }

    #[test]
    fn the_plugin_says_when_there_is_no_program() {
        for kind in [ErrorKind::NotFound, ErrorKind::PermissionDenied] {
            let error = tauri_plugin_opener::Error::Io(io::Error::from(kind));
            assert_eq!(why_it_did_not_start(error).kind(), kind);
        }
    }

    #[test]
    fn a_file_address_with_a_host_is_network_with_no_path() {
        let disk = disk();
        for link in ["file://server.invalid/share/a.xlsx", "file://SERVER/a.xlsx"] {
            let (answer, starter) = go(&disk, link, &[]);
            assert_eq!(
                answer,
                make_answer(OpenDefaultResult::Network, None),
                "{link}"
            );
            assert_eq!(starter.called(), None);
        }
    }

    #[test]
    fn a_file_address_of_the_disk_opens_and_decodes_once() {
        let disk = disk();
        let (answer, _) = go(
            &disk,
            &format!("file://{}", disk.address("vault/docs/report.xlsx")),
            &[],
        );
        assert_eq!(answer.result, OpenDefaultResult::Opened);
        let (answer, _) = go(
            &disk,
            &format!("file://localhost{}", disk.address("vault/docs/report.xlsx")),
            &[],
        );
        assert_eq!(answer.result, OpenDefaultResult::Opened);
        // The space in the name comes from the address, decoded once.
        let (answer, starter) = go(
            &disk,
            &format!("file://{}", disk.address("vault/a%20b.xlsx")),
            &[],
        );
        assert_eq!(answer.result, OpenDefaultResult::Opened);
        assert_eq!(
            starter.called(),
            Some(PathBuf::from(disk.at("vault/a b.xlsx")))
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_file_address_of_a_windows_path_is_without_the_first_slash() {
        let disk = disk();
        let link = format!("file:///{}", disk.at("vault/docs/report.xlsx"));
        let (answer, _) = go(&disk, &link, &[]);
        assert_eq!(answer.result, OpenDefaultResult::Opened);
    }

    #[test]
    fn a_plain_path_with_a_percent_is_never_decoded() {
        let disk = disk();
        // The literal names on the disk open as written.
        let (answer, _) = go(&disk, "50%.xlsx", &[]);
        assert_eq!(answer.result, OpenDefaultResult::Opened);
        let (answer, _) = go(&disk, "a%20b.xlsx", &[]);
        assert_eq!(answer.result, OpenDefaultResult::Opened);
        // A `%20` in a plain path is not a space: what opens is the
        // literal name, never the file with a space in it.
        let (answer, starter) = go(&disk, "a%20b.xlsx", &[]);
        assert_eq!(answer.result, OpenDefaultResult::Opened);
        assert_eq!(
            starter.called(),
            Some(PathBuf::from(disk.at("vault/a%20b.xlsx")))
        );
    }

    #[test]
    fn a_name_with_a_space_and_an_accent_opens() {
        let disk = disk();
        let (answer, _) = go(&disk, "relatório 2024.xlsx", &[]);
        assert_eq!(answer.result, OpenDefaultResult::Opened);
    }

    #[cfg(windows)]
    #[test]
    fn a_server_path_is_network_before_the_disk() {
        let disk = disk();
        for link in [
            r"\\server.invalid\share\a.xlsx",
            "//server.invalid/share/a.xlsx",
        ] {
            let (answer, starter) = go(&disk, link, &[]);
            assert_eq!(
                answer,
                make_answer(OpenDefaultResult::Network, None),
                "{link}"
            );
            assert_eq!(starter.called(), None);
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_link_of_the_disk_to_a_server_is_network() {
        let disk = disk();
        link_file(
            r"\\server.invalid\share\a.xlsx",
            disk.at("vault/docs/door.xlsx"),
        );
        let (answer, starter) = go(&disk, "docs/door.xlsx", &[]);
        assert_eq!(answer, make_answer(OpenDefaultResult::Network, None));
        assert_eq!(starter.called(), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_drive_that_no_open_folder_is_on_is_asked_not_a_server() {
        // Roots on C:, the link on D:. No contact is made with D:.
        let roots = vec!["C:\\vault".to_string()];
        let starter = Starter::ok();
        let answer = decide_and_open(&roots, Some(0), "D:\\report.xlsx", &[], &|p| {
            starter.start(p)
        });
        assert_eq!(answer.result, OpenDefaultResult::Outside);
        assert_eq!(answer.path.as_deref(), Some("D:\\report.xlsx"));
        assert_eq!(starter.called(), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_program_on_a_drive_that_no_open_folder_is_on_is_refused_with_no_question() {
        let roots = vec!["C:\\vault".to_string()];
        let starter = Starter::ok();
        for link in ["D:\\evil.exe", "file:///D:/evil.exe", "D:\\report.xlsx.lnk"] {
            let answer = decide_and_open(&roots, Some(0), link, &[], &|p| starter.start(p));
            assert_eq!(answer, make_answer(OpenDefaultResult::Type, None), "{link}");
        }
        assert_eq!(starter.called(), None);
    }
}
