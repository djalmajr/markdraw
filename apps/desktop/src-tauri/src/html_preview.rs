//! `markdraw-preview://` — a custom URI scheme that serves a single HTML
//! file's DIRECTORY as an isolated web origin, so multi-file pages and SPAs
//! preview with full fidelity. The scheme is app-namespaced (not a generic
//! `htmlpreview`) to avoid colliding with other apps' custom schemes.
//!
//! Why a scheme and not the `asset:` protocol + `<base href>`: `convertFileSrc`
//! encodes the whole path as one opaque segment, so a page's **root-absolute**
//! URLs (`/index.js`, `/assets/app.css`, importmap `~/` → `/`) resolve against
//! the asset origin root (the filesystem root), not the project folder — they
//! 404. Here every served directory gets an origin of its own (`origin`), whose
//! root maps to it, so `/index.js` → `<dir>/index.js` and ES modules /
//! importmaps / hash routing all work.
//!
//! ## Isolation
//! The host of a request, and nothing else in it, says which directory answers,
//! on the three systems. So a page asks for the files of its own directory with
//! any path and any query, and its storage is its own. The token in the host is
//! random (`new_token`), so a page cannot guess the address of another directory.
//!
//! The previewed page lives in an origin of its own (`origin`), distinct from
//! the app's. The frontend frames it sandboxed (`allow-scripts
//! allow-same-origin`, where "same-origin" means the preview's OWN origin, not
//! the app's), so it cannot reach the page of the app.
//!
//! It gets no answer from any command, on any system: Tauri takes it for a page
//! from outside, by its address, and no capability gives commands to those. This
//! does not depend on which scripts an engine runs in a frame. It holds while the
//! address does not match the name the scheme is registered with; see
//! `registered_name`, `origin` and `page_access.rs`, whose tests ask as this page.
//!
//! Only directories explicitly registered via `html_preview_register` are
//! servable (an allowlist), and each request is path-traversal-guarded both
//! lexically and via canonicalization.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use percent_encoding::percent_decode_str;
use regex::Regex;
use sha2::{Digest, Sha256};
use tauri::http::{Request, Response};
use tauri::{AppHandle, Manager, Runtime, Url};

/// The custom URI scheme. App-namespaced to avoid collisions; the frontend adds
/// the file to the address that `origin` makes with it.
pub const SCHEME: &str = "markdraw-preview";

/// What comes after the token in the host on Windows, as `serve` gets it: the
/// engine opens `http://<scheme>.<token>.preview.localhost` there. The extra
/// labels keep the address apart from the ones of the app (`page_access.rs`), and
/// from the one of a file (`local_files.rs`): the policy of the window tells the
/// two by this name.
const WINDOWS_HOST_END: &str = ".preview.localhost";

/// The name to register the scheme with. Tauri compares it with the scheme of a
/// page letter by letter, and an engine does not: it serves the page all the same
/// and writes the scheme in lower case. The capitals keep the address of a
/// preview apart from the ones of the app. On Windows the name is part of a host,
/// compared as written, and `WINDOWS_HOST_END` does this work.
pub const fn registered_name() -> &'static str {
    if cfg!(windows) {
        SCHEME
    } else {
        "Markdraw-Preview"
    }
}

/// Where the pages of `token` are, with no path.
pub fn origin(token: &str, windows: bool) -> String {
    if windows {
        format!("http://{SCHEME}.{token}{WINDOWS_HOST_END}")
    } else {
        format!("{SCHEME}://{token}")
    }
}

/// The token in the host of a request: the reverse of `origin`, after the engine
/// layer made `<scheme>://<host>` of the address on Windows.
fn token_of(host: &str, windows: bool) -> Option<&str> {
    if windows {
        host.strip_suffix(WINDOWS_HOST_END)
    } else {
        Some(host)
    }
}

/// The secret of this computer that the tokens are made with.
type Key = [u8; 32];

/// The key in `file`, or a new one that is kept there.
fn kept_key(file: &Path) -> std::io::Result<Key> {
    let kept = std::fs::read(file).ok().and_then(|key| key.try_into().ok());
    if let Some(key) = kept {
        return Ok(key);
    }
    let key = new_key()?;
    if let Some(folder) = file.parent() {
        std::fs::create_dir_all(folder)?;
    }
    crate::safe_write::write_beside_copies(file, &key, || ())?;
    Ok(key)
}

fn new_key() -> std::io::Result<Key> {
    let mut key = Key::default();
    getrandom::fill(&mut key)?;
    Ok(key)
}

/// The token of a directory: always the same one on this computer, because what a
/// page keeps in the engine belongs to its address, and not one that a page can
/// find out. In digits and lower case letters: a host has no others.
fn token_for(key: &Key, dir: &Path) -> String {
    let hash = Sha256::new()
        .chain_update(key)
        .chain_update(dir.as_os_str().as_encoded_bytes())
        .finalize();
    // Half of it. A whole one could be continued with more text without the key.
    hash[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Query marker the CSS-module transform appends to a rewritten import so the
/// handler serves that `.css` as a constructable-stylesheet JS module instead
/// of a raw stylesheet. See `rewrite_css_module_imports` / `css_module_js`.
const CSS_MODULE_MARKER: &str = "markdraw-css-module";

/// Maps preview tokens to the directory they serve, plus an optional in-memory
/// overlay so the file currently open in the editor previews its UNSAVED buffer
/// (the rest of the tree still comes from disk).
#[derive(Default)]
pub struct HtmlPreviewState {
    inner: Mutex<Inner>,
    key_file: OnceLock<PathBuf>,
    key: OnceLock<Key>,
}

impl HtmlPreviewState {
    /// `folder` is where the app keeps its settings. Without this, or when the
    /// folder takes no file, the tokens are only of this session.
    pub fn keep_key_in(&self, folder: &Path) {
        let _ = self.key_file.set(folder.join("preview-key"));
    }

    /// The previewed folder can have the settings of the app inside.
    fn is_key(&self, file: &Path) -> bool {
        let is_key = |key| crate::safe_write::is_same_file(file, key);
        self.key_file.get().is_some_and(|key| is_key(key))
    }

    /// Whether `address` is a page this app serves RIGHT NOW, and its canonical
    /// origin. Every part is checked, because a stranger can hand an address
    /// out and the print of a stranger's page prints a stranger's page: the
    /// scheme is the registered one (the engine writes it in lower case, and on
    /// Windows the name sits inside the host), the host is exactly one token
    /// registered in this session, and there is no user, no password and no
    /// port to smuggle anything in. The whole origin, the way `origin` writes
    /// it, comes back.
    pub fn registered(&self, address: &str, windows: bool) -> Option<String> {
        let url = Url::parse(address).ok()?;
        // On Windows the page is served as a plain `http` host; elsewhere the
        // custom scheme carries the token itself.
        if url.scheme() != if windows { "http" } else { SCHEME } {
            return None;
        }
        if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
            return None;
        }
        let host = url.host_str()?;
        // The address as the page really has it (`origin`'s own form): on
        // Windows the scheme is a label inside the host, and a second label
        // in there is somebody else's host; elsewhere the host is the token
        // alone — a host with dots fails the lookup below all the same.
        let token = match windows {
            true => host
                .strip_prefix(SCHEME)?
                .strip_prefix('.')?
                .strip_suffix(WINDOWS_HOST_END)?,
            false => host,
        };
        if token.is_empty() || token.contains('.') {
            return None;
        }
        // The token must be one of a folder registered in this session: a
        // well-formed stranger prints nothing.
        self.inner
            .lock()
            .unwrap()
            .by_token
            .contains_key(token)
            .then(|| origin(token, windows))
    }

    fn token(&self, dir: &Path) -> Result<String, String> {
        let key = match self.key.get() {
            Some(key) => *key,
            None => {
                let kept = self.key_file.get().map(|file| kept_key(file));
                let key = match kept {
                    Some(Ok(key)) => key,
                    _ => new_key().map_err(|e| e.to_string())?,
                };
                *self.key.get_or_init(|| key)
            }
        };
        Ok(token_for(&key, dir))
    }
}

#[derive(Default)]
struct Inner {
    by_token: HashMap<String, PathBuf>,
    by_dir: HashMap<PathBuf, String>,
    /// Tokens whose served page or script (also the editor's overlay) had
    /// the word `sandbox`: a folder that itself uses an isolated frame. Only
    /// for those is the resource-policy exception of an isolated frame
    /// given. It stays while the app is open: a page goes on being shown after
    /// its overlay is gone, and its frame can still ask for a file.
    sandbox: HashSet<String>,
    /// token → (normalized rel path → live content). Nested by rel so two
    /// documents that share a token — which happens in relative-document mode,
    /// where every file in a workspace folder serves from the SAME workspace
    /// root — can each carry their own unsaved buffer (split-pane previews) and
    /// dropping one preview's overlay never clobbers the other's.
    overlay: HashMap<String, HashMap<String, String>>,
}

/// What `html_preview_register` hands back to the frontend: the directory's
/// token, the origin of its pages, the entry file's path RELATIVE TO THE SERVED
/// ROOT, and whether the page is served from its own directory (`own_root`).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewTarget {
    token: String,
    origin: String,
    entry_rel: String,
    own_root: bool,
}

/// Whether an HTML entry should be served from its OWN directory at `/` (the
/// self-contained SPA / prototype case) rather than from the workspace folder.
///
/// True when the page declares an `importmap` or references a ROOT-ABSOLUTE
/// (`/…`, but not protocol-relative `//…`) script/stylesheet — both mean the
/// page treats `/` as the prototype root (root-absolute URLs, `~/ → /`
/// importmaps, `location.pathname` routers). Such a page MUST keep `/` mapped
/// to its own directory and load at `/` so its router matches the root route.
///
/// False for relative-only documents (`../assets/styles.css`, `other.html`):
/// those want the WORKSPACE folder as the origin so `../` climbs to shared
/// sibling directories, with the entry served at its true relative path so the
/// browser resolves relatives exactly like a `file://` open.
fn html_is_self_rooted(html: &str) -> bool {
    static IMPORTMAP: OnceLock<Regex> = OnceLock::new();
    static ROOT_ABS: OnceLock<Regex> = OnceLock::new();
    let importmap = IMPORTMAP.get_or_init(|| {
        Regex::new(r#"(?i)<script[^>]*\btype\s*=\s*["']importmap["']"#)
            .expect("valid importmap regex")
    });
    // A quote, then a single `/`, then a non-`/` (or a closing quote for the
    // bare-root `href="/"` case). The non-`/` lookahead excludes
    // protocol-relative `//cdn…` URLs, which are absolute, not root-rooted.
    let root_abs = ROOT_ABS.get_or_init(|| {
        Regex::new(r#"(?i)\b(?:src|href)\s*=\s*["']/(?:[^/]|["'])"#)
            .expect("valid root-absolute regex")
    });
    importmap.is_match(html) || root_abs.is_match(html)
}

/// Register the previewed file and return its (stable) token plus
/// the entry path relative to whatever directory ended up serving it.
///
/// `root` is the workspace folder the file was opened under; `rel` is the
/// file's path relative to it. The serving directory is chosen by inspecting
/// the entry file ON DISK (see `html_is_self_rooted`): a self-rooted SPA serves
/// from its own directory; a relative document serves from the workspace folder
/// so `../` works. Reading disk here — rather than the editor buffer in JS —
/// sidesteps a registration race where the new file's buffer hasn't loaded yet;
/// the live buffer is still applied as an overlay at serve time.
///
/// Idempotent per serving directory: the same canonical directory always yields
/// the same token, so the iframe URL stays cache-friendly across re-previews.
#[tauri::command]
pub fn html_preview_register(
    state: tauri::State<'_, HtmlPreviewState>,
    root: String,
    rel: String,
) -> Result<PreviewTarget, String> {
    let root_canon = std::fs::canonicalize(&root).map_err(|e| e.to_string())?;
    if !root_canon.is_dir() {
        return Err("html_preview_register: root is not a directory".into());
    }
    let rel_clean = clean_rel(&rel);
    let entry_abs = root_canon.join(&rel_clean);
    // Best-effort: an unreadable / not-yet-saved entry reads as empty, which is
    // not self-rooted → relative-document mode (the safe `file://`-like default).
    let content = std::fs::read_to_string(&entry_abs).unwrap_or_default();
    let own_root = html_is_self_rooted(&content);

    let (serve_dir, entry_rel) = if own_root {
        let dir = entry_abs
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| root_canon.clone());
        let name = entry_abs
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| rel_clean.clone());
        (dir, name)
    } else {
        (root_canon.clone(), rel_clean.clone())
    };
    let serve_dir = std::fs::canonicalize(&serve_dir).map_err(|e| e.to_string())?;

    let mut inner = state.inner.lock().unwrap();
    let token = if let Some(token) = inner.by_dir.get(&serve_dir).cloned() {
        token
    } else {
        let token = state.token(&serve_dir)?;
        inner.by_token.insert(token.clone(), serve_dir.clone());
        inner.by_dir.insert(serve_dir, token.clone());
        token
    };
    Ok(PreviewTarget {
        origin: origin(&token, cfg!(windows)),
        token,
        entry_rel,
        own_root,
    })
}

/// Set the live overlay for `token`: requests for `rel_path` serve `content`
/// (the editor's current, possibly unsaved, buffer) instead of the disk file.
#[tauri::command]
pub fn html_preview_set_overlay(
    state: tauri::State<'_, HtmlPreviewState>,
    token: String,
    rel_path: String,
    content: String,
) {
    let mut inner = state.inner.lock().unwrap();
    if inner.by_token.contains_key(&token) {
        inner
            .overlay
            .entry(token)
            .or_default()
            .insert(clean_rel(&rel_path), content);
    }
}

/// Drop the live overlay for one file under `token` (e.g. when its preview
/// closes), so future requests for it fall back to disk. Only that file's
/// buffer is removed — sibling previews sharing the token (relative-document
/// mode) keep theirs. The token's map is dropped once its last file leaves.
#[tauri::command]
pub fn html_preview_clear_overlay(
    state: tauri::State<'_, HtmlPreviewState>,
    token: String,
    rel_path: String,
) {
    let mut inner = state.inner.lock().unwrap();
    if let Some(map) = inner.overlay.get_mut(&token) {
        map.remove(&clean_rel(&rel_path));
        if map.is_empty() {
            inner.overlay.remove(&token);
        }
    }
}

/// Extract a query parameter's percent-decoded value from a raw query string.
fn query_param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        (k == key).then(|| percent_decode_str(v).decode_utf8_lossy().into_owned())
    })
}

/// The file to serve once the token is known: the request path when it has
/// one, else the `am-entry` query param (a page served at `/` so that its path router
/// matches the root route; the frontend names its file there),
/// else the conventional `index.html`.
fn effective_rel(rel: String, query: &str) -> String {
    if !rel.is_empty() {
        return rel;
    }
    query_param(query, "am-entry")
        .map(|e| clean_rel(&e))
        .filter(|e| !e.is_empty())
        .unwrap_or_else(|| "index.html".to_string())
}

/// Serve one preview request, for the directory that its host names (`origin`).
/// Registered on the Tauri builder; runs on Tauri's protocol thread (blocking
/// file IO is fine — preview assets are small and local, and a media answer
/// reads at most [`RANGE_CAP`] of the file, [`media_read::MAX_BYTES`] whole).
pub fn serve<R: Runtime>(
    app: &AppHandle<R>,
    request: Request<Vec<u8>>,
    windows: bool,
) -> Response<Vec<u8>> {
    #[cfg(test)]
    note_request(&request);
    let state = app.state::<HtmlPreviewState>();
    let uri = request.uri();
    let Some(token) = uri.host().and_then(|host| token_of(host, windows)) else {
        return not_found();
    };
    // Path arrives percent-encoded; decode, then lexically strip `..`/`.`/root.
    let decoded = percent_decode_str(uri.path()).decode_utf8_lossy();
    let query = uri.query().unwrap_or("");
    let rel = effective_rel(clean_rel(&decoded), query);

    // A rewritten CSS-module import (see rewrite_css_module_imports) asks for
    // the `.css` as a JS module exporting a constructable stylesheet.
    let as_css_module = query.contains(CSS_MODULE_MARKER);

    let mut inner = state.inner.lock().unwrap();
    let Some(root) = inner.by_token.get(token).cloned() else {
        return not_found();
    };
    let corp = cross_origin_policy(&request, inner.sandbox.contains(token));
    let is_own = is_of_its_own_page(&request, |page| {
        crate::page_access::is_page_of_app(app, page, windows)
    });
    // Live overlay wins for the open file (shows unsaved edits). The entry doc
    // is HTML, never a CSS module or JS, so serve it verbatim.
    if let Some(content) = inner.overlay.get(token).and_then(|m| m.get(&rel)).cloned() {
        if is_own && uses_sandbox(&content) {
            inner.sandbox.insert(token.to_owned());
        }
        return ok(
            corp,
            inject_preview_chrome(&content).into_bytes(),
            content_type_for("page.html"),
        );
    }
    drop(inner);

    // `clean_rel` already removed traversal lexically; canonicalize is the
    // second guard, catching symlinks that point outside the root. First, each
    // part below the root is read as a link itself, so a link to a network
    // place that no open folder covers is refused before it is followed.
    let candidate = root.join(&rel);
    let is_open = |target: &str| {
        crate::local_files::names(target, windows)
            .is_some_and(|target| crate::local_files::starts_in(&target, &root, windows))
    };
    if crate::local_files::has_unopened_network_link(
        &candidate,
        root.components().count(),
        &is_open,
    ) {
        return not_found();
    }
    let Ok(canon) = std::fs::canonicalize(&candidate) else {
        return not_found();
    };
    if !canon.starts_with(&root) || state.is_key(&canon) {
        return not_found();
    }
    // The engine's player asks for a media file in ranges and refuses one
    // whose answer has none, and a long video must not be read whole into
    // memory. Media takes its own path after every rule above: open the file
    // once, and take the size and the bytes from that one open file. A CSS
    // module is a JS text whatever its name, so it keeps the whole read.
    if is_media(&rel) && !as_css_module {
        let range = parse_range(
            request
                .headers()
                .get("Range")
                .and_then(|value| value.to_str().ok()),
        );
        // A folder has a size too, and to open a pipe waits for who writes in it.
        if !std::fs::metadata(&canon).is_ok_and(|meta| meta.is_file()) {
            return not_found();
        }
        let Ok(mut file) = File::open(&canon) else {
            return not_found();
        };
        let Ok(size) = file.metadata().map(|meta| meta.len()) else {
            return not_found();
        };
        return media_answer(corp, &rel, &mut file, size, range).unwrap_or_else(|_| not_found());
    }
    let Ok(bytes) = std::fs::read(&canon) else {
        return not_found();
    };
    if is_own
        && (is_html(&rel) || is_js_module(&rel))
        && std::str::from_utf8(&bytes).is_ok_and(uses_sandbox)
    {
        state.inner.lock().unwrap().sandbox.insert(token.to_owned());
    }

    // WKWebView rejects `import … with { type: "css" }`, so the preview acts as
    // a tiny bundler: CSS imported as a module is served as a JS module that
    // builds a CSSStyleSheet, and JS files have their CSS-module imports
    // rewritten to hit that path. Binary/invalid-UTF-8 files pass through.
    if as_css_module {
        let css = String::from_utf8_lossy(&bytes);
        return ok(
            corp,
            css_module_js(&css).into_bytes(),
            content_type_for("m.js"),
        );
    }
    if is_js_module(&rel) {
        if let Ok(js) = std::str::from_utf8(&bytes) {
            return ok(
                corp,
                rewrite_css_module_imports(js).into_bytes(),
                content_type_for(&rel),
            );
        }
    }
    if is_html(&rel) {
        if let Ok(html) = std::str::from_utf8(&bytes) {
            return ok(
                corp,
                inject_preview_chrome(html).into_bytes(),
                content_type_for(&rel),
            );
        }
    }
    ok(corp, bytes, content_type_for(&rel))
}

fn is_html(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    lower.ends_with(".html") || lower.ends_with(".htm")
}

/// A discreet, theme-agnostic scrollbar for the previewed page. The iframe is a
/// separate document/origin, so neither the app's global scrollbar CSS nor
/// <ScrollArea> reach inside it — without this, a page that doesn't style its
/// own scrollbar shows WKWebView's thick default. Injected at the very top of
/// <head> so a page that DOES style its scrollbar still overrides ours.
///
/// Deliberately uses ONLY `::-webkit-scrollbar` (a fixed-width custom bar) and
/// NOT the standard `scrollbar-width`/`scrollbar-color`: in WebKit, setting
/// those switches the element to the NATIVE macOS overlay scrollbar (which
/// fattens on hover/scroll) and makes WebKit ignore `::-webkit-scrollbar`. So
/// the standard props are intentionally absent — they'd reintroduce the thick
/// native bar this fix removes.
const PREVIEW_SCROLLBAR_CSS: &str = "<style data-markdraw-preview>\
::-webkit-scrollbar{width:8px;height:8px}\
::-webkit-scrollbar-track{background:transparent}\
::-webkit-scrollbar-thumb{background-color:rgba(128,128,128,.45);border:1px solid transparent;background-clip:padding-box;border-radius:9999px}\
::-webkit-scrollbar-thumb:hover{background-color:rgba(128,128,128,.65)}\
</style>";

/// How the app prints the page: only the frame can start it, and the app cannot
/// reach into another origin. The page gains nothing, because it could always
/// call `window.print()` (`allow-modals`), and its own listeners never see the
/// message. The app gets its answers on a port that it made, and the page prints
/// when it is told to (`printFrame` in create-app-state.ts). The script runs before
/// any of the page and leaves no element behind. On paper, a page that scrolls
/// inside its own `body` is let out of it, or only its visible part would print.
///
/// The page stops loading first, always: an engine holds `print()` back while
/// something is on its way, for ever when that never comes. `readyState` does
/// not tell: in WebKit a request made after the page was complete (an open
/// `fetch`, an `EventSource`, a new picture) holds it back too.
///
/// So the images that wait for the screen are asked for before that, on a message
/// of their own (`images`): an engine prints without them and says nothing. The
/// page answers when each one that is there now came or failed, and the app counts
/// the time. What did not come by then is stopped with the rest. Videos, frames and
/// fonts are not waited for.
///
/// A link inside the page can have led the frame to another page, and what prints
/// is what is on the screen: asked (`where`), the page answers with the address it
/// is at, part included. The app believes it only as an address of its own scheme
/// and host, and it is what a paper window of its own opens (macOS, `print_page.rs`).
///
/// An image that was stopped stays broken, so after the paper each one that was asked
/// for waits for the screen again, with the address that it has by then. The one that
/// counts is what was on its way right before the stop: an image that came can have got
/// another address since.
const PREVIEW_PRINT: &str = "<style data-markdraw-preview>\
@media print{html,body{height:auto!important;max-height:none!important;overflow:visible!important}}\
</style><script data-markdraw-preview>\
(function(){var print=window.print.bind(window),stop=window.stop.bind(window),app=window.parent,asked=[];\
document.currentScript.remove();\
window.addEventListener('message',function(e){\
if(e.source!==app||app===window||e.data!=='markdraw-print'||!e.ports[0])return;\
e.stopImmediatePropagation();var port=e.ports[0];\
port.onmessage=function(e){var word=e.data;if(word==='images')images(port);else if(word==='where'){\
port.postMessage(String(location.href))}else{\
var all=asked.splice(0).map(function(image){return{image:image,cut:busy(image)}});\
stop();print();all.forEach(back)}};\
port.postMessage('ready')},true);\
function find(root,all){root.querySelectorAll('*').forEach(function(n){\
if(n.localName==='img'&&(n.getAttribute('src')||n.getAttribute('srcset')||(n.parentNode&&n.parentNode.localName==='picture')))all.push(n);\
if(n.shadowRoot)find(n.shadowRoot,all)});return all}\
function again(n,name){var value=n.getAttribute(name);if(value!==null)n.setAttribute(name,value)}\
function busy(image){try{return!image.complete}catch(e){return true}}\
function back(one){try{var image=one.image,picture=image.parentNode;\
if(image.loading==='eager')image.loading='lazy';\
if(!one.cut)return;\
if(picture&&picture.localName==='picture')picture.querySelectorAll('source').forEach(function(n){again(n,'srcset')});\
again(image,'srcset');again(image,'src')}catch(e){}}\
function come(image){return new Promise(function(done){\
function end(){if(image.naturalWidth>0)done(true);\
else image.decode().then(function(){done(true)},function(){done(false)})}\
if(image.loading==='lazy'){asked.push(image);image.loading='eager'}\
if(image.complete)end();else{image.addEventListener('load',end);image.addEventListener('error',end)}})}\
function images(port){new Promise(function(done){done(Promise.all(find(document,[]).map(come)))})\
.then(function(all){return all.every(Boolean)},function(){return false})\
.then(function(all){port.postMessage(all?'loaded':'missing')})}})()\
</script>";

/// A link to another window or a site opens in the browser of the person. The page
/// cannot start a program, so it tells the page of the app, which asks
/// the person (`askToOpenLink` in html-preview.tsx). On the document, so that it comes after the listeners of the link and before the one
/// that the opener plugin puts on the window. It also tells when the page is pressed,
/// for its pane to be the active one: the app hears nothing of a press in a page.
/// A form that sends its search to `/` says which page it is of (`effective_rel`): the
/// folder has no first page of its own, and WebKit sends no `Referer` from here.
/// It tells of a key with Ctrl or ⌘ that the page leaves alone, after every listener of
/// the page heard it: the app answers to a few of them (`PAGE_KEY_COMMANDS` in
/// html-preview.tsx). Ctrl+P is prevented here, or the page would be printed: from then
/// on only a call of the page tells that it uses the key.
const PREVIEW_LINKS: &str = "<script data-markdraw-preview>\
(function(){var top=window.top;document.currentScript.remove();if(top===window)return;\
document.addEventListener('pointerdown',function(){top.postMessage({type:'markdraw-pressed'},'*')},true);\
window.addEventListener('keydown',function(e){\
if(!e.isTrusted||e.defaultPrevented||!(e.ctrlKey||e.metaKey))return;\
if(/^(Control|Shift|Alt|AltGraph|Meta|OS)$/.test(e.key))return;\
var print=/^p$/i.test(e.key),used=false;if(print){e.preventDefault();e.preventDefault=function(){used=true}}\
var key={type:'markdraw-key',key:e.key,code:e.code,ctrlKey:e.ctrlKey,metaKey:e.metaKey,shiftKey:e.shiftKey,altKey:e.altKey};\
setTimeout(function(){if(print?!used:!e.defaultPrevented)top.postMessage(key,'*')})});\
document.addEventListener('click',function(e){\
if(e.defaultPrevented||e.button!==0||e.metaKey||e.altKey)return;\
var link=e.composedPath().find(function(n){return n.nodeName==='A'&&n.href});if(!link)return;\
var base=document.querySelector('base[target]');\
var target=link.getAttribute('target')||(base&&base.getAttribute('target'));\
if(target!=='_blank'&&!e.ctrlKey&&!e.shiftKey)return;\
if(!/^(https?|mailto):/.test(link.href)||link.origin===location.origin)return;\
e.preventDefault();top.postMessage({type:'markdraw-open-link',url:link.href},'*')});\
document.addEventListener('submit',function(e){var form=e.target,by=e.submitter;\
function own(name){return(by&&by.getAttribute('form'+name))||form.getAttribute(name)}\
var to=new URL(own('action')||location.href,document.baseURI);\
var at=new URLSearchParams(location.search).get('am-entry')||decodeURIComponent(location.pathname.slice(1));\
if(e.defaultPrevented||!at||!/^get$/i.test(own('method')||'get')||to.host!==location.host||to.pathname!=='/')return;\
var field=document.createElement('input');field.type='hidden';field.name='am-entry';field.value=at;\
Node.prototype.appendChild.call(form,field);setTimeout(function(){field.remove()})})})()\
</script>";

fn is_html_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | 0x0c | b'\r')
}

fn starts_with_ignore_case(bytes: &[u8], pos: usize, needle: &[u8]) -> bool {
    bytes.len() - pos >= needle.len()
        && bytes[pos..pos + needle.len()]
            .iter()
            .zip(needle)
            .all(|(byte, expected)| byte.eq_ignore_ascii_case(expected))
}

/// Where the preview chrome goes: right after the doctype, or at the start
/// (after a BOM) when there is no doctype. Only a BOM, white space, comments
/// and bogus comments can come before the doctype; anything else means there
/// is no doctype. A comment ends at `-->` or `--!>` (`<!-->` and `<!--->` are
/// whole comments); a doctype ends at its first `>`, also inside quotes. A
/// comment or a doctype that never ends means there is no doctype. The rule
/// is the same as `injectionPoint` in html-preview.tsx.
fn injection_point(html: &str) -> usize {
    let bytes = html.as_bytes();
    let start = if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        3
    } else {
        0
    };
    let mut i = start;
    loop {
        while i < bytes.len() && is_html_space(bytes[i]) {
            i += 1;
        }
        if i >= bytes.len() {
            return start;
        }
        if bytes[i..].starts_with(b"<!--") {
            if i + 4 < bytes.len() && bytes[i + 4] == b'>' {
                i += 5;
                continue;
            }
            if i + 5 < bytes.len() && bytes[i + 4] == b'-' && bytes[i + 5] == b'>' {
                i += 6;
                continue;
            }
            let mut end: Option<usize> = None;
            let mut k = i + 4;
            while k + 2 < bytes.len() {
                if &bytes[k..k + 3] == b"-->" {
                    end = Some(k + 3);
                    break;
                }
                if k + 3 < bytes.len() && &bytes[k..k + 4] == b"--!>" {
                    end = Some(k + 4);
                    break;
                }
                k += 1;
            }
            match end {
                Some(pos) => i = pos,
                None => return start,
            }
            continue;
        }
        if starts_with_ignore_case(bytes, i, b"<!doctype") {
            // Its name can come with no space before it, as in `<!doctypehtml>`.
            return match bytes[i..].iter().position(|&byte| byte == b'>') {
                Some(pos) => i + pos + 1,
                None => start,
            };
        }
        if bytes[i..].starts_with(b"<!") || bytes[i..].starts_with(b"<?") {
            return match bytes[i..].iter().position(|&byte| byte == b'>') {
                Some(pos) => {
                    i = i + pos + 1;
                    continue;
                }
                None => start,
            };
        }
        if bytes[i..].starts_with(b"</") {
            if i + 2 < bytes.len() && bytes[i + 2].is_ascii_alphabetic() {
                return start;
            }
            return match bytes[i..].iter().position(|&byte| byte == b'>') {
                Some(pos) => {
                    i = i + pos + 1;
                    continue;
                }
                None => start,
            };
        }
        return start;
    }
}

/// Insert `PREVIEW_SCROLLBAR_CSS`, `PREVIEW_PRINT` and `PREVIEW_LINKS` right after the
/// doctype, or at the start when there's no doctype. The parser opens the head
/// by itself then, and a later `<head>` tag is ignored with its attributes.
fn inject_preview_chrome(html: &str) -> String {
    let pos = injection_point(html);
    format!(
        "{}{PREVIEW_SCROLLBAR_CSS}{PREVIEW_PRINT}{PREVIEW_LINKS}{}",
        &html[..pos],
        &html[pos..]
    )
}

/// True for files the browser loads as ES modules (where CSS-module imports may
/// appear and need rewriting).
fn is_js_module(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs")
}

/// Rewrite `import x from "y.css" with { type: "css" }` (and the legacy
/// `assert { type: "css" }`) into `import x from "y.css?markdraw-css-module"`,
/// dropping the unsupported import attribute. The marked URL is served by
/// `serve` as a JS module (see `css_module_js`). Best-effort and conservative:
/// it only touches imports that carry a `type: "css"` attribute, so ordinary
/// code is untouched. Files without such imports return unchanged (cheap).
fn rewrite_css_module_imports(js: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r#"(?s)\bimport\s+([A-Za-z_$][\w$]*)\s+from\s+(?:"([^"]+)"|'([^']+)')\s*(?:with|assert)\s*\{\s*type\s*:\s*(?:"css"|'css')\s*,?\s*\}"#,
        )
        .expect("valid css-module import regex")
    });
    re.replace_all(js, |caps: &regex::Captures| {
        let binding = &caps[1];
        let spec = caps
            .get(2)
            .or_else(|| caps.get(3))
            .map(|m| m.as_str())
            .unwrap_or("");
        let sep = if spec.contains('?') { '&' } else { '?' };
        format!("import {binding} from \"{spec}{sep}{CSS_MODULE_MARKER}\"")
    })
    .into_owned()
}

/// Wrap CSS text as a JS module exporting a constructable CSSStyleSheet — the
/// runtime shape `import sheet from "x.css" with { type: "css" }` would have
/// produced. The CSS is embedded as a JSON string literal (valid JS), so any
/// quotes/newlines/unicode are escaped safely.
fn css_module_js(css: &str) -> String {
    let literal = serde_json::to_string(css).unwrap_or_else(|_| "\"\"".to_string());
    format!("const sheet = new CSSStyleSheet();\nsheet.replaceSync({literal});\nexport default sheet;\n")
}

/// Lexically normalize a URL path into a safe relative path: percent-decoded
/// already, here we drop the leading slash and every `.`/`..`/root component,
/// keeping only `Normal` segments. `..` can never climb out of the root.
fn clean_rel(path: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    for comp in Path::new(path).components() {
        if let Component::Normal(s) = comp {
            parts.push(s.to_string_lossy().to_string());
        }
    }
    parts.join("/")
}

/// Content-Type by extension. Critical: `.js`/`.mjs` MUST be `text/javascript`
/// (not `text/plain`) or the webview refuses to execute `<script type=module>`,
/// which is the whole point of serving SPAs. The media types are the table of
/// `MIME_BY_EXT` (`apps/desktop/src/lib/media-asset.ts`): the same extensions,
/// the same types; a player that has to guess `octet-stream` refuses the file.
fn content_type_for(rel: &str) -> &'static str {
    let ext = Path::new(rel)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "txt" | "md" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "m4v" => "video/x-m4v",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mov" => "video/quicktime",
        "mpg" | "mpeg" => "video/mpeg",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "mp3" | "mpga" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "weba" => "audio/webm",
        "wasm" => "application/wasm",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => "application/octet-stream",
    }
}

/// One answer of a media file reads at most this much of it: the player asks
/// for the rest in another range, and many requests at once for a long file
/// must not each hold it in memory.
const RANGE_CAP: u64 = 4 * 1024 * 1024;

/// Whether the engine's player plays this file itself, in ranges: the video
/// and audio types of `MIME_BY_EXT`. Images and PDFs arrive whole as today.
fn is_media(rel: &str) -> bool {
    let kind = content_type_for(rel);
    kind.starts_with("video/") || kind.starts_with("audio/")
}

/// What one `Range` header asks for, before the size of the file is known.
enum Requested {
    /// `bytes=a-b` (with b ≥ a) or `bytes=a-`.
    From(u64, Option<u64>),
    /// `bytes=-n`, the last n bytes (n of zero asks for no byte, which is
    /// unsatisfiable, not a whole file).
    Suffix(u64),
}

/// The one simple byte range of a header. Anything else — no header, another
/// unit, two ranges, letters, numbers that do not fit in u64, an end below
/// its start — is `None`: the file goes whole, as with no header. No
/// arithmetic here can overflow: the parts are parsed as u64 or refused.
fn parse_range(header: Option<&str>) -> Option<Requested> {
    let (unit, spec) = header?.split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") || spec.contains(',') {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    let number = |text: &str| {
        text.bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| text.parse::<u64>().ok())
            .flatten()
    };
    match (first, last) {
        ("", "") => None,
        ("", last) => number(last).map(Requested::Suffix),
        (first, "") => number(first).map(|first| Requested::From(first, None)),
        (first, last) => number(first)
            .zip(number(last))
            .filter(|(first, last)| last >= first)
            .map(|(first, last)| Requested::From(first, Some(last))),
    }
}

/// The answer for a media file opened as the one that passed the rules above:
/// the range it was asked for, or the whole file — and over
/// [`media_read::MAX_BYTES`] the file is not read into memory, so one part of
/// it answers. The size and the bytes come from the one open `file`; a file
/// that became shorter during the read answers with what was read, and a file
/// that left nothing to read is an error, never a panic.
fn media_answer(
    corp: &'static str,
    rel: &str,
    file: &mut File,
    size: u64,
    requested: Option<Requested>,
) -> std::io::Result<Response<Vec<u8>>> {
    let kind = content_type_for(rel);
    let Some(requested) = requested else {
        if size > crate::media_read::MAX_BYTES {
            let bytes = read_span(file, 0, RANGE_CAP)?;
            if bytes.is_empty() {
                return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));
            }
            return Ok(partial(corp, kind, bytes, 0, size));
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        return Ok(whole_media(corp, kind, bytes));
    };
    let start = match requested {
        Requested::From(first, _) => first,
        Requested::Suffix(n) => size.saturating_sub(n),
    };
    if start >= size {
        return Ok(not_satisfiable(corp, size));
    }
    let wanted = match requested {
        Requested::From(_, Some(last)) => last.min(size - 1) - start + 1,
        _ => size - start,
    };
    let bytes = read_span(file, start, wanted.min(RANGE_CAP))?;
    if bytes.is_empty() {
        return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));
    }
    Ok(partial(corp, kind, bytes, start, size))
}

/// From the one open file: seek, then read at most `len` bytes. What the file
/// still has may be less than `len`; that part answers.
fn read_span(file: &mut File, start: u64, len: u64) -> std::io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.by_ref().take(len).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// One part of the file: `206` with the part, its place, and the offer of
/// more. The end names what was actually read, so no header says more than
/// the body holds.
fn partial(
    corp: &'static str,
    kind: &str,
    bytes: Vec<u8>,
    start: u64,
    size: u64,
) -> Response<Vec<u8>> {
    let end = start + bytes.len() as u64 - 1;
    Response::builder()
        .status(206)
        .header("Content-Type", kind)
        .header("Cache-Control", "no-store")
        .header("Cross-Origin-Resource-Policy", corp)
        .header("Accept-Ranges", "bytes")
        .header("Content-Range", format!("bytes {start}-{end}/{size}"))
        .header("Content-Length", bytes.len().to_string())
        .body(bytes)
        .unwrap()
}

/// The whole file, as `ok`, and the player learns that ranges are taken.
fn whole_media(
    corp: &'static str,
    kind: &str,
    bytes: Vec<u8>,
) -> Response<Vec<u8>> {
    Response::builder()
        .status(200)
        .header("Content-Type", kind)
        .header("Cache-Control", "no-store")
        .header("Cross-Origin-Resource-Policy", corp)
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", bytes.len().to_string())
        .body(bytes)
        .unwrap()
}

/// The range starts at or after the end: `416` with the size of the file and
/// none of its bytes.
fn not_satisfiable(corp: &'static str, size: u64) -> Response<Vec<u8>> {
    Response::builder()
        .status(416)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Cache-Control", "no-store")
        .header("Cross-Origin-Resource-Policy", corp)
        .header("Accept-Ranges", "bytes")
        .header("Content-Range", format!("bytes */{size}"))
        .body(b"Range Not Satisfiable".to_vec())
        .unwrap()
}

/// Whether the text has the word `sandbox`, in any case of letters: a page
/// that uses an isolated frame, written in the page or made by a script.
fn uses_sandbox(text: &str) -> bool {
    text.to_ascii_lowercase().contains("sandbox")
}

/// Whether the folder itself asks: a page of it, or the app, which shows it. A page of
/// another folder can ask for any file here, and what it asks for must not say how the
/// pages of this folder are made. Only the engines that send these headers read the
/// policy of an answer.
fn is_of_its_own_page(request: &Request<Vec<u8>>, is_app: impl Fn(&str) -> bool) -> bool {
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
    match header("sec-fetch-site") {
        Some("same-origin") => true,
        Some("cross-site") => {
            header("sec-fetch-mode") == Some("navigate") && header("referer").is_some_and(is_app)
        }
        _ => false,
    }
}

/// The `Cross-Origin-Resource-Policy` of an answer: `same-origin`, so a page
/// that knows another folder's address still loads nothing from it. The one
/// exception is the isolated frame of a folder that itself uses one
/// (`sandbox_seen`): a frame with `sandbox` and no `allow-same-origin` has an
/// origin of its own, and in Chromium its loads arrive as `Sec-Fetch-Site:
/// cross-site` with no Referer at all, while a page of another folder arrives
/// as `same-site` with a Referer of that folder. Those loads keep
/// `cross-origin`, so the frame keeps its own files. WebKitGTK sends neither
/// header on a subresource, so it gets `same-origin` and the isolated frame
/// there stays as it already is: its assets do not load. What is left: a
/// folder that uses such a frame is still open to one of another folder —
/// its requests look the same as its own, and the exception is the price of
/// keeping its own files.
fn cross_origin_policy(request: &Request<Vec<u8>>, sandbox_seen: bool) -> &'static str {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
    };
    if sandbox_seen
        && header("sec-fetch-site") == Some("cross-site")
        && header("sec-fetch-mode").is_some_and(|mode| mode != "navigate")
        && header("referer").is_none()
    {
        "cross-origin"
    } else {
        "same-origin"
    }
}

fn ok(corp: &'static str, bytes: Vec<u8>, content_type: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(200)
        .header("Content-Type", content_type)
        // The preview page is same-origin to its own assets; no app code reads
        // these, so keep them uncached during live editing.
        .header("Cache-Control", "no-store")
        .header("Cross-Origin-Resource-Policy", corp)
        .body(bytes)
        .unwrap()
}

fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(404)
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(b"Not Found".to_vec())
        .unwrap()
}

/// Test-only record of what each engine sent with a request, so the pages
/// tests can measure it before a rule is chosen from it.
#[cfg(test)]
static REQUEST_LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());

#[cfg(test)]
fn note_request(request: &Request<Vec<u8>>) {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("-")
            .to_owned()
    };
    let line = format!(
        "{} {} referer={} sec-fetch-site={} sec-fetch-mode={} sec-fetch-dest={} origin={}",
        request.uri().host().unwrap_or("-"),
        request.uri().path(),
        header("referer"),
        header("sec-fetch-site"),
        header("sec-fetch-mode"),
        header("sec-fetch-dest"),
        header("origin"),
    );
    REQUEST_LOG.lock().unwrap().push(line);
}

#[cfg(test)]
pub(crate) fn drain_request_log() -> Vec<String> {
    std::mem::take(&mut *REQUEST_LOG.lock().unwrap())
}

#[cfg(all(test, target_os = "linux"))]
mod pages;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_param_extracts_and_decodes() {
        assert_eq!(
            query_param("am-entry=index.html&v=3", "am-entry"),
            Some("index.html".to_string())
        );
        assert_eq!(
            query_param("am-entry=sub%2Fpage.html", "am-entry"),
            Some("sub/page.html".to_string())
        );
        // Mutation: matching by `contains` instead of exact key would let
        // `am-entry` answer for `entry` (or vice versa).
        assert_eq!(query_param("am-entry=a.html", "entry"), None);
        assert_eq!(query_param("v=1", "am-entry"), None);
    }

    /// The address `print_page` may print: `page_access` asks it, and a wrong
    /// answer here puts a stranger's page on the paper.
    #[test]
    fn registered_wants_a_serving_token_and_nothing_smuggled() {
        let state = HtmlPreviewState::default();
        state
            .inner
            .lock()
            .unwrap()
            .by_token
            .insert("0a1b".to_string(), PathBuf::from("/srv"));
        // A page of a registered folder, on each system, in the form the page
        // really has it (`origin`'s own).
        assert_eq!(
            state.registered("markdraw-preview://0a1b/page.html?v=1", false),
            Some("markdraw-preview://0a1b".to_string())
        );
        assert_eq!(
            state.registered(
                "http://markdraw-preview.0a1b.preview.localhost/page.html",
                true
            ),
            Some("http://markdraw-preview.0a1b.preview.localhost".to_string())
        );
        // Mutation: accepting any well-formed token printed a page the app
        // never registered — a stranger's address, served as a 404.
        assert_eq!(
            state.registered("markdraw-preview://dead/page.html", false),
            None
        );
        assert_eq!(
            state.registered("http://markdraw-preview.dead.preview.localhost/", true),
            None
        );
        // Smuggled parts of an address: no port, no user, no other scheme.
        assert_eq!(
            state.registered("markdraw-preview://0a1b:81/page.html", false),
            None
        );
        assert_eq!(
            state.registered("markdraw-preview://u@0a1b/page.html", false),
            None
        );
        assert_eq!(
            state.registered("https://markdraw-preview.0a1b.preview.localhost/", true),
            None
        );
        assert_eq!(
            state.registered("http://markdraw-preview.0a1b.preview.localhost:81/", true),
            None
        );
        // The host of the wrong system, and hosts that only look the part.
        assert_eq!(
            state.registered("http://markdraw-preview.0a1b.preview.localhost/", false),
            None
        );
        assert_eq!(
            state.registered("http://markdraw-preview.0a1b.x.preview.localhost/", true),
            None
        );
        assert_eq!(
            state.registered("http://markdraw-preview.preview.localhost/", true),
            None
        );
        assert_eq!(state.registered("not an address", false), None);
    }

    #[test]
    fn effective_rel_prefers_path_then_entry_then_index() {
        // A real path wins even when an am-entry is present.
        assert_eq!(
            effective_rel("assets/app.js".to_string(), "am-entry=index.html"),
            "assets/app.js"
        );
        // Root-served document: `/` + am-entry → the registered entry file.
        assert_eq!(
            effective_rel(String::new(), "am-entry=demo.html&v=0"),
            "demo.html"
        );
        // am-entry is traversal-guarded like any other path.
        assert_eq!(
            effective_rel(String::new(), "am-entry=..%2F..%2Fetc%2Fpasswd"),
            "etc/passwd"
        );
        assert_eq!(effective_rel(String::new(), "v=0"), "index.html");
    }

    #[test]
    fn clean_rel_strips_traversal_and_roots() {
        // Mutation: keeping `..` would let `htmlpreview://t/../../etc/passwd`
        // climb out of the served directory.
        assert_eq!(clean_rel("/../../etc/passwd"), "etc/passwd");
        assert_eq!(
            clean_rel("/assets/../assets/app.js"),
            "assets/assets/app.js"
        );
        assert_eq!(clean_rel("/./index.html"), "index.html");
        assert_eq!(clean_rel("/"), "");
        assert_eq!(clean_rel("/a/b/c.css"), "a/b/c.css");
    }

    #[test]
    fn clean_rel_join_stays_under_root() {
        let root = Path::new("/srv/preview");
        let joined = root.join(clean_rel("/../../../etc/shadow"));
        assert!(joined.starts_with(root), "join escaped root: {joined:?}");
    }

    #[test]
    fn content_type_modules_are_javascript() {
        // Mutation: returning text/plain here breaks ES module execution.
        assert_eq!(content_type_for("a.js"), "text/javascript; charset=utf-8");
        assert_eq!(content_type_for("a.mjs"), "text/javascript; charset=utf-8");
        assert_eq!(content_type_for("index.html"), "text/html; charset=utf-8");
        assert_eq!(content_type_for("s.css"), "text/css; charset=utf-8");
        assert_eq!(content_type_for("blob.bin"), "application/octet-stream");
    }

    #[test]
    fn rewrites_css_module_import_with_attribute() {
        // Mutation: leaving `with { type: "css" }` makes WKWebView throw
        // `Import attribute type "css" is not valid` and abort the module.
        let out = rewrite_css_module_imports(
            r#"import sheet from "./z-proto.css" with { type: "css" };"#,
        );
        assert_eq!(
            out,
            r#"import sheet from "./z-proto.css?markdraw-css-module";"#
        );
        assert!(!out.contains("type"));
    }

    #[test]
    fn rewrites_legacy_assert_and_single_quotes() {
        let out = rewrite_css_module_imports("import s from './a/b.css' assert { type: 'css' }\n");
        assert_eq!(out, "import s from \"./a/b.css?markdraw-css-module\"\n");
    }

    #[test]
    fn css_import_keeps_existing_query_with_ampersand() {
        let out =
            rewrite_css_module_imports(r#"import s from "./x.css?v=2" with { type: "css" };"#);
        assert!(
            out.contains(r#""./x.css?v=2&markdraw-css-module""#),
            "{out}"
        );
    }

    #[test]
    fn leaves_unrelated_imports_untouched() {
        // Mutation: an over-broad regex would corrupt ordinary imports or
        // JSON-module imports (which WKWebView DOES support).
        let src =
            "import x from \"./m.js\";\nimport d from \"./d.json\" with { type: \"json\" };\n";
        assert_eq!(rewrite_css_module_imports(src), src);
    }

    #[test]
    fn css_module_js_exports_a_constructable_sheet() {
        let js = css_module_js(".a{content:\"x\"}\n");
        assert!(js.contains("new CSSStyleSheet()"));
        assert!(js.contains("replaceSync("));
        assert!(js.contains("export default sheet"));
        // CSS embedded as a JSON string literal → quotes/newlines escaped.
        assert!(js.contains(r#"".a{content:\"x\"}\n""#), "{js}");
    }

    #[test]
    fn is_js_module_matches_module_extensions() {
        assert!(is_js_module("a.js"));
        assert!(is_js_module("dir/b.mjs"));
        assert!(is_js_module("c.cjs"));
        assert!(!is_js_module("style.css"));
        assert!(!is_js_module("page.html"));
    }

    #[test]
    fn injects_scrollbar_style_after_head() {
        let out = inject_preview_chrome("<html><head><title>x</title></head><body>y</body></html>");
        // No doctype: the chrome goes at the start, before the page's own
        // head content, so the page can still override it.
        assert!(out.starts_with("<style data-markdraw-preview>"), "{out}");
        assert!(out.find("data-markdraw-preview").unwrap() < out.find("<title>").unwrap());
        assert!(out.contains("::-webkit-scrollbar-thumb"));
    }

    /// The same cases, with the same prefixes, as the TypeScript tests in
    /// html-preview.vtest.tsx.
    const INJECTION_CASES: &[(&str, &str)] = &[
        (
            "<!doctype html><html><head><title>x</title></head><body>y</body></html>",
            "<!doctype html>",
        ),
        (
            "<html><head><title>x</title></head><body>y</body></html>",
            "",
        ),
        ("<!doctype html><p>fragment</p>", "<!doctype html>"),
        ("<!DOCTYPE HTML><p>x</p>", "<!DOCTYPE HTML>"),
        ("<!doctypehtml><p>x</p>", "<!doctypehtml>"),
        ("<!doctype><p>x</p>", "<!doctype>"),
        (
            r#"<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"><p>x</p>"#,
            r#"<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">"#,
        ),
        (
            r#"<!DOCTYPE html PUBLIC "x>y" "z"><p>x</p>"#,
            r#"<!DOCTYPE html PUBLIC "x>"#,
        ),
        ("<!doctype html", ""),
        ("\u{feff}<!doctype html><p>x</p>", "\u{feff}<!doctype html>"),
        (" \t\n<!doctype html><p>x</p>", " \t\n<!doctype html>"),
        (
            "<!-- note --><!doctype html><p>x</p>",
            "<!-- note --><!doctype html>",
        ),
        ("<!--><!doctype html><p>x</p>", "<!--><!doctype html>"),
        ("<!---><!doctype html><p>x</p>", "<!---><!doctype html>"),
        (
            "<!-- note --!><!doctype html><p>x</p>",
            "<!-- note --!><!doctype html>",
        ),
        (
            "<!-- <!doctype html> --><!doctype html><p>x</p>",
            "<!-- <!doctype html> --><!doctype html>",
        ),
        ("<!-- <!doctype html> --><p>x</p>", ""),
        ("<!-- note<!doctype html><p>x</p>", ""),
        (
            r#"<?xml version="1.0"?><!doctype html><p>x</p>"#,
            r#"<?xml version="1.0"?><!doctype html>"#,
        ),
        (
            "<!-- <head> --><!doctype html><p>x</p>",
            "<!-- <head> --><!doctype html>",
        ),
        ("<!doctype html><div title=\"<head>\">x</div>", "<!doctype html>"),
        ("<!doctype html><div title='<head>'>x</div>", "<!doctype html>"),
        (
            r#"<!doctype html><script>var s = "<head>";</script><p>x</p>"#,
            "<!doctype html>",
        ),
        ("<!doctype html><title><head></title><p>x</p>", "<!doctype html>"),
        ("<!doctype html><textarea><head></textarea><p>x</p>", "<!doctype html>"),
        ("<!doctype html><header>hi</header><p>x</p>", "<!doctype html>"),
        ("<header>hi</header><p>x</p>", ""),
        ("<!doctype html><p>café ☃</p>", "<!doctype html>"),
        ("café<p>☃</p>", ""),
        ("", ""),
        ("\u{feff}", "\u{feff}"),
        ("<!foo><!doctype html><p>x</p>", "<!foo><!doctype html>"),
        ("</ x><!doctype html><p>x</p>", "</ x><!doctype html>"),
        (
            r#"<html lang="en"><head data-x="1"><title>x</title></head><body>y</body></html>"#,
            "",
        ),
        (
            r#"<!doctype html><html lang="en"><head data-x="1"><title>x</title></head><body>y</body></html>"#,
            "<!doctype html>",
        ),
    ];

    #[test]
    fn injects_chrome_at_the_doctype_for_the_shared_cases() {
        let chrome = format!("{PREVIEW_SCROLLBAR_CSS}{PREVIEW_PRINT}{PREVIEW_LINKS}");
        for (input, prefix) in INJECTION_CASES {
            assert_eq!(injection_point(input), prefix.len(), "point for {input:?}");
            let out = inject_preview_chrome(input);
            assert_eq!(
                out,
                format!("{prefix}{chrome}{}", &input[prefix.len()..]),
                "insertion for {input:?}"
            );
            assert_eq!(out.replacen(&chrome, "", 1), *input, "round trip for {input:?}");
        }
    }

    #[test]
    fn injects_scrollbar_style_when_no_head() {
        // Mutation: skipping the prepend would leave a head-less fragment with
        // WKWebView's thick default scrollbar.
        let out = inject_preview_chrome("<p>fragment</p>");
        assert!(out.starts_with("<style data-markdraw-preview>"));
        assert!(out.ends_with("<p>fragment</p>"));
    }

    #[test]
    fn the_print_listener_runs_before_any_script_of_the_page() {
        for page in [
            "<html><head><script>own()</script></head></html>",
            "<script>own()</script>",
        ] {
            let out = inject_preview_chrome(page);
            let ours = out.find("'markdraw-print'").expect("no listener");
            assert!(ours < out.find("own()").unwrap(), "{out}");
            assert_eq!(out.matches("own()").count(), 1);
        }
    }

    /// The paper window of a Mac opens the page that is on the screen: asked
    /// `where`, the listener answers with its own address, and only that and
    /// `images` keep the page from printing.
    #[test]
    fn the_print_listener_answers_where_with_its_own_address() {
        let out = inject_preview_chrome("<!doctype html><p>x</p>");
        let handler = &out[out.find("port.onmessage").expect("no handler")..];
        // Mutation: routing `where` to the print branch leaves the paper without
        // an address of the screen; answering it after the print is answering a
        // page that already stopped.
        assert!(handler.contains("word==='images')images(port)"), "{handler}");
        assert!(handler.contains("word==='where'"), "{handler}");
        assert!(handler.contains("port.postMessage(String(location.href))"), "{handler}");
        assert!(
            handler.find("port.postMessage(String(location.href))") < handler.find("stop();print()"),
            "the answer comes after a print: {handler}"
        );
    }

    #[test]
    fn self_rooted_detects_importmap_and_root_absolute() {
        // importmap → the page treats `/` as its prototype root.
        assert!(html_is_self_rooted(
            r#"<script type="importmap">{"imports":{"~/":"/"}}</script>"#
        ));
        // root-absolute script / stylesheet → same.
        assert!(html_is_self_rooted(
            r#"<script type="module" src="/index.js"></script>"#
        ));
        assert!(html_is_self_rooted(
            r#"<link rel="stylesheet" href="/index.css">"#
        ));
        // bare root href still counts.
        assert!(html_is_self_rooted(r#"<a href="/">home</a>"#));
    }

    #[test]
    fn self_rooted_false_for_relative_documents() {
        // Mutation: classifying these as self-rooted would keep `/` mapped to
        // the file's own dir, so `../assets` could never climb to siblings.
        assert!(!html_is_self_rooted(
            r#"<link rel="stylesheet" href="../assets/styles.css">"#
        ));
        assert!(!html_is_self_rooted(
            r#"<a href="0002-lesson.html">next</a>"#
        ));
        assert!(!html_is_self_rooted(r#"<img src="./pic.png">"#));
        // Absolute & protocol-relative URLs are NOT root-absolute paths.
        assert!(!html_is_self_rooted(
            r#"<script src="//cdn.example.com/x.js"></script>"#
        ));
        assert!(!html_is_self_rooted(
            r#"<link href="https://fonts.example/x.css">"#
        ));
    }

    #[test]
    fn is_html_matches_html_extensions() {
        assert!(is_html("index.html"));
        assert!(is_html("a/b.htm"));
        assert!(!is_html("app.js"));
        assert!(!is_html("style.css"));
    }

    /// Folders with a page and a text each, in one session of the app.
    struct Session {
        app: tauri::App<tauri::test::MockRuntime>,
        folders: tempfile::TempDir,
    }

    impl Session {
        fn new() -> Self {
            let app = crate::page_access::guard(tauri::test::mock_builder())
                .build(tauri::test::mock_context(tauri::test::noop_assets()))
                .unwrap();
            let folders = tempfile::tempdir().unwrap();
            Self { app, folders }
        }

        /// Opens the page of `folder` as the frontend does, and gives its token.
        fn open(&self, folder: &str) -> String {
            let root = self.folders.path().join(folder);
            std::fs::create_dir_all(&root).unwrap();
            std::fs::write(root.join("page.html"), "<p>text</p>").unwrap();
            std::fs::write(root.join(format!("{folder}.txt")), folder).unwrap();
            let root = root.to_string_lossy().into_owned();
            html_preview_register(self.app.state(), root, "page.html".into())
                .unwrap()
                .token
        }

        fn ask(&self, address: &str, referer: &str, windows: bool) -> (u16, String) {
            // On Windows wry hands `http://<scheme>.<host>` over as `<scheme>://<host>`.
            let address = address.replace("http://markdraw-preview.", "markdraw-preview://");
            let request = Request::builder().uri(&address).header("referer", referer);
            let request = request.body(Vec::new()).unwrap();
            let answer = serve(self.app.handle(), request, windows);
            let status = answer.status().as_u16();
            (status, String::from_utf8(answer.into_body()).unwrap())
        }
    }

    #[test]
    fn a_folder_answers_at_its_own_address_and_at_no_other() {
        let session = Session::new();
        let token = session.open("one");
        let upper = token.to_uppercase();
        for windows in [false, true] {
            let at = |origin: &str| session.ask(&format!("{origin}/one.txt"), "", windows);
            assert_eq!(at(&origin(&token, windows)), (200, "one".into()));
            let unknown = (404, "Not Found".to_owned());
            for other in [
                // The address of the other systems.
                origin(&token, !windows),
                origin("r0", windows),
                "http://markdraw-preview..preview.localhost".into(),
                origin(&format!("{token}0"), windows),
                origin(&token[1..], windows),
                origin(&format!("a.{token}"), windows),
                origin(&format!("{token}.a"), windows),
                "http://markdraw-preview.page.localhost".into(),
                "http://markdraw-preview.preview.localhost".into(),
                "http://markdraw-preview.localhost".into(),
                format!("http://markdraw-preview.{token}.page.localhost"),
                format!("http://markdraw-preview.{token}.preview.localhost.example"),
                format!("http://markdraw-preview.{token}.example"),
            ] {
                assert_eq!(at(&other), unknown, "{other}, windows: {windows}");
            }
            // Only one spelling: an engine writes the host of Windows in lower case.
            assert_eq!(at(&origin(&upper, windows)), unknown, "{upper}");
        }
    }

    #[test]
    fn nothing_but_the_host_chooses_the_folder() {
        let session = Session::new();
        let one = session.open("one");
        // The last one opened, and the last one that got a text.
        let two = session.open("two");
        html_preview_set_overlay(
            session.app.state(),
            two.clone(),
            "unsaved.html".into(),
            "typed".into(),
        );
        for windows in [false, true] {
            let (mine, other) = (origin(&one, windows), origin(&two, windows));
            assert_eq!(
                session.ask(&format!("{other}/two.txt"), "", windows),
                (200, "two".into())
            );
            for path in [
                "/two.txt".to_owned(),
                "/unsaved.html".into(),
                format!("/{two}/two.txt"),
                format!("//{two}/two.txt"),
                "/../two/two.txt".into(),
                "/%2e%2e/two/two.txt".into(),
                "/..%2Ftwo%2Ftwo.txt".into(),
                format!("/two.txt?am-token={two}"),
                format!("/?am-token={two}&am-entry=two.txt"),
                format!("/?am-entry=/{two}/two.txt"),
                "/?am-entry=..%2Ftwo%2Ftwo.txt".into(),
            ] {
                let referers = [
                    String::new(),
                    format!("{other}/page.html"),
                    format!("{mine}/?am-token={two}"),
                    format!("{mine}/{two}/page.html"),
                ];
                for referer in referers {
                    let found = session.ask(&format!("{mine}{path}"), &referer, windows);
                    assert_eq!(found, (404, "Not Found".into()), "{path} {referer}");
                }
            }
            // The same signs do not take a page away from its own folder.
            let own = format!("{mine}/one.txt?am-token={two}");
            let found = session.ask(&own, &format!("{other}/page.html"), windows);
            assert_eq!(found, (200, "one".into()));
        }
    }

    #[test]
    fn a_folder_keeps_its_token_and_no_token_can_be_told_before() {
        let session = Session::new();
        let one = session.open("one");
        let two = session.open("two");
        assert_eq!(session.open("one"), one);
        assert_eq!(session.open("two"), two);
        let (mut all, mut any) = (u128::MAX, 0);
        for _ in 0..64 {
            // The first of a session, every time.
            let token = Session::new().open("one");
            let of_a_host = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
            assert!(token.len() == 32 && token.chars().all(of_a_host), "{token}");
            let bits = u128::from_str_radix(&token, 16).unwrap();
            all &= bits;
            any |= bits;
        }
        // Each of the 128 bits was seen both ways.
        assert_eq!((all, any), (0, u128::MAX));
    }

    /// What a page keeps in the engine belongs to its address.
    #[test]
    fn a_folder_has_the_same_token_when_the_app_opens_again() {
        let session = Session::new();
        let settings = session.folders.path().join("settings").join("app");
        let state = |folder: &Path| {
            let state = HtmlPreviewState::default();
            state.keep_key_in(folder);
            state
        };
        let of_session = session.app.state::<HtmlPreviewState>();
        of_session.keep_key_in(&settings);
        let token = session.open("one");
        let one = std::fs::canonicalize(session.folders.path().join("one")).unwrap();
        assert_eq!(state(&settings).token(&one).unwrap(), token);
        assert_ne!(state(&settings).token(&one.join("in")).unwrap(), token);
        let elsewhere = session.folders.path().join("other computer");
        assert_ne!(state(&elsewhere).token(&one).unwrap(), token);

        // A key that was cut is not used: a new one takes its place.
        std::fs::write(settings.join("preview-key"), "short").unwrap();
        let again = state(&settings).token(&one).unwrap();
        assert_ne!(again, token);
        assert_eq!(state(&settings).token(&one).unwrap(), again);
        let kept = std::fs::read(settings.join("preview-key")).unwrap();
        assert_eq!(kept.len(), 32);

        // The preview opens also when nothing can be kept.
        let blocked = state(&settings.join("preview-key"));
        let of_now = blocked.token(&one).unwrap();
        assert_eq!(blocked.token(&one).unwrap(), of_now);
        assert_ne!(of_now, again);
    }

    #[test]
    fn no_page_reads_the_key() {
        let session = Session::new();
        let settings = session.folders.path().join("home/settings");
        let of_session = session.app.state::<HtmlPreviewState>();
        of_session.keep_key_in(&settings);
        let home = session.open("home");
        std::fs::hard_link(settings.join("preview-key"), settings.join("other name")).unwrap();
        std::fs::write(settings.join("other"), "text").unwrap();
        for windows in [false, true] {
            let ask = |name: &str| {
                let address = format!("{}/settings/{name}", origin(&home, windows));
                session.ask(&address, "", windows)
            };
            assert_eq!(ask("other"), (200, "text".into()));
            for key in [
                "preview-key",
                "PREVIEW-KEY",
                "other%20name",
                "./preview-key?a",
            ] {
                assert_eq!(ask(key), (404, "Not Found".into()), "{key}");
            }
        }
    }

    /// A link whose target is written as a network place. On Linux the place
    /// itself is a file whose name holds the bars, so `canonicalize` would
    /// serve it today: the link is read itself, and refused before that.
    #[cfg(unix)]
    #[test]
    fn a_link_to_a_network_place_is_refused_before_it_is_followed() {
        let session = Session::new();
        let token = session.open("one");
        let root = session.folders.path().join("one");
        // The place as the link writes it: one file whose name holds the bars.
        let place = concat!("\\\\", "fake-server\\", "share\\", "one.txt");
        std::fs::write(
            PathBuf::from(format!("{}/{}", root.display(), place)),
            "one",
        )
        .unwrap();
        std::os::unix::fs::symlink(place, root.join("link.txt")).unwrap();
        std::os::unix::fs::symlink(root.join("one.txt"), root.join("local.txt")).unwrap();
        assert_eq!(
            session.ask(&format!("{}/link.txt", origin(&token, false)), "", false),
            (404, "Not Found".into())
        );
        assert_eq!(
            session.ask(&format!("{}/local.txt", origin(&token, false)), "", false),
            (200, "one".into())
        );
    }

    /// A chain of links inside the root is followed to the network place.
    #[cfg(unix)]
    #[test]
    fn a_chain_of_links_is_refused_before_it_is_followed() {
        let session = Session::new();
        let token = session.open("one");
        let root = session.folders.path().join("one");
        let place = concat!("\\\\", "fake-server\\", "share\\", "one.txt");
        // All of it is in the folder: only the check of the links refuses it.
        std::fs::create_dir_all(root.join("real")).unwrap();
        let target = PathBuf::from(format!("{}/real/{}", root.display(), place));
        std::fs::write(target, "one").unwrap();
        std::os::unix::fs::symlink(place, root.join("real/second")).unwrap();
        std::os::unix::fs::symlink("real/second", root.join("first")).unwrap();
        assert_eq!(
            session.ask(&format!("{}/first", origin(&token, false)), "", false),
            (404, "Not Found".into())
        );
    }

    #[test]
    fn the_resource_policy_keeps_only_the_isolated_frame_open() {
        let ask = |headers: &[(&str, &str)], sandbox_seen: bool| {
            let mut request = Request::builder().uri("markdraw-preview://one/script.js");
            for (name, value) in headers {
                request = request.header(*name, *value);
            }
            let request = request.body(Vec::new()).unwrap();
            cross_origin_policy(&request, sandbox_seen)
        };
        // As Chromium sent them: its own folder, and the other folder.
        assert_eq!(
            ask(
                &[
                    ("sec-fetch-site", "same-origin"),
                    ("sec-fetch-mode", "no-cors"),
                    ("referer", "markdraw-preview://one/probe.html")
                ],
                true
            ),
            "same-origin"
        );
        assert_eq!(
            ask(
                &[
                    ("sec-fetch-site", "same-site"),
                    ("sec-fetch-mode", "no-cors"),
                    ("referer", "markdraw-preview://one/")
                ],
                true
            ),
            "same-origin"
        );
        // The isolated frame: cross-site, no Referer, and only for a folder
        // that itself uses one. For any other folder, always `same-origin`.
        let isolated = &[
            ("sec-fetch-site", "cross-site"),
            ("sec-fetch-mode", "no-cors"),
        ][..];
        assert_eq!(ask(isolated, true), "cross-origin");
        assert_eq!(ask(isolated, false), "same-origin");
        // A navigation from the app, and WebKitGTK, which sends neither header.
        assert_eq!(
            ask(
                &[
                    ("sec-fetch-site", "cross-site"),
                    ("sec-fetch-mode", "navigate"),
                    ("referer", "http://tauri.localhost/")
                ],
                true
            ),
            "same-origin"
        );
        assert_eq!(ask(&[], true), "same-origin");
    }

    /// The policy of the answer to `file`, asked with these headers.
    fn policy(session: &Session, token: &str, file: &str, headers: &[(&str, &str)]) -> String {
        let mut request = Request::builder().uri(format!("{}/{file}", origin(token, false)));
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let request = request.body(Vec::new()).unwrap();
        let answer = serve(session.app.handle(), request, false);
        assert_eq!(answer.status(), 200, "{file}");
        let policy = &answer.headers()["Cross-Origin-Resource-Policy"];
        policy.to_str().unwrap().to_owned()
    }

    /// As Chromium sends them.
    const FROM_ISOLATED_FRAME: &[(&str, &str)] = &[
        ("sec-fetch-site", "cross-site"),
        ("sec-fetch-mode", "no-cors"),
    ];
    const FROM_APP: &[(&str, &str)] = &[
        ("sec-fetch-site", "cross-site"),
        ("sec-fetch-mode", "navigate"),
        ("referer", "tauri://localhost/"),
    ];
    const FROM_ITS_PAGE: &[(&str, &str)] = &[
        ("sec-fetch-site", "same-origin"),
        ("sec-fetch-mode", "no-cors"),
        ("referer", "markdraw-preview://own/page.html"),
    ];

    #[test]
    fn a_folder_that_shows_an_isolated_frame_keeps_its_files_for_it() {
        for from in [FROM_APP, FROM_ITS_PAGE] {
            let session = Session::new();
            let token = session.open("one");
            let page = session.folders.path().join("one/sandbox.html");
            std::fs::write(page, "<iframe sandbox='allow-scripts'></iframe>").unwrap();
            assert_eq!(policy(&session, &token, "one.txt", &[]), "same-origin");
            let isolated = || policy(&session, &token, "one.txt", FROM_ISOLATED_FRAME);
            assert_eq!(isolated(), "same-origin");
            policy(&session, &token, "sandbox.html", from);
            assert_eq!(isolated(), "cross-origin");
        }
    }

    /// The word in a file says nothing when it is somebody else who asks for the file.
    #[test]
    fn a_page_of_another_folder_does_not_open_this_one() {
        let session = Session::new();
        let token = session.open("one");
        let page = session.folders.path().join("one/about.html");
        std::fs::write(page, "<p>About sandboxing</p>").unwrap();
        let other = "markdraw-preview://two/page.html";
        for from in [
            &[("sec-fetch-site", "same-site"), ("sec-fetch-mode", "no-cors"), ("referer", other)][..],
            &[("sec-fetch-site", "same-site"), ("sec-fetch-mode", "navigate"), ("referer", other)],
            &[("sec-fetch-site", "cross-site"), ("sec-fetch-mode", "navigate"), ("referer", other)],
            // An isolated frame of the other page, which sends no referer.
            &[("sec-fetch-site", "cross-site"), ("sec-fetch-mode", "navigate")],
            FROM_ISOLATED_FRAME,
            &[],
        ] {
            policy(&session, &token, "about.html", from);
            let isolated = policy(&session, &token, "one.txt", FROM_ISOLATED_FRAME);
            assert_eq!(isolated, "same-origin", "{from:?}");
        }
    }

    #[test]
    fn a_page_with_an_isolated_frame_keeps_its_files_after_the_text_is_saved() {
        let session = Session::new();
        let token = session.open("one");
        let isolated = || policy(&session, &token, "one.txt", FROM_ISOLATED_FRAME);
        html_preview_set_overlay(
            session.app.state(),
            token.clone(),
            "typed.html".into(),
            "<iframe SANDBOX='allow-scripts'></iframe>".into(),
        );
        assert_eq!(isolated(), "same-origin");
        policy(&session, &token, "typed.html", FROM_APP);
        assert_eq!(isolated(), "cross-origin");
        html_preview_clear_overlay(session.app.state(), token.clone(), "typed.html".into());
        assert_eq!(isolated(), "cross-origin");
    }

    #[test]
    fn the_origin_of_a_page_on_each_system() {
        assert_eq!(origin("0a1b", false), "markdraw-preview://0a1b");
        assert_eq!(
            origin("0a1b", true),
            "http://markdraw-preview.0a1b.preview.localhost"
        );
    }

    #[test]
    fn a_page_shows_an_image_of_a_dot_folder() {
        let session = Session::new();
        let token = session.open("one");
        let root = session.folders.path().join("one");
        for (rel, content) in [
            (".assets/a.png", "dot-root-image"),
            ("notes/.img/a.png", "dot-nested-image"),
        ] {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, content).unwrap();
        }
        for windows in [false, true] {
            let at = origin(&token, windows);
            assert_eq!(session.ask(&format!("{at}/.assets/a.png"), "", windows).1, "dot-root-image");
            assert_eq!(session.ask(&format!("{at}/notes/.img/a.png"), "", windows).1, "dot-nested-image");
        }
    }

    #[test]
    fn the_link_script_runs_before_any_script_of_the_page() {
        let out = inject_preview_chrome("<head><script>own()</script></head>");
        let ours = out.find("'markdraw-open-link'").expect("no listener");
        assert!(ours < out.find("own()").unwrap(), "{out}");
    }

    /// The bytes of a media fixture at one place: counted in the test, never
    /// taken from what the answer says.
    fn part_of(at: u64) -> u8 {
        (at % 251) as u8
    }

    fn write_media(session: &Session, folder: &str, name: &str, size: u64) {
        let path = session.folders.path().join(folder).join(name);
        let bytes: Vec<u8> = (0..size).map(part_of).collect();
        std::fs::write(path, bytes).unwrap();
    }

    /// Asks for one file with these headers and returns the whole answer.
    fn fetch(
        session: &Session,
        token: &str,
        file: &str,
        headers: &[(&str, &str)],
    ) -> Response<Vec<u8>> {
        let mut request = Request::builder().uri(format!("{}/{file}", origin(token, false)));
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let request = request.body(Vec::new()).unwrap();
        serve(session.app.handle(), request, false)
    }

    fn header_of(answer: &Response<Vec<u8>>, name: &str) -> String {
        answer
            .headers()
            .get(name)
            .unwrap_or_else(|| panic!("no {name} in the answer"))
            .to_str()
            .unwrap()
            .to_owned()
    }

    fn media_session() -> (Session, String) {
        let session = Session::new();
        let token = session.open("one");
        (session, token)
    }

    #[test]
    fn every_type_of_the_media_the_frontend_names() {
        // One line per entry of `MIME_BY_EXT`, as `media-asset.ts` writes it.
        for (ext, want) in [
            ("png", "image/png"),
            ("jpg", "image/jpeg"),
            ("jpeg", "image/jpeg"),
            ("gif", "image/gif"),
            ("webp", "image/webp"),
            ("svg", "image/svg+xml"),
            ("bmp", "image/bmp"),
            ("ico", "image/x-icon"),
            ("avif", "image/avif"),
            ("pdf", "application/pdf"),
            ("mp4", "video/mp4"),
            ("m4v", "video/x-m4v"),
            ("webm", "video/webm"),
            ("ogv", "video/ogg"),
            ("mov", "video/quicktime"),
            ("mpg", "video/mpeg"),
            ("mpeg", "video/mpeg"),
            ("mkv", "video/x-matroska"),
            ("avi", "video/x-msvideo"),
            ("mp3", "audio/mpeg"),
            ("m4a", "audio/mp4"),
            ("wav", "audio/wav"),
            ("ogg", "audio/ogg"),
            ("oga", "audio/ogg"),
            ("opus", "audio/ogg"),
            ("flac", "audio/flac"),
            ("aac", "audio/aac"),
            ("mpga", "audio/mpeg"),
            ("weba", "audio/webm"),
        ] {
            assert_eq!(content_type_for(&format!("movie.{ext}")), want, ".{ext}");
        }
    }

    #[test]
    fn the_part_a_player_asks_for_answers_as_one_part() {
        let (session, token) = media_session();
        let size: u64 = 6 * 1024 * 1024;
        write_media(&session, "one", "clip.mp4", size);
        let at = |range: &str| fetch(&session, &token, "clip.mp4", &[("Range", range)]);
        // A closed part: its bytes and only them.
        let answer = at("bytes=1000-1999");
        assert_eq!(answer.status(), 206);
        assert_eq!(answer.body(), &(1000..2000).map(part_of).collect::<Vec<u8>>());
        assert_eq!(header_of(&answer, "Content-Range"), format!("bytes 1000-1999/{size}"));
        assert_eq!(header_of(&answer, "Content-Length"), "1000");
        assert_eq!(header_of(&answer, "Accept-Ranges"), "bytes");
        assert_eq!(header_of(&answer, "Content-Type"), "video/mp4");
        // An open end gets the first 4 MiB of it; the player asks for the rest.
        let answer = at("bytes=1000-");
        assert_eq!(answer.status(), 206);
        assert_eq!(answer.body().len(), 4 * 1024 * 1024);
        assert_eq!(answer.body()[0], part_of(1000));
        let last = 1000 + 4 * 1024 * 1024 - 1;
        assert_eq!(header_of(&answer, "Content-Range"), format!("bytes 1000-{last}/{size}"));
        // The last bytes of the file.
        let answer = at("bytes=-1000");
        assert_eq!(answer.status(), 206);
        assert_eq!(answer.body(), &((size - 1000..size).map(part_of).collect::<Vec<u8>>()));
        assert_eq!(
            header_of(&answer, "Content-Range"),
            format!("bytes {}-{}/{size}", size - 1000, size - 1)
        );
        // A closed part longer than the limit is cut at it, not read whole.
        let answer = at(&format!("bytes=0-{}", size - 1));
        assert_eq!(answer.status(), 206);
        assert_eq!(answer.body().len(), 4 * 1024 * 1024);
        assert_eq!(
            header_of(&answer, "Content-Range"),
            format!("bytes 0-{}/{}", 4 * 1024 * 1024 - 1, size)
        );
    }

    #[test]
    fn a_part_at_or_after_the_end_answers_with_the_size_alone() {
        let (session, token) = media_session();
        let size: u64 = 10;
        write_media(&session, "one", "clip.mp4", size);
        for range in ["bytes=10-", "bytes=11-", "bytes=10-20", "bytes=-0"] {
            let answer = fetch(&session, &token, "clip.mp4", &[("Range", range)]);
            assert_eq!(answer.status(), 416, "{range}");
            assert_eq!(header_of(&answer, "Content-Range"), format!("bytes */{size}"), "{range}");
            assert_eq!(answer.body(), b"Range Not Satisfiable", "{range} says bytes");
        }
    }

    #[test]
    fn a_header_that_is_not_one_simple_part_of_bytes_is_ignored() {
        let (session, token) = media_session();
        let size: u64 = 10;
        write_media(&session, "one", "clip.mp4", size);
        let whole = (0..size).map(part_of).collect::<Vec<u8>>();
        for range in [
            "bytes=0-1,4-5", // two parts
            "items=0-1",     // another unit
            "bytes=abc",     // letters
            "bytes=",        // nothing where a number goes
            "bytes=-",
            "bytes=5-2", // an end below its start
            "bytes=99999999999999999999999-", // a number that does not fit
        ] {
            let answer = fetch(&session, &token, "clip.mp4", &[("Range", range)]);
            assert_eq!(answer.status(), 200, "{range}");
            assert_eq!(answer.body(), &whole, "{range}");
            assert!(answer.headers().get("Content-Range").is_none(), "{range}");
        }
    }

    #[test]
    fn a_number_at_the_end_of_a_computer_word_answers_without_overflowing() {
        let (session, token) = media_session();
        let size: u64 = 10;
        write_media(&session, "one", "clip.mp4", size);
        let whole = (0..size).map(part_of).collect::<Vec<u8>>();
        let at = |range: &str| fetch(&session, &token, "clip.mp4", &[("Range", range)]);
        // A start past every file: refused by its size, not wrapped around.
        let answer = at("bytes=18446744073709551615-18446744073709551615");
        assert_eq!(answer.status(), 416);
        assert_eq!(header_of(&answer, "Content-Range"), format!("bytes */{size}"));
        // A suffix longer than the file is the whole of it.
        let answer = at("bytes=-18446744073709551615");
        assert_eq!(answer.status(), 206);
        assert_eq!(answer.body(), &whole);
        assert_eq!(header_of(&answer, "Content-Range"), format!("bytes 0-{}/{size}", size - 1));
        // An end past the file is cut at the file.
        let answer = at("bytes=0-18446744073709551615");
        assert_eq!(answer.status(), 206);
        assert_eq!(answer.body(), &whole);
    }

    #[test]
    fn a_media_file_with_no_part_asked_arrives_whole_with_the_offer() {
        let (session, token) = media_session();
        let size: u64 = 10;
        write_media(&session, "one", "clip.mp4", size);
        let answer = fetch(&session, &token, "clip.mp4", &[]);
        assert_eq!(answer.status(), 200);
        assert_eq!(answer.body(), &(0..size).map(part_of).collect::<Vec<u8>>());
        assert_eq!(header_of(&answer, "Accept-Ranges"), "bytes");
        assert!(answer.headers().get("Content-Range").is_none());
    }

    #[test]
    fn a_media_file_too_long_to_hold_is_answered_with_its_first_part() {
        let (session, token) = media_session();
        let path = session.folders.path().join("one/clip.mp4");
        let size = crate::media_read::MAX_BYTES + 1024;
        std::fs::File::create(&path)
            .unwrap()
            .set_len(size)
            .unwrap();
        let answer = fetch(&session, &token, "clip.mp4", &[]);
        assert_eq!(answer.status(), 206);
        assert_eq!(answer.body().len(), 4 * 1024 * 1024);
        assert_eq!(header_of(&answer, "Content-Length"), "4194304");
        assert_eq!(
            header_of(&answer, "Content-Range"),
            format!("bytes 0-{}/{}", 4 * 1024 * 1024 - 1, size)
        );
    }

    #[test]
    fn a_refused_media_file_says_nothing_of_its_size_to_a_range() {
        let session = Session::new();
        let settings = session.folders.path().join("home/settings");
        session.app.state::<HtmlPreviewState>().keep_key_in(&settings);
        let token = session.open("home");
        std::fs::hard_link(settings.join("preview-key"), settings.join("clip.mp4")).unwrap();
        let answer = fetch(
            &session,
            &token,
            "settings/clip.mp4",
            &[("Range", "bytes=0-3")],
        );
        assert_eq!(answer.status(), 404);
        assert_eq!(answer.body(), b"Not Found");
        assert!(answer.headers().get("Content-Range").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_media_link_to_a_network_place_says_nothing_of_its_size_to_a_range() {
        let (session, token) = media_session();
        let root = session.folders.path().join("one");
        let place = concat!("\\\\", "fake-server\\", "share\\", "clip.mp4");
        std::fs::write(
            PathBuf::from(format!("{}/{}", root.display(), place)),
            "clip",
        )
        .unwrap();
        std::os::unix::fs::symlink(place, root.join("far.mp4")).unwrap();
        let answer = fetch(&session, &token, "far.mp4", &[("Range", "bytes=0-3")]);
        assert_eq!(answer.status(), 404);
        assert_eq!(answer.body(), b"Not Found");
        assert!(answer.headers().get("Content-Range").is_none());
    }

    #[test]
    fn a_folder_with_the_name_of_a_video_says_nothing_of_its_size() {
        let (session, token) = media_session();
        std::fs::create_dir(session.folders.path().join("one/season.mp4")).unwrap();
        for range in ["bytes=0-3", "bytes=99999999-", "bytes=-2", "bytes=-0"] {
            let answer = fetch(&session, &token, "season.mp4", &[("Range", range)]);
            assert_eq!(answer.status(), 404, "{range}");
            assert!(answer.headers().get("Content-Range").is_none(), "{range}");
        }
    }

    /// Whole, a part, and no part: the page of another folder is kept out of each.
    #[test]
    fn a_media_file_has_the_same_policy_as_any_other_file() {
        let (session, token) = media_session();
        write_media(&session, "one", "clip.mp4", 10);
        let text = fetch(&session, &token, "one.txt", &[]);
        for (range, status) in [(None, 200), (Some("bytes=0-3"), 206), (Some("bytes=10-"), 416)] {
            let headers: Vec<_> = range.map(|range| ("Range", range)).into_iter().collect();
            let answer = fetch(&session, &token, "clip.mp4", &headers);
            assert_eq!(answer.status(), status);
            for name in ["Cross-Origin-Resource-Policy", "Cache-Control"] {
                assert_eq!(header_of(&answer, name), header_of(&text, name), "{name} of {status}");
            }
        }
    }

    #[test]
    fn a_file_the_player_does_not_ask_for_answers_byte_by_byte_as_today() {
        let (session, token) = media_session();
        let png = (0..10).map(part_of).collect::<Vec<u8>>();
        std::fs::write(session.folders.path().join("one/a.png"), &png).unwrap();
        std::fs::write(session.folders.path().join("one/script.js"), b"let x = 1;").unwrap();
        let at = |name: &str| fetch(&session, &token, name, &[("Range", "bytes=0-3")]);
        // A media type with no player of its own and the texts stay whole.
        let answer = at("a.png");
        assert_eq!(answer.status(), 200);
        assert_eq!(answer.body(), &png);
        // The scripts keep their whole text and get no part, no offer.
        let answer = at("script.js");
        assert_eq!(answer.status(), 200);
        assert_eq!(answer.body(), b"let x = 1;");
        let answer = at("one.txt");
        assert_eq!(answer.status(), 200);
        assert_eq!(answer.body(), b"one");
        for name in ["a.png", "script.js", "one.txt"] {
            let answer = at(name);
            assert!(answer.headers().get("Content-Range").is_none(), "{name}");
            assert!(answer.headers().get("Accept-Ranges").is_none(), "{name}");
        }
    }

    #[test]
    fn the_size_and_the_bytes_come_from_the_one_open_file() {
        let (session, token) = media_session();
        write_media(&session, "one", "clip.mp4", 10);
        let answer = fetch(&session, &token, "clip.mp4", &[("Range", "bytes=2-5")]);
        assert_eq!(answer.status(), 206);
        // The total is the file that is on the disk, and the part is its bytes.
        assert_eq!(header_of(&answer, "Content-Range"), "bytes 2-5/10");
        assert_eq!(answer.body(), &(2..6).map(part_of).collect::<Vec<u8>>());
    }

    /// The file that is opened is the one that was checked, and a file that
    /// becomes shorter between the size and the read of that one handle is
    /// answered here. Production takes the metadata and then the bytes of the
    /// same open file in this order; the shortening between the two, which no
    /// single-threaded test can time, is what this injects.
    #[test]
    fn a_file_that_became_shorter_answers_with_what_was_read_or_an_error() {
        let dirs = tempfile::tempdir().unwrap();
        let path = dirs.path().join("clip.mp4");
        std::fs::write(&path, (0..10).map(part_of).collect::<Vec<u8>>()).unwrap();
        let mut file = std::fs::File::open(&path).unwrap();
        let size = file.metadata().unwrap().len();
        // The file is cut to 3 bytes after the size was taken.
        std::fs::write(&path, (0..3).map(part_of).collect::<Vec<u8>>()).unwrap();
        let answer = media_answer(
            "same-origin",
            "clip.mp4",
            &mut file,
            size,
            parse_range(Some("bytes=2-")),
        )
        .unwrap();
        assert_eq!(answer.status(), 206);
        assert_eq!(answer.body(), &vec![part_of(2)]);
        assert_eq!(header_of(&answer, "Content-Length"), "1");
        assert_eq!(header_of(&answer, "Content-Range"), "bytes 2-2/10");
        // A file that left nothing to read is an error, which `serve` answers
        // as `404` — never a panic.
        std::fs::write(&path, "").unwrap();
        assert!(media_answer(
            "same-origin",
            "clip.mp4",
            &mut file,
            size,
            parse_range(Some("bytes=5-"))
        )
        .is_err());
    }
}
