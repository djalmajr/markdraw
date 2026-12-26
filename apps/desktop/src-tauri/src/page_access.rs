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
//! ask through that same function.
//!
//! Tauri keeps a large message of a channel until a page collects it. `deliver`
//! hands each one to the page of the app instead, so none waits there.
//!
//! ## The window
//! Only the app opens in the window, whatever asks for another address. On
//! Windows the engine asks about the window alone. On Linux and macOS it asks
//! about each frame too and does not say which one it is, so there the window is
//! watched apart: on Linux before the other page replaces the app, on macOS right
//! after, and then the app is opened again.

use tauri::ipc::{CallbackFn, InvokeResponseBody};
use tauri::plugin::TauriPlugin;
use tauri::webview::PageLoadEvent;
use tauri::{Builder, Manager, Runtime, Url, Webview};

use crate::html_preview;

/// Everything of this module, on the builder of the app. A scheme is registered
/// here and nowhere else: a test reads the sources for it.
pub fn guard<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    builder
        .register_uri_scheme_protocol(html_preview::registered_name(), |ctx, request| {
            html_preview::serve(ctx.app_handle(), request)
        })
        .manage(html_preview::HtmlPreviewState::default())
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

fn dev_server<R: Runtime>(webview: &Webview<R>) -> Option<Url> {
    tauri::is_dev()
        .then(|| webview.config().build.dev_url.clone())
        .flatten()
}

/// What opens again when another page took the place of the app.
fn home(dev_server: Option<Url>) -> Url {
    dev_server.unwrap_or_else(|| Url::parse("tauri://localhost").expect("a fixed address"))
}

fn window_guard<R: Runtime>() -> TauriPlugin<R> {
    let plugin = tauri::plugin::Builder::new("window-guard")
        .on_navigation(|webview, url| {
            if cfg!(windows) {
                is_app(url, true, dev_server(webview).as_ref())
            } else {
                // No frame of the app shows one; a dropped file would.
                url.scheme() != "file"
            }
        })
        .on_page_load(|webview, payload| {
            // `Started` comes when the page is already the one of the window.
            if !cfg!(target_os = "macos") || payload.event() != PageLoadEvent::Started {
                return;
            }
            let server = dev_server(webview);
            if !is_app(payload.url(), false, server.as_ref()) {
                let webview = webview.clone();
                // Out of the hook, which holds the plugins of the app.
                tauri::async_runtime::spawn(async move { webview.navigate(home(server)) });
            }
        });
    #[cfg(target_os = "linux")]
    let plugin = plugin.on_webview_ready(|webview| {
        let server = dev_server(&webview);
        let watched =
            webview.with_webview(move |platform| linux::keep_in_app(&platform.inner(), server));
        if let Err(error) = watched {
            eprintln!("The window is not kept in the app: {error}");
        }
    });
    plugin.build()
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
mod tests {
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
        "http://asset.localhost/page.html",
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
        let (_app, window) = app();
        let this_system = html_preview::origin("r0", cfg!(windows));
        for from in OUTSIDE.iter().copied().chain([this_system.as_str()]) {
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
        for from in ["http://markdraw-preview.page.localhost", APP[0]] {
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
        let decided = ("page_access.rs", "html_preview::registered_name()");
        assert_eq!(found, [(decided.0.to_owned(), decided.1.to_owned())]);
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
    mod engine {
        use super::super::{home, html_preview, linux};
        use crate::page_ends::tests::in_its_own_program;
        use gtk::glib;
        use std::cell::Cell;
        use std::rc::Rc;
        use std::time::{Duration, Instant};
        use tauri::Url;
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

        struct Window {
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

            fn title(&self) -> String {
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

            fn until(&self, what: &str, done: impl Fn() -> bool) {
                let deadline = Instant::now() + Duration::from_secs(10);
                while !done() {
                    let (address, title) = (self.address(), self.title());
                    assert!(Instant::now() < deadline, "{what}: {address} {title}");
                    self.wait(1);
                }
            }

            fn script(&self, script: &str) {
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
    }
}
