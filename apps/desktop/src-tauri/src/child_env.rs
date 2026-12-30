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
//!
//! On Linux a program also starts with no signal blocked, whichever thread starts it.

use std::ffi::{OsStr, OsString};
use std::process::Command;

/// A command that gets the person's environment, and no blocked signal. What the caller sets on it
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
    // The app blocks three signals in the thread that starts WebKit (`linux_quit.rs`),
    // and a program gets the mask of the thread that starts it.
    #[cfg(target_os = "linux")]
    // SAFETY: only async-signal-safe calls between the fork and the exec, on a set
    // that is plain data and lives through them.
    unsafe {
        use std::os::unix::process::CommandExt;
        command.pre_exec(|| {
            let mut none: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut none);
            match libc::sigprocmask(libc::SIG_SETMASK, &none, std::ptr::null_mut()) {
                0 => Ok(()),
                _ => Err(std::io::Error::last_os_error()),
            }
        });
    }
    command
}

/// For a program with no folder of its own: it starts in the home of the person,
/// when the system knows it, and not where the app is, which can be inside the
/// package. Not in [`command`], which also opens links.
pub(crate) fn start_at_home(command: &mut Command) {
    if let Some(home) = std::env::home_dir().filter(|home| !home.as_os_str().is_empty()) {
        command.current_dir(home);
    }
}

/// A program that is written with a folder (`tools/agent`) is of the folder where the
/// app is, also when it starts in another one. A name alone is found in `PATH`.
pub(crate) fn from_here(program: String) -> String {
    let path = std::path::Path::new(&program);
    if path.is_absolute() || path.components().count() < 2 {
        return program;
    }
    let absolute = std::path::absolute(&program).ok();
    let absolute = absolute.and_then(|path| path.into_os_string().into_string().ok());
    absolute.unwrap_or(program)
}

/// The home of the person as the variables of the system say it, for the tests.
#[cfg(test)]
pub(crate) fn home_in_the_variables() -> std::path::PathBuf {
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(name).unwrap().into()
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

/// Open a file with the program the system chose for it, giving that program
/// the person's environment. `None` outside the AppImage: there is nothing to
/// take out, and the opener plugin does it, as for a link.
pub(crate) fn open_file(path: &std::path::Path) -> Option<std::io::Result<()>> {
    #[cfg(target_os = "linux")]
    return in_appimage().then(|| linux::open_file(path));
    #[cfg(not(target_os = "linux"))]
    {
        let _ = path;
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
            let root = Self::root_of(exe).filter(|root| root.join("AppRun").is_file())?;
            let mut roots = vec![root.to_path_buf()];
            if let Some(appdir) = appdir.map(Path::new) {
                if appdir != root && appdir.canonicalize().is_ok_and(|real| real == root) {
                    roots.push(appdir.to_path_buf());
                }
            }
            Some(Self { roots })
        }

        /// The folder that has `usr/bin/<exe>`. Never `/`, where a program is
        /// installed and every folder of the person would be inside.
        pub(super) fn root_of(exe: &Path) -> Option<&Path> {
            let folder = exe.parent()?;
            let root = folder.parent()?.parent()?;
            (folder == root.join("usr/bin") && root.parent().is_some()).then_some(root)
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
    /// same order.
    pub(super) fn openers(wsl: bool) -> Vec<(&'static str, &'static [&'static str])> {
        let mut openers: Vec<(_, &[&str])> = vec![
            ("xdg-open", &[]),
            ("gio", &["open"]),
            ("gnome-open", &[]),
            ("kde-open", &[]),
        ];
        if wsl {
            openers.insert(0, ("wslview", &[]));
        }
        openers
    }

    /// Whether this is Linux inside Windows, by the rule of the crate `open`.
    fn is_wsl() -> bool {
        let says = |file: &str, word: &str| {
            std::fs::read_to_string(file).is_ok_and(|text| text.to_lowercase().contains(word))
        };
        (says("/proc/sys/kernel/osrelease", "microsoft") || says("/proc/version", "microsoft"))
            && !Path::new("/.dockerenv").exists()
            && !says("/proc/self/cgroup", "docker")
    }

    /// Open the link once: every place of `PATH` is tried in order for each
    /// opener, until one starts. A place that cannot run for this person is
    /// skipped before starting it — the standard library panics when a start
    /// fails and whoever started the app ignores `SIGCHLD`.
    pub(super) fn open_link(url: &str) -> std::io::Result<()> {
        open_arg(url)
    }

    /// Open a file with the default program, as a link. The argument is
    /// the path that was checked, passed as one argument, never through
    /// a shell.
    pub(super) fn open_file(path: &Path) -> std::io::Result<()> {
        open_arg(&path.to_string_lossy())
    }

    fn open_arg(argument: &str) -> std::io::Result<()> {
        let Some(path) = var_os("PATH") else {
            return Err(std::io::ErrorKind::NotFound.into());
        };
        let mut result = Err(std::io::ErrorKind::NotFound.into());
        'openers: for (program, args) in openers(is_wsl()) {
            for folder in
                std::env::split_paths(&path).filter(|folder| !folder.as_os_str().is_empty())
            {
                let candidate = folder.join(program);
                if !crate::cli_agent::is_executable(&candidate) {
                    continue;
                }
                result = start_detached(command(candidate).args(args).arg(argument));
                if result.is_ok() {
                    break 'openers;
                }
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
        // The process in between ends at once; collect it. The answer says
        // nothing about the program, and is an error when `SIGCHLD` is ignored.
        let _ = command.spawn()?.wait();
        Ok(())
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

        /// The programs folder, next to the package (never inside it).
        pub fn programs_dir(&self) -> PathBuf {
            self.programs()
        }

        /// The app finds by name only the programs of [`Self::program`].
        pub fn finding_only_programs(self) -> Self {
            let path = self.programs().display().to_string();
            self.env("PATH", &path)
        }

        /// The app finds only the given folders, in this order.
        pub fn finding_folders(self, folders: Vec<PathBuf>) -> Self {
            let path = std::env::join_paths(folders)
                .unwrap()
                .to_string_lossy()
                .into_owned();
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
            self.program_in_dir(&self.programs(), name, then)
        }

        /// The same, in `dir` instead of the programs folder.
        pub fn program_in_dir(&self, dir: &Path, name: &str, then: &str) -> PathBuf {
            let path = dir.join(name);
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
    fn the_root_of_the_system_is_never_the_package() {
        // Whether or not this system has a file `/AppRun`.
        assert_eq!(Package::root_of(Path::new("/usr/bin/markdraw")), None);
        assert_eq!(
            Package::root_of(Path::new("/x/usr/bin/markdraw")),
            Some(Path::new("/x"))
        );
    }

    #[test]
    fn wslview_is_for_windows_only() {
        let names = |wsl| {
            let openers = super::linux::openers(wsl).into_iter();
            openers.map(|(name, _)| name).collect::<Vec<_>>()
        };
        let linux = ["xdg-open", "gio", "gnome-open", "kde-open"];
        assert_eq!(names(false), linux);
        assert_eq!(names(true)[0], "wslview");
        assert_eq!(names(true)[1..], linux);
    }

    #[test]
    #[ignore = "runs as the app of the tests below"]
    fn open_a_link() {
        if std::env::var_os("MD_TEST_IGNORE_CHILDREN").is_some() {
            // As whoever starts the AppImage may leave it.
            // SAFETY: no handler; this process runs this test alone.
            unsafe { libc::signal(libc::SIGCHLD, libc::SIG_IGN) };
        }
        open_link("https://example.com/").unwrap().unwrap();
        // SAFETY: asks for any child and keeps no status.
        let child = unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
        let error = std::io::Error::last_os_error();
        assert_eq!((child, error.raw_os_error()), (-1, Some(libc::ECHILD)));
    }

    #[test]
    #[ignore = "runs as the app of the tests below"]
    fn open_a_file() {
        open_file(Path::new("/home/me/report.xlsx"))
            .unwrap()
            .unwrap();
    }

    #[test]
    fn a_file_opens_once_through_the_good_opener_with_the_person_environment() {
        let app = FakeApp::packaged().finding_programs();
        let program = app.program("xdg-open", "");
        app.run("child_env::tests::open_a_file", &program);
        let (args, _) = app.report(&program);
        assert_eq!(args, ["/home/me/report.xlsx"]);
        app.assert_person_environment(&program);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn open_file_is_none_outside_the_package() {
        if in_appimage() {
            return;
        }
        assert!(open_file(Path::new("/home/me/report.xlsx")).is_none());
    }

    /// Open a link in the app and return what the program `opened` got. The
    /// others in `present` are there too and must not run.
    fn link_opened_by(app: FakeApp, opened: &str, present: &[&str]) -> Vec<String> {
        let others: Vec<_> = present.iter().map(|name| app.program(name, "")).collect();
        let program = app.program(opened, "");
        app.run("child_env::tests::open_a_link", &program);
        let (args, _) = app.report(&program);
        for other in others {
            assert!(!other.with_extension("report").exists(), "{other:?} ran");
        }
        args
    }

    #[test]
    fn a_link_opens_once_and_leaves_no_child() {
        // `wslview` is there, and this is not Windows.
        let app = FakeApp::packaged().finding_programs();
        let args = link_opened_by(app, "xdg-open", &["wslview", "gio"]);
        assert_eq!(args, ["https://example.com/"]);
    }

    #[test]
    fn a_link_opens_once_when_the_signal_of_children_is_ignored() {
        let app = FakeApp::packaged()
            .finding_programs()
            .env("MD_TEST_IGNORE_CHILDREN", "1");
        let args = link_opened_by(app, "xdg-open", &["gio"]);
        assert_eq!(args, ["https://example.com/"]);
        // The first program is missing: no failed start, which would panic.
        let app = FakeApp::packaged()
            .finding_only_programs()
            .env("MD_TEST_IGNORE_CHILDREN", "1");
        let args = link_opened_by(app, "gio", &[]);
        assert_eq!(args, ["open", "https://example.com/"]);
    }

    /// Two folders, in `PATH` order: the first one holds `name` as a file
    /// this person cannot run (only another user's execute bit), the second
    /// holds the real program. Returns the good program, and the app.
    fn good_after_unrunnable(
        app: FakeApp,
        name: &str,
        ignore_children: bool,
    ) -> (FakeApp, PathBuf) {
        let first = app.programs_dir().join("first");
        let second = app.programs_dir().join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        let bad = first.join(name);
        std::fs::write(&bad, "not a program\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        // Root can run a file with any execute bit; for the person, only
        // their own bit counts, so root needs no execute bit at all.
        let mode = if unsafe { libc::getuid() } == 0 {
            0o000
        } else {
            0o001
        };
        std::fs::set_permissions(&bad, std::fs::Permissions::from_mode(mode)).unwrap();
        let good = app.program_in_dir(&second, name, "");
        let mut app = app.finding_folders(vec![first, second]);
        if ignore_children {
            app = app.env("MD_TEST_IGNORE_CHILDREN", "1");
        }
        (app, good)
    }

    #[test]
    fn a_link_uses_the_good_opener_after_the_unrunnable_first_in_path() {
        let (app, good) = good_after_unrunnable(FakeApp::packaged(), "xdg-open", false);
        app.run("child_env::tests::open_a_link", &good);
        let (args, _) = app.report(&good);
        assert_eq!(args, ["https://example.com/"]);
    }

    #[test]
    fn an_unrunnable_first_opener_does_not_end_the_app_when_children_are_ignored() {
        let (app, good) = good_after_unrunnable(FakeApp::packaged(), "xdg-open", true);
        app.run("child_env::tests::open_a_link", &good);
        let (args, _) = app.report(&good);
        assert_eq!(args, ["https://example.com/"]);
    }

    #[test]
    fn a_link_uses_the_good_opener_after_a_broken_first_in_path() {
        use std::os::unix::fs::PermissionsExt;
        let (app, good) = good_after_unrunnable(FakeApp::packaged(), "xdg-open", false);
        // This person can run it, but its interpreter is not there: the start
        // fails, and the next place of `PATH` is tried.
        let broken = app.programs_dir().join("first/xdg-open");
        std::fs::set_permissions(&broken, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(&broken, "#!/no/such/interpreter\n").unwrap();
        app.run("child_env::tests::open_a_link", &good);
        let (args, _) = app.report(&good);
        assert_eq!(args, ["https://example.com/"]);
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

    /// From a thread as the one that starts WebKit (`linux_quit.rs`).
    #[test]
    fn a_program_starts_with_no_signal_blocked() {
        let blocked_in = |mut command: Command| {
            let out = command.args(["SigBlk", "/proc/self/status"]).output();
            let out = String::from_utf8(out.unwrap().stdout).unwrap();
            let mask = out.strip_prefix("SigBlk:").unwrap().trim();
            u64::from_str_radix(mask, 16).unwrap()
        };
        let masks = std::thread::spawn(move || {
            // SAFETY: plain data, made here; the mask is of this thread only.
            unsafe {
                let mut signals: libc::sigset_t = std::mem::zeroed();
                for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
                    libc::sigaddset(&mut signals, signal);
                }
                libc::pthread_sigmask(libc::SIG_BLOCK, &signals, std::ptr::null_mut());
            }
            (
                blocked_in(Command::new("grep")),
                blocked_in(command("grep")),
            )
        });
        let (around, through) = masks.join().unwrap();
        // Bit 0 is signal 1: SIGHUP 1, SIGINT 2, SIGTERM 15.
        assert_eq!(around & 0x4003, 0x4003, "this proves nothing: {around:x}");
        assert_eq!(through, 0, "{through:x}");
    }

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
pub(crate) mod every_program {
    use std::path::{Path, PathBuf};

    /// Ways to start a program without going through this module, over the
    /// whole text, so that a line break does not hide one.
    const STARTS: &[&str] = &[
        // The type, an alias of it, and its functions brought in by name.
        r"\bCommand\s*>?\s*::\s*(new\b|\{|\*)",
        r"\bCommand\s+as\b",
        r"\btype\s+\w+\s*=[^;]*\bCommand\b",
        // The opener plugin, and GTK opening a link.
        r"\bopener\s*\(\s*\)",
        r"\bOpenerExt\s*::\s*opener\b",
        r"\btauri_plugin_opener\s*(::\s*(init|open_\w+|Builder|\{|\*)|as\b)",
        r"\b(launch_default\w*|launch_uris\w*|show_uri\w*)",
        // The C library.
        r"\b(posix_spawnp?|execlp?|execle|execvp?e?|fexecve|execveat)\b",
    ];

    /// Consume the lines of an item that started on `first`, through the
    /// line that ends it. Brackets inside a string or raw string do not
    /// count, so a text of many lines ends at its closing quote, not at a
    /// `;` or `}` inside the text.
    fn item_ends_after<'a>(first: &str, lines: &mut impl Iterator<Item = &'a str>) -> bool {
        struct Scanner {
            in_string: bool,
            escaped: bool,
            raw_hashes: Option<usize>,
            braces: i32,
            parens: i32,
            brackets: i32,
        }
        impl Scanner {
            fn scan(&mut self, line: &str) {
                let chars: Vec<char> = line.chars().collect();
                let mut i = 0;
                while i < chars.len() {
                    let c = chars[i];
                    if let Some(hashes) = self.raw_hashes {
                        let marks = chars[i + 1..].iter().take_while(|&&n| n == '#');
                        if c == '"' && marks.count() >= hashes {
                            self.raw_hashes = None;
                            i += 1 + hashes;
                            continue;
                        }
                        i += 1;
                        continue;
                    }
                    if self.in_string {
                        if self.escaped {
                            self.escaped = false;
                        } else if c == '\\' {
                            self.escaped = true;
                        } else if c == '"' {
                            self.in_string = false;
                        }
                        i += 1;
                        continue;
                    }
                    if c == '/' && chars.get(i + 1) == Some(&'/') {
                        break;
                    }
                    // A sign alone (`'{'`, `'\''`) is no bracket and no quote.
                    if c == '\'' {
                        let from = i + if chars.get(i + 1) == Some(&'\\') { 3 } else { 2 };
                        if chars.get(from) == Some(&'\'') {
                            i = from + 1;
                            continue;
                        }
                    }
                    if c == 'r' {
                        let mut hashes = 0;
                        while chars.get(i + 1 + hashes) == Some(&'#') {
                            hashes += 1;
                        }
                        if chars.get(i + 1 + hashes) == Some(&'"') {
                            self.raw_hashes = Some(hashes);
                            i += 2 + hashes;
                            continue;
                        }
                    }
                    match c {
                        '"' => self.in_string = true,
                        '{' => self.braces += 1,
                        '}' => self.braces -= 1,
                        '(' => self.parens += 1,
                        ')' => self.parens -= 1,
                        '[' => self.brackets += 1,
                        ']' => self.brackets -= 1,
                        _ => {}
                    }
                    i += 1;
                }
            }
            fn done(&self, line: &str) -> bool {
                self.raw_hashes.is_none()
                    && !self.in_string
                    && self.braces == 0
                    && self.parens == 0
                    && self.brackets == 0
                    && (line.trim_end().ends_with(';') || line.trim_end().ends_with('}'))
            }
        }
        let mut scanner = Scanner {
            in_string: false,
            escaped: false,
            raw_hashes: None,
            braces: 0,
            parens: 0,
            brackets: 0,
        };
        scanner.scan(first);
        if scanner.done(first) {
            return true;
        }
        for line in lines.by_ref() {
            scanner.scan(line);
            if scanner.done(line) {
                return true;
            }
        }
        false
    }

    /// The code without its tests. `cargo fmt` closes an item at the column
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
            } else if !item.ends_with([';', '}']) {
                // The item spans lines: a constant whose text does, a
                // function, a macro. A `;` or `}` inside its text does not
                // end it, and the next line is only its `;`.
                assert!(item_ends_after(item, &mut lines), "{item} has no end");
            }
        }
        (kept, files)
    }

    /// Each match of `patterns` in the code without its tests, without spaces.
    pub(crate) fn matches_in(code: &str, patterns: &[&str]) -> Vec<String> {
        let (mut lines, _) = without_tests(code);
        lines.retain(|line| !line.trim_start().starts_with("//"));
        let code = lines.join("\n");
        let mut found = Vec::new();
        for pattern in patterns {
            let pattern = regex::Regex::new(pattern).unwrap();
            found.extend(pattern.find_iter(&code).map(|text| {
                let words: Vec<_> = text.as_str().split_whitespace().collect();
                words.concat()
            }));
        }
        found
    }

    fn starts_in(code: &str) -> Vec<String> {
        matches_in(code, STARTS)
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
        assert_eq!(starts_in(code), ["Command::new", "opener()"]);
        assert_eq!(without_tests(code).1, ["file"]);
    }

    #[test]
    fn the_search_sees_code_after_a_test_constant_with_a_text_of_many_lines() {
        // The text holds a `;` and a `}` of its own: neither ends the item.
        let code = "#[cfg(test)]\nconst A: &str = \"first line;\nsecond line }\nthird line\";\n\
                    fn b() {\n    Command::new(1);\n}\n";
        assert_eq!(starts_in(code), ["Command::new"]);
        let code = "#[cfg(test)]\nconst A: &str = r#\"first;\nsecond }\"#;\nfn b() {\n    Command::new(1);\n}\n";
        assert_eq!(starts_in(code), ["Command::new"], "{code}");
        let code = "#[cfg(test)]\nconst A: &str = r#\"\n\"quoted\"\n\"#;\nfn b() {\n    Command::new(1);\n}\n";
        assert_eq!(starts_in(code), ["Command::new"], "{code}");
        let code = "#[cfg(test)]\nfn a() {\n    let b = ['{', '\"', '\\''];\n}\nfn b() {\n    Command::new(1);\n}\n";
        assert_eq!(starts_in(code), ["Command::new"], "{code}");
    }

    #[test]
    fn the_search_sees_code_after_any_test_item() {
        for item in [
            "const A: &[&str] = &[\n    \"a\",\n];",
            "const A: B = B {\n    c: 1,\n};",
            "const A: &str =\n    \"a long text\";",
            "const A: u8 = 1;",
            "fn a() {}",
            "fn a(\n    b: u8,\n) -> u8 {\n    b\n}",
            "thread_local!(\n    static A: u8 = 1;\n);",
        ] {
            let code = format!("#[cfg(test)]\n{item}\nfn b() {{\n    Command::new(1);\n}}\n");
            assert_eq!(starts_in(&code), ["Command::new"], "{item}");
        }
    }

    #[test]
    fn the_search_sees_every_form_of_a_start() {
        for start in [
            "std::process::Command::new(1)",
            "Command\n        ::new(1)",
            "Command::\n        new(1)",
            "<Command>::new(1)",
            "use std::process::Command as Other;",
            "type Other = std::process::Command;",
            "type Other =\n    tokio::process::Command;",
            "app\n        .opener()\n        .open_url(1)",
            "OpenerExt::opener(app)",
            "use tauri_plugin_opener::{open_url as other};",
            "use tauri_plugin_opener::open_path;",
            "use tauri_plugin_opener as other;",
            "gtk::gio::AppInfo::launch_default_for_uri(1)",
            "gtk::show_uri_on_window(1)",
            "use libc::{execvp};",
            "use libc::{\n    c_int, execve,\n};",
            "libc::posix_spawn(1)",
        ] {
            assert_eq!(starts_in(start).len(), 1, "{start}");
        }
        for other in [
            "use tokio::process::{Child, Command};",
            "Command::from(crate::child_env::command(1))",
            "fn a(command: &mut Command) {}",
            "use tauri_plugin_opener::OpenerExt;",
            "tauri_plugin_opener::Error::UnsupportedPlatform",
            "app.state::<Opener>().execute(1)",
        ] {
            assert!(starts_in(other).is_empty(), "{other}");
        }
    }

    /// The text that `search` finds in the code of the app, without its tests, each
    /// after the name of its file.
    pub(crate) fn found_in_the_app(search: impl Fn(&str) -> Vec<String>) -> Vec<String> {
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
            for text in search(&read(path)) {
                found.push(format!("{}: {text}", name.replace('\\', "/")));
            }
        }
        found.sort();
        found
    }

    #[test]
    fn every_program_starts_from_child_env() {
        let found = found_in_the_app(starts_in);
        assert_eq!(
            found,
            [
                // Outside the AppImage only, after `child_env::open_link`.
                "ai_mcp_oauth.rs: opener()",
                "child_env.rs: Command::new",
                // Wrapped in the AppImage.
                "lib.rs: tauri_plugin_opener::init",
                // Outside the AppImage only, after `child_env::open_file`.
                "open_default.rs: opener()",
            ],
            "start the program with child_env::command, or the link with child_env::open_link"
        );
    }
}
