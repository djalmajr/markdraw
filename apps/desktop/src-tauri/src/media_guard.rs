//! Keeps a document with audio or video from ending the page process on a
//! Linux without the GStreamer media plugins.
//!
//! WebKitGTK builds its media player around the `autoaudiosink` element and
//! aborts the whole web process when GStreamer cannot make it
//! (`RELEASE_ASSERT(audioSink)` in `MediaPlayerPrivateGStreamer`). That process
//! draws the window, so the app dies with any unsaved text. The element ships
//! in the "good" plugin set, which a default install can lack.
//!
//! When the element is missing, media is turned off in the WebKit settings of
//! every webview. The page and its frames then get no media element from markup
//! or `createElement`. WebKit's own `Audio` constructor does not ask the setting,
//! so a script puts another one in its place in every frame. When GStreamer
//! cannot answer, media stays on.

use std::ffi::{c_char, c_int, c_void, CStr, OsStr};
use std::path::Path;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::Runtime;

/// The element WebKit cannot live without.
const REQUIRED_ELEMENT: &CStr = c"autoaudiosink";
/// Already in the process: WebKitGTK links it.
const GSTREAMER: &CStr = c"libgstreamer-1.0.so.0";

/// Runs in every frame before any script of the page.
///
/// The app's own page learns that media is off; the preview reads the flag
/// (`packages/ui/src/lib/media-notice.ts`). `Audio` keeps working for scripts
/// that call it, as in a browser that cannot play the file.
const MEDIA_OFF_SCRIPT: &str = r#"
if (window.top === window) window.__MARKDRAW_MEDIA_OFF__ = true;
window.Audio = class Audio {
  constructor(url) {
    const audio = document.createElement("audio");
    if (url !== undefined) {
      audio.setAttribute("src", url);
      audio.src = url;
    }
    audio.play = () =>
      Promise.reject(new DOMException("Audio is off on this machine.", "NotSupportedError"));
    audio.pause = () => {};
    audio.load = () => {};
    audio.canPlayType = () => "";
    return audio;
  }
};
"#;

/// Tells the app's own page that the AppImage is running. It ships its own
/// GStreamer, with the basic plugins, and cannot load the ones of the system: when
/// its own do not start, the preview must not ask for a package to be installed.
const APPIMAGE_SCRIPT: &str =
    "if (window.top === window) window.__MARKDRAW_MEDIA_APPIMAGE__ = true;";

// WebKitGTK is linked through Tauri. Its `settings` property cannot be read, so
// the settings of a live webview only come from this function.
extern "C" {
    fn webkit_web_view_get_settings(web_view: *mut c_void) -> *mut c_void;
    fn webkit_settings_set_enable_media(settings: *mut c_void, enabled: c_int);
}

#[derive(Debug, PartialEq, Eq)]
enum LookupError {
    LibraryNotFound,
    SymbolNotFound,
    InitFailed,
}

/// Media is off only when GStreamer says that the element is missing.
fn media_enabled(lookup: impl FnOnce(&CStr) -> Result<bool, LookupError>) -> bool {
    lookup(REQUIRED_ELEMENT).unwrap_or(true)
}

/// Ask GStreamer whether it has a factory for `element`.
fn element_exists(library: &CStr, element: &CStr) -> Result<bool, LookupError> {
    type InitCheck = unsafe extern "C" fn(*mut c_int, *mut c_void, *mut c_void) -> c_int;
    type FactoryFind = unsafe extern "C" fn(*const c_char) -> *mut c_void;
    type Unref = unsafe extern "C" fn(*mut c_void);

    // SAFETY: `library` is a valid C string. The handle is never closed:
    // GStreamer cannot be unloaded once it has started.
    let handle = unsafe { libc::dlopen(library.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
    if handle.is_null() {
        return Err(LookupError::LibraryNotFound);
    }
    let symbol = |name: &CStr| {
        // SAFETY: the handle is open and `name` is a valid C string.
        let address = unsafe { libc::dlsym(handle, name.as_ptr()) };
        if address.is_null() {
            Err(LookupError::SymbolNotFound)
        } else {
            Ok(address)
        }
    };
    let init_check = symbol(c"gst_init_check")?;
    let factory_find = symbol(c"gst_element_factory_find")?;
    let unref = symbol(c"gst_object_unref")?;

    // SAFETY: the three types are the C signatures of these functions, stable
    // in the GStreamer 1.0 ABI. `gst_init_check` accepts null for all of its
    // arguments and may run more than once. The factory reference is ours.
    unsafe {
        let init_check = std::mem::transmute::<*mut c_void, InitCheck>(init_check);
        let factory_find = std::mem::transmute::<*mut c_void, FactoryFind>(factory_find);
        let unref = std::mem::transmute::<*mut c_void, Unref>(unref);
        if init_check(
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        ) == 0
        {
            return Err(LookupError::InitFailed);
        }
        let factory = factory_find(element.as_ptr());
        if factory.is_null() {
            return Ok(false);
        }
        unref(factory);
        Ok(true)
    }
}

/// Whether this program is the one inside the AppImage mounted at `appdir`. The
/// variable alone is not enough: a program started from another AppImage, a
/// terminal for example, inherits it. The folder can be named through a link: the
/// place that the link leads to counts too, when it has the start program of an
/// AppImage. Without that, a link to `/` would make every program one of it.
fn is_appimage(appdir: Option<&OsStr>, exe: &Path) -> bool {
    let Some(dir) = appdir.filter(|dir| !dir.is_empty()) else {
        return false;
    };
    exe.starts_with(dir)
        || std::fs::canonicalize(dir)
            .is_ok_and(|real| exe.starts_with(&real) && real.join("AppRun").exists())
}

/// Turn media off in every webview when this machine cannot play it. The hook
/// runs on the main thread right after the webview is made, before the main
/// loop can deliver any of its page, so no document gets there first.
pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    let appdir = std::env::var_os("APPDIR");
    let appimage = std::env::current_exe().is_ok_and(|exe| is_appimage(appdir.as_deref(), &exe));
    guard(
        media_enabled(|element| element_exists(GSTREAMER, element)),
        appimage,
    )
}

fn guard<R: Runtime>(media_enabled: bool, appimage: bool) -> TauriPlugin<R> {
    let builder = Builder::new("media-guard");
    if media_enabled {
        return builder.build();
    }
    crate::warning::warn("GStreamer has no autoaudiosink; audio and video are off");
    let script = if appimage {
        format!("{APPIMAGE_SCRIPT}{MEDIA_OFF_SCRIPT}")
    } else {
        MEDIA_OFF_SCRIPT.to_owned()
    };
    builder
        .js_init_script_on_all_frames(script)
        .on_webview_ready(|webview| {
            let disabled = webview.with_webview(|platform| {
                use gtk::glib::object::ObjectType;
                // SAFETY: the webview is alive, this is the main thread, and
                // WebKit owns the settings it returns.
                unsafe {
                    let settings = webkit_web_view_get_settings(platform.inner().as_ptr().cast());
                    webkit_settings_set_enable_media(settings, 0);
                }
            });
            if let Err(error) = disabled {
                crate::warning::warn(format!("Could not turn media off: {error}"));
            }
        })
        .build()
}

// These tests run on Linux only, like the whole module: WebView2 and WKWebView
// do not play media through GStreamer, and there is no AppImage elsewhere.
#[cfg(test)]
mod tests {
    use super::*;
    use tauri::plugin::Plugin;
    use tauri::test::MockRuntime;

    #[test]
    fn every_frame_gets_the_script_when_media_is_off() {
        let script = guard::<MockRuntime>(false, false)
            .initialization_script_2()
            .expect("media is off, so the page gets the script");
        assert!(!script.for_main_frame_only);
        assert!(script.script.contains("window.Audio = "));
    }

    #[test]
    fn no_frame_gets_a_script_when_media_is_on() {
        assert!(guard::<MockRuntime>(true, true)
            .initialization_script_2()
            .is_none());
    }

    #[test]
    fn only_the_appimage_tells_the_page_about_itself() {
        let script = |appimage| {
            guard::<MockRuntime>(false, appimage)
                .initialization_script_2()
                .expect("media is off, so the page gets the script")
                .script
        };
        assert!(script(true).contains(APPIMAGE_SCRIPT));
        assert!(script(true).contains(MEDIA_OFF_SCRIPT));
        assert!(!script(false).contains(APPIMAGE_SCRIPT));
    }

    #[test]
    fn the_appimage_is_known_by_its_own_folder() {
        let mounted = Some(OsStr::new("/tmp/.mount_Markdr"));
        let inside = Path::new("/tmp/.mount_Markdr/usr/bin/markdraw");
        assert!(is_appimage(mounted, inside));
        // Installed, and started from a program that is an AppImage.
        assert!(!is_appimage(mounted, Path::new("/usr/bin/markdraw")));
        assert!(!is_appimage(None, inside));
        assert!(!is_appimage(Some(OsStr::new("")), inside));
    }

    #[test]
    fn an_appimage_named_through_a_link_is_still_the_appimage() {
        let dirs = tempfile::tempdir().unwrap();
        let here = std::fs::canonicalize(dirs.path()).unwrap();
        let mounted = here.join(".mount_Markdr");
        std::fs::create_dir_all(mounted.join("usr/bin")).unwrap();
        std::fs::write(mounted.join("AppRun"), "").unwrap();
        // The mount named through a link: the value written differs, the place
        // is the same, and the program inside is the one of the AppImage.
        let link = here.join("app");
        std::os::unix::fs::symlink(&mounted, &link).unwrap();
        let inside = mounted.join("usr/bin/markdraw");
        assert!(is_appimage(Some(link.as_os_str()), &inside));
        assert!(!is_appimage(Some(link.as_os_str()), Path::new("/usr/bin/markdraw")));
        // A link to a place that is no AppImage does not make one of an installed program.
        let root = here.join("root");
        std::os::unix::fs::symlink("/", &root).unwrap();
        assert!(!is_appimage(Some(root.as_os_str()), Path::new("/usr/bin/markdraw")));
        // When the name cannot be resolved, the value as it is written answers.
        assert!(is_appimage(
            Some(OsStr::new("/gone/.mount_Markdr")),
            Path::new("/gone/.mount_Markdr/usr/bin/markdraw"),
        ));
    }

    #[test]
    fn media_stays_on_when_the_element_is_present() {
        assert!(media_enabled(|_| Ok(true)));
    }

    #[test]
    fn media_is_off_when_the_element_is_missing() {
        assert!(!media_enabled(|_| Ok(false)));
    }

    #[test]
    fn media_stays_on_when_the_library_is_not_found() {
        assert_eq!(
            element_exists(c"libmarkdraw-no-such-library.so.0", c"fakesink"),
            Err(LookupError::LibraryNotFound)
        );
        assert!(media_enabled(|element| element_exists(
            c"libmarkdraw-no-such-library.so.0",
            element
        )));
    }

    #[test]
    fn media_stays_on_when_the_lookup_fails() {
        assert!(media_enabled(|_| Err(LookupError::InitFailed)));
        // A library that opens but is not GStreamer.
        assert_eq!(
            element_exists(c"libc.so.6", c"fakesink"),
            Err(LookupError::SymbolNotFound)
        );
        assert!(media_enabled(|element| element_exists(
            c"libc.so.6",
            element
        )));
    }

    #[test]
    fn the_lookup_asks_for_the_element_webkit_needs() {
        let mut asked = None;
        media_enabled(|element| {
            asked = Some(element.to_owned());
            Ok(true)
        });
        assert_eq!(asked.as_deref(), Some(c"autoaudiosink"));
    }

    #[test]
    fn gstreamer_answers_for_a_known_and_an_unknown_element() {
        // `fakesink` is one of GStreamer's own core elements.
        // The library is always there: WebKitGTK, linked here, links it.
        assert_eq!(element_exists(GSTREAMER, c"fakesink"), Ok(true));
        assert_eq!(
            element_exists(GSTREAMER, c"markdraw-no-such-element"),
            Ok(false)
        );
    }
}
