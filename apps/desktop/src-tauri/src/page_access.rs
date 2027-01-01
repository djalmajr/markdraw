//! Which pages may give commands to the app, and where its window may go.
//!
//! Three kinds of page meet in the window: the app, the drawing page (served by
//! the app, so the same origin) and the preview of an `.html` file, which is a
//! page of somebody else. Only the first two may give commands.
//!
//! ## Commands
//! Tauri asks each request where it comes from (`Webview::on_message`) and gives
//! no command, of the app or of a plugin, to a page from outside, because no
//! capability here has a `remote` part. What tells the two apart is the address,
//! so the preview has one that Tauri never takes for the app
//! (`html_preview::registered_name` and `html_preview::origin`). The tests below
//! ask through that same function. The address of a file of the computer has the
//! same care (`local_files.rs`).
//!
//! Tauri keeps a large message of a channel until a page collects it. `deliver`
//! hands each one to the page of the app instead, so none waits there.
//!
//! ## The window
//! Only the app opens in the window, whatever asks for another address. On
//! Windows the engine asks about the window alone. On Linux and macOS it asks
//! about each frame too, and does not say which one it is. On the Mac our
//! method of the delegate reads from the action which one asks
//! (`mac_navigation.rs`), and the window refuses a page from outside before it
//! opens. On Linux the window is watched apart, which takes the app out of it
//! before the other page settles. What comes by a way the engine does not ask
//! about — the history, a redirect of the system — is still taken when it
//! starts to load, and the app is opened again.

use std::cell::Cell;
use tauri::ipc::{CallbackFn, InvokeResponseBody};
use tauri::plugin::TauriPlugin;
use tauri::webview::PageLoadEvent;
use tauri::{Builder, Manager, Runtime, Url, Webview};

use crate::mcp_server::Registry;
use crate::{html_preview, local_files, print_page};

/// Everything of this module, on the builder of the app. A scheme is registered
/// here and nowhere else: a test reads the sources for it.
pub fn guard<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    builder
        .register_uri_scheme_protocol(html_preview::registered_name(), |ctx, request| {
            html_preview::serve(ctx.app_handle(), request, cfg!(windows))
        })
        .register_asynchronous_uri_scheme_protocol(
            local_files::registered_name(),
            |ctx, request, responder| {
                let app = app_origin(dev_server(ctx.app_handle()));
                let folders = ctx.app_handle().try_state::<std::sync::Arc<Registry>>();
                let folders = folders.map(|folders| folders.inner().clone());
                tauri::async_runtime::spawn_blocking(move || {
                    let folders = folders.as_deref();
                    let answer = local_files::serve(&request, &app, folders, cfg!(windows));
                    responder.respond(answer);
                });
            },
        )
        .manage(html_preview::HtmlPreviewState::default())
        .manage(print_page::PrintPageState::new())
        // The paper dies with `main` (P7), beside the rule of `page_rule`.
        .on_window_event(print_page::on_window_event)
        .channel_interceptor(deliver)
        .plugin(window_guard())
}

/// Hands a message of a channel to the page of the app. Tauri does the same with
/// the small ones; it would keep a large one until some page asks for it.
fn deliver<R: Runtime>(
    webview: &Webview<R>,
    callback: CallbackFn,
    index: usize,
    body: &InvokeResponseBody,
) -> bool {
    // Not delivered: Tauri tries, and tells the sender when the page is gone.
    delivery(callback, index, body).is_ok_and(|script| webview.eval(script).is_ok())
}

fn delivery(
    CallbackFn(callback): CallbackFn,
    index: usize,
    body: &InvokeResponseBody,
) -> serde_json::Result<String> {
    let message = match body {
        InvokeResponseBody::Json(json) => format!("JSON.parse({})", serde_json::to_string(json)?),
        InvokeResponseBody::Raw(bytes) => {
            format!("new Uint8Array({}).buffer", serde_json::to_string(bytes)?)
        }
    };
    Ok(format!(
        "window.__TAURI_INTERNALS__.runCallback({callback}, {{ message: {message}, index: {index} }})"
    ))
}

/// Whether `url` is a page of the app. `dev_server` is where it comes from while
/// it is developed; an installed app has none.
fn is_app(url: &Url, windows: bool, dev_server: Option<&Url>) -> bool {
    let place = |url: &Url| {
        (
            url.scheme().to_owned(),
            url.host_str().map(str::to_owned),
            url.port_or_known_default(),
        )
    };
    let app = if windows {
        ("http", "tauri.localhost", Some(80))
    } else {
        ("tauri", "localhost", None)
    };
    place(url) == (app.0.to_owned(), Some(app.1.to_owned()), app.2)
        || dev_server.is_some_and(|server| place(url) == place(server))
}

/// Whether `address` is a page of the app that is running.
pub(crate) fn is_page_of_app<R: Runtime>(
    app: &impl Manager<R>,
    address: &str,
    windows: bool,
) -> bool {
    Url::parse(address).is_ok_and(|url| is_app(&url, windows, dev_server(app).as_ref()))
}

fn dev_server<R: Runtime>(app: &impl Manager<R>) -> Option<Url> {
    tauri::is_dev()
        .then(|| app.config().build.dev_url.clone())
        .flatten()
}

/// Where the page of the app is, as the engine writes it.
fn app_origin(dev_server: Option<Url>) -> String {
    let installed = if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    dev_server.map_or(installed.to_owned(), |server| {
        server.origin().ascii_serialization()
    })
}

/// What opens again when another page took the place of the app.
fn home(dev_server: Option<Url>) -> Url {
    dev_server.unwrap_or_else(|| Url::parse("tauri://localhost").expect("a fixed address"))
}

fn window_guard<R: Runtime>() -> TauriPlugin<R> {
    let plugin = tauri::plugin::Builder::new("window-guard")
        .on_navigation(|webview, url| {
            let asked = ASKED.with(|asked| asked.get()).unwrap_or(Asked::Nobody);
            let decision = webview
                .state::<print_page::PrintPageState>()
                .decide(webview.label(), url.as_str());
            navigate(url, dev_server(webview).as_ref(), asked, &decision, cfg!(windows))
        })
        .on_page_load(|webview, payload| {
            // The net for what the engine does not ask about, the Mac
            // included: the history, a redirect of the system.
            // `Started` comes when the page is already the one of the window.
            if !cfg!(target_os = "macos") || payload.event() != PageLoadEvent::Started {
                return;
            }
            let decision = webview
                .state::<print_page::PrintPageState>()
                .decide(webview.label(), payload.url().as_str());
            match route(payload.url(), dev_server(webview).as_ref(), decision) {
                Home::Stay => {}
                Home::Go => {
                    let server = dev_server(webview);
                    let webview = webview.clone();
                    // Out of the hook, which holds the plugins of the app.
                    tauri::async_runtime::spawn(async move { webview.navigate(home(server)) });
                }
                // The paper has one origin and nothing else (H6): a load of
                // any other closes the window, and `print_page`'s hook of the
                // window ends the prepare that waits on it.
                Home::ClosePaper => {
                    if let Err(error) = webview.window().destroy() {
                        crate::warning::warn(format!("the paper window did not close: {error}"));
                    }
                }
            }
        });
    #[cfg(target_os = "linux")]
    let plugin = plugin.on_webview_ready(|webview| {
        let server = dev_server(&webview);
        let watched =
            webview.with_webview(move |platform| linux::keep_in_app(&platform.inner(), server));
        if let Err(error) = watched {
            crate::warning::warn(format!("The window is not kept in the app: {error}"));
        }
    });
    // On the Mac, whose method of the delegate answers WebKit is ours
    // (`mac_navigation`); one line of the log when it could not be put.
    #[cfg(target_os = "macos")]
    let plugin = plugin.on_webview_ready(|webview| {
        if let Err(error) = webview.with_webview(|platform| crate::mac_navigation::watch(platform.inner()))
        {
            crate::warning::warn(format!("The window is not kept in the app: {error}"));
        }
    });
    plugin.build()
}

/// What the window does when a page that is not the app starts to load.
#[derive(PartialEq, Eq, Debug)]
enum Home {
    /// The page may be.
    Stay,
    /// The app comes back to its place.
    Go,
    /// The paper window loads a stranger: it closes (P4, P6).
    ClosePaper,
}

/// The decision of `on_page_load` (H6): the live paper keeps only the origin
/// it opened at, the page of the app of all included — a load of anything
/// else closes it — and the window of the app keeps its rule whole. The load
/// of an old paper changes nothing: it is on its way out. `print_page`'s
/// `decide` says whose load this is; what it is to that window is decided
/// here.
fn route(url: &Url, server: Option<&Url>, decision: print_page::Decision) -> Home {
    match decision {
        print_page::Decision::Live(print_page::Load::Stay) => Home::Stay,
        print_page::Decision::Live(print_page::Load::Refuse) => Home::ClosePaper,
        print_page::Decision::Old => Home::Stay,
        print_page::Decision::Not => {
            if is_app(url, false, server) {
                Home::Stay
            } else {
                Home::Go
            }
        }
    }
}

/// Who asked the engine about a page, as the method of the Mac read it from
/// the action. `Nobody` and `NoTarget` keep the rule of today.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Asked {
    /// The window itself.
    Window,
    // One frame of the page, or an action with no target frame: the method of
    // the Mac constructs them; on the other systems only the tests do, which
    // the build of the library here cannot see.
    #[allow(dead_code)]
    Frame,
    #[allow(dead_code)]
    NoTarget,
    /// Nothing answered: our method is not on the class, or nothing on this
    /// system puts it.
    Nobody,
}

// Who asked, for the time of one question of the engine. The method of the
// Mac writes it (`mac_navigation`); elsewhere it stays empty.
thread_local! {
    pub(crate) static ASKED: Cell<Option<Asked>> = const { Cell::new(None) };
}

/// What `on_navigation` answers to the engine.
///
/// The window of the app asks for a page: it must already be one of the app,
/// the rule that `route` has for that window — the other page never takes its
/// place, not for an instant. The paper keeps its rule: what it loads today it
/// loads, and `on_page_load` closes the live one on a stranger. A frame, a load
/// that did not say who asked, an action with no target frame: as today —
/// Windows knows only the app, and elsewhere a page of the computer would not
/// open.
fn navigate(
    url: &Url,
    server: Option<&Url>,
    asked: Asked,
    decision: &print_page::Decision,
    windows: bool,
) -> bool {
    if asked == Asked::Window && *decision == print_page::Decision::Not {
        return is_app(url, windows, server);
    }
    if windows {
        is_app(url, true, server)
    } else {
        url.scheme() != "file"
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{home, is_app};
    use gtk::prelude::*;
    use tauri::Url;
    use webkit2gtk::{
        LoadEvent, PolicyDecisionExt, PolicyDecisionType, ResponsePolicyDecision,
        ResponsePolicyDecisionExt, URIResponseExt, WebView, WebViewExt,
    };

    /// These signals are about the page of the window, never about a frame.
    pub fn keep_in_app(view: &WebView, server: Option<Url>) {
        let is_ours = {
            let server = server.clone();
            move |address: Option<gtk::glib::GString>| {
                address
                    .and_then(|address| Url::parse(&address).ok())
                    .is_some_and(|url| is_app(&url, false, server.as_ref()))
            }
        };
        let ours = is_ours.clone();
        view.connect_load_changed(move |view, event| {
            // An empty page has no answer to refuse, and is there at once.
            if event == LoadEvent::Committed && !ours(view.uri()) {
                view.load_uri(home(server.clone()).as_str());
            }
        });
        view.connect_decide_policy(move |_, decision, kind| {
            if kind != PolicyDecisionType::Response {
                return false;
            }
            let Some(response) = decision.downcast_ref::<ResponsePolicyDecision>() else {
                return false;
            };
            let address = response.response().and_then(|response| response.uri());
            let leaves = response.is_main_frame_main_resource() && !is_ours(address);
            if leaves {
                decision.ignore();
            }
            leaves
        });
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::{json, Value};
    use tauri::ipc::{Channel, InvokeBody};
    use tauri::plugin::Plugin;
    use tauri::test::MockRuntime;
    use tauri::webview::InvokeRequest;
    use tauri::{App, WebviewWindow};

    /// The pages of the app as this system asks: the origin that comes with a
    /// request, and the whole address that comes with a message.
    const APP: &[&str] = if cfg!(windows) {
        &[
            "http://tauri.localhost",
            "http://tauri.localhost/index.html",
            "http://tauri.localhost/excalidraw/index.html",
            "http://127.0.0.1:2444",
            "http://127.0.0.1:2444/excalidraw/index.html",
        ]
    } else {
        &[
            "tauri://localhost",
            "tauri://localhost/index.html",
            "tauri://localhost/excalidraw/index.html",
            "http://127.0.0.1:2444",
            "http://127.0.0.1:2444/excalidraw/index.html",
        ]
    };

    /// The preview in the forms of both systems, the pages it can make, and others.
    const OUTSIDE: &[&str] = &[
        "http://markdraw-preview.0a1b.preview.localhost",
        "http://markdraw-preview.0a1b.preview.localhost/page.html?v=0",
        "https://markdraw-preview.0a1b.preview.localhost",
        "http://markdraw-preview.preview.localhost",
        "blob:http://markdraw-preview.0a1b.preview.localhost/0a",
        "http://asset.0a1b.preview.localhost/page.html",
        "http://markdraw-preview.page.localhost",
        "http://markdraw-preview.page.localhost/page.html?am-token=r0&v=0",
        "https://markdraw-preview.page.localhost",
        "markdraw-preview://r0",
        "markdraw-preview://r0/page.html?am-token=r0&v=0",
        "markdraw-preview://localhost",
        "about:blank",
        "about:srcdoc",
        "blob:http://markdraw-preview.page.localhost/0a",
        "data:text/html,x",
        "asset://localhost/page.html",
        "asset://localhost",
        "http://asset.page.localhost/page.html",
        "http://ipc.localhost",
        "http://tauri.localhost.example",
        "http://127.0.0.1:2445",
        "https://example.com",
    ];

    #[tauri::command]
    fn ping() -> &'static str {
        "pong"
    }

    #[tauri::command]
    fn send_large(channel: Channel<String>) {
        channel.send("x".repeat(10_000)).unwrap();
    }

    /// The app with its real schemes, guards and capabilities.
    fn app() -> (App<MockRuntime>, WebviewWindow<MockRuntime>) {
        let app = guard(tauri::test::mock_builder())
            .invoke_handler(tauri::generate_handler![ping, send_large])
            .build(crate::tauri_context())
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        (app, window)
    }

    fn ask(
        window: &WebviewWindow<MockRuntime>,
        from: &str,
        command: &str,
        body: Value,
        headers: &[(&'static str, &str)],
    ) -> Result<Value, Value> {
        let headers = headers
            .iter()
            .map(|(name, value)| (name.parse().unwrap(), value.parse().unwrap()));
        tauri::test::get_ipc_response(
            window,
            InvokeRequest {
                cmd: command.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: from.parse().unwrap(),
                body: InvokeBody::Json(body),
                headers: headers.collect(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .map(|answer| answer.deserialize().unwrap())
    }

    /// A command of the app, one of a plugin, and the events.
    fn commands() -> [(&'static str, Value); 4] {
        let listen = json!({ "event": "e", "target": { "kind": "Any" }, "handler": 1 });
        [
            ("ping", json!({})),
            ("plugin:app|version", json!({})),
            ("plugin:event|listen", listen),
            ("plugin:event|emit", json!({ "event": "e", "payload": 1 })),
        ]
    }

    #[test]
    fn the_app_and_the_drawing_page_give_commands() {
        let (_app, window) = app();
        for from in APP {
            for (command, body) in commands() {
                let answer = ask(&window, from, command, body, &[]);
                assert!(answer.is_ok(), "{from} {command}: {answer:?}");
            }
        }
        let answer = ask(&window, APP[0], "ping", json!({}), &[]);
        assert_eq!(answer, Ok(json!("pong")));
    }

    #[test]
    fn the_preview_and_every_other_page_give_none() {
        let (app, window) = app();
        // The address that a page really has on this system.
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().to_str().unwrap().to_owned();
        let page = html_preview::html_preview_register(app.state(), root, "page.html".into());
        let page = serde_json::to_value(page.unwrap()).unwrap();
        let this_system = page["origin"].as_str().unwrap();
        for from in OUTSIDE.iter().copied().chain([this_system]) {
            for (command, body) in commands() {
                // A header is the page's to write, and changes nothing.
                for headers in [&[][..], &[("origin", APP[0])]] {
                    let error = ask(&window, from, command, body.clone(), headers).unwrap_err();
                    let error = error.as_str().unwrap();
                    assert!(error.contains("not allowed"), "{from} {command}: {error}");
                }
            }
        }
    }

    /// The first message would wait with the number 0.
    #[test]
    fn a_large_message_waits_for_no_page() {
        let (_app, window) = app();
        let body = json!({ "channel": "__CHANNEL__:7" });
        ask(&window, APP[0], "send_large", body, &[]).unwrap();
        for from in ["http://markdraw-preview.0a1b.preview.localhost", APP[0]] {
            let fetch = "plugin:__TAURI_CHANNEL__|fetch";
            let answer = ask(
                &window,
                from,
                fetch,
                json!({}),
                &[("tauri-channel-id", "0")],
            );
            assert_eq!(answer, Err(json!("data not found")), "{from}");
        }
    }

    #[test]
    fn a_message_goes_whole_to_the_page_of_the_app() {
        let json = InvokeResponseBody::Json(r#"{"text":"it's \"x\"\n"}"#.into());
        assert_eq!(
            delivery(CallbackFn(7), 2, &json).unwrap(),
            r#"window.__TAURI_INTERNALS__.runCallback(7, { message: JSON.parse("{\"text\":\"it's \\\"x\\\"\\n\"}"), index: 2 })"#
        );
        assert_eq!(
            delivery(CallbackFn(7), 0, &InvokeResponseBody::Raw(vec![1, 255])).unwrap(),
            "window.__TAURI_INTERNALS__.runCallback(7, { message: new Uint8Array([1,255]).buffer, index: 0 })"
        );
    }

    /// A new scheme makes this fail. Decide first whether its pages may command:
    /// if not, its address must not match its name (see `html_preview::origin`),
    /// and it goes to `OUTSIDE`; if so, to `APP`. Then add it here.
    #[test]
    fn every_scheme_was_decided() {
        fn sources(folder: &std::path::Path, found: &mut Vec<(String, String)>) {
            for entry in std::fs::read_dir(folder).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    sources(&path, found);
                } else if path.extension().is_some_and(|kind| kind == "rs") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    // In two parts, so that this line is not one of them.
                    for call in text.split(concat!("uri_scheme", "_protocol(")).skip(1) {
                        let name = call.trim_start().split(',').next().unwrap();
                        let file = path.file_name().unwrap().to_string_lossy();
                        found.push((file.into_owned(), name.to_owned()));
                    }
                }
            }
        }
        let mut found = Vec::new();
        let src = concat!(env!("CARGO_MANIFEST_DIR"), "/src");
        sources(std::path::Path::new(src), &mut found);
        let decided = [
            ("page_access.rs", "html_preview::registered_name()"),
            ("page_access.rs", "local_files::registered_name()"),
        ];
        let found: Vec<_> = found.iter().map(|(a, b)| (&a[..], &b[..])).collect();
        assert_eq!(found, decided);
    }

    /// Address, and whether it is the app: on Windows, on the other systems.
    const ADDRESSES: &[(&str, bool, bool)] = &[
        ("tauri://localhost", false, true),
        ("tauri://localhost/index.html?a#b", false, true),
        ("tauri://localhost/excalidraw/index.html", false, true),
        ("http://tauri.localhost/", true, false),
        ("http://tauri.localhost/excalidraw/index.html", true, false),
        // The dev server, while the app is developed.
        ("http://127.0.0.1:2444/", true, true),
        ("http://127.0.0.1:2444/index.html", true, true),
        ("http://127.0.0.1:2445/", false, false),
        ("http://localhost:2444/", false, false),
        ("https://127.0.0.1:2444/", false, false),
        // The preview is for a frame.
        ("markdraw-preview://r0/page.html", false, false),
        (
            "http://markdraw-preview.0a1b.preview.localhost/",
            false,
            false,
        ),
        ("http://markdraw-preview.page.localhost/", false, false),
        ("https://example.com/", false, false),
        ("file:///etc/hosts", false, false),
        ("data:text/html,x", false, false),
        ("javascript:void 0", false, false),
        ("about:blank", false, false),
        ("blob:tauri://localhost/0a", false, false),
        // Names that only look like the one of the app.
        ("tauri://localhost.example/", false, false),
        ("tauri://example/", false, false),
        ("tauri://localhost:81/", false, false),
        ("http://tauri.localhost.example/", false, false),
        ("http://tauri.localhost:81/", false, false),
        ("https://tauri.localhost/", false, false),
        ("http://tauri.localhost@example.com/", false, false),
        ("http://a.tauri.localhost/", false, false),
        ("http://127.0.0.1:2444.example/", false, false),
    ];

    #[test]
    fn only_the_app_opens_in_the_window() {
        let server: Url = "http://127.0.0.1:2444".parse().unwrap();
        for (address, windows, others) in ADDRESSES {
            let Ok(url) = address.parse::<Url>() else {
                assert!(!windows && !others, "{address}");
                continue;
            };
            for (system, expected) in [(true, *windows), (false, *others)] {
                let found = is_app(&url, system, Some(&server));
                assert_eq!(found, expected, "{address}, windows: {system}");
                // An installed app knows no server.
                let installed = expected && !address.starts_with("http://127.");
                assert_eq!(is_app(&url, system, None), installed, "{address}");
            }
        }
    }

    /// The paper window (MRK-390, H6): one origin while it is open, the app
    /// page refused in it, and the rule of the window of the app untouched.
    #[test]
    fn the_paper_keeps_its_origin_and_the_window_keeps_its_rule() {
        use print_page::{Decision, Load};
        let app: Url = "tauri://localhost/index.html".parse().unwrap();
        let preview: Url = "markdraw-preview://0a1b/page.html".parse().unwrap();
        let other: Url = "https://example.com/".parse().unwrap();
        // The window of the app (`Not`): its page stays, every other comes
        // back home.
        assert_eq!(route(&app, None, Decision::Not), Home::Stay);
        assert_eq!(route(&preview, None, Decision::Not), Home::Go);
        assert_eq!(route(&other, None, Decision::Not), Home::Go);
        // The live paper, in both directions: its own origin stays; the page
        // of the app, which used to stay first for any label, is a stranger
        // that closes the paper.
        assert_eq!(
            route(&preview, None, Decision::Live(Load::Stay)),
            Home::Stay
        );
        assert_eq!(
            route(&app, None, Decision::Live(Load::Refuse)),
            Home::ClosePaper
        );
        assert_eq!(
            route(&other, None, Decision::Live(Load::Refuse)),
            Home::ClosePaper
        );
        // An old paper: its loads change nothing.
        assert_eq!(route(&other, None, Decision::Old), Home::Stay);
    }

    /// What the engine is told. On Linux and macOS it asks about frames as well,
    /// which show previews and sites.
    #[test]
    fn the_engine_is_told_to_keep_the_app() {
        let (_app, window) = app();
        let mut plugin = window_guard::<MockRuntime>();
        for (address, on_windows, _) in ADDRESSES {
            let Ok(url) = address.parse::<Url>() else {
                continue;
            };
            let expected = if cfg!(windows) {
                *on_windows
            } else {
                !address.starts_with("file:")
            };
            let found = plugin.on_navigation(window.as_ref(), &url);
            assert_eq!(found, expected, "{address}");
        }
    }

    /// Who asked, the page, what the window is to `print_page`, and whether the
    /// engine may let the page open (MRK-404, D2): the window of the app keeps
    /// the rule that `route` has today, everything else stays as today. The
    /// live paper and an old one load what they load today — `on_page_load`
    /// still closes the live one on a stranger.
    const NAVIGATIONS: &[(&str, Asked, print_page::Decision, bool)] = &[
        // The window of the app: only a page of the app takes its place.
        ("tauri://localhost", Asked::Window, print_page::Decision::Not, true),
        (
            "tauri://localhost/index.html?a#b",
            Asked::Window,
            print_page::Decision::Not,
            true,
        ),
        (
            "tauri://localhost/excalidraw/index.html",
            Asked::Window,
            print_page::Decision::Not,
            true,
        ),
        // The dev server, while the app is developed; and one of another port.
        (
            "http://127.0.0.1:2444/",
            Asked::Window,
            print_page::Decision::Not,
            true,
        ),
        (
            "http://127.0.0.1:2445/",
            Asked::Window,
            print_page::Decision::Not,
            false,
        ),
        (
            "https://example.com/",
            Asked::Window,
            print_page::Decision::Not,
            false,
        ),
        (
            "tauri://localhost.example/",
            Asked::Window,
            print_page::Decision::Not,
            false,
        ),
        // The preview of an `.html` file, and an empty page, take it neither.
        (
            "markdraw-preview://r0/page.html",
            Asked::Window,
            print_page::Decision::Not,
            false,
        ),
        ("about:blank", Asked::Window, print_page::Decision::Not, false),
        (
            "about:srcdoc",
            Asked::Window,
            print_page::Decision::Not,
            false,
        ),
        (
            "file:///etc/hosts",
            Asked::Window,
            print_page::Decision::Not,
            false,
        ),
        // A frame: the preview and the sites of a person show in it, as today.
        (
            "markdraw-preview://r0/page.html",
            Asked::Frame,
            print_page::Decision::Not,
            true,
        ),
        (
            "https://example.com/",
            Asked::Frame,
            print_page::Decision::Not,
            true,
        ),
        ("about:blank", Asked::Frame, print_page::Decision::Not, true),
        (
            "file:///etc/hosts",
            Asked::Frame,
            print_page::Decision::Not,
            false,
        ),
        // The action with no target frame, and a load that did not say who
        // asked: as today.
        (
            "https://example.com/",
            Asked::NoTarget,
            print_page::Decision::Not,
            true,
        ),
        (
            "file:///etc/hosts",
            Asked::NoTarget,
            print_page::Decision::Not,
            false,
        ),
        (
            "https://example.com/",
            Asked::Nobody,
            print_page::Decision::Not,
            true,
        ),
        ("tauri://localhost", Asked::Nobody, print_page::Decision::Not, true),
        // The live paper: its own origin stays, the stranger loads and the
        // window closes, as `route` and `on_page_load` do today.
        (
            "markdraw-preview://0a1b/page.html",
            Asked::Window,
            print_page::Decision::Live(print_page::Load::Stay),
            true,
        ),
        (
            "tauri://localhost/index.html",
            Asked::Window,
            print_page::Decision::Live(print_page::Load::Refuse),
            true,
        ),
        (
            "https://example.com/",
            Asked::Window,
            print_page::Decision::Live(print_page::Load::Refuse),
            true,
        ),
        // An old paper: its loads change nothing.
        (
            "https://example.com/",
            Asked::Window,
            print_page::Decision::Old,
            true,
        ),
    ];

    #[test]
    fn the_window_keeps_the_rule_the_page_load_has() {
        let server: Url = "http://127.0.0.1:2444".parse().unwrap();
        for (address, asked, decision, others) in NAVIGATIONS {
            let url: Url = address.parse().unwrap_or_else(|_| panic!("{address}"));
            let found = navigate(&url, Some(&server), *asked, decision, false);
            assert_eq!(found, *others, "{address}, asked: {asked:?}");
            // An installed app knows no server.
            let installed = *others && !address.starts_with("http://127.");
            assert_eq!(
                navigate(&url, None, *asked, decision, false),
                installed,
                "{address} without the server"
            );
            // Windows answers with the rule of the app whoever asked: only a
            // page of the app, which on Windows is the address of the dev
            // server here — a frame's preview is not the app there either.
            let on_windows = navigate(&url, Some(&server), *asked, decision, true);
            assert_eq!(
                on_windows,
                address.starts_with("http://127.0.0.1:2444"),
                "{address} on Windows"
            );
        }
    }

    /// Through the real handler, with the answer the Mac's method would have
    /// written beside the question. On Windows the app has another address, and
    /// the engine asks about the window alone.
    #[cfg(not(windows))]
    #[test]
    fn the_window_refuses_before_the_other_page_opens() {
        struct Clear;
        impl Drop for Clear {
            fn drop(&mut self) {
                ASKED.with(|asked| asked.set(None));
            }
        }
        let _clear = Clear;
        let (_app, window) = app();
        let mut plugin = window_guard::<MockRuntime>();
        let app_page: Url = "tauri://localhost/index.html".parse().unwrap();
        let preview: Url = "markdraw-preview://r0/page.html".parse().unwrap();
        let outside: Url = "https://example.com/".parse().unwrap();
        let blank: Url = "about:blank".parse().unwrap();
        let asked = |who| ASKED.with(|asked| asked.set(who));

        // The window itself: only the app may load; the refusal comes before
        // the other page, which is never asked.
        asked(Some(Asked::Window));
        assert!(
            !plugin.on_navigation(window.as_ref(), &outside),
            "a page from outside took the window"
        );
        assert!(
            !plugin.on_navigation(window.as_ref(), &preview),
            "a preview took the window"
        );
        assert!(
            !plugin.on_navigation(window.as_ref(), &blank),
            "an empty page took the window"
        );
        assert!(plugin.on_navigation(window.as_ref(), &app_page));

        // A frame keeps showing the preview and the sites of a person.
        asked(Some(Asked::Frame));
        assert!(
            plugin.on_navigation(window.as_ref(), &preview),
            "the preview stopped opening in a frame"
        );
        assert!(plugin.on_navigation(window.as_ref(), &outside));

        // The action with no target frame, and a load that did not say who
        // asked, stay as today.
        for who in [Some(Asked::NoTarget), None] {
            asked(who);
            assert!(plugin.on_navigation(window.as_ref(), &outside));
            assert!(plugin.on_navigation(window.as_ref(), &preview));
        }
    }

    #[test]
    fn the_app_has_the_guard_of_the_window() {
        let (app, _window) = app();
        assert!(app.handle().remove_plugin("window-guard"));
    }

    /// The app answers the address of a file itself (`local_files.rs`).
    #[test]
    fn the_protocol_of_tauri_for_files_is_off() {
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["app"]["security"].get("assetProtocol"), None);
    }

    #[test]
    fn the_global_object_is_for_the_tests_only() {
        let released = crate::tauri_context::<MockRuntime>();
        assert!(!released.config().app.with_global_tauri);
        let of = |text: &str| serde_json::from_str::<Value>(text).unwrap()["app"].clone();
        let tests = of(include_str!("../tauri.e2e.conf.json"));
        assert_eq!(tests["withGlobalTauri"], json!(true));
        for other in [
            include_str!("../tauri.windows.conf.json"),
            include_str!("../tauri.dev.conf.json"),
        ] {
            assert!(of(other).get("withGlobalTauri").is_none());
        }
    }

    /// In a real page, in a webview of no window.
    #[cfg(target_os = "linux")]
    pub(crate) mod engine {
        use super::super::{guard, home, html_preview, linux};
        use crate::page_ends::tests::in_its_own_program;
        use gtk::glib;
        use std::borrow::Cow;
        use std::cell::Cell;
        use std::rc::Rc;
        use std::time::{Duration, Instant};
        use tauri::{Manager, Url};
        use webkit2gtk::{
            SecurityManagerExt, URISchemeRequest, URISchemeRequestExt, WebContext, WebContextExt,
            WebView, WebViewExt,
        };

        const PAGE: &str = r#"<!doctype html><title>app</title><iframe></iframe><script>
            onmessage = (event) => { document.title = event.data; };
            const show = (address) => { document.querySelector("iframe").src = address; };
            </script>"#;
        const PREVIEW: &str = r#"<!doctype html><script type="module">
            import { word } from "/module.js";
            localStorage.setItem("k", "kept");
            const text = await (await fetch("/text.txt")).text();
            parent.postMessage([location.origin, location.hash, isSecureContext,
                localStorage.getItem("k"), word, text].join(" "), "*");
            </script>"#;

        fn reply(request: &URISchemeRequest, body: &'static str, kind: &str) {
            let bytes = glib::Bytes::from_static(body.as_bytes());
            let stream = gtk::gio::MemoryInputStream::from_bytes(&bytes);
            request.finish(&stream, body.len() as i64, Some(kind));
        }

        pub(crate) struct Window {
            view: WebView,
            loads: Rc<Cell<usize>>,
        }

        impl Window {
            fn open(guarded: bool) -> Self {
                let context = WebContext::new_ephemeral();
                let loads = Rc::new(Cell::new(0));
                let count = loads.clone();
                context.register_uri_scheme("tauri", move |request| {
                    // Another host of the scheme is not the app.
                    let address = request.uri().unwrap();
                    if Url::parse(&address).unwrap().host_str() == Some("localhost") {
                        count.set(count.get() + 1);
                    }
                    reply(request, PAGE, "text/html");
                });
                // The two calls of wry, with the name that the app gives it.
                let name = html_preview::registered_name();
                let security = context.security_manager().unwrap();
                security.register_uri_scheme_as_secure(name);
                context.register_uri_scheme(name, |request| {
                    match request.path().unwrap().as_str() {
                        "/module.js" => {
                            reply(request, "export const word = 'module'", "text/javascript")
                        }
                        "/text.txt" => reply(request, "file", "text/plain"),
                        _ => reply(request, PREVIEW, "text/html"),
                    }
                });
                let window = Self {
                    view: WebView::with_context(&context),
                    loads,
                };
                if guarded {
                    linux::keep_in_app(&window.view, None);
                }
                window.view.load_uri(home(None).as_str());
                window.until("the app", || window.title() == "app");
                window
            }

            pub(crate) fn title(&self) -> String {
                self.view.title().unwrap_or_default().to_string()
            }

            fn address(&self) -> String {
                self.view.uri().unwrap_or_default().to_string()
            }

            fn wait(&self, milliseconds: u64) {
                let end = Instant::now() + Duration::from_millis(milliseconds);
                while Instant::now() < end {
                    while glib::MainContext::default().iteration(false) {}
                    std::thread::sleep(Duration::from_millis(1));
                }
            }

            pub(crate) fn until(&self, what: &str, done: impl Fn() -> bool) {
                let deadline = Instant::now() + Duration::from_secs(10);
                while !done() {
                    let (address, title) = (self.address(), self.title());
                    assert!(Instant::now() < deadline, "{what}: {address} {title}");
                    self.wait(1);
                }
            }

            pub(crate) fn script(&self, script: &str) {
                let cancellable = None::<&gtk::gio::Cancellable>;
                self.view
                    .evaluate_javascript(script, None, None, cancellable, |_| {});
            }
        }

        /// A site on this computer.
        fn site() -> String {
            use std::io::{Read, Write};
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = format!("http://{}/", listener.local_addr().unwrap());
            std::thread::spawn(move || {
                for mut stream in listener.incoming().flatten() {
                    let _ = stream.read(&mut [0; 2048]);
                    let page =
                        "<title>site</title><script>parent.postMessage('site', '*')</script>";
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
                        page.len()
                    );
                }
            });
            address
        }

        #[test]
        #[ignore = "requires a display"]
        fn the_preview_works_with_the_name_it_is_registered_with() {
            in_its_own_program(|| {
                let window = Window::open(true);
                let address = html_preview::origin("r0", false);
                window.script(&format!("show('{address}/page.html?v=0#part')"));
                let expected = "markdraw-preview://r0 #part true kept module file";
                window.until("the preview", || window.title() == expected);
            });
        }

        #[test]
        #[ignore = "requires a display"]
        fn the_window_stays_in_the_app() {
            in_its_own_program(|| {
                let site = site();
                // It takes the request and never answers.
                let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
                let silent = (format!("http://{}/", silent.local_addr().unwrap()), silent);
                let addresses = [
                    site.as_str(),
                    silent.0.as_str(),
                    "markdraw-preview://r0/page.html",
                    "data:text/html,<title>data</title>",
                    "about:blank",
                    "tauri://localhost.example/",
                ];
                let window = Window::open(true);
                for address in addresses {
                    for from_page in [true, false] {
                        let loads = window.loads.get();
                        if from_page {
                            window.script(&format!("location.href = '{address}'"));
                        } else {
                            window.view.load_uri(address);
                        }
                        window.wait(700);
                        let place = (window.address(), window.title());
                        let app = ("tauri://localhost".into(), "app".into());
                        assert_eq!(place, app, "{address}, from the page: {from_page}");
                        // Only an empty page is there before anybody can say no.
                        if address != "about:blank" {
                            assert_eq!(window.loads.get(), loads, "{address} loaded the app");
                        }
                    }
                }
                // The app itself, and a site in a frame, open as before.
                window.script("location.href = '/excalidraw/index.html'");
                window.until("the drawing page", || {
                    window.address() == "tauri://localhost/excalidraw/index.html"
                        && !window.view.is_loading()
                });
                window.script(&format!("show('{site}')"));
                window.until("the site in a frame", || window.title() == "site");
                // Without the guard the same address takes the window.
                let open = Window::open(false);
                open.script(&format!("location.href = '{site}'"));
                open.until("the site", || open.address() == site);
            });
        }

        /// The pages of an app that has what `guard` gives, and nothing more.
        struct Pages;

        impl tauri::Assets<tauri::Wry> for Pages {
            fn get(&self, key: &tauri::utils::assets::AssetKey) -> Option<Cow<'_, [u8]>> {
                (key.as_ref() == "/index.html").then(|| PAGE.as_bytes().into())
            }
            fn iter(&self) -> Box<tauri::utils::assets::AssetsIter<'_>> {
                Box::new(std::iter::empty())
            }
            fn csp_hashes(
                &self,
                _: &tauri::utils::assets::AssetKey,
            ) -> Box<dyn Iterator<Item = tauri::utils::assets::CspHash<'_>> + '_> {
                Box::new(std::iter::empty())
            }
        }

        /// A real app with its real schemes, in a window that is not shown. It
        /// keeps nothing on the disk.
        pub(crate) fn real_app() -> (tauri::App, Window) {
            let mut context = crate::tauri_context();
            context.config_mut().build.dev_url = None;
            context.config_mut().app.windows.clear();
            context.config_mut().identifier = "app.markdraw-test".into();
            context.set_assets(Box::new(Pages));
            let builder = tauri::Builder::default().any_thread();
            let builder =
                builder.manage(std::sync::Arc::new(crate::mcp_server::Registry::default()));
            let app = guard(builder).build(context).unwrap();
            let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
                .incognito(true)
                .visible(false)
                .build()
                .unwrap();
            thread_local!(static VIEW: Cell<Option<WebView>> = const { Cell::new(None) });
            window
                .with_webview(|platform| VIEW.set(Some(platform.inner())))
                .unwrap();
            let window = Window {
                view: VIEW.take().expect("this is the main thread"),
                loads: Rc::default(),
            };
            window.until("the app", || window.title() == "app");
            // The policy of the window refuses the script in the page.
            window.script(
                "onmessage = (event) => { document.title = event.data; };
                window.show = (address) => { document.querySelector('iframe').src = address; };",
            );
            (app, window)
        }

        #[test]
        #[ignore = "requires a display"]
        fn the_window_of_the_real_app_stays_in_it() {
            in_its_own_program(|| {
                let site = site();
                let (_app, window) = real_app();
                window.script(&format!("location.href = '{site}'"));
                window.wait(700);
                let place = (window.address(), window.title());
                assert_eq!(place, ("tauri://localhost/".into(), "app".into()));
            });
        }

        const SVG: &str = "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='6'>\
            <style>rect{fill:rgb(0,128,0)}</style><rect width='8' height='6'/>\
            <script>parent.postMessage('it ran', '*')</script></svg>";

        /// Files of the computer, and the address of each one as the app makes it.
        struct Files(tempfile::TempDir);

        impl Files {
            fn new() -> Self {
                let folder = tempfile::Builder::new().prefix("media").tempdir().unwrap();
                Self(folder)
            }

            fn add(&self, name: &str, content: impl AsRef<[u8]>) -> String {
                use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
                let path = self.0.path().join(name);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(&path, content.as_ref()).unwrap();
                let path = utf8_percent_encode(path.to_str().unwrap(), NON_ALPHANUMERIC);
                format!("asset://localhost/{path}")
            }

            /// Opens the folder in the app, as the page does.
            fn open_in(&self, app: &tauri::App) {
                let folder = crate::mcp_server::RootInput {
                    name: "open".into(),
                    path: self.0.path().into(),
                };
                let folders = app.state::<std::sync::Arc<crate::mcp_server::Registry>>();
                folders.replace(vec![folder]).unwrap();
            }
        }

        /// Runs in a page: what it gets from an address.
        const ASK: &str = r#"
            const read = (address, headers) => fetch(address, { headers })
                .then(async (r) => `${r.status} ${await r.text()}`, () => "refused");
            const image = (address, crossOrigin) => new Promise((done) => {
                const image = new Image();
                image.crossOrigin = crossOrigin;
                image.onerror = () => done("no image");
                image.onload = () => {
                    const paint = document.createElement("canvas").getContext("2d");
                    paint.drawImage(image, 0, 0);
                    try {
                        const [r, g, b] = paint.getImageData(2, 2, 1, 1).data;
                        done(`${image.width}x${image.height} ${r},${g},${b}`);
                    } catch { done(`${image.width}x${image.height} not read`); }
                };
                image.src = address;
            });"#;

        #[test]
        #[ignore = "requires a display"]
        fn the_real_app_shows_the_files_of_the_computer() {
            in_its_own_program(|| {
                let files = Files::new();
                let svg = files.add("férias de verão/desenho #1.svg", SVG);
                let png = files.add("photo.png", include_bytes!("../icons/32x32.png"));
                let pdf = files.add("page.pdf", "%PDF-1.7 text");
                let hidden = files.add(".docs/page.pdf", "%PDF-1.7 text");
                let page = files.add("page.html", "<!doctype html>");
                let gone = format!("{pdf}x.pdf");
                let outside = Files::new();
                let other = outside.add("page.pdf", "%PDF-1.7 text");
                let other_png = outside.add("photo.png", include_bytes!("../icons/32x32.png"));
                let (app, window) = real_app();
                files.open_in(&app);
                window.script(&format!(
                    r#"(async () => {{ {ASK}
                        document.title = [
                            await image("{svg}", "anonymous"),
                            await image("{svg}", null),
                            await image("{png}", null),
                            await read("{pdf}"),
                            await read("{pdf}", {{ Range: "bytes=9-10" }}),
                            await read("{hidden}"),
                            await read("{page}"),
                            await read("{gone}"),
                            await read("{other}"),
                            await image("{other_png}", null),
                        ].join("|");
                    }})()"#
                ));
                window.until("the files", || window.title() != "app");
                let expected = "8x6 0,128,0|8x6 not read|32x32 not read|200 %PDF-1.7 text|206 te|403 |403 |404 |404 |no image";
                assert_eq!(window.title(), expected);
            });
        }

        /// The preview of a page, in the real app.
        #[test]
        #[ignore = "requires a display"]
        fn the_files_of_the_computer_are_for_the_app_alone() {
            in_its_own_program(|| {
                let files = Files::new();
                let svg = files.add("other/drawing.svg", SVG);
                let pdf = files.add("other/page.pdf", "%PDF-1.7 text");
                files.add("own/drawing.svg", SVG);
                let page = format!(
                    r#"<!doctype html><iframe id="own" src="drawing.svg"></iframe>
                    <iframe id="other"></iframe><script type="module">{ASK}
                    const ran = {{}};
                    onmessage = (event) => {{
                        for (const id of ["own", "other"])
                            if (event.source === document.getElementById(id).contentWindow) ran[id] = event.data;
                    }};
                    const other = document.getElementById("other");
                    const loaded = new Promise((done) => {{ other.onload = done; }});
                    other.src = "{svg}";
                    await loaded;
                    // What it says may come after its load.
                    await new Promise((done) => setTimeout(done, 500));
                    while (!ran.own) await new Promise((done) => setTimeout(done, 10));
                    parent.postMessage([ran.own, ran.other, await read("{pdf}"),
                        await image("{svg}", "anonymous")].join("|"), "*");
                    </script>"#
                );
                files.add("own/page.html", &page);
                let (app, window) = real_app();
                files.open_in(&app);
                let target = html_preview::html_preview_register(
                    app.state(),
                    files.0.path().join("own").to_str().unwrap().into(),
                    "page.html".into(),
                );
                let target = serde_json::to_value(target.unwrap()).unwrap();
                let origin = target["origin"].as_str().unwrap();
                window.script(&format!("show('{origin}/page.html')"));
                window.until("the preview", || window.title() != "app");
                // The image of its own folder is a page like any other.
                let expected = "it ran||refused|no image";
                assert_eq!(window.title(), expected);
            });
        }
    }
}
