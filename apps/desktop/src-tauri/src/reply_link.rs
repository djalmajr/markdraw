//! Where a link in a reply of the assistant leads. The reply is not trusted, so
//! the page asks the person before it opens what is outside the open folders.
//! Whether it is outside is decided here, on the real path: the text of a link
//! says nothing about links in the disk, `..` or the case of the letters.
//! A link of a document asks here too, when it is not a file that the tree lists.
//!
//! Nothing here reads a file or lists a folder. A drive or a server that no open
//! folder is on, and that the person did not approve yet, is not even looked at.

use serde::Serialize;
use std::collections::{HashSet, VecDeque};
use std::ffi::OsString;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf, Prefix, MAIN_SEPARATOR_STR};

/// More than any system follows. The rest of a longer chain leads nowhere.
const MAX_LINKS: usize = 40;

/// How the page names a path: from an open folder.
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Place {
    /// Its position in the list of open folders.
    pub(crate) root: usize,
    /// With `/`; starts with `../` when the path is outside. Empty for the folder itself.
    pub(crate) path: String,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Destination {
    /// The whole real path.
    pub(crate) path: String,
    /// A folder, or what looks like one when nothing is there.
    pub(crate) folder: bool,
    pub(crate) exists: bool,
    /// False when it is on a drive or a server that waits for the approval of the
    /// person: `exists` says nothing then.
    pub(crate) looked: bool,
    /// The disk did not say if something is there (no permission, an error, a server
    /// that does not answer): `exists` is false, and nobody knows.
    pub(crate) failed: bool,
    /// In one of the open folders.
    pub(crate) inside: bool,
    /// None when no open folder can name it: another drive, or no folder open.
    pub(crate) place: Option<Place>,
    /// The path as the link spells it, from the same folder as `place`. The tree
    /// can list a file by another name than the real one (a link in the disk).
    pub(crate) spelled: Option<String>,
}

/// The drive or the share that a path starts with. None where there is one tree.
pub(crate) fn volume(path: &Path) -> Option<String> {
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return None;
    };
    Some(match prefix.kind() {
        Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => {
            char::from(drive).to_ascii_uppercase().to_string()
        }
        Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
            let share = format!("{}\\{}", server.display(), share.display());
            share.to_lowercase()
        }
        // A device. No file is there.
        _ => "?".into(),
    })
}

/// As Windows writes it: without the `\\?\` that it gives to a real path, and a
/// server with its own slashes, whatever ones the link has.
pub(crate) fn plain(path: &Path) -> PathBuf {
    let mut parts = path.components();
    let Some(Component::Prefix(prefix)) = parts.next() else {
        return path.to_path_buf();
    };
    let start = match prefix.kind() {
        Prefix::VerbatimDisk(drive) => format!("{}:", char::from(drive)),
        Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
            format!("\\\\{}\\{}", server.display(), share.display())
        }
        _ => return path.to_path_buf(),
    };
    let mut plain = PathBuf::from(start);
    plain.push(MAIN_SEPARATOR_STR);
    plain.extend(parts.filter(|part| matches!(part, Component::Normal(_))));
    plain
}

fn real_path(path: &Path) -> Option<PathBuf> {
    fs::canonicalize(path).ok().map(|real| plain(&real))
}

/// Puts the steps of `path` before the ones still to walk. A path that starts at
/// the root of a drive, or on another one, moves `at` there.
fn walk_first(path: &Path, at: &mut PathBuf, steps: &mut VecDeque<OsString>) {
    let mut names = Vec::new();
    for part in path.components() {
        match part {
            Component::Prefix(prefix) => {
                *at = PathBuf::from(prefix.as_os_str());
                at.push(MAIN_SEPARATOR_STR);
            }
            Component::RootDir => at.push(MAIN_SEPARATOR_STR),
            Component::CurDir => {}
            Component::ParentDir | Component::Normal(_) => names.push(part.as_os_str().to_owned()),
        }
    }
    for name in names.into_iter().rev() {
        steps.push_front(name);
    }
}

/// The real path of an absolute `path`, also when nothing is there: what exists
/// is followed, the rest is added. `known` are the volumes it may look at.
fn follow(path: &Path, known: &HashSet<String>) -> PathBuf {
    let may_look = |path: &Path| volume(path).is_none_or(|volume| known.contains(&volume));
    let mut at = PathBuf::new();
    let mut steps = VecDeque::new();
    let mut links = 0;
    walk_first(path, &mut at, &mut steps);
    while let Some(name) = steps.pop_front() {
        if name == ".." {
            at.pop();
            continue;
        }
        let next = at.join(&name);
        if links < MAX_LINKS && may_look(&next) {
            if let Ok(target) = fs::read_link(&next) {
                links += 1;
                walk_first(&target, &mut at, &mut steps);
                continue;
            }
        }
        at = next;
    }
    // For the letters as they are on the disk.
    let real = may_look(&at).then(|| real_path(&at)).flatten();
    real.unwrap_or_else(|| plain(&at))
}

/// Does this answer of the disk say that nothing is there? Another one says that it
/// could not look.
fn is_nothing(error: &io::Error) -> bool {
    // For Rust, a drive (15) or a server (53, 67) that Windows does not reach is
    // "not found", too.
    let unreached = cfg!(windows) && matches!(error.raw_os_error(), Some(15 | 53 | 67));
    !unreached && matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

/// Do both real paths name one folder? A system that ignores the case of the
/// letters can keep the one that was asked for.
fn same_folder(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let identity = |path: &Path| fs::metadata(path).ok().map(|m| (m.dev(), m.ino()));
        a == b || identity(a).is_some_and(|a| Some(a) == identity(b))
    }
    #[cfg(not(unix))]
    {
        a == b
    }
}

fn with_slashes<'a>(parts: impl Iterator<Item = Component<'a>>) -> String {
    let names: Vec<_> = parts
        .map(|part| part.as_os_str().to_string_lossy())
        .collect();
    names.join("/")
}

/// The open folder that has `real`: `base` when it does, or else the innermost.
fn place_inside(real: &Path, roots: &[Option<PathBuf>], base: Option<usize>) -> Option<Place> {
    let from = |root: usize| {
        let folder = roots.get(root)?.as_ref()?;
        let top = real.ancestors().find(|above| same_folder(above, folder))?;
        let path = with_slashes(real.strip_prefix(top).ok()?.components());
        Some((top.components().count(), Place { root, path }))
    };
    if let Some((_, place)) = base.and_then(from) {
        return Some(place);
    }
    (0..roots.len())
        .filter_map(from)
        .max_by_key(|(depth, _)| *depth)
        .map(|(_, place)| place)
}

/// `real` from the open folder `root`, up through the folders above it. None when
/// the system would not arrive there: another drive, or a folder opened through a
/// link where `..` goes back by the text.
fn place_outside(real: &Path, root: usize, spelled: &str, folder: &Path) -> Option<Place> {
    let shared = real
        .components()
        .zip(folder.components())
        .take_while(|(a, b)| a == b)
        .count();
    let common: PathBuf = folder.components().take(shared).collect();
    let up = folder.components().count() - shared;
    let climb: PathBuf = std::iter::repeat_n("..", up).collect();
    if shared == 0 || real_path(&Path::new(spelled).join(&climb))? != common {
        return None;
    }
    let names = climb.components().chain(real.components().skip(shared));
    Some(Place {
        root,
        path: with_slashes(names),
    })
}

struct Folders<'a> {
    spelled: &'a [String],
    real: Vec<Option<PathBuf>>,
    known: HashSet<String>,
}

impl Folders<'_> {
    /// Where `link` leads from the folder `base`.
    fn destination(&self, link: &str, base: Option<usize>) -> Destination {
        let from = base.and_then(|base| self.spelled.get(base));
        let joined = from.map_or_else(|| PathBuf::from(link), |from| Path::new(from).join(link));
        let real = follow(&joined, &self.known);
        let looked = volume(&real).is_none_or(|volume| self.known.contains(&volume));
        // A name that is not text cannot be asked about, nor opened by the page.
        let asked = (looked && real.to_str().is_some()).then(|| fs::metadata(&real));
        let failed = matches!(&asked, Some(Err(error)) if !is_nothing(error));
        let found = asked
            .and_then(Result::ok)
            .filter(|found| found.is_file() || found.is_dir());
        let place = place_inside(&real, &self.real, base);
        let inside = place.is_some();
        let spelled = place
            .as_ref()
            .filter(|place| Some(place.root) == base && Path::new(link).is_relative())
            .map(|_| link.to_owned());
        let outside = || {
            let root = base.or((!self.spelled.is_empty()).then_some(0))?;
            let folder = self.real.get(root)?.as_ref()?;
            place_outside(&real, root, &self.spelled[root], folder)
        };
        Destination {
            path: real.to_string_lossy().into_owned(),
            folder: match &found {
                Some(found) => found.is_dir(),
                None => real.extension().is_none(),
            },
            exists: found.is_some(),
            looked,
            failed,
            inside,
            place: place.or_else(outside),
            spelled,
        }
    }
}

/// The first of `links` that is there, or else where the first one leads. A
/// relative link is of the folder `base`; another open folder answers only with
/// something of its own. None when the link has no folder to start from.
pub(crate) fn destination(
    roots: &[String],
    base: Option<usize>,
    links: &[String],
    approved: &[String],
) -> Option<Destination> {
    let real: Vec<_> = roots
        .iter()
        .map(|root| real_path(Path::new(root)))
        .collect();
    let folders = Folders {
        // The drive that a folder was opened by, too: the real path of one on a
        // mapped drive is on its server.
        known: (real.iter().flatten().filter_map(|root| volume(root)))
            .chain(roots.iter().filter_map(|root| volume(Path::new(root))))
            .chain(approved.iter().filter_map(|path| volume(Path::new(path))))
            .filter(|volume| volume != "?")
            .collect(),
        spelled: roots,
        real,
    };
    let mut missing = None;
    for link in links {
        let path = Path::new(link);
        let own = path.has_root() || volume(path).is_some();
        if own || base.is_some() {
            let found = folders.destination(link, base);
            if found.exists {
                return Some(found);
            }
            missing.get_or_insert(found);
        }
        if own {
            continue;
        }
        for other in (0..roots.len()).filter(|other| Some(*other) != base) {
            let found = folders.destination(link, Some(other));
            if found.exists && found.inside {
                return Some(found);
            }
        }
    }
    missing
}

/// `/C:/notes.md`, from a `file:` address of Windows, without the first slash.
pub(crate) fn without_address_slash(link: String) -> String {
    match link.as_bytes() {
        [b'/', drive, b':', b'/', ..] if cfg!(windows) && drive.is_ascii_alphabetic() => {
            link[1..].to_owned()
        }
        _ => link,
    }
}

/// `links` are the paths that the link can mean, the best one first; `approved`,
/// the real paths that the person already said to open.
#[tauri::command]
pub async fn reply_link_destination<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    roots: Vec<String>,
    base: Option<usize>,
    links: Vec<String>,
    approved: Vec<String>,
) -> Result<Option<Destination>, String> {
    if webview.label() != "main" {
        return Err("Not allowed".into());
    }
    let links: Vec<_> = links.into_iter().map(without_address_slash).collect();
    // A server that does not answer must not hold the other commands.
    tauri::async_runtime::spawn_blocking(move || destination(&roots, base, &links, &approved))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_links::{link_dir, link_file};
    use tempfile::{tempdir, TempDir};

    /// `vault` and `other`, side by side, with a file in each.
    struct Disk {
        _dir: TempDir,
        top: PathBuf,
    }

    fn disk() -> Disk {
        let dir = tempdir().unwrap();
        let top = real_path(dir.path()).unwrap();
        for file in ["vault/docs/note.md", "vault-2/note.md", "other/secret.md"] {
            fs::create_dir_all(top.join(file).parent().unwrap()).unwrap();
            fs::write(top.join(file), file).unwrap();
        }
        Disk { _dir: dir, top }
    }

    impl Disk {
        fn at(&self, path: &str) -> String {
            let mut at = self.top.clone();
            at.extend(path.split('/'));
            at.to_str().unwrap().to_owned()
        }
        /// Where `link` leads from the first of the folders `roots`.
        fn go(&self, roots: &[&str], link: &str) -> Destination {
            let roots: Vec<_> = roots.iter().map(|root| self.at(root)).collect();
            destination(&roots, Some(0), &[link.to_owned()], &[]).unwrap()
        }
    }

    /// The place that the page gets, as `folder:path`.
    fn place(found: &Destination) -> Option<String> {
        let place = found.place.as_ref()?;
        Some(format!("{}:{}", place.root, place.path))
    }
    fn some(text: &str) -> Option<String> {
        Some(text.to_owned())
    }

    #[test]
    fn a_link_to_an_open_folder_is_inside_however_it_is_written() {
        let disk = disk();
        let note = disk.at("vault/docs/note.md");
        for link in [
            "docs/note.md",
            "docs/../docs/./note.md",
            "../vault/docs/note.md",
            note.as_str(),
        ] {
            let found = disk.go(&["vault"], link);
            assert_eq!(
                (found.inside, found.exists, found.folder),
                (true, true, false),
                "{link}"
            );
            assert_eq!(
                (found.path.as_str(), place(&found)),
                (note.as_str(), some("0:docs/note.md")),
                "{link}"
            );
        }
        let docs = disk.go(&["vault"], "docs");
        assert_eq!(
            (docs.inside, docs.folder, place(&docs)),
            (true, true, some("0:docs"))
        );
        assert_eq!(place(&disk.go(&["vault"], &disk.at("vault"))), some("0:"));
    }

    #[test]
    fn a_folder_link_with_or_without_a_slash_dot_and_dotdot_stays_inside() {
        let disk = disk();
        let docs = disk.at("vault/docs");
        for link in [
            "docs", "docs/", "./docs/", "docs/.", "docs/../docs", "docs/..//docs/",
        ] {
            let found = disk.go(&["vault"], link);
            assert_eq!(
                (found.inside, found.exists, found.folder, found.path.as_str(), place(&found)),
                (true, true, true, docs.as_str(), some("0:docs")),
                "{link}"
            );
        }
        for link in [".", "./", "../vault", "../vault/"] {
            let found = disk.go(&["vault"], link);
            assert_eq!(
                (found.inside, found.exists, found.folder, place(&found)),
                (true, true, true, some("0:")),
                "{link}"
            );
        }
        for link in ["missing", "missing/", "docs/missing/"] {
            let found = disk.go(&["vault"], link);
            assert_eq!(
                (found.exists, found.inside, found.folder),
                (false, true, true),
                "{link}"
            );
        }
        // `..` above the open folder is outside it: it never names a folder inside.
        let above = disk.go(&["vault"], "..");
        assert_eq!(
            (above.exists, above.inside, above.folder, above.path),
            (true, false, true, disk.at("").trim_end_matches('/').to_owned())
        );
    }

    #[test]
    fn a_link_that_leaves_the_folder_gives_the_whole_real_path() {
        let disk = disk();
        let secret = disk.at("other/secret.md");
        for link in [
            "../other/secret.md",
            "docs/../../other/secret.md",
            secret.as_str(),
        ] {
            let found = disk.go(&["vault"], link);
            assert_eq!(
                (found.inside, found.exists, found.folder),
                (false, true, false),
                "{link}"
            );
            assert_eq!(
                (found.path.as_str(), place(&found)),
                (secret.as_str(), some("0:../other/secret.md")),
                "{link}"
            );
            assert_eq!(found.spelled, None, "{link}");
            assert!(found.looked, "{link}");
        }
        let folder = disk.go(&["vault"], "../other");
        assert_eq!(
            (folder.inside, folder.folder, folder.path),
            (false, true, disk.at("other"))
        );
    }

    #[test]
    fn a_folder_whose_name_starts_with_the_name_of_an_open_one_is_outside() {
        let disk = disk();
        for link in ["../vault-2/note.md".to_owned(), disk.at("vault-2/note.md")] {
            let found = disk.go(&["vault"], &link);
            assert_eq!(
                (found.inside, found.path),
                (false, disk.at("vault-2/note.md"))
            );
        }
    }

    #[test]
    fn a_link_in_the_disk_counts_by_where_it_leads() {
        let disk = disk();
        link_file(disk.at("other/secret.md"), disk.at("vault/plain.md"));
        link_dir(disk.at("other"), disk.at("vault/more"));
        link_file(disk.at("vault/docs/note.md"), disk.at("vault/same.md"));
        for link in ["plain.md", "more/secret.md", "docs/../more/secret.md"] {
            let found = disk.go(&["vault"], link);
            assert_eq!(
                (found.inside, found.path),
                (false, disk.at("other/secret.md")),
                "{link}"
            );
        }
        // After a link, `..` is the folder above the real one.
        let above = disk.go(&["vault"], "more/../vault-2/note.md");
        assert_eq!(
            (above.inside, above.path),
            (false, disk.at("vault-2/note.md"))
        );
        // The tree lists this one by the name of the link.
        let same = disk.go(&["vault"], "same.md");
        assert_eq!(
            (same.inside, place(&same), same.spelled),
            (true, some("0:docs/note.md"), some("same.md"))
        );
        // The open folder can be a link too.
        link_dir(disk.at("vault"), disk.at("door"));
        let by_door = disk.go(&["door"], &disk.at("vault/docs/note.md"));
        assert_eq!(
            (by_door.inside, place(&by_door)),
            (true, some("0:docs/note.md"))
        );
    }

    #[test]
    fn nothing_there_is_a_place_like_any_other() {
        let disk = disk();
        link_dir(disk.at("other"), disk.at("vault/more"));
        link_file(disk.at("vault/b.md"), disk.at("vault/a.md"));
        link_file(disk.at("vault/a.md"), disk.at("vault/b.md"));
        for (link, inside, folder, path) in [
            ("no.md", true, false, "vault/no.md"),
            ("no/deep.md", true, false, "vault/no/deep.md"),
            ("../other/no.md", false, false, "other/no.md"),
            ("../other/no", false, true, "other/no"),
            ("more/no.md", false, false, "other/no.md"),
            ("no/../../other/no.md", false, false, "other/no.md"),
        ] {
            let found = disk.go(&["vault"], link);
            assert_eq!(
                (found.exists, found.inside, found.folder, found.path),
                (false, inside, folder, disk.at(path)),
                "{link}"
            );
        }
        assert!(
            !disk.go(&["vault"], "a.md").exists,
            "a link that goes round"
        );
        assert!(!disk.go(&["vault"], "a\0.md").exists);
    }

    #[test]
    fn the_folder_of_the_document_answers_first_and_then_the_innermost() {
        let disk = disk();
        fs::write(disk.at("other/docs.md"), "").unwrap();
        // One folder inside another.
        let nested = ["vault", "vault/docs"];
        assert_eq!(
            place(&disk.go(&nested, "docs/note.md")),
            some("0:docs/note.md")
        );
        let absolute = [disk.at("vault/docs/note.md")];
        let roots = nested.map(|root| disk.at(root));
        let found = destination(&roots, None, &absolute, &[]).unwrap();
        assert_eq!(place(&found), some("1:note.md"));
        // Two folders side by side: the other one has it, and nobody is asked.
        for link in ["secret.md", "../other/secret.md"] {
            let found = disk.go(&["vault", "other"], link);
            assert_eq!(
                (found.inside, place(&found)),
                (true, some("1:secret.md")),
                "{link}"
            );
        }
        // Another folder does not lead outside for a link of this one.
        fs::write(disk.at("top.md"), "").unwrap();
        fs::create_dir_all(disk.at("vault/a/b")).unwrap();
        let found = disk.go(&["vault/a/b", "other"], "../top.md");
        assert_eq!(
            (found.exists, found.path),
            (false, disk.at("vault/a/top.md"))
        );
    }

    #[test]
    fn the_first_path_that_is_there_wins() {
        let disk = disk();
        fs::write(disk.at("other/page.html"), "").unwrap();
        let roots = [disk.at("vault")];
        let links = ["../other/page.adoc", "../other/page.html"].map(str::to_owned);
        let found = destination(&roots, Some(0), &links, &[]).unwrap();
        assert_eq!(
            (found.exists, found.path),
            (true, disk.at("other/page.html"))
        );
        fs::remove_file(disk.at("other/page.html")).unwrap();
        let found = destination(&roots, Some(0), &links, &[]).unwrap();
        assert_eq!(
            (found.exists, found.path),
            (false, disk.at("other/page.adoc"))
        );
    }

    /// From a folder opened through a link, `..` goes above the real folder, but on
    /// Windows above the link: no path of this folder arrives there.
    #[test]
    fn a_folder_opened_by_a_link_names_only_what_it_reaches() {
        let disk = disk();
        link_dir(disk.at("vault/docs"), disk.at("door"));
        let found = disk.go(&["door"], &disk.at("other/secret.md"));
        assert_eq!(
            (found.inside, found.path),
            (false, disk.at("other/secret.md"))
        );
        let reached = found
            .place
            .map(|place| Path::new(&disk.at("door")).join(place.path));
        let read = reached.map(|path| fs::read_to_string(path).unwrap());
        let expected = (!cfg!(windows)).then(|| "other/secret.md".to_owned());
        assert_eq!(read, expected);
    }

    /// What `navigation.ts` reads.
    #[test]
    fn the_page_gets_these_names() {
        let disk = disk();
        let json = |link: &str| serde_json::to_value(disk.go(&["vault"], link)).unwrap();
        assert_eq!(
            [json("docs/note.md"), json("../other")],
            [
                serde_json::json!({
                    "path": disk.at("vault/docs/note.md"), "folder": false, "exists": true, "looked": true, "failed": false, "inside": true,
                    "place": { "root": 0, "path": "docs/note.md" }, "spelled": "docs/note.md",
                }),
                serde_json::json!({
                    "path": disk.at("other"), "folder": true, "exists": true, "looked": true, "failed": false, "inside": false,
                    "place": { "root": 0, "path": "../other" }, "spelled": null,
                }),
            ]
        );
    }

    #[test]
    fn with_no_folder_open_only_a_whole_path_leads_somewhere() {
        let disk = disk();
        let secret = disk.at("other/secret.md");
        let found = destination(&[], None, std::slice::from_ref(&secret), &[]).unwrap();
        assert_eq!(
            (found.inside, found.place, found.path),
            (false, None, secret)
        );
        assert_eq!(destination(&[], None, &["note.md".into()], &[]), None);
    }

    /// The system tells one folder by two names here, as one that ignores the
    /// case of the letters does.
    #[cfg(unix)]
    #[test]
    fn a_folder_is_told_by_what_it_is_and_not_by_its_letters() {
        let disk = disk();
        let vault = disk.at("vault");
        assert!(same_folder(
            Path::new(&vault),
            Path::new(&format!("{vault}/docs/.."))
        ));
        assert!(!same_folder(
            Path::new(&vault),
            Path::new(&disk.at("vault-2"))
        ));
    }

    /// Only where the system of the test ignores the case (macOS, Windows).
    #[test]
    fn letters_in_another_case_are_inside_where_the_system_ignores_them() {
        let disk = disk();
        let link = disk.at("VAULT/Docs/NOTE.md");
        let found = disk.go(&["vault"], &link);
        if fs::metadata(&link).is_ok() {
            assert_eq!(
                (found.inside, place(&found)),
                (true, some("0:docs/note.md"))
            );
        } else {
            assert_eq!((found.inside, found.exists), (false, false));
        }
    }

    /// The tab of a file that is only out of reach stays open.
    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_read_does_not_say_that_the_file_is_gone() {
        use std::os::unix::fs::PermissionsExt;
        let disk = disk();
        let allow = |mode| {
            fs::set_permissions(disk.at("vault/docs"), fs::Permissions::from_mode(mode)).unwrap();
        };
        let told = |link: &str| {
            let found = disk.go(&["vault"], link);
            (found.exists, found.failed)
        };
        allow(0o000);
        let closed = told("docs/note.md");
        allow(0o755);
        assert_eq!(closed, (false, true));
        assert_eq!(told("docs/note.md"), (true, false));
        assert_eq!(told("docs/gone.md"), (false, false));
        assert_eq!(told("docs/note.md/in-a-file.md"), (false, false));
    }

    #[test]
    fn only_nothing_there_counts_as_gone() {
        let is = |kind: ErrorKind| is_nothing(&io::Error::from(kind));
        assert!(is(ErrorKind::NotFound) && is(ErrorKind::NotADirectory));
        for kind in [
            ErrorKind::PermissionDenied,
            ErrorKind::TimedOut,
            ErrorKind::NotConnected,
            ErrorKind::HostUnreachable,
            ErrorKind::StaleNetworkFileHandle,
            ErrorKind::Other,
        ] {
            assert!(!is(kind), "{kind:?}");
        }
        #[cfg(windows)]
        for (code, nothing) in [(2, true), (3, true), (15, false), (53, false), (67, false)] {
            assert_eq!(is_nothing(&io::Error::from_raw_os_error(code)), nothing, "{code}");
        }
    }

    /// A pipe would hold who reads it.
    #[cfg(unix)]
    #[test]
    fn what_is_not_a_file_or_a_folder_is_not_there() {
        let disk = disk();
        let _socket = std::os::unix::net::UnixListener::bind(disk.at("other/s.md")).unwrap();
        assert!(!disk.go(&["vault"], "../other/s.md").exists);
    }

    #[cfg(windows)]
    #[test]
    fn a_server_or_a_drive_is_not_looked_at_before_the_answer() {
        let disk = disk();
        // From the start of the letters: the test below takes one from the end.
        let drive = ('G'..='Z')
            .find(|drive| fs::metadata(format!("{drive}:\\")).is_err())
            .unwrap();
        let (on_drive, on_drive_path) = (format!("{drive}:/note.md"), format!("{drive}:\\note.md"));
        let started = std::time::Instant::now();
        for (link, path) in [
            (
                "//server.invalid/share/note.md",
                r"\\server.invalid\share\note.md",
            ),
            (
                "//server.invalid/share/a/../note.md",
                r"\\server.invalid\share\note.md",
            ),
            (on_drive.as_str(), on_drive_path.as_str()),
        ] {
            let found = disk.go(&["vault"], link);
            assert_eq!(
                (found.inside, found.exists, found.looked, found.place),
                (false, false, false, None),
                "{link}"
            );
            assert_eq!(found.path, path);
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
        assert_eq!(volume(Path::new(r"\\?\C:\a")), volume(Path::new("c:/a")));
        assert_eq!(plain(Path::new(r"\\?\UNC\s\h\a")), Path::new(r"\\s\h\a"));
        assert_eq!(without_address_slash("/C:/a.md".into()), "C:/a.md");
    }

    /// A folder opened by a drive that is another name of it, as a mapped one.
    #[cfg(windows)]
    #[test]
    fn a_link_in_a_folder_opened_by_a_mapped_drive_is_inside() {
        struct Drive(String);
        impl Drop for Drive {
            fn drop(&mut self) {
                let _ = std::process::Command::new("subst")
                    .args([&self.0, "/D"])
                    .status();
            }
        }
        let disk = disk();
        let free = ('G'..='Z').rev().map(|letter| format!("{letter}:"));
        let drive = free
            .filter(|drive| fs::metadata(format!("{drive}\\")).is_err())
            .find(|drive| {
                let made = std::process::Command::new("subst")
                    .args([drive, &disk.top.to_str().unwrap().to_owned()])
                    .status();
                made.is_ok_and(|status| status.success())
            })
            .map(Drive)
            .unwrap();
        let root = format!("{}\\vault", drive.0);
        assert_ne!(volume(Path::new(&root)), volume(&disk.top));
        let whole = format!("{}/vault/docs/note.md", drive.0);
        for link in ["docs/note.md", whole.as_str()] {
            let found = destination(&[root.clone()], Some(0), &[link.to_owned()], &[]).unwrap();
            assert_eq!(
                (found.inside, found.exists, place(&found)),
                (true, true, some("0:docs/note.md")),
                "{link}"
            );
        }
        let found = destination(&[root], Some(0), &["../other/secret.md".to_owned()], &[]).unwrap();
        assert_eq!((found.inside, found.exists), (false, true));
    }
}
