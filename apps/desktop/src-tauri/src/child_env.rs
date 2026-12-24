//! The environment of the programs this app starts.
//!
//! Inside the AppImage the launcher (`AppRun`, its hooks and `AppRun.wrapped`)
//! exports variables that point into the package, and the app and WebKit need
//! them. A program of the person must not get them: `PYTHONHOME` breaks the
//! system's Python, and the empty entry the launcher leaves at the end of
//! `LD_LIBRARY_PATH` means "the current folder", so a program started in a
//! hostile folder would load the libraries it finds there.
//!
//! So every program is started from [`command`], which takes those values out,
//! and links go through [`open_link`]. The environment of the app itself never
//! changes. Outside the AppImage nothing is taken out.
//!
//! The rule goes by value, not by name: what points into the package leaves.
//! [`REPLACED`](linux::REPLACED) lists the few values that say nothing about
//! where they came from.

use std::ffi::{OsStr, OsString};
use std::process::Command;

/// A command that gets the person's environment. What the caller sets on it
/// afterwards wins.
pub(crate) fn command(program: impl AsRef<OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(target_os = "linux")]
    for (name, value) in linux::changes() {
        match value {
            Some(value) => command.env(name, value),
            None => command.env_remove(name),
        };
    }
    command
}

/// The variable as the programs started by [`command`] get it.
pub(crate) fn var_os(name: &str) -> Option<OsString> {
    #[cfg(target_os = "linux")]
    if let Some((_, value)) = linux::changes().into_iter().find(|(n, _)| n == name) {
        return value;
    }
    std::env::var_os(name)
}

/// Open a link with the program the system chose for it, giving that program
/// the person's environment. `None` outside the AppImage: there is nothing to
/// take out, and the opener plugin does it.
pub(crate) fn open_link(url: &str) -> Option<std::io::Result<()>> {
    #[cfg(target_os = "linux")]
    return in_appimage().then(|| linux::open_link(url));
    #[cfg(not(target_os = "linux"))]
    {
        let _ = url;
        None
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn in_appimage() -> bool {
    linux::package().is_some()
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::sync::OnceLock;

    /// Values the package sets that do not point into it. Each leaves when the
    /// variable next to it does point into the package, which proves that the
    /// same part of the launcher ran.
    pub(super) const REPLACED: &[(&str, &str)] = &[
        // The runtime of the AppImage sets the four together. `ARGV0` changes
        // the name zsh gives to the programs it starts.
        ("APPIMAGE", "APPDIR"),
        ("ARGV0", "APPDIR"),
        ("OWD", "APPDIR"),
        // The GTK hook overwrites the person's theme.
        ("GTK_THEME", "GTK_DATA_PREFIX"),
        ("PYTHONDONTWRITEBYTECODE", "PYTHONHOME"),
        // `AppRun.wrapped` puts the person's `QT_PLUGIN_PATH` after its own
        // folder in these two, instead of the value they had.
        ("GST_PLUGIN_SYSTEM_PATH", "GST_PLUGIN_SYSTEM_PATH"),
        ("GST_PLUGIN_SYSTEM_PATH_1_0", "GST_PLUGIN_SYSTEM_PATH_1_0"),
    ];

    type Variable = (OsString, OsString);

    /// The unpacked or mounted AppImage this program runs from.
    pub(super) struct Package {
        /// Its folder, and the same folder as `APPDIR` spells it.
        roots: Vec<PathBuf>,
    }

    pub(super) fn package() -> Option<&'static Package> {
        static PACKAGE: OnceLock<Option<Package>> = OnceLock::new();
        PACKAGE
            .get_or_init(|| {
                Package::of(
                    &std::env::current_exe().ok()?,
                    std::env::var_os("APPDIR").as_deref(),
                )
            })
            .as_ref()
    }

    /// What changes for a program: the new value, or `None` to remove it.
    pub(super) fn changes() -> Vec<(OsString, Option<OsString>)> {
        let Some(package) = package() else {
            return Vec::new();
        };
        package.changes(&std::env::vars_os().collect::<Vec<_>>())
    }

    impl Package {
        /// The place of the program decides. `APPDIR` cannot: a program started
        /// from another AppImage, a terminal for example, inherits it.
        pub(super) fn of(exe: &Path, appdir: Option<&OsStr>) -> Option<Self> {
            let root = exe.parent()?.parent()?.parent()?;
            let packaged = exe.parent()? == root.join("usr/bin")
                && root.parent().is_some()
                && root.join("AppRun").is_file();
            if !packaged {
                return None;
            }
            let mut roots = vec![root.to_path_buf()];
            if let Some(appdir) = appdir.map(Path::new) {
                if appdir != root && appdir.canonicalize().is_ok_and(|real| real == root) {
                    roots.push(appdir.to_path_buf());
                }
            }
            Some(Self { roots })
        }

        fn owns(&self, entry: &Path) -> bool {
            self.roots
                .iter()
                .any(|root| entry.starts_with(root) || is_earlier_run(entry, root))
        }

        fn points_inside(&self, value: &OsStr) -> bool {
            std::env::split_paths(value).any(|entry| self.owns(&entry))
        }

        pub(super) fn changes(&self, vars: &[Variable]) -> Vec<(OsString, Option<OsString>)> {
            let set_by_package = |name: &str| {
                vars.iter()
                    .any(|(n, value)| n == name && self.points_inside(value))
            };
            vars.iter()
                .filter_map(|(name, value)| {
                    let replaced = REPLACED
                        .iter()
                        .any(|(gone, proof)| name == gone && set_by_package(proof));
                    if replaced {
                        return Some((name.clone(), None));
                    }
                    self.points_inside(value)
                        .then(|| (name.clone(), self.rest(name, value)))
                })
                .collect()
        }

        /// The list without the entries of the package. The launcher writes
        /// `<its entries>:<the value it found>`, so what is left is that value,
        /// and it is empty when there was none.
        fn rest(&self, name: &OsStr, value: &OsStr) -> Option<OsString> {
            let mut after_package = false;
            let kept: Vec<PathBuf> = std::env::split_paths(value)
                .filter(|entry| {
                    // The GTK hook writes `$APPDIR/usr/share:/usr/share:`. With
                    // that second entry left alone in the list, a program would
                    // stop looking in /usr/local/share, which is in the default.
                    let of_hook = after_package
                        && name == "XDG_DATA_DIRS"
                        && entry.as_os_str() == "/usr/share";
                    after_package = self.owns(entry);
                    !after_package && !of_hook
                })
                .collect();
            // No entry has a `:`, they come from a split.
            std::env::join_paths(kept)
                .ok()
                .filter(|rest| !rest.is_empty())
        }
    }

    /// Whether `entry` is in the folder an earlier run of this AppImage had.
    /// After an update the app starts itself again and hands over its variables,
    /// while the new run gets a new folder. The runtime names it
    /// `.mount_<start of the file name><6 random characters>`, or
    /// `appimage_extracted_<hash>` where it cannot mount. Anyone could create
    /// the old folder again once it is gone.
    fn is_earlier_run(entry: &Path, root: &Path) -> bool {
        let (Some(parent), Some(name)) = (root.parent(), root.file_name()) else {
            return false;
        };
        let name = name.as_bytes();
        let start = if name.starts_with(b".mount_") && name.len() > b".mount_".len() + 6 {
            &name[..name.len() - 6]
        } else if name.starts_with(b"appimage_extracted_") {
            b"appimage_extracted_"
        } else {
            return false;
        };
        entry
            .strip_prefix(parent)
            .ok()
            .and_then(|inside| inside.components().next())
            .is_some_and(|folder| {
                let folder = folder.as_os_str().as_bytes();
                folder.len() == name.len() && folder.starts_with(start)
            })
    }

    /// The programs that the crate `open` tries for the opener plugin, in the
    /// same order. `wslview` exists on WSL only.
    const OPENERS: &[(&str, &[&str])] = &[
        ("wslview", &[]),
        ("xdg-open", &[]),
        ("gio", &["open"]),
        ("gnome-open", &[]),
        ("kde-open", &[]),
    ];

    pub(super) fn open_link(url: &str) -> std::io::Result<()> {
        let mut result = Err(std::io::ErrorKind::NotFound.into());
        for (program, args) in OPENERS {
            result = start_detached(command(program).args(*args).arg(url));
            if result.is_ok() {
                break;
            }
        }
        result
    }

    /// Start a program that outlives the app, as the crate `open` does: in its
    /// own session, and as the child of nobody.
    fn start_detached(command: &mut Command) -> std::io::Result<()> {
        use std::os::unix::process::CommandExt;
        use std::process::Stdio;
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // SAFETY: only async-signal-safe calls between the fork and the exec.
        unsafe {
            command.pre_exec(|| match libc::fork() {
                -1 => Err(std::io::Error::last_os_error()),
                0 if libc::setsid() == -1 => Err(std::io::Error::last_os_error()),
                0 => Ok(()),
                _ => libc::_exit(0),
            });
        }
        // The process in between ends at once; collect it.
        command.spawn()?.wait().map(drop)
    }
}

/// Runs a test of this crate as if it were the app inside the AppImage. The
/// test binary gets a second name in a folder with the layout of the package,
/// and starts with the variables the launcher exports, as measured in a
/// container with the published 0.26.1-11.
#[cfg(all(test, target_os = "linux"))]
pub(crate) mod testkit {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    /// Where the fake program is, for the test inside the package.
    pub const FAKE: &str = "MD_TEST_FAKE_PROGRAM";
    const PERSON_PATH: &str = "/usr/bin:/bin";

    /// What `AppRun` hands to the app, `{P}` being the package, for a person
    /// who has `PERSON` set.
    const LAUNCHER: &[(&str, &str)] = &[
        ("APPDIR", "{P}"),
        ("APPIMAGE", "/home/me/Markdraw.AppImage"),
        ("ARGV0", "./Markdraw.AppImage"),
        ("OWD", "/home/me"),
        (
            "GDK_PIXBUF_MODULE_FILE",
            "{P}//usr/lib/gdk-pixbuf-2.0/2.10.0/loaders.cache",
        ),
        ("GIO_MODULE_DIR", "{P}//usr/lib/gio/modules"),
        ("GI_TYPELIB_PATH", "{P}//usr/lib/girepository-1.0"),
        (
            "GSETTINGS_SCHEMA_DIR",
            "{P}/usr/share/glib-2.0/schemas/:{P}//usr/share/glib-2.0/schemas",
        ),
        (
            "GST_PLUGIN_SYSTEM_PATH",
            "{P}/usr/lib/gstreamer:/home/me/qt",
        ),
        (
            "GST_PLUGIN_SYSTEM_PATH_1_0",
            "{P}/usr/lib/gstreamer-1.0:/home/me/qt",
        ),
        ("GTK_DATA_PREFIX", "{P}"),
        ("GTK_EXE_PREFIX", "{P}//usr"),
        (
            "GTK_IM_MODULE_FILE",
            "{P}//usr/lib/gtk-3.0/3.0.0/immodules.cache",
        ),
        ("GTK_PATH", "{P}//usr/lib/gtk-3.0"),
        ("GTK_THEME", "Adwaita:light"),
        (
            "LD_LIBRARY_PATH",
            "{P}/usr/lib/:{P}/usr/lib/x86_64-linux-gnu/:{P}/lib64/:/home/me/lib",
        ),
        (
            "PATH",
            "{P}/usr/bin/:{P}/usr/sbin/:{P}/usr/games/:{P}/bin/:{P}/sbin/:/usr/bin:/bin",
        ),
        ("PERLLIB", "{P}/usr/share/perl5/:{P}/usr/lib/perl5/:"),
        ("PYTHONDONTWRITEBYTECODE", "1"),
        ("PYTHONHOME", "{P}/usr/"),
        ("PYTHONPATH", "{P}/usr/share/pyshared/:"),
        (
            "QT_PLUGIN_PATH",
            "{P}/usr/lib/qt4/plugins/:{P}/usr/lib/qt5/plugins/:/home/me/qt",
        ),
        (
            "XDG_DATA_DIRS",
            "{P}/usr/share/:{P}/usr/share:/usr/share:/home/me/share:/usr/share",
        ),
        ("MD_TEST_PERSON", "kept"),
    ];

    /// What the person had, and so what a program must get. `PATH` is apart:
    /// some commands add folders to it.
    const PERSON: &[(&str, &str)] = &[
        ("LD_LIBRARY_PATH", "/home/me/lib"),
        ("QT_PLUGIN_PATH", "/home/me/qt"),
        ("XDG_DATA_DIRS", "/home/me/share:/usr/share"),
        ("MD_TEST_PERSON", "kept"),
    ];

    pub struct FakeApp {
        folder: tempfile::TempDir,
        in_package: bool,
        env: Vec<(String, String)>,
    }

    impl FakeApp {
        /// The app inside the package.
        pub fn packaged() -> Self {
            Self::new(true)
        }

        /// The app outside the package, with the same variables: installed from
        /// the `.deb` and started by a program that is an AppImage.
        pub fn installed() -> Self {
            Self::new(false)
        }

        fn new(in_package: bool) -> Self {
            // Next to the test binary, for the hard link.
            let exe = std::env::current_exe().unwrap();
            let folder = tempfile::tempdir_in(exe.parent().unwrap()).unwrap();
            let app = Self {
                folder,
                in_package,
                env: Vec::new(),
            };
            std::fs::create_dir_all(app.package().join("usr/bin")).unwrap();
            std::fs::create_dir(app.programs()).unwrap();
            std::fs::write(app.package().join("AppRun"), "").unwrap();
            std::fs::hard_link(exe, app.package().join("usr/bin/markdraw")).unwrap();
            app
        }

        pub fn is_packaged(&self) -> bool {
            self.in_package
        }

        pub fn package(&self) -> PathBuf {
            self.folder.path().canonicalize().unwrap().join("package")
        }

        fn programs(&self) -> PathBuf {
            self.folder.path().canonicalize().unwrap().join("programs")
        }

        /// The app finds by name only the programs of [`Self::program`].
        pub fn finding_only_programs(self) -> Self {
            let path = self.programs().display().to_string();
            self.env("PATH", &path)
        }

        /// The app finds the programs of [`Self::program`] by name, first.
        pub fn finding_programs(self) -> Self {
            let (_, path) = LAUNCHER.iter().find(|(name, _)| *name == "PATH").unwrap();
            let path = path.replace("{P}", self.package().to_str().unwrap());
            let path = format!("{}:{path}", self.programs().display());
            self.env("PATH", &path)
        }

        pub fn env(mut self, name: &str, value: &str) -> Self {
            self.env.push((name.into(), value.into()));
            self
        }

        /// A program that writes its arguments and the variables of this kit,
        /// never the others, and then does `then`.
        pub fn program(&self, name: &str, then: &str) -> PathBuf {
            let path = self.programs().join(name);
            let names: Vec<_> = LAUNCHER.iter().map(|(name, _)| *name).collect();
            let script = format!(
                "#!/bin/sh\nPATH=/usr/bin:/bin\n{{ for a in \"$@\"; do echo \"arg:$a\"; done; \
                 tr '\\0' '\\n' < /proc/$$/environ | grep -E '^({})='; }} > \"$0.part\"\n\
                 mv \"$0.part\" \"$0.report\"\n{then}\n",
                names.join("|"),
            );
            // Written by another process: a test thread that forks while this
            // one has the file open for writing makes the kernel refuse to run it.
            let status = Command::new("/bin/sh")
                .args(["-c", "printf %s \"$1\" > \"$2\" && chmod 755 \"$2\"", "sh"])
                .arg(script)
                .arg(&path)
                .status()
                .unwrap();
            assert!(status.success());
            path
        }

        /// Run the ignored test `name` as the app, with `fake` as its program.
        pub fn run(&self, name: &str, fake: &Path) {
            let package = self.package();
            let exe = if self.in_package {
                package.join("usr/bin/markdraw")
            } else {
                std::env::current_exe().unwrap()
            };
            let mut command = Command::new(exe);
            command.args(["--exact", name, "--ignored", "--test-threads=1"]);
            for (name, value) in LAUNCHER {
                command.env(name, value.replace("{P}", package.to_str().unwrap()));
            }
            // No login shell of the person, unless the test names a fake one.
            command.env("SHELL", "/bin/false");
            command.env(FAKE, fake).envs(self.env.iter().cloned());
            let out = command.output().unwrap();
            let log = String::from_utf8_lossy(&out.stdout);
            // `--exact` naming nothing would run 0 tests and still exit 0.
            assert!(
                out.status.success() && log.contains("1 passed"),
                "{name} failed: {log}\n{}",
                String::from_utf8_lossy(&out.stderr)
            );
        }

        /// What `program` got: its arguments and its variables. It may still be
        /// starting, a link is opened by a detached program.
        pub fn report(&self, program: &Path) -> (Vec<String>, BTreeMap<String, String>) {
            let report = program.with_extension("report");
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while !report.exists() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "{program:?} did not run"
                );
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            let mut args = Vec::new();
            let mut vars = BTreeMap::new();
            for line in std::fs::read_to_string(report).unwrap().lines() {
                match line.strip_prefix("arg:") {
                    Some(arg) => args.push(arg.to_string()),
                    None => {
                        let (name, value) = line.split_once('=').unwrap();
                        vars.insert(name.to_string(), value.to_string());
                    }
                }
            }
            (args, vars)
        }

        /// The program got what the person had, and nothing of the package.
        pub fn assert_person_environment(&self, program: &Path) {
            let (_, mut vars) = self.report(program);
            let path = vars.remove("PATH").expect("PATH");
            let folders: Vec<_> = std::env::split_paths(&path).collect();
            for folder in &folders {
                assert!(!folder.starts_with(self.package()), "{folder:?} in PATH");
                assert!(!folder.as_os_str().is_empty(), "empty entry in PATH");
            }
            for folder in std::env::split_paths(PERSON_PATH) {
                assert!(folders.contains(&folder), "{folder:?} is not in PATH");
            }
            let person: BTreeMap<_, _> = PERSON
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect();
            assert_eq!(vars, person);
        }

        /// The program got every variable as the app has it. `PATH` is not
        /// compared: some commands add folders to it.
        pub fn assert_same_environment(&self, program: &Path) {
            let (_, mut vars) = self.report(program);
            let path = vars.remove("PATH").expect("PATH");
            let package = self.package();
            assert!(path.contains(&*package.join("usr/games/").to_string_lossy()));
            let all: BTreeMap<_, _> = LAUNCHER
                .iter()
                .filter(|(name, _)| *name != "PATH")
                .map(|(name, value)| {
                    let value = value.replace("{P}", package.to_str().unwrap());
                    (name.to_string(), value)
                })
                .collect();
            assert_eq!(vars, all);
        }
    }

    /// Inside the test that runs as the app: the program to start.
    pub fn fake_program() -> String {
        std::env::var(FAKE).expect("runs only as the app of a FakeApp")
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::linux::Package;
    use super::testkit::{fake_program, FakeApp};
    use super::*;
    use std::path::{Path, PathBuf};

    /// A folder with the layout of the package.
    fn package_in(parent: &Path, name: &str) -> PathBuf {
        let root = parent.canonicalize().unwrap().join(name);
        std::fs::create_dir_all(root.join("usr/bin")).unwrap();
        std::fs::write(root.join("AppRun"), "").unwrap();
        root
    }

    /// What a program gets for `name`, with `{P}` being the package `mount`.
    fn cleaned_in(mount: &str, vars: &[(&str, &str)], name: &str) -> Option<String> {
        let parent = tempfile::tempdir().unwrap();
        let root = package_in(parent.path(), mount);
        let package = Package::of(&root.join("usr/bin/markdraw"), None).expect("a package");
        let vars: Vec<(OsString, OsString)> = vars
            .iter()
            .map(|(name, value)| {
                let value = value
                    .replace("{P}", root.to_str().unwrap())
                    .replace("{T}", root.parent().unwrap().to_str().unwrap());
                (name.into(), value.into())
            })
            .collect();
        let change = package.changes(&vars).into_iter().find(|(n, _)| n == name);
        let value = match change {
            Some((_, value)) => value,
            None => vars.into_iter().find(|(n, _)| n == name).map(|(_, v)| v),
        };
        value.map(|value| value.into_string().unwrap())
    }

    fn cleaned(name: &str, value: &str) -> Option<String> {
        cleaned_in(".mount_MarkdrAb12Cd", &[(name, value)], name)
    }

    #[test]
    fn a_list_that_only_the_package_wrote_leaves_with_its_empty_entry() {
        // The empty entry means the current folder to the loader and to Python.
        assert_eq!(cleaned("LD_LIBRARY_PATH", "{P}/usr/lib/:{P}/lib64/:"), None);
        assert_eq!(cleaned("PYTHONPATH", "{P}/usr/share/pyshared/:"), None);
        // The value the package has when its hook sets the list.
        assert_eq!(
            cleaned(
                "LD_LIBRARY_PATH",
                "{P}/usr/lib/:{P}/lib64/:{P}/usr/lib:{P}/usr/markdraw-fallback/libGLESv2.so.2"
            ),
            None
        );
    }

    #[test]
    fn the_entries_of_the_person_stay_in_order() {
        assert_eq!(
            cleaned("LD_LIBRARY_PATH", "{P}/usr/lib/:/home/me/b:/home/me/a"),
            Some("/home/me/b:/home/me/a".into())
        );
        // Around the package, and an empty entry of their own.
        assert_eq!(
            cleaned("LD_LIBRARY_PATH", "/home/me/b:{P}/usr/lib:/home/me/a:"),
            Some("/home/me/b:/home/me/a:".into())
        );
        // A folder whose name only begins like the package.
        let mine = cleaned("LD_LIBRARY_PATH", "{P}/lib:{P}-mine/lib").unwrap();
        assert!(mine.ends_with("/.mount_MarkdrAb12Cd-mine/lib"), "{mine}");
        assert!(!mine.contains(':'), "{mine}");
    }

    #[test]
    fn a_single_value_inside_the_package_leaves() {
        assert_eq!(cleaned("PYTHONHOME", "{P}/usr/"), None);
        assert_eq!(cleaned("GTK_EXE_PREFIX", "{P}//usr"), None);
        assert_eq!(cleaned("ANY_NEW_NAME", "{P}"), None);
    }

    #[test]
    fn a_variable_that_does_not_name_the_package_stays() {
        for value in [
            "",
            ":",
            "/a::b",
            "http://127.0.0.1:8080",
            "Adwaita:dark",
            "1",
        ] {
            for name in [
                "HTTPS_PROXY",
                "GTK_THEME",
                "PYTHONDONTWRITEBYTECODE",
                "ARGV0",
            ] {
                assert_eq!(cleaned(name, value).as_deref(), Some(value), "{name}");
            }
        }
    }

    #[test]
    fn the_data_folder_the_hook_adds_leaves_and_that_of_the_person_stays() {
        let hook = "{P}/usr/share/:{P}/usr/share:/usr/share:";
        // Unset again, so the default with /usr/local/share is back.
        assert_eq!(cleaned("XDG_DATA_DIRS", hook), None);
        assert_eq!(
            cleaned("XDG_DATA_DIRS", &format!("{hook}/usr/share:/home/me")),
            Some("/usr/share:/home/me".into())
        );
        // Only the hook of that variable adds it.
        assert_eq!(
            cleaned("OTHER", "{P}/x:/usr/share"),
            Some("/usr/share".into())
        );
    }

    #[test]
    fn a_value_the_package_replaced_leaves_only_with_its_proof() {
        for (name, value, proof, proof_value) in [
            ("APPIMAGE", "/home/me/M.AppImage", "APPDIR", "{P}"),
            ("ARGV0", "./M.AppImage", "APPDIR", "{P}"),
            ("OWD", "/home/me", "APPDIR", "{P}"),
            ("GTK_THEME", "Adwaita:light", "GTK_DATA_PREFIX", "{P}"),
            ("PYTHONDONTWRITEBYTECODE", "1", "PYTHONHOME", "{P}/usr/"),
        ] {
            let get = |proof_value| {
                let vars = [(name, value), (proof, proof_value)];
                cleaned_in(".mount_MarkdrAb12Cd", &vars, name)
            };
            assert_eq!(get(proof_value), None, "{name}");
            assert_eq!(get("/elsewhere").as_deref(), Some(value), "{name}");
        }
        // The launcher puts QT_PLUGIN_PATH of the person here.
        assert_eq!(
            cleaned("GST_PLUGIN_SYSTEM_PATH_1_0", "{P}/usr/lib/gst:/home/me/qt"),
            None
        );
        assert_eq!(
            cleaned("GST_PLUGIN_SYSTEM_PATH", "{P}/usr/lib/gst:/home/me/qt"),
            None
        );
    }

    #[test]
    fn the_folders_of_the_run_before_an_update_leave_too() {
        let value = "{P}/lib/:{T}/OLD/lib/:/home/me/lib";
        for (mount, old, other) in [
            (
                ".mount_MarkdrAb12Cd",
                ".mount_MarkdrZz99Yy",
                ".mount_kitty-Zz99Yy",
            ),
            (
                "appimage_extracted_0123456789abcdef0123456789abcdef",
                "appimage_extracted_ffffffffffffffffffffffffffffffff",
                "appimage_extracted_mine",
            ),
            // An unpacked AppImage has no such name to go by.
            ("squashfs-root", "squashfs-root", "squashfs-toor"),
        ] {
            let get = |folder| {
                let vars = [("LD_LIBRARY_PATH", &*value.replace("OLD", folder))];
                cleaned_in(mount, &vars, "LD_LIBRARY_PATH").unwrap()
            };
            assert_eq!(get(old), "/home/me/lib");
            assert!(get(other).ends_with(&format!("/{other}/lib/:/home/me/lib")));
        }
        // Nothing of the person: the empty entry leaves as well.
        let vars = [("LD_LIBRARY_PATH", "{P}/lib/:{T}/.mount_MarkdrZz99Yy/lib/:")];
        assert_eq!(
            cleaned_in(".mount_MarkdrAb12Cd", &vars, "LD_LIBRARY_PATH"),
            None
        );
    }

    #[test]
    fn a_package_reached_through_a_link_is_the_same_package() {
        let parent = tempfile::tempdir().unwrap();
        let root = package_in(parent.path(), "real");
        let link = root.with_file_name("link");
        crate::test_links::link_dir(&root, &link);
        let vars = [(
            OsString::from("GTK_PATH"),
            link.join("usr/lib").into_os_string(),
        )];
        let changes = |appdir: Option<&OsStr>| {
            Package::of(&root.join("usr/bin/markdraw"), appdir)
                .unwrap()
                .changes(&vars)
        };
        assert_eq!(changes(Some(link.as_os_str())), [("GTK_PATH".into(), None)]);
        // `APPDIR` of another AppImage does not make its folder ours.
        let other = package_in(parent.path(), "other");
        let theirs = [(OsString::from("X"), other.join("lib").into_os_string())];
        let package = Package::of(&root.join("usr/bin/markdraw"), Some(other.as_os_str()));
        assert!(package.unwrap().changes(&theirs).is_empty());
    }

    #[test]
    fn only_a_program_inside_the_package_is_the_appimage() {
        let parent = tempfile::tempdir().unwrap();
        let root = package_in(parent.path(), "package");
        let appdir = Some(root.as_os_str());
        assert!(Package::of(&root.join("usr/bin/markdraw"), None).is_some());
        // Installed, and started from a program that is an AppImage.
        assert!(Package::of(Path::new("/usr/bin/markdraw"), appdir).is_none());
        // Built from the source, inside a folder that has an `AppRun`.
        assert!(Package::of(&root.join("target/debug/markdraw"), appdir).is_none());
        std::fs::remove_file(root.join("AppRun")).unwrap();
        assert!(Package::of(&root.join("usr/bin/markdraw"), appdir).is_none());
    }

    #[test]
    #[ignore = "runs as the app of the tests below"]
    fn start_the_fake_program() {
        assert!(command(fake_program()).status().unwrap().success());
        assert_eq!(var_os("MD_TEST_PERSON").unwrap(), "kept");
        assert_eq!(var_os("PYTHONHOME").is_none(), in_appimage());
        assert_eq!(var_os("MD_TEST_UNSET"), None);
    }
    const START: &str = "child_env::tests::start_the_fake_program";

    #[test]
    fn a_program_of_the_appimage_gets_the_environment_of_the_person() {
        let app = FakeApp::packaged();
        let program = app.program("tool", "");
        app.run(START, &program);
        app.assert_person_environment(&program);
    }

    #[test]
    fn a_program_of_an_installed_app_gets_everything() {
        let app = FakeApp::installed();
        let program = app.program("tool", "");
        app.run(START, &program);
        app.assert_same_environment(&program);
    }
}

/// On every system: no program starts around [`command`].
#[cfg(test)]
mod every_program {
    use std::path::{Path, PathBuf};

    /// Ways to start a program without going through this module.
    const STARTS: &[&str] = &[
        "Command::new",
        "Command as",
        "Command::{",
        ".opener()",
        "tauri_plugin_opener::init",
        "tauri_plugin_opener::open_",
        "posix_spawn",
        "libc::exec",
    ];

    /// The code without its tests. `cargo fmt` closes a module at the column
    /// where it opens. The second value has the names of the test files.
    fn without_tests(code: &str) -> (Vec<&str>, Vec<String>) {
        let (mut kept, mut files) = (Vec::new(), Vec::new());
        let mut lines = code.lines();
        while let Some(line) = lines.next() {
            if !(line.starts_with("#[cfg(test)]") || line.starts_with("#[cfg(all(test")) {
                kept.push(line);
                continue;
            }
            let item = lines.by_ref().find(|line| !line.starts_with("#["));
            let item = item.expect("an item after the attribute");
            if let Some(file) = item
                .rsplit_once("mod ")
                .and_then(|(_, m)| m.strip_suffix(';'))
            {
                files.push(file.to_string());
            } else if !item.ends_with(';') {
                assert!(lines.any(|line| line == "}"), "{item} has no end");
            }
        }
        (kept, files)
    }

    fn starts_in(code: &str) -> Vec<&str> {
        let (lines, _) = without_tests(code);
        lines
            .into_iter()
            .filter(|line| !line.trim_start().starts_with("//"))
            .filter(|line| STARTS.iter().any(|start| line.contains(start)))
            .map(str::trim)
            .collect()
    }

    fn sources(folder: &Path, found: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                sources(&path, found);
            } else if path.extension().is_some_and(|e| e == "rs") {
                found.push(path);
            }
        }
    }

    #[test]
    fn the_search_sees_code_after_a_test_module_and_skips_the_tests() {
        let code = "fn a() {\n    Command::new(1);\n}\n#[cfg(test)]\nmod t {\n    \
                    Command::new(2);\n}\n#[cfg(test)]\n#[allow(x)]\nmod file;\nfn b() {\n    \
                    // Command::new(3)\n    app.opener();\n}\n";
        assert_eq!(starts_in(code), ["Command::new(1);", "app.opener();"]);
        assert_eq!(without_tests(code).1, ["file"]);
    }

    #[test]
    fn every_program_starts_from_child_env() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        sources(&root, &mut files);
        let read = |path: &PathBuf| std::fs::read_to_string(path).unwrap();
        let mut tests = Vec::new();
        for path in &files {
            let stem = path.file_stem().unwrap().to_str().unwrap();
            let folder = match stem {
                "lib" | "main" | "mod" => path.parent().unwrap().to_path_buf(),
                _ => path.with_extension(""),
            };
            for name in without_tests(&read(path)).1 {
                tests.push(folder.join(format!("{name}.rs")));
            }
        }
        let mut found = Vec::new();
        for path in files.iter().filter(|path| !tests.contains(path)) {
            let name = path.strip_prefix(&root).unwrap().display().to_string();
            for line in starts_in(&read(path)) {
                found.push(format!("{}: {line}", name.replace('\\', "/")));
            }
        }
        found.sort();
        assert_eq!(
            found,
            [
                // Outside the AppImage only, after `child_env::open_link`.
                "ai_mcp_oauth.rs: .opener()",
                "child_env.rs: let mut command = Command::new(program);",
                // Wrapped in the AppImage.
                "lib.rs: let plugin = tauri_plugin_opener::init();",
            ],
            "start the program with child_env::command, or the link with child_env::open_link"
        );
    }
}
