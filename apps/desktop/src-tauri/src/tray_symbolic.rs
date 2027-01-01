//! The tray icon as a symbolic one, for the Omarchy bar.
//!
//! The bar shows an image as it is, so a black or white glyph can vanish on a
//! bar whose color does not follow the light/dark mode. It paints an icon with
//! its own text color when the published name ends in `-symbolic`. The name may
//! be the absolute path of a file, which then has no extension.
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::Path;

/// One color on a transparent background: only the alpha matters to the bar.
const ICON: &[u8] = include_bytes!("../icons/tray-symbolic.svg");
const FILE_NAME: &str = "markdraw_tray-symbolic";
const SYSTEM_OMARCHY: &str = "/usr/share/omarchy";

fn is_omarchy(omarchy_path: Option<&OsStr>, system: &Path) -> bool {
    let has_shell = |dir: &Path| dir.join("shell/shell.qml").is_file();
    omarchy_path
        .filter(|path| !path.is_empty())
        .is_some_and(|path| has_shell(Path::new(path)))
        || has_shell(system)
}

/// Write the icon under the runtime directory and return its path. The rename
/// keeps the bar from ever reading half a file.
fn write_icon(runtime_dir: Option<&OsStr>) -> Result<String, String> {
    let runtime_dir = runtime_dir
        .map(Path::new)
        .filter(|dir| dir.is_absolute())
        .ok_or("XDG_RUNTIME_DIR is not set to an absolute path")?;
    let dir = runtime_dir.join("tray-icon");
    let path = dir.join(FILE_NAME);
    // The bar puts the path in an image URL: `?` would hide the suffix and `%`
    // would change the path it opens.
    let name = path
        .to_str()
        .filter(|name| !name.contains(['?', '%']))
        .ok_or("the bar cannot open a path like XDG_RUNTIME_DIR")?
        .to_owned();
    let temporary = dir.join(format!(".{FILE_NAME}.{}", std::process::id()));
    fs::create_dir_all(&dir)
        .and_then(|()| fs::write(&temporary, ICON))
        .and_then(|()| fs::rename(&temporary, &path))
        .map_err(|error| {
            let _ = fs::remove_file(&temporary);
            format!("cannot write {name}: {error}")
        })?;
    Ok(name)
}

/// On Omarchy, write the icon and hand its path to `set_icon`. `false` when the
/// icon was not set, whatever the reason. Omarchy can be installed and another
/// desktop be in use: its bar runs in Hyprland only.
fn publish(
    in_hyprland: bool,
    omarchy_path: Option<&OsStr>,
    system: &Path,
    runtime_dir: Option<&OsStr>,
    set_icon: impl FnOnce(String) -> Result<(), String>,
) -> bool {
    if !in_hyprland || !is_omarchy(omarchy_path, system) {
        return false;
    }
    match write_icon(runtime_dir).and_then(set_icon) {
        Ok(()) => true,
        Err(reason) => {
            crate::warning::warn(format!("Markdraw keeps the regular tray icon: {reason}"));
            false
        }
    }
}

fn publish_in_session(
    var: impl Fn(&str) -> Option<OsString>,
    system: &Path,
    set_icon: impl FnOnce(String) -> Result<(), String>,
) -> bool {
    publish(
        crate::hyprland::socket_of(&var).is_some(),
        var("OMARCHY_PATH").as_deref(),
        system,
        var("XDG_RUNTIME_DIR").as_deref(),
        set_icon,
    )
}

/// Blocks on the main thread, so it must run outside of it.
pub fn show(app: &tauri::AppHandle, id: &str) -> bool {
    publish_in_session(
        |name| std::env::var_os(name),
        Path::new(SYSTEM_OMARCHY),
        |name| {
            let tray = app.tray_by_id(id).ok_or("the tray is gone")?;
            tray.with_inner_tray_icon(move |inner| {
                inner.set_native_icon(Some(tray_icon::NativeIcon::from_name(name)))
            })
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
        },
    )
}

// These tests run on Linux only, like the whole module: the Omarchy bar, which
// reads the icon by its path, exists nowhere else.
#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tempfile::{tempdir, TempDir};

    fn omarchy_dir() -> TempDir {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("shell")).unwrap();
        fs::write(dir.path().join("shell/shell.qml"), "").unwrap();
        dir
    }

    /// Run `publish` and return its answer with the names that reached the tray.
    fn run(
        omarchy_path: Option<&Path>,
        system: &Path,
        runtime_dir: Option<&Path>,
    ) -> (bool, Vec<String>) {
        let mut names = Vec::new();
        let answer = publish(
            true,
            omarchy_path.map(Path::as_os_str),
            system,
            runtime_dir.map(Path::as_os_str),
            |name| {
                names.push(name);
                Ok(())
            },
        );
        (answer, names)
    }

    fn files(dir: &Path) -> Vec<PathBuf> {
        let mut found: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        found.sort();
        found
    }

    /// The bar may read the file at any moment, so it is replaced as a whole.
    /// Mutation captured: writing straight to the final path would follow the
    /// link and overwrite the file behind it.
    #[test]
    fn replaces_the_file_instead_of_writing_into_it() {
        let runtime = tempdir().unwrap();
        let dir = runtime.path().join("tray-icon");
        fs::create_dir(&dir).unwrap();
        let other = runtime.path().join("other");
        fs::write(&other, "keep").unwrap();
        let path = dir.join(FILE_NAME);
        std::os::unix::fs::symlink(&other, &path).unwrap();

        write_icon(Some(runtime.path().as_os_str())).unwrap();

        assert_eq!(fs::read_to_string(&other).unwrap(), "keep");
        assert!(!fs::symlink_metadata(&path).unwrap().is_symlink());
        assert_eq!(fs::read(&path).unwrap(), ICON);
    }

    #[test]
    fn publishes_on_omarchy_only() {
        let (omarchy, other) = (omarchy_dir(), tempdir().unwrap());
        let cases = [
            ("variable valid", Some(omarchy.path()), other.path(), true),
            ("variable invalid", Some(other.path()), other.path(), false),
            (
                "variable invalid, system folder",
                Some(other.path()),
                omarchy.path(),
                true,
            ),
            ("variable empty", Some(Path::new("")), other.path(), false),
            ("unset, system folder", None, omarchy.path(), true),
            ("unset, no system folder", None, other.path(), false),
        ];
        for (case, variable, system, expected) in cases {
            let runtime = tempdir().unwrap();
            let (answer, names) = run(variable, system, Some(runtime.path()));
            assert_eq!(answer, expected, "{case}");
            assert_eq!(names.len(), usize::from(expected), "{case}");
            // Another desktop gets no file either.
            assert_eq!(files(runtime.path()).len(), usize::from(expected), "{case}");
        }
    }

    #[test]
    fn another_desktop_keeps_its_icon_with_omarchy_installed() {
        let omarchy = omarchy_dir();
        for (session, has_socket, expected) in [
            (Some("live"), true, true),
            (Some("ended"), false, false),
            (None, true, false),
        ] {
            let runtime = tempdir().unwrap();
            if has_socket {
                fs::create_dir_all(runtime.path().join("hypr/live")).unwrap();
                fs::write(runtime.path().join("hypr/live/.socket.sock"), "").unwrap();
            }
            let var = |name: &str| match name {
                "XDG_RUNTIME_DIR" => Some(runtime.path().into()),
                "OMARCHY_PATH" => Some(omarchy.path().into()),
                "HYPRLAND_INSTANCE_SIGNATURE" => session.map(OsString::from),
                _ => None,
            };
            let mut set = false;
            let answer = publish_in_session(var, omarchy.path(), |_| {
                set = true;
                Ok(())
            });
            assert_eq!((answer, set), (expected, expected), "{session:?}");
            let has_icon = runtime.path().join("tray-icon").exists();
            assert_eq!(has_icon, expected, "{session:?}");
        }
    }

    #[test]
    fn writes_the_icon_without_an_extension_and_leaves_no_temporary() {
        let (omarchy, runtime) = (omarchy_dir(), tempdir().unwrap());
        let expected = runtime.path().join("tray-icon/markdraw_tray-symbolic");

        // The second run replaces a file with other content.
        for _ in 0..2 {
            let (answer, names) = run(None, omarchy.path(), Some(runtime.path()));
            assert!(answer);
            assert_eq!(names, [expected.to_str().unwrap()]);
            assert_eq!(
                files(&runtime.path().join("tray-icon")),
                std::slice::from_ref(&expected)
            );
            let svg = fs::read_to_string(&expected).unwrap();
            assert!(svg.starts_with("<svg "), "{svg}");
            assert_eq!(svg.matches("fill=\"#FFFFFF\"").count(), 1);
            // Qt draws the mask of the brand file wrong.
            assert!(!svg.contains("<mask"));
            fs::write(&expected, "old").unwrap();
        }
    }

    #[test]
    fn a_failed_write_answers_false_and_sets_nothing() {
        let omarchy = omarchy_dir();

        let folder_is_a_file = tempdir().unwrap();
        fs::write(folder_is_a_file.path().join("tray-icon"), "").unwrap();
        let rename_fails = tempdir().unwrap();
        let taken = rename_fails.path().join("tray-icon/markdraw_tray-symbolic");
        fs::create_dir_all(taken.join("full")).unwrap();
        let odd = tempdir().unwrap();
        let (percent, query) = (odd.path().join("a%20b"), odd.path().join("a?b"));

        for runtime in [
            Some(folder_is_a_file.path()),
            Some(rename_fails.path()),
            Some(percent.as_path()),
            Some(query.as_path()),
            Some(Path::new("relative")),
            Some(Path::new("")),
            None,
        ] {
            let (answer, names) = run(None, omarchy.path(), runtime);
            assert!(!answer, "{runtime:?}");
            assert!(names.is_empty(), "{runtime:?}");
        }
        assert_eq!(files(&rename_fails.path().join("tray-icon")), [taken]);
    }

    #[test]
    fn a_tray_that_refuses_the_icon_answers_false() {
        let (omarchy, runtime) = (omarchy_dir(), tempdir().unwrap());
        let answer = publish(
            true,
            None,
            omarchy.path(),
            Some(runtime.path().as_os_str()),
            |_| Err("the tray is gone".into()),
        );
        assert!(!answer);
    }
}
