//! Real pages of two previewed folders, in the two engines that this computer
//! has: WebKitGTK with the address of Linux, in the real app, and Chromium with
//! the address of Windows. Between Chromium and `serve` a small proxy does what
//! wry does on Windows, and nothing leaves this computer.

use super::*;
use crate::page_access::tests::engine::real_app;
use crate::page_ends::tests::in_its_own_program;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{channel, Sender};
use std::time::Duration;

/// Folders of one session, and the addresses that the app gives to their pages.
struct Session<'a, M> {
    app: &'a M,
    windows: bool,
    folders: tempfile::TempDir,
}

impl<'a, M> Session<'a, M> {
    fn new(app: &'a M, windows: bool) -> Self {
        let folders = tempfile::tempdir().unwrap();
        Self {
            app,
            windows,
            folders,
        }
    }

    fn write(&self, name: &str, text: &str) {
        let path = self.folders.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn open<R: Runtime>(&self, folder: &str, page: &str) -> PreviewTarget
    where
        M: Manager<R>,
    {
        let root = self.folders.path().join(folder);
        let root = root.to_str().unwrap().to_owned();
        let mut target = html_preview_register(self.app.state(), root, page.into()).unwrap();
        target.origin = origin(&target.token, self.windows);
        target
    }
}

/// The address that html-preview.tsx makes. Its own tests have it written out.
fn address(page: &PreviewTarget) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    let encode = |part: &str| utf8_percent_encode(part, NON_ALPHANUMERIC).to_string();
    if page.own_root {
        return format!("{}/?am-entry={}&v=0", page.origin, encode(&page.entry_rel));
    }
    let path: Vec<_> = page.entry_rel.split('/').map(encode).collect();
    format!("{}/{}?v=0", page.origin, path.join("/"))
}

/// Pages that are open at the same time, one step after the other. Gives what
/// each one said.
type Steps = Vec<Vec<String>>;

fn driver(steps: &Steps) -> String {
    format!(
        r#"(async () => {{
            onmessage = null;
            const said = [];
            for (const step of {}) {{
                const frames = step.map((address) => {{
                    const frame = document.createElement("iframe");
                    frame.sandbox = "allow-scripts allow-same-origin allow-popups allow-forms allow-modals";
                    frame.src = address;
                    return frame;
                }});
                said.push(await Promise.all(frames.map((frame) => new Promise((done) => {{
                    addEventListener("message", (event) => {{
                        if (event.source === frame.contentWindow) done(event.data);
                    }});
                    document.body.append(frame);
                }}))));
                for (const frame of frames) frame.remove();
            }}
            return JSON.stringify(said);
        }})()"#,
        serde_json::to_string(steps).unwrap()
    )
}

fn in_webkit(window: &crate::page_access::tests::engine::Window, steps: &Steps) -> Steps {
    window.script(&format!(
        "{}.then((said) => {{ document.title = said; }})",
        driver(steps)
    ));
    window.until("the pages", || window.title() != "app");
    serde_json::from_str(&window.title()).unwrap()
}

/// What the engine asks for, answered as on Windows. The page of the app is at
/// its own address and tells the end to `said`; there is no other site.
fn answer<R: Runtime>(
    app: &AppHandle<R>,
    page: &str,
    said: &Sender<String>,
    mut stream: TcpStream,
) -> Option<()> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut first = String::new();
    reader.read_line(&mut first).ok()?;
    let address = first.split(' ').nth(1)?.to_owned();
    let mut request = Request::builder();
    let mut length = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).ok()?;
        let Some((name, value)) = line.trim_end().split_once(": ") else {
            break;
        };
        if name.eq_ignore_ascii_case("content-length") {
            length = value.parse().ok()?;
        }
        request = request.header(name, value);
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    let html = || Response::builder().header("Content-Type", "text/html");
    if address.ends_with("?slow") {
        std::thread::sleep(Duration::from_millis(1500));
    }
    let response = if let Some(rest) = address.strip_prefix("http://markdraw-preview.") {
        // The two lines of wry (`prepare_request` in webview2/mod.rs).
        let address = format!("markdraw-preview://{rest}");
        serve(app, request.uri(address).body(body).ok()?, true)
    } else if address == "http://tauri.localhost/said" {
        let _ = said.send(String::from_utf8(body).ok()?);
        html().body(Vec::new()).ok()?
    } else if address == "http://tauri.localhost/" {
        html().body(page.as_bytes().to_vec()).ok()?
    } else {
        not_found()
    };
    write!(stream, "HTTP/1.1 {}\r\n", response.status()).ok()?;
    for (name, value) in response.headers() {
        write!(stream, "{name}: {}\r\n", value.to_str().ok()?).ok()?;
    }
    let length = response.body().len();
    write!(
        stream,
        "Content-Length: {length}\r\nConnection: close\r\n\r\n"
    )
    .ok()?;
    stream.write_all(response.body()).ok()
}

fn in_chromium<R: Runtime>(app: &AppHandle<R>, steps: &Steps) -> Steps {
    let page = format!(
        "<!doctype html><body><script>{}.then((said) => \
         fetch('/said', {{ method: 'POST', body: said }}))</script>",
        driver(steps)
    );
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let proxy = listener.local_addr().unwrap();
    let (said, heard) = channel();
    let app = app.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (app, page, said) = (app.clone(), page.clone(), said.clone());
            std::thread::spawn(move || answer(&app, &page, &said, stream));
        }
    });
    let profile = tempfile::tempdir().unwrap();
    let mut browser = std::process::Command::new("chromium")
        .arg("--headless")
        .arg("--no-first-run")
        .arg("--disable-background-networking")
        .arg(format!("--user-data-dir={}", profile.path().display()))
        .arg(format!("--proxy-server=http://{proxy}"))
        // The names of this computer go to the proxy too.
        .arg("--proxy-bypass-list=<-loopback>")
        .arg("http://tauri.localhost/")
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("this test needs `chromium`");
    let found = heard.recv_timeout(Duration::from_secs(25));
    browser.kill().unwrap();
    browser.wait().unwrap();
    serde_json::from_str(&found.expect("the pages said nothing in 25 s")).unwrap()
}

/// Keeps something in each store of the page, and tells what was there before.
const STORE: &str = r#"
    const kept = async () => {
        const names = (await indexedDB.databases()).map((base) => base.name);
        return [localStorage.getItem("kept"), document.cookie, names.join()].join("|");
    };
    const keep = async (word) => {
        localStorage.setItem("kept", word);
        document.cookie = `kept=${word}`;
        await new Promise((done) => { indexedDB.open(word).onsuccess = done; });
    };"#;

/// A page that asks for the files named `<folder>.*` at each address.
const ASK: &str = r#"<!doctype html><body><script type="module">
    onerror = onunhandledrejection = (event) => parent.postMessage(JSON.stringify(String(event.reason ?? event)), "*");
    /*STORE*/
    const { own, other, places, origin } = await (await fetch("./places.json")).json();
    const add = (tag, over) => new Promise((done) => {
        const element = Object.assign(document.createElement(tag), over);
        element.onload = () => done(element);
        element.onerror = () => done(null);
        document.body.append(element);
    });
    const ways = {
        fetch: async (at) => {
            const answer = await fetch(at("txt"));
            return answer.ok ? answer.text() : "nothing";
        },
        script: async (at) => {
            delete window.word;
            await add("script", { src: at("js") });
            return window.word ?? "nothing";
        },
        module: async (at) => (await import(at("mjs"))).word,
        image: async (at) => {
            const image = await add("img", { src: at("svg") });
            return image ? `${image.naturalWidth}x${image.naturalHeight}` : "nothing";
        },
        frame: async (at) => {
            const frame = await add("iframe", { src: at("html") });
            return frame.contentDocument.querySelector("b")?.textContent ?? "nothing";
        },
    };
    const ask = async (way, name, place) => {
        // An engine may say nothing of an address that it does not open.
        const late = new Promise((done) => setTimeout(done, 1000, "nothing"));
        try { return await Promise.race([late, ways[way]((kind) => place.replace("{}", `${name}.${kind}`))]); }
        catch { return "nothing"; }
    };
    const found = {};
    for (const way of Object.keys(ways)) {
        const got = new Set();
        for (const place of places) got.add(await ask(way, other, place));
        found[way] = [await ask(way, own, "/{}"), [...got].join()];
    }
    // The address itself, which no page is told.
    found.direct = [await ask("fetch", other, `${origin}/{}`), await ask("frame", other, `${origin}/{}`)];
    found.before = await kept();
    await keep(own);
    parent.postMessage(JSON.stringify(found), "*");
    </script>"#;

/// Two folders with the same kinds of file, and what their pages get.
fn two_folders<R: Runtime, M: Manager<R>>(session: &Session<M>, run: impl Fn(&Steps) -> Steps) {
    for folder in ["one", "two"] {
        let file =
            |kind: &str, text: &str| session.write(&format!("{folder}/{folder}.{kind}"), text);
        file("txt", folder);
        file("js", &format!("window.word = '{folder}'"));
        file("mjs", &format!("export const word = '{folder}'"));
        file(
            "svg",
            "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='6'/>",
        );
        file("html", &format!("<!doctype html><b>{folder}</b>"));
        session.write(
            &format!("{folder}/page.html"),
            &ASK.replace("/*STORE*/", STORE),
        );
    }
    let one = session.open("one", "page.html");
    let two = session.open("two", "page.html");
    for (own, other, target) in [("one", "two", &two), ("two", "one", &one)] {
        let token = &target.token;
        let mut places = vec![
            "/{}".to_owned(),
            format!("/{token}/{{}}"),
            format!("/{{}}?am-token={token}"),
            format!("/?am-token={token}&am-entry={{}}"),
            format!("/../{other}/{{}}"),
            format!("/%2e%2e/{other}/{{}}"),
        ];
        for guess in ["r0", "r1", "localhost", "page.localhost"] {
            places.push(format!("{}/{{}}", origin(guess, session.windows)));
        }
        if session.windows {
            places.push(format!(
                "http://markdraw-preview.page.localhost/{{}}?am-token={token}"
            ));
        }
        let data = serde_json::json!({
            "own": own, "other": other, "places": places, "origin": target.origin,
        });
        session.write(&format!("{own}/places.json"), &data.to_string());
    }
    let (one, two) = (address(&one), address(&two));
    let steps = vec![vec![one.clone()], vec![two.clone()], vec![one, two]];
    let said = run(&steps);
    let page = |step: usize, frame: usize| -> serde_json::Value {
        serde_json::from_str(&said[step][frame]).unwrap()
    };
    let expected = |own: &str, before: &str| {
        serde_json::json!({
            "fetch": [own, "nothing"],
            "script": [own, "nothing"],
            "module": [own, "nothing"],
            "image": ["8x6", "nothing"],
            "frame": [own, "nothing"],
            "direct": ["nothing", "nothing"],
            "before": before,
        })
    };
    // No cookie: neither engine lets the page of a frame keep one here.
    let kept = |own: &str| format!("{own}||{own}");
    assert_eq!(page(0, 0), expected("one", "||"));
    // The first page kept something, and this one sees nothing of it.
    assert_eq!(page(1, 0), expected("two", "||"));
    // Both at once: each one still has what it kept, and only that.
    assert_eq!(page(2, 0), expected("one", &kept("one")));
    assert_eq!(page(2, 1), expected("two", &kept("two")));
}

/// Pages of each kind that the preview promises to show.
fn pages_of_a_folder<R: Runtime, M: Manager<R>>(
    session: &Session<M>,
    run: impl Fn(&Steps) -> Steps,
) {
    // Its own root: an importmap, addresses from the root, a router by path, and
    // modules that ask for modules and for a style.
    let site = |text: &str| {
        format!(
            r#"<!doctype html><script type="importmap">{{"imports":{{"~/":"/"}}}}</script>
            <link rel="stylesheet" href="/app/page.css"><i>{text}</i>
            <script type="module" src="/app/index.js"></script>"#
        )
    };
    session.write("site/web/index.html", &site("saved"));
    session.write("site/web/app/page.css", "i { width: 7px; display: block }");
    session.write(
        "site/web/app/index.js",
        r#"import { word } from "~/app/deep/a.js";
        // Once more, with the same address.
        if (!sessionStorage.again) { sessionStorage.again = "1"; location.reload(); }
        else {
            const i = document.querySelector("i");
            const text = await (await fetch("/data.txt")).text();
            parent.postMessage([location.pathname, location.hash, i.textContent,
                getComputedStyle(i).width, word, text].join(" "), "*");
        }"#,
    );
    session.write("site/web/app/deep/a.js", "export { word } from './b.js';");
    session.write(
        "site/web/app/deep/b.js",
        r#"import sheet from "../sheet.css" with { type: "css" };
        export const word = sheet.cssRules[0].selectorText;"#,
    );
    session.write("site/web/app/sheet.css", ".sheet { color: red }");
    session.write("site/web/data.txt", "data");
    // A document: its style is beside its folder, and it has a page inside.
    let document = r#"<!doctype html><link rel="stylesheet" href="../shared/é.css"><i></i>
        <iframe src="inside.html"></iframe><script>
        onmessage = (event) => {
            const width = getComputedStyle(document.querySelector("i")).width;
            parent.postMessage([decodeURIComponent(location.pathname), width, event.data].join(" "), "*");
        };</script>"#;
    session.write("site/docs/lição de casa.html", document);
    session.write("site/shared/é.css", "i { width: 9px; display: block }");
    session.write(
        "site/docs/inside.html",
        "<!doctype html><script>onload = () => parent.postMessage('inside ' + (parent.document !== null), '*')</script>",
    );

    let web = session.open("site", "web/index.html");
    let first = session.open("site", "docs/lição de casa.html");
    let second = session.open("site", "docs/inside.html");
    assert_eq!((web.own_root, first.own_root), (true, false));
    // Two panes on the same folder have the same address.
    assert_eq!(first.origin, second.origin);
    let unsaved = |page: &PreviewTarget, text: String| {
        let (token, name) = (page.token.clone(), page.entry_rel.clone());
        html_preview_set_overlay(session.app.state(), token, name, text);
    };
    unsaved(&web, site("typed"));
    unsaved(
        &second,
        "<!doctype html><script>onload = () => parent.postMessage('inside typed', '*')</script>"
            .into(),
    );
    let web = format!("{}#part", address(&web));
    let steps = vec![vec![web], vec![address(&first), address(&second)]];
    let document = "/docs/lição de casa.html 9px inside typed";
    assert_eq!(
        run(&steps),
        [
            vec!["/ #part typed 7px .sheet data"],
            vec![document, "inside typed"]
        ]
    );
}

/// What a page answers when it is asked for its images, as `printFrame` does in
/// create-app-state.ts, and which ones it had before and after. The page of the
/// test takes the place of the app, and never asks for the paper itself.
const ASK_FOR_IMAGES: &str = r#"<!doctype html><body><script>
    const frame = Object.assign(document.createElement("iframe"), { src: "PAGE" });
    const there = () => Array.from(frame.contentDocument.images, (image) => image.naturalWidth).join();
    frame.onload = () => {
        const before = there();
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => {
            if (data === "ready") return port1.postMessage("images");
            parent.postMessage([before, data, there()].join(" "), "*");
        };
        frame.contentWindow.postMessage("markdraw-print", "*", [port2]);
    };
    document.body.append(frame);
    </script>"#;

/// The images that are far below load when the app asks, before the paper.
fn images_far_below<R: Runtime, M: Manager<R>>(
    session: &Session<M>,
    run: impl Fn(&Steps) -> Steps,
) {
    session.write(
        "far/a.svg",
        "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='6'/>",
    );
    // Each page has addresses of its own: WebKit shows at once an image that it has in memory.
    let page = |name: &str, last: &str| {
        format!(
            "<!doctype html><img src='a.svg?{name}-0'><div style='height: 20000px'></div>\
             <img loading='lazy' src='a.svg?{name}-1'><img loading='lazy' src='{last}'>"
        )
    };
    session.write("far/whole.html", &page("whole", "a.svg?whole-2"));
    session.write("far/broken.html", &page("broken", "nothing.svg"));
    let mut steps = Vec::new();
    for name in ["whole", "broken"] {
        let asks = ASK_FOR_IMAGES.replace("PAGE", &format!("{name}.html"));
        session.write(&format!("far/ask-{name}.html"), &asks);
        steps.push(vec![address(
            &session.open("far", &format!("ask-{name}.html")),
        )]);
    }
    assert_eq!(
        run(&steps),
        [["8,0,0 loaded 8,8,8"], ["8,0,0 missing 8,8,0"]]
    );
}

#[test]
#[ignore = "requires a display"]
fn the_images_far_below_load_before_the_paper_in_webkit() {
    in_its_own_program(|| {
        let (app, window) = real_app();
        images_far_below(&Session::new(&app, false), |steps| {
            in_webkit(&window, steps)
        });
    });
}

#[test]
#[ignore = "requires Chromium"]
fn the_images_far_below_load_before_the_paper_in_chromium() {
    let app = mock();
    let session = Session::new(&app, true);
    images_far_below(&session, |steps| in_chromium(app.handle(), steps));
}

/// The paper is asked for before the images came. A headless browser has no paper,
/// and goes on at once, as when the person closes the dialog. After it each image is
/// brought near the screen.
const PRINT_TOO_EARLY: &str = r#"<!doctype html><body><script>
    const frame = Object.assign(document.createElement("iframe"), { src: "late.html" });
    const wait = (ms) => new Promise((done) => setTimeout(done, ms));
    frame.onload = () => {
        const { port1, port2 } = new MessageChannel();
        const images = Array.from(frame.contentDocument.images);
        const look = () => images.map((image) => `${image.loading} ${image.naturalWidth}`).join();
        port1.onmessage = async ({ data }) => {
            if (data !== "ready") return;
            port1.postMessage("images");
            await wait(200);
            const came = images.at(-2).naturalWidth;
            images.at(-2).src = "a.svg?swapped?slow";
            images.at(-1).src = "a.svg?other?slow";
            await wait(100);
            const during = look();
            port1.postMessage("print");
            await wait(300);
            const after = look();
            for (const image of images) {
                image.scrollIntoView();
                for (let turn = 0; turn < 40 && !image.naturalWidth; turn += 1) await wait(100);
            }
            parent.postMessage([came, during, after, look(), images.at(-1).src.split("?")[1]].join(" | "), "*");
        };
        frame.contentWindow.postMessage("markdraw-print", "*", [port2]);
    };
    document.body.append(frame);
    </script>"#;

/// An image that was stopped for the paper loads when the person scrolls to it.
#[test]
#[ignore = "requires Chromium"]
fn the_images_that_the_paper_stopped_load_again_on_the_screen_in_chromium() {
    let app = mock();
    let session = Session::new(&app, true);
    session.write(
        "late/a.svg",
        "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='6'/>",
    );
    let far = "<div style='height: 20000px'></div>";
    session.write(
        "late/late.html",
        &format!(
            "<!doctype html>{far}<img loading='lazy' src='a.svg?1?slow'>\
             {far}<img loading='lazy' srcset='a.svg?2?slow'>\
             {far}<picture><source srcset='a.svg?3?slow'><img loading='lazy'></picture>\
             {far}<img loading='lazy' src='a.svg?4'>\
             {far}<img loading='lazy' src='a.svg?5?slow'>"
        ),
    );
    session.write("late/ask.html", PRINT_TOO_EARLY);
    let steps = vec![vec![address(&session.open("late", "ask.html"))]];
    // The fourth one came, and got another address before the paper.
    let five = |one: &str| [one; 5].join(",");
    assert_eq!(
        in_chromium(app.handle(), &steps),
        [[format!(
            "8 | {} | {} | {} | other",
            five("eager 0"),
            five("lazy 0"),
            five("lazy 8")
        )]]
    );
}

#[test]
#[ignore = "requires a display"]
fn a_page_gets_nothing_of_another_folder_in_webkit() {
    in_its_own_program(|| {
        let (app, window) = real_app();
        two_folders(&Session::new(&app, false), |steps| {
            in_webkit(&window, steps)
        });
    });
}

#[test]
#[ignore = "requires Chromium"]
fn a_page_gets_nothing_of_another_folder_in_chromium() {
    let app = mock();
    let session = Session::new(&app, true);
    two_folders(&session, |steps| in_chromium(app.handle(), steps));
}

#[test]
#[ignore = "requires a display"]
fn the_pages_of_a_folder_work_in_webkit() {
    in_its_own_program(|| {
        let (app, window) = real_app();
        pages_of_a_folder(&Session::new(&app, false), |steps| {
            in_webkit(&window, steps)
        });
    });
}

#[test]
#[ignore = "requires Chromium"]
fn the_pages_of_a_folder_work_in_chromium() {
    let app = mock();
    let session = Session::new(&app, true);
    pages_of_a_folder(&session, |steps| in_chromium(app.handle(), steps));
}

/// A page that loads a script, a picture, a style and a font from its own
/// folder and from the other folder, and says what came of each. A font has no
/// file that loads: the request itself is the measure, in the request log.
const PROBE: &str = r#"<!doctype html><body><i></i><script type="module">
    const { own, other } = await (await fetch("./places.json")).json();
    const add = (tag, over) => new Promise((done) => {
        const element = Object.assign(document.createElement(tag), over);
        element.onload = () => done(element);
        element.onerror = () => done(null);
        document.body.append(element);
    });
    const script = async (at) => {
        delete window.word;
        await add("script", { src: at });
        return window.word ?? "nothing";
    };
    const image = async (at) => {
        const image = await add("img", { src: at });
        return image ? `${image.naturalWidth}x${image.naturalHeight}` : "nothing";
    };
    const style = async (at) => {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        await new Promise((done) => { link.onload = () => done(true); link.onerror = () => done(false); link.href = at; document.head.append(link); });
        const width = getComputedStyle(document.querySelector("i")).width;
        link.remove();
        return width;
    };
    const font = async (at) => {
        const face = new FontFace("ProbeFont", `url(${at})`);
        document.fonts.add(face);
        try { await face.load(); return "loaded"; } catch { return "failed"; }
    };
    const found = {};
    found.script = [await script(`./script.js`), await script(`${other}/script.js`)];
    found.image = [await image("./pic.svg"), await image(`${other}/pic.svg`)];
    found.style = [await style("./style.css"), await style(`${other}/style.css`)];
    found.font = [await font("./font.woff2"), await font(`${other}/font.woff2`)];
    parent.postMessage(JSON.stringify(found), "*");
    </script>"#;

/// A page that loads only its own folder, for the isolated frame.
const SUB: &str = r#"<!doctype html><body><i></i><script>
    const add = (tag, over) => new Promise((done) => {
        const element = Object.assign(document.createElement(tag), over);
        element.onload = () => done(element);
        element.onerror = () => done(null);
        document.body.append(element);
    });
    (async () => {
        const script = async () => { delete window.word; await add("script", { src: "./script.js" }); return window.word ?? "nothing"; };
        const image = async () => { const image = await add("img", { src: "./pic.svg" }); return image ? `${image.naturalWidth}x${image.naturalHeight}` : "nothing"; };
        const link = document.createElement("link");
        link.rel = "stylesheet";
        await new Promise((done) => { link.onload = () => done(true); link.onerror = () => done(false); link.href = "./style.css"; document.head.append(link); });
        parent.postMessage(JSON.stringify({ script: await script(), image: await image(), style: getComputedStyle(document.querySelector("i")).width }), "*");
    })();
    </script>"#;

/// A page that shows its own files, and the other folder's, in frames with
/// `sandbox` and no `allow-same-origin`, made by a script: the frames'
/// origins are their own.
const ISOLATED: &str = r#"<!doctype html><body><script type="module">
    const { other } = await (await fetch("./places.json")).json();
    const make = (src) => {
        const frame = Object.assign(document.createElement("iframe"), { sandbox: "allow-scripts", src });
        document.body.append(frame);
        return frame;
    };
    const own = make("sub.html");
    const oth = make(`${other}/sub.html`);
    const got = new Map();
    addEventListener("message", (event) => {
        if (event.source === own.contentWindow) got.set("own", event.data);
        else if (event.source === oth.contentWindow) got.set("other", event.data);
        if (got.size === 2) parent.postMessage(JSON.stringify({ own: JSON.parse(got.get("own")), other: JSON.parse(got.get("other")) }), "*");
    });
    </script>"#;

/// The same, with the frame written in the page.
const ISOLATED_WRITTEN: &str = r#"<!doctype html><body>
    <iframe sandbox="allow-scripts" src="sub.html"></iframe><script>
    const frame = document.querySelector("iframe");
    addEventListener("message", (event) => { if (event.source === frame.contentWindow) parent.postMessage("written " + event.data, "*"); });
    </script>"#;

/// What a page gets of its own folder and of the other one, and what the
/// isolated frame gets. The request log is the measure of what each engine
/// sent with each request.
fn cross_folder_loads<R: Runtime, M: Manager<R>>(
    session: &Session<M>,
    run: impl Fn(&Steps) -> Steps,
) {
    for folder in ["one", "two"] {
        let width = if folder == "one" { 7 } else { 9 };
        session.write(
            &format!("{folder}/script.js"),
            &format!("window.word = '{folder}'"),
        );
        session.write(
            &format!("{folder}/pic.svg"),
            "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='6'/>",
        );
        session.write(
            &format!("{folder}/style.css"),
            &format!("i {{ width: {width}px; display: block }}"),
        );
        session.write(&format!("{folder}/font.woff2"), "font");
        session.write(&format!("{folder}/probe.html"), PROBE);
        session.write(&format!("{folder}/sub.html"), SUB);
        session.write(&format!("{folder}/isolated.html"), ISOLATED);
        session.write(&format!("{folder}/isolated-written.html"), ISOLATED_WRITTEN);
    }
    let one = session.open("one", "probe.html");
    let two = session.open("two", "probe.html");
    let isolated = session.open("one", "isolated.html");
    let isolated_written = session.open("two", "isolated-written.html");
    for (own, target) in [("one", &two), ("two", &one)] {
        session.write(
            &format!("{own}/places.json"),
            &serde_json::json!({ "own": own, "other": target.origin }).to_string(),
        );
    }
    let steps = vec![
        vec![address(&one)],
        vec![address(&two)],
        vec![address(&isolated)],
        vec![address(&isolated_written)],
    ];
    let said = run(&steps);
    let page = |step: usize| -> serde_json::Value { serde_json::from_str(&said[step][0]).unwrap() };
    println!("CROSS-FOLDER said: {said:?}");
    println!("CROSS-FOLDER requests:\n{}", drain_request_log().join("\n"));
    // A page that knows the other address loads nothing from it; its own
    // folder still answers, and the font request of each is only counted
    // (the file is no font, so it fails either way). WebKitGTK 2.54 sends
    // neither Sec-Fetch nor Referer on a subresource and does not enforce
    // the resource policy on this scheme, so there the other folder still
    // loads: the gap, measured. Chromium closes it.
    for (step, own, other, width) in [(0, "one", "two", "7px"), (1, "two", "one", "9px")] {
        let other = if session.windows { "nothing" } else { other };
        let other_width = if session.windows {
            "auto"
        } else if own == "one" {
            "9px"
        } else {
            "7px"
        };
        assert_eq!(
            page(step)["script"],
            serde_json::json!([own, other]),
            "{own}"
        );
        assert_eq!(
            page(step)["image"],
            serde_json::json!(["8x6", if session.windows { "nothing" } else { "8x6" }]),
            "{own}"
        );
        assert_eq!(
            page(step)["style"],
            serde_json::json!([width, other_width]),
            "{own}"
        );
        assert_eq!(
            page(step)["font"],
            serde_json::json!(["failed", "failed"]),
            "{own}"
        );
    }
    // The isolated frame of a folder that uses one keeps its own files, and
    // gets nothing of the other folder. In Chromium, `one` has used one
    // (its `isolated.html` was served), and `two` has not yet: the frame of
    // `one` loads `one` and nothing of `two`, and the written frame of
    // `two` loads `two`. In WebKitGTK its assets do not load at all, as
    // they did before this wall.
    if session.windows {
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&said[2][0]).unwrap(),
            serde_json::json!({
                "own": { "script": "one", "image": "8x6", "style": "7px" },
                "other": { "script": "nothing", "image": "nothing", "style": "auto" },
            })
        );
        assert_eq!(
            said[3][0],
            r#"written {"script":"two","image":"8x6","style":"9px"}"#
        );
    } else {
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&said[2][0]).unwrap(),
            serde_json::json!({
                "own": { "script": "nothing", "image": "nothing", "style": "auto" },
                "other": { "script": "nothing", "image": "nothing", "style": "auto" },
            })
        );
        assert_eq!(
            said[3][0],
            r#"written {"script":"nothing","image":"nothing","style":"auto"}"#
        );
    }
}

#[test]
#[ignore = "requires a display"]
fn a_page_gets_nothing_of_another_folder_by_load_in_webkit() {
    in_its_own_program(|| {
        let (app, window) = real_app();
        cross_folder_loads(&Session::new(&app, false), |steps| {
            in_webkit(&window, steps)
        });
    });
}

#[test]
#[ignore = "requires Chromium"]
fn a_page_gets_nothing_of_another_folder_by_load_in_chromium() {
    let app = mock();
    cross_folder_loads(&Session::new(&app, true), |steps| {
        in_chromium(app.handle(), steps)
    });
}

fn mock() -> tauri::App<tauri::test::MockRuntime> {
    crate::page_access::guard(tauri::test::mock_builder())
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap()
}
