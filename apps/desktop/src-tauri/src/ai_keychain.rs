//! OS keychain storage for AI provider API keys, plus read/write of the AI
//! config file (DJA-11E).
//!
//! API keys NEVER touch the config JSON or localStorage — they live only in the
//! platform secure store (macOS Keychain, Windows Credential Manager, Linux
//! Secret Service) via the cross-platform `keyring` crate. The `ai.json` config
//! holds the provider catalog WITHOUT keys.

use crate::file_queue::Place;
use tauri::{AppHandle, Manager, Runtime};

/// Keychain service name; the account is the provider id (e.g. "anthropic").
/// Uses the app's own reverse-DNS identifier (`app.markdraw`).
///
/// The dev build uses a distinct service so its items are isolated from the
/// installed release's. macOS grants "Always Allow" per code signature, and dev
/// (self-signed, bundle `…-dev`) and prod (Developer ID, bundle `…`) are
/// different apps to the keychain — a shared service makes them collide on the
/// same items and re-prompt for a password forever. This mirrors the dev
/// bundle-identifier split (tauri.dev.conf.json).
#[cfg(debug_assertions)]
const DEFAULT_SERVICE: &str = "app.markdraw-dev";
#[cfg(not(debug_assertions))]
const DEFAULT_SERVICE: &str = "app.markdraw";

/// Env override for the keychain service, debug builds only.
///
/// A debug binary is not one app to the keychain but several run at once:
/// the hand-run `bun run dev:app` and the isolated e2e instance
/// (`scripts/run-e2e.sh`) share the compile-time `-dev` service, so the e2e
/// instance would read/delete/overwrite the manual dev app's API keys. The
/// e2e script exports `MARKDRAW_KEYRING_SERVICE=app.markdraw-e2e` for its
/// instance only; unset (or empty/whitespace) keeps the historical default.
/// Release builds ignore the variable — a shipped binary must never be
/// pointed at someone else's keychain namespace by its environment.
const SERVICE_ENV: &str = "MARKDRAW_KEYRING_SERVICE";

fn service_from(env_value: Option<&str>) -> String {
    #[cfg(debug_assertions)]
    {
        if let Some(value) = env_value.map(str::trim).filter(|v| !v.is_empty()) {
            return value.to_string();
        }
    }
    #[cfg(not(debug_assertions))]
    let _ = env_value;
    DEFAULT_SERVICE.to_string()
}

pub(crate) fn service() -> String {
    service_from(std::env::var(SERVICE_ENV).ok().as_deref())
}

/// Env selector for WHERE the secrets live, debug builds only.
///
/// `memory` keeps them inside this process, so an e2e run never talks to the
/// user's own password service: gnome-keyring sometimes ends on the
/// `OpenSession` of a new client, and the suite starts the app many times.
/// The entries survive a page reload and are gone when the app closes.
/// Unset (or empty/whitespace) keeps the system store. Any other value is an
/// error: a typo must not send a test run to the user's passwords. Release
/// builds ignore the variable.
const STORE_ENV: &str = "MARKDRAW_KEYRING_STORE";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Store {
    System,
    #[cfg(debug_assertions)]
    Memory,
}

fn store_from(env_value: Option<&str>) -> Result<Store, String> {
    #[cfg(debug_assertions)]
    match env_value.map(str::trim).filter(|v| !v.is_empty()) {
        None => {}
        Some("memory") => return Ok(Store::Memory),
        Some(_) => return Err(format!("{STORE_ENV} accepts only \"memory\"")),
    }
    #[cfg(not(debug_assertions))]
    let _ = env_value;
    Ok(Store::System)
}

/// Entries of the `memory` store, by (service, account).
#[cfg(debug_assertions)]
type MemoryEntries = std::collections::HashMap<(String, String), String>;

#[cfg(debug_assertions)]
fn memory_entries() -> std::sync::MutexGuard<'static, MemoryEntries> {
    static ENTRIES: std::sync::LazyLock<std::sync::Mutex<MemoryEntries>> =
        std::sync::LazyLock::new(Default::default);
    ENTRIES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// One secret of the app. API keys and MCP OAuth credentials both go through
/// here; nothing else in the app uses the `keyring` crate.
pub(crate) enum SecretEntry {
    #[cfg(not(target_os = "linux"))]
    System(keyring::Entry),
    /// Linux: the service and account. The connection is shared, and made at
    /// the first use, so an entry holds no connection of its own.
    #[cfg(target_os = "linux")]
    System(String, String),
    #[cfg(debug_assertions)]
    Memory(String, String),
}

impl SecretEntry {
    pub(crate) fn open(service: &str, account: &str) -> Result<Self, String> {
        // Lossy on purpose: a value that is not Unicode is a wrong value, not
        // an unset one.
        let store = std::env::var_os(STORE_ENV);
        match store_from(store.as_deref().map(|v| v.to_string_lossy()).as_deref())? {
            Store::System => {
                #[cfg(target_os = "linux")]
                {
                    Ok(Self::System(service.to_string(), account.to_string()))
                }
                #[cfg(not(target_os = "linux"))]
                keyring::Entry::new(service, account)
                    .map(Self::System)
                    .map_err(|e| e.to_string())
            }
            #[cfg(debug_assertions)]
            Store::Memory => Ok(Self::Memory(service.to_string(), account.to_string())),
        }
    }

    /// `None` when nothing is stored.
    pub(crate) fn get(&self) -> Result<Option<String>, String> {
        match self {
            #[cfg(not(target_os = "linux"))]
            Self::System(entry) => match entry.get_password() {
                Ok(secret) => Ok(Some(secret)),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(e) => Err(e.to_string()),
            },
            #[cfg(target_os = "linux")]
            Self::System(service, account) => linux::get(service, account),
            #[cfg(debug_assertions)]
            Self::Memory(service, account) => Ok(memory_entries()
                .get(&(service.clone(), account.clone()))
                .cloned()),
        }
    }

    pub(crate) fn set(&self, secret: &str) -> Result<(), String> {
        match self {
            #[cfg(not(target_os = "linux"))]
            Self::System(entry) => entry.set_password(secret).map_err(|e| e.to_string()),
            #[cfg(target_os = "linux")]
            Self::System(service, account) => linux::set(service, account, secret),
            #[cfg(debug_assertions)]
            Self::Memory(service, account) => {
                memory_entries().insert((service.clone(), account.clone()), secret.to_string());
                Ok(())
            }
        }
    }

    /// Deleting a secret that isn't there is a no-op, not an error.
    pub(crate) fn delete(&self) -> Result<(), String> {
        match self {
            #[cfg(not(target_os = "linux"))]
            Self::System(entry) => match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(e) => Err(e.to_string()),
            },
            #[cfg(target_os = "linux")]
            Self::System(service, account) => linux::delete(service, account),
            #[cfg(debug_assertions)]
            Self::Memory(service, account) => {
                memory_entries().remove(&(service.clone(), account.clone()));
                Ok(())
            }
        }
    }
}

/// Linux: one connection and one session with the password service for the
/// whole life of the app, made at the first use. `keyring` 3 opens a
/// connection and a session for each key it reads, writes or deletes
/// (`SecretService::connect` in `secret_service.rs`), and some versions of
/// gnome-keyring sometimes end on such a request. The backend `keyring`
/// uses is `dbus-secret-service`, held here directly, so the same
/// attributes, collection and label are written and the same items are
/// found, changed and deleted.
///
/// A request that fails because the connection ended or the service
/// restarted is tried once more on a new connection and session. The
/// `Mutex` keeps requests from several commands from using the one
/// connection at the same time.
#[cfg(target_os = "linux")]
mod linux {
    use dbus_secret_service::{Collection, EncryptionType, Error, Item, SecretService};
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};

    /// The target `keyring::Entry::new` uses (`SsCredential::new_with_target`
    /// with no target, `secret_service.rs:241`).
    const TARGET: &str = "default";
    /// The `application` attribute `keyring` 3.6.3 writes
    /// (`secret_service.rs:247`).
    const APPLICATION: &str = "rust-keyring";
    /// The `keyring` version in `Cargo.lock`; the label carries it
    /// (`secret_service.rs:251`).
    const KEYRING_VERSION: &str = "3.6.3";

    static SERVICE: LazyLock<Mutex<Option<SecretService>>> = LazyLock::new(|| Mutex::new(None));

    enum Failure {
        NoEntry,
        Ambiguous(usize),
        BadEncoding,
        /// Message, and whether a new connection may answer.
        Platform(String, bool),
    }

    impl Failure {
        fn into_message(self) -> String {
            match self {
                Self::NoEntry => "No matching entry found in secure storage".to_string(),
                Self::Ambiguous(count) => format!("Entry is matched by {count} credentials"),
                Self::BadEncoding => "Data is not UTF-8 encoded".to_string(),
                Self::Platform(message, _) => message,
            }
        }

        fn from_dbus(err: Error) -> Self {
            match err {
                // The connection ended, or the service is not there.
                Error::Dbus(_) | Error::Unavailable => Self::Platform(err.to_string(), true),
                // A locked collection or a dismissed prompt: as `keyring`
                // reports it, and a new connection does not change it.
                Error::Locked | Error::NoResult | Error::Prompt => Self::Platform(
                    format!("Couldn't access platform secure storage: {err}"),
                    false,
                ),
                _ => Self::Platform(format!("Platform secure storage failure: {err}"), false),
            }
        }

        fn retryable(&self) -> bool {
            matches!(self, Self::Platform(_, true))
        }
    }

    /// Run `op` on the shared connection, making it at the first use. When
    /// the connection ended, the request is tried once more on a new one.
    fn with_service<R>(op: impl Fn(&SecretService) -> Result<R, Failure>) -> Result<R, String> {
        let mut held = SERVICE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for attempt in 0..2 {
            if held.is_none() {
                match SecretService::connect(EncryptionType::Plain) {
                    Ok(service) => *held = Some(service),
                    Err(err) => {
                        let failure = Failure::from_dbus(err);
                        if attempt == 0 && failure.retryable() {
                            continue;
                        }
                        return Err(failure.into_message());
                    }
                }
            }
            match op(held.as_ref().expect("just connected")) {
                Ok(value) => return Ok(value),
                Err(failure) if failure.retryable() => {
                    // The connection is dead: leave it, so the next request
                    // makes a new one. Once more here, never a loop.
                    *held = None;
                    if attempt == 0 {
                        continue;
                    }
                    return Err(failure.into_message());
                }
                Err(failure) => return Err(failure.into_message()),
            }
        }
        unreachable!("the loop returns on its second attempt")
    }

    fn label(service: &str, account: &str) -> String {
        format!("{account}@{service}:{TARGET} (keyring v{KEYRING_VERSION})")
    }

    fn all_attributes<'a>(service: &'a str, account: &'a str) -> HashMap<&'a str, &'a str> {
        HashMap::from([
            ("service", service),
            ("username", account),
            ("target", TARGET),
            ("application", APPLICATION),
        ])
    }

    /// The attributes a search matches on. Without `target`, for the items
    /// `keyring` v1 wrote in the default collection.
    fn search_attributes<'a>(
        service: &'a str,
        account: &'a str,
        target: bool,
    ) -> HashMap<&'a str, &'a str> {
        let mut attributes = HashMap::new();
        if target {
            attributes.insert("target", TARGET);
        }
        attributes.insert("service", service);
        attributes.insert("username", account);
        attributes
    }

    /// Apply `apply` to the one item that matches, as `keyring` does: the
    /// service-wide search first, then — when nothing matches and the
    /// target is the default collection — the default collection without
    /// `target`. More than one match is an error, never a choice.
    fn apply_matching<R>(
        ss: &SecretService,
        service: &str,
        account: &str,
        apply: impl Fn(&Item) -> Result<R, Failure>,
    ) -> Result<R, Failure> {
        let search = ss
            .search_items(search_attributes(service, account, true))
            .map_err(Failure::from_dbus)?;
        let count = search.locked.len() + search.unlocked.len();
        if count == 0 {
            let collection = ss.get_default_collection().map_err(Failure::from_dbus)?;
            let found = collection
                .search_items(search_attributes(service, account, false))
                .map_err(Failure::from_dbus)?;
            if found.is_empty() {
                return Err(Failure::NoEntry);
            }
            if found.len() > 1 {
                return Err(Failure::Ambiguous(found.len()));
            }
            return apply(&found[0]);
        }
        if count > 1 {
            return Err(Failure::Ambiguous(count));
        }
        if let Some(item) = search.unlocked.first() {
            return apply(item);
        }
        if let Some(item) = search.locked.first() {
            item.unlock().map_err(Failure::from_dbus)?;
            return apply(item);
        }
        unreachable!("count is one")
    }

    /// The default collection, unlocked when it is locked. As in `keyring`, one
    /// that cannot be unlocked is used as it is, and the service answers.
    fn default_collection(ss: &SecretService) -> Result<Collection<'_>, Failure> {
        let collection = ss.get_default_collection().map_err(Failure::from_dbus)?;
        if collection.is_locked().map_err(Failure::from_dbus)? {
            let _ = collection.unlock();
        }
        Ok(collection)
    }

    pub(super) fn get(service: &str, account: &str) -> Result<Option<String>, String> {
        with_service(|ss| {
            match apply_matching(ss, service, account, |item| {
                let bytes = item.get_secret().map_err(Failure::from_dbus)?;
                String::from_utf8(bytes).map_err(|_| Failure::BadEncoding)
            }) {
                Ok(secret) => Ok(Some(secret)),
                Err(Failure::NoEntry) => Ok(None),
                Err(failure) => Err(failure),
            }
        })
    }

    pub(super) fn set(service: &str, account: &str, secret: &str) -> Result<(), String> {
        with_service(|ss| {
            match apply_matching(ss, service, account, |item| {
                item.set_secret(secret.as_bytes(), "text/plain")
                    .map_err(Failure::from_dbus)
            }) {
                Ok(()) => Ok(()),
                Err(Failure::NoEntry) => {
                    default_collection(ss)?
                        .create_item(
                            &label(service, account),
                            all_attributes(service, account),
                            secret.as_bytes(),
                            true,
                            "text/plain",
                        )
                        .map_err(Failure::from_dbus)?;
                    Ok(())
                }
                Err(failure) => Err(failure),
            }
        })
    }

    pub(super) fn delete(service: &str, account: &str) -> Result<(), String> {
        with_service(|ss| {
            match apply_matching(ss, service, account, |item| {
                item.delete().map_err(Failure::from_dbus)
            }) {
                Ok(()) | Err(Failure::NoEntry) => Ok(()),
                Err(failure) => Err(failure),
            }
        })
    }
}

fn entry(provider_id: &str) -> Result<SecretEntry, String> {
    SecretEntry::open(&service(), provider_id)
}

#[tauri::command]
pub async fn ai_set_api_key(provider_id: String, key: String) -> Result<(), String> {
    entry(&provider_id)?.set(&key)
}

#[tauri::command]
pub async fn ai_get_api_key(provider_id: String) -> Result<Option<String>, String> {
    entry(&provider_id)?.get()
}

#[tauri::command]
pub async fn ai_delete_api_key(provider_id: String) -> Result<(), String> {
    entry(&provider_id)?.delete()
}

/// `<app_config_dir>/ai.json` — the provider catalog (never the keys).
pub(crate) fn config_path<R: Runtime>(app: &impl Manager<R>) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("ai.json"))
}

#[tauri::command]
pub async fn ai_read_config(app: AppHandle) -> Result<Option<String>, String> {
    let path = config_path(&app)?;
    match std::fs::read_to_string(&path) {
        Ok(contents) => Ok(Some(contents)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn ai_write_config<R: Runtime>(
    place: Place,
    app: AppHandle<R>,
    contents: String,
) -> Result<(), String> {
    let path = config_path(&app)?;
    place
        .run(move |turn| write_config(&path, &contents, || turn.wait_for_copies()))
        .await
}

/// `before_in_place` as in `write_beside_copies`: the folder may be read for a
/// copy.
fn write_config(
    path: &std::path::Path,
    contents: &str,
    before_in_place: impl FnOnce(),
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    crate::safe_write::write_beside_copies(path, contents.as_bytes(), before_in_place)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_provider_list_is_replaced_in_one_step() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config").join("ai.json");
        let in_place = || panic!("it is replaced, not written in place");
        write_config(&path, "old", in_place).unwrap();
        // A handle on a file written in place would read the new text.
        let mut held = std::fs::File::open(&path).unwrap();
        write_config(&path, "new", in_place).unwrap();
        let mut seen = String::new();
        std::io::Read::read_to_string(&mut held, &mut seen).unwrap();
        assert_eq!(seen, "old");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
    }

    #[test]
    fn service_defaults_without_env_override() {
        assert_eq!(service_from(None), DEFAULT_SERVICE);
        // Empty / whitespace-only values fall back to the default .
        assert_eq!(service_from(Some("")), DEFAULT_SERVICE);
        assert_eq!(service_from(Some("   ")), DEFAULT_SERVICE);
    }

    #[test]
    fn service_honors_env_override_in_debug_only() {
        #[cfg(debug_assertions)]
        assert_eq!(service_from(Some("app.markdraw-e2e")), "app.markdraw-e2e");
        #[cfg(not(debug_assertions))]
        assert_eq!(service_from(Some("app.markdraw-e2e")), DEFAULT_SERVICE);
    }

    #[test]
    fn store_defaults_to_the_system() {
        for unset in [None, Some(""), Some("   ")] {
            assert_eq!(store_from(unset), Ok(Store::System));
        }
    }

    #[cfg(debug_assertions)]
    #[test]
    fn store_honors_memory_and_refuses_a_typo_in_debug() {
        assert_eq!(store_from(Some("memory")), Ok(Store::Memory));
        assert_eq!(store_from(Some(" memory ")), Ok(Store::Memory));
        assert!(store_from(Some("memori")).is_err());
    }

    /// Run with `cargo rustc --lib --profile test -- -C debug-assertions=off`.
    #[cfg(not(debug_assertions))]
    #[test]
    fn store_ignores_the_variable_in_release() {
        assert_eq!(store_from(Some("memory")), Ok(Store::System));
        assert_eq!(store_from(Some("memori")), Ok(Store::System));
    }

    /// The variables and the bus address belong to the whole process, so each
    /// scenario runs in a child: this test binary again, with only the
    /// `child_scenario` test. Its bus address is a socket of the parent, which
    /// counts the connections. The user's own bus is never reachable from it.
    #[cfg(all(target_os = "linux", debug_assertions))]
    mod isolation {
        use super::super::*;
        use rmcp::transport::auth::{CredentialStore, StoredCredentials};
        use std::os::unix::net::UnixListener;
        use std::process::Command;

        const SCENARIO: &str = "MARKDRAW_TEST_KEYRING_SCENARIO";

        /// A fake `org.freedesktop.secrets` on a private bus, with `zbus`.
        /// Its items are in memory, with the attributes `keyring` 3 writes,
        /// and it keeps the sender of each `OpenSession`: one connection of
        /// the app is one sender.
        mod fake {
            use std::collections::HashMap;
            use std::io::BufRead;
            use std::process::{Child, Command, Stdio};
            use std::sync::{Arc, Mutex};
            use zbus::blocking::Connection;
            use zbus::zvariant::{OwnedObjectPath, Value};

            pub const SERVICE_PATH: &str = "/org/freedesktop/secrets";
            pub const COLLECTION_PATH: &str = "/org/freedesktop/secrets/collection/default";
            const SESSION_PATH: &str = "/org/freedesktop/secrets/session/1";

            #[derive(Clone)]
            pub struct Item {
                pub path: String,
                pub label: String,
                pub attributes: HashMap<String, String>,
                pub secret: Vec<u8>,
                pub locked: bool,
            }

            pub struct State {
                pub items: Vec<Item>,
                pub next: u64,
                pub collection_locked: bool,
                pub senders: Vec<String>,
                pub searches: usize,
                /// Searches that fail once, as a dead connection would.
                pub fail_searches: usize,
            }

            impl State {
                pub fn new(items: Vec<Item>, collection_locked: bool) -> Self {
                    let next = items
                        .iter()
                        .filter_map(|item| item.path.rsplit('/').next()?.parse::<u64>().ok())
                        .max()
                        .unwrap_or(0)
                        + 1;
                    Self {
                        items,
                        next,
                        collection_locked,
                        senders: Vec::new(),
                        searches: 0,
                        fail_searches: 0,
                    }
                }

                fn matching(&self, query: &HashMap<String, String>) -> Vec<Item> {
                    self.items
                        .iter()
                        .filter(|item| query.iter().all(|(k, v)| item.attributes.get(k) == Some(v)))
                        .cloned()
                        .collect()
                }
            }

            /// The session, the parameters, the value and its type.
            type Secret = (OwnedObjectPath, Vec<u8>, Vec<u8>, String);

            fn path(value: &str) -> OwnedObjectPath {
                value.try_into().unwrap()
            }

            fn paths(items: &[Item]) -> Vec<OwnedObjectPath> {
                items.iter().map(|item| path(&item.path)).collect()
            }

            struct Service {
                state: Arc<Mutex<State>>,
            }

            #[zbus::interface(name = "org.freedesktop.Secret.Service")]
            impl Service {
                fn open_session(
                    &self,
                    _algorithm: &str,
                    _input: Value,
                    #[zbus(header)] header: zbus::message::Header<'_>,
                ) -> (Value<'_>, OwnedObjectPath) {
                    if let Some(sender) = header.sender() {
                        let mut state = self.state.lock().unwrap();
                        let name = sender.as_str().to_string();
                        if !state.senders.contains(&name) {
                            state.senders.push(name);
                        }
                    }
                    (Value::Str("".into()), path(SESSION_PATH))
                }

                fn search_items(
                    &self,
                    attributes: HashMap<String, String>,
                ) -> Result<(Vec<OwnedObjectPath>, Vec<OwnedObjectPath>), zbus::fdo::Error> {
                    let mut state = self.state.lock().unwrap();
                    state.searches += 1;
                    if state.fail_searches > 0 {
                        state.fail_searches -= 1;
                        return Err(zbus::fdo::Error::Failed("fake failure".into()));
                    }
                    let found = state.matching(&attributes);
                    Ok((
                        paths(
                            &found
                                .iter()
                                .filter(|item| !item.locked)
                                .cloned()
                                .collect::<Vec<_>>(),
                        ),
                        paths(
                            &found
                                .iter()
                                .filter(|item| item.locked)
                                .cloned()
                                .collect::<Vec<_>>(),
                        ),
                    ))
                }

                fn read_alias(&self, _name: &str) -> OwnedObjectPath {
                    path(COLLECTION_PATH)
                }

                fn unlock(
                    &self,
                    objects: Vec<OwnedObjectPath>,
                ) -> (Vec<OwnedObjectPath>, OwnedObjectPath) {
                    let mut state = self.state.lock().unwrap();
                    let mut unlocked = Vec::new();
                    for object in objects {
                        if object.as_str() == COLLECTION_PATH {
                            state.collection_locked = false;
                        }
                        if let Some(item) =
                            state.items.iter_mut().find(|i| i.path == object.as_str())
                        {
                            item.locked = false;
                        }
                        unlocked.push(object);
                    }
                    (unlocked, path("/"))
                }

            }

            struct Collection {
                state: Arc<Mutex<State>>,
            }

            #[zbus::interface(name = "org.freedesktop.Secret.Collection")]
            impl Collection {
                fn search_items(
                    &self,
                    attributes: HashMap<String, String>,
                ) -> Vec<OwnedObjectPath> {
                    let state = self.state.lock().unwrap();
                    paths(&state.matching(&attributes))
                }

                fn create_item(
                    &self,
                    properties: HashMap<String, Value>,
                    secret: Secret,
                    _replace: bool,
                ) -> Result<(OwnedObjectPath, OwnedObjectPath), zbus::fdo::Error> {
                    if self.locked() {
                        return Err(zbus::fdo::Error::Failed("the collection is locked".into()));
                    }
                    let mut label = String::new();
                    let mut attributes = HashMap::new();
                    for (name, value) in &properties {
                        if name == "org.freedesktop.Secret.Item.Label" {
                            if let Value::Str(text) = value {
                                label = text.to_string();
                            }
                        } else if name == "org.freedesktop.Secret.Item.Attributes" {
                            if let Value::Dict(dict) = value {
                                for (k, v) in dict.iter() {
                                    if let (Value::Str(k), Value::Str(v)) = (k, v) {
                                        attributes.insert(k.to_string(), v.to_string());
                                    }
                                }
                            }
                        }
                    }
                    let item_path = {
                        let mut state = self.state.lock().unwrap();
                        let item_path = format!("{COLLECTION_PATH}/item/{}", state.next);
                        state.next += 1;
                        state.items.push(Item {
                            path: item_path.clone(),
                            label,
                            attributes,
                            secret: secret.2,
                            locked: false,
                        });
                        item_path
                    };
                    Ok((path(&item_path), path("/")))
                }

                #[zbus(property)]
                fn locked(&self) -> bool {
                    self.state.lock().unwrap().collection_locked
                }
            }

            struct ItemIface {
                state: Arc<Mutex<State>>,
                path: String,
            }

            #[zbus::interface(name = "org.freedesktop.Secret.Item")]
            impl ItemIface {
                fn get_secret(
                    &self,
                    _session: OwnedObjectPath,
                ) -> Result<(Secret,), zbus::fdo::Error>
                {
                    if self.locked() {
                        return Err(zbus::fdo::Error::Failed("the item is locked".into()));
                    }
                    let state = self.state.lock().unwrap();
                    let secret = state
                        .items
                        .iter()
                        .find(|item| item.path == self.path)
                        .map(|item| item.secret.clone())
                        .unwrap_or_default();
                    Ok(((
                        path(SESSION_PATH),
                        Vec::new(),
                        secret,
                        "text/plain".to_string(),
                    ),))
                }

                fn set_secret(&self, secret: Secret) {
                    let mut state = self.state.lock().unwrap();
                    if let Some(item) = state.items.iter_mut().find(|i| i.path == self.path) {
                        item.secret = secret.2;
                    }
                }

                fn delete(&self) -> OwnedObjectPath {
                    let mut state = self.state.lock().unwrap();
                    state.items.retain(|item| item.path != self.path);
                    path("/")
                }

                #[zbus(property)]
                fn locked(&self) -> bool {
                    self.state
                        .lock()
                        .unwrap()
                        .items
                        .iter()
                        .find(|item| item.path == self.path)
                        .map(|item| item.locked)
                        .unwrap_or(false)
                }

            }

            pub struct Server {
                // Kept alive by the struct: dropping it closes the bus.
                _connection: Connection,
            }

            impl Server {
                pub fn start(address: &str, state: Arc<Mutex<State>>) -> Result<Self, zbus::Error> {
                    let connection =
                        zbus::blocking::connection::Builder::address(address)?.build()?;
                    connection.request_name("org.freedesktop.secrets")?;
                    connection.object_server().at(
                        SERVICE_PATH,
                        Service {
                            state: state.clone(),
                        },
                    )?;
                    connection.object_server().at(
                        COLLECTION_PATH,
                        Collection {
                            state: state.clone(),
                        },
                    )?;
                    // Item objects are registered up front; an item is
                    // just a row of the state, looked up by path.
                    for n in 1..=64 {
                        let item_path = format!("{COLLECTION_PATH}/item/{n}");
                        connection.object_server().at(
                            item_path.clone(),
                            ItemIface {
                                state: state.clone(),
                                path: item_path,
                            },
                        )?;
                    }
                    Ok(Self {
                        _connection: connection,
                    })
                }
            }

            /// A private bus of its own, with no servicedir: it never
            /// activates the services of the person.
            pub struct Bus {
                child: Child,
                pub address: String,
            }

            impl Bus {
                pub fn start(dir: &std::path::Path) -> Bus {
                    let socket = dir.join("bus");
                    let config = dir.join("bus.conf");
                    std::fs::write(
                        &config,
                        format!(
                            r#"<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path={}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
"#,
                            socket.display()
                        ),
                    )
                    .unwrap();
                    let mut child = Command::new("dbus-daemon")
                        .args([
                            "--nofork",
                            "--print-address",
                            &format!("--config-file={}", config.display()),
                            &format!("--address=unix:path={}", socket.display()),
                        ])
                        .stdout(Stdio::piped())
                        .stderr(Stdio::null())
                        .spawn()
                        .expect("dbus-daemon not found: the fake password service needs it");
                    let mut address = String::new();
                    std::io::BufReader::new(child.stdout.take().unwrap())
                        .read_line(&mut address)
                        .unwrap();
                    Bus {
                        child,
                        address: address.trim().to_string(),
                    }
                }
            }

            impl Drop for Bus {
                fn drop(&mut self) {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                }
            }
        }

        /// (child passed, connections that reached the bus, child output)
        fn run_child(scenario: &str, store: Option<&std::ffi::OsStr>) -> (bool, usize, String) {
            let dir = tempfile::tempdir().unwrap();
            let socket = dir.path().join("bus");
            let listener = UnixListener::bind(&socket).unwrap();
            let mut child = Command::new(std::env::current_exe().unwrap());
            child
                .args(["ai_keychain::tests::isolation::child_scenario", "--exact"])
                .args(["--ignored", "--nocapture"])
                .env(
                    "DBUS_SESSION_BUS_ADDRESS",
                    format!("unix:path={}", socket.display()),
                )
                .env(SCENARIO, scenario)
                .env_remove(STORE_ENV);
            if let Some(store) = store {
                child.env(STORE_ENV, store);
            }
            // Accepts and closes at once, so a client fails instead of waiting.
            let accepted = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let counter = accepted.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    drop(stream);
                }
            });
            let output = child.output().unwrap();
            // One connection of our own, closed only after every earlier one
            // was counted. It is taken off the total below.
            let mut last = std::os::unix::net::UnixStream::connect(&socket).unwrap();
            let _ = std::io::Read::read(&mut last, &mut [0]);
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(text.contains("running 1 test"), "{text}");
            (
                output.status.success(),
                accepted.load(std::sync::atomic::Ordering::SeqCst) - 1,
                text,
            )
        }

        fn spawn_child(scenario: &str, address: &str) -> Command {
            let mut child = Command::new(std::env::current_exe().unwrap());
            child
                .args(["ai_keychain::tests::isolation::child_scenario", "--exact"])
                .args(["--ignored", "--nocapture"])
                .env("DBUS_SESSION_BUS_ADDRESS", address)
                .env(SCENARIO, scenario)
                .env_remove(STORE_ENV);
            child
        }

        /// (child passed, senders the fake saw, child output)
        fn run_child_fake(
            scenario: &str,
            seed: Vec<fake::Item>,
            collection_locked: bool,
            fail_searches: usize,
        ) -> (bool, usize, String) {
            let dir = tempfile::tempdir().unwrap();
            let bus = fake::Bus::start(dir.path());
            let state = std::sync::Arc::new(std::sync::Mutex::new(fake::State::new(
                seed,
                collection_locked,
            )));
            state.lock().unwrap().fail_searches = fail_searches;
            let _server = fake::Server::start(&bus.address, state.clone()).unwrap();
            let output = spawn_child(scenario, &bus.address).output().unwrap();
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(text.contains("running 1 test"), "{text}");
            let senders = state.lock().unwrap().senders.len();
            (output.status.success(), senders, text)
        }

        /// An item exactly as `keyring` 3.6.3 writes it: the attributes of
        /// `SsCredential::new_with_target`, in the default collection.
        fn crate_form_item(service: &str, account: &str, secret: &str) -> fake::Item {
            fake::Item {
                path: "/org/freedesktop/secrets/collection/default/item/1".to_string(),
                label: format!("{account}@{service}:default (keyring v3.6.3)"),
                attributes: [
                    ("service".to_string(), service.to_string()),
                    ("username".to_string(), account.to_string()),
                    ("target".to_string(), "default".to_string()),
                    ("application".to_string(), "rust-keyring".to_string()),
                ]
                .into_iter()
                .collect(),
                secret: secret.as_bytes().to_vec(),
                locked: false,
            }
        }

        fn item_at(item: fake::Item, n: u64) -> fake::Item {
            let mut item = item;
            item.path = format!("/org/freedesktop/secrets/collection/default/item/{n}");
            item
        }

        #[test]
        fn one_connection_for_many_reads_and_writes() {
            let (passed, senders, output) =
                run_child_fake("fake-round-trip", Vec::new(), false, 0);
            assert!(passed, "{output}");
            assert_eq!(senders, 1);
        }

        #[test]
        fn a_new_connection_after_the_service_leaves_and_returns() {
            let dir = tempfile::tempdir().unwrap();
            let bus = fake::Bus::start(dir.path());
            let state =
                std::sync::Arc::new(std::sync::Mutex::new(fake::State::new(Vec::new(), false)));
            let server = fake::Server::start(&bus.address, state.clone()).unwrap();
            let child = spawn_child("fake-restart", &bus.address).spawn().unwrap();
            // One search to set the key and two to read it. The fourth is of the poll, which
            // is ready for a service that leaves in the middle of a read.
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while state.lock().unwrap().searches < 4 {
                assert!(
                    std::time::Instant::now() < deadline,
                    "the child never read the key"
                );
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            drop(server);
            std::thread::sleep(std::time::Duration::from_millis(300));
            let _server = fake::Server::start(&bus.address, state.clone()).unwrap();
            let output = child.wait_with_output().unwrap();
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(output.status.success(), "{text}");
            let state = state.lock().unwrap();
            assert_eq!(state.senders.len(), 2);
            let form = |item: &fake::Item| (item.label.clone(), item.attributes.clone());
            let written: Vec<_> = state.items.iter().map(form).collect();
            let by_the_crate =
                ["one", "two"].map(|id| form(&crate_form_item(DEFAULT_SERVICE, id, "")));
            assert_eq!(written, by_the_crate);
        }

        #[test]
        fn a_failed_search_is_tried_once_more_on_a_new_connection() {
            let (passed, senders, output) =
                run_child_fake("fake-fail-once", Vec::new(), false, 1);
            assert!(passed, "{output}");
            // The first search failed, the retry made a second connection.
            assert_eq!(senders, 2);
        }

        /// The earlier versions of the app kept the keys with the crate itself.
        #[test]
        fn the_crate_and_the_app_read_the_keys_of_each_other() {
            let (passed, _, output) = run_child_fake("fake-crate", Vec::new(), false, 0);
            assert!(passed, "{output}");
        }

        #[test]
        fn entries_written_by_the_crate_are_found_changed_and_deleted() {
            let (passed, senders, output) = run_child_fake(
                "fake-old",
                vec![crate_form_item(DEFAULT_SERVICE, "old", "old-secret")],
                false,
                0,
            );
            assert!(passed, "{output}");
            assert_eq!(senders, 1);
        }

        #[test]
        fn entries_without_a_target_are_found_in_the_default_collection() {
            let mut legacy = crate_form_item(DEFAULT_SERVICE, "legacy", "legacy-secret");
            legacy.attributes.remove("target");
            legacy.attributes.remove("application");
            let (passed, senders, output) =
                run_child_fake("fake-legacy", vec![legacy], false, 0);
            assert!(passed, "{output}");
            assert_eq!(senders, 1);
        }

        #[test]
        fn two_entries_that_match_are_an_error_not_a_choice() {
            let (passed, senders, output) = run_child_fake(
                "fake-duplicate",
                vec![
                    crate_form_item(DEFAULT_SERVICE, "dup", "first"),
                    item_at(crate_form_item(DEFAULT_SERVICE, "dup", "second"), 2),
                ],
                false,
                0,
            );
            assert!(passed, "{output}");
            assert_eq!(senders, 1);
        }

        #[test]
        fn a_locked_item_is_unlocked_before_its_secret() {
            let mut locked = crate_form_item(DEFAULT_SERVICE, "locked", "locked-secret");
            locked.locked = true;
            let (passed, senders, output) =
                run_child_fake("fake-locked", vec![locked], false, 0);
            assert!(passed, "{output}");
            assert_eq!(senders, 1);
        }

        #[test]
        fn a_locked_collection_is_unlocked_before_a_new_key() {
            let (passed, senders, output) =
                run_child_fake("fake-locked-collection", Vec::new(), true, 0);
            assert!(passed, "{output}");
            assert_eq!(senders, 1);
        }

        #[test]
        fn memory_store_works_without_the_password_service() {
            let (passed, connections, output) = run_child("round-trip", Some("memory".as_ref()));
            assert!(passed, "{output}");
            assert_eq!(connections, 0);
        }

        /// Control: the same child without the variable does reach the bus.
        #[test]
        fn system_store_reaches_the_password_service() {
            let (passed, connections, output) = run_child("system", None);
            assert!(passed, "{output}");
            assert!(connections > 0);
        }

        #[test]
        fn unknown_store_fails_without_the_password_service() {
            let not_unicode = std::os::unix::ffi::OsStrExt::from_bytes(b"memory\xff");
            for value in ["memori".as_ref(), not_unicode] {
                let (passed, connections, output) = run_child("refused", Some(value));
                assert!(passed, "{output}");
                assert_eq!(connections, 0);
            }
        }

        #[tokio::test]
        #[ignore = "run by the tests above, in a child process"]
        async fn child_scenario() {
            let get = |id: &str| ai_get_api_key(id.to_string());
            match std::env::var(SCENARIO).as_deref() {
                Ok("round-trip") => round_trip().await,
                Ok("fake-round-trip") => round_trip().await,
                Ok("fake-fail-once") => {
                    // The first search fails once; one request still answers.
                    ai_set_api_key("one".to_string(), "made-up-1".to_string())
                        .await
                        .unwrap();
                    assert_eq!(get("one").await, Ok(Some("made-up-1".to_string())));
                }
                Ok("fake-crate") => {
                    let by_the_crate = |id| keyring::Entry::new(&service(), id).unwrap();
                    by_the_crate("old").set_password("made-up-1").unwrap();
                    assert_eq!(get("old").await, Ok(Some("made-up-1".to_string())));
                    ai_set_api_key("new".to_string(), "made-up-2".to_string())
                        .await
                        .unwrap();
                    assert_eq!(by_the_crate("new").get_password().unwrap(), "made-up-2");
                    ai_delete_api_key("old".to_string()).await.unwrap();
                    assert!(matches!(
                        by_the_crate("old").get_password(),
                        Err(keyring::Error::NoEntry)
                    ));
                }
                Ok("fake-old") => {
                    assert_eq!(get("old").await, Ok(Some("old-secret".to_string())));
                    ai_set_api_key("old".to_string(), "new-secret".to_string())
                        .await
                        .unwrap();
                    // The crate-form item is changed, not duplicated: a
                    // duplicate would make the next read ambiguous.
                    assert_eq!(get("old").await, Ok(Some("new-secret".to_string())));
                    ai_delete_api_key("old".to_string()).await.unwrap();
                    assert_eq!(get("old").await, Ok(None));
                    ai_set_api_key("old".to_string(), "third".to_string())
                        .await
                        .unwrap();
                    assert_eq!(get("old").await, Ok(Some("third".to_string())));
                }
                Ok("fake-legacy") => {
                    assert_eq!(get("legacy").await, Ok(Some("legacy-secret".to_string())));
                    ai_set_api_key("legacy".to_string(), "changed".to_string())
                        .await
                        .unwrap();
                    assert_eq!(get("legacy").await, Ok(Some("changed".to_string())));
                }
                Ok("fake-duplicate") => {
                    assert!(get("dup").await.is_err());
                    assert!(ai_set_api_key("dup".to_string(), "x".to_string())
                        .await
                        .is_err());
                    assert!(ai_delete_api_key("dup".to_string()).await.is_err());
                }
                Ok("fake-locked") => {
                    assert_eq!(get("locked").await, Ok(Some("locked-secret".to_string())));
                }
                Ok("fake-locked-collection") => {
                    ai_set_api_key("fresh".to_string(), "fresh-secret".to_string())
                        .await
                        .unwrap();
                    assert_eq!(get("fresh").await, Ok(Some("fresh-secret".to_string())));
                }
                Ok("fake-restart") => {
                    ai_set_api_key("one".to_string(), "made-up-1".to_string())
                        .await
                        .unwrap();
                    assert_eq!(get("one").await, Ok(Some("made-up-1".to_string())));
                    assert_eq!(get("one").await, Ok(Some("made-up-1".to_string())));
                    // The parent takes the fake off the bus and puts it
                    // back: wait for the outage, then for the answer again,
                    // on a new connection.
                    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
                    while get("one").await.is_ok() {
                        assert!(
                            std::time::Instant::now() < deadline,
                            "the service never left the bus"
                        );
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                    loop {
                        if get("one").await == Ok(Some("made-up-1".to_string())) {
                            break;
                        }
                        assert!(
                            std::time::Instant::now() < deadline,
                            "the key never answered after the service returned"
                        );
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                    ai_set_api_key("two".to_string(), "made-up-2".to_string())
                        .await
                        .unwrap();
                    assert_eq!(get("two").await, Ok(Some("made-up-2".to_string())));
                }
                Ok("system") => assert!(get("one").await.is_err()),
                Ok("refused") => assert_eq!(
                    get("one").await.unwrap_err(),
                    "MARKDRAW_KEYRING_STORE accepts only \"memory\""
                ),
                // `cargo test -- --ignored` on its own: nothing to prove here.
                _ => {}
            }
        }

        async fn round_trip() {
            let set = |id: &str, key: &str| ai_set_api_key(id.to_string(), key.to_string());
            let get = |id: &str| ai_get_api_key(id.to_string());
            let delete = |id: &str| ai_delete_api_key(id.to_string());

            assert_eq!(get("one").await, Ok(None));
            assert_eq!(delete("one").await, Ok(()));
            set("one", "made-up-1").await.unwrap();
            set("two", "made-up-2").await.unwrap();
            assert_eq!(get("one").await, Ok(Some("made-up-1".to_string())));
            set("one", "made-up-3").await.unwrap();
            assert_eq!(get("one").await, Ok(Some("made-up-3".to_string())));

            // OAuth credentials of a server with the same id are another entry.
            let oauth = crate::ai_mcp_oauth::KeychainCredentialStore::new("one");
            assert!(oauth.load().await.unwrap().is_none());
            let saved: StoredCredentials = serde_json::from_value(serde_json::json!({
                "client_id": "made-up-client",
                "token_response": null
            }))
            .unwrap();
            oauth.save(saved).await.unwrap();
            let loaded = oauth.load().await.unwrap().unwrap();
            assert_eq!(loaded.client_id, "made-up-client");
            assert_eq!(get("one").await, Ok(Some("made-up-3".to_string())));
            oauth.clear().await.unwrap();
            oauth.clear().await.unwrap();
            assert!(oauth.load().await.unwrap().is_none());

            delete("one").await.unwrap();
            assert_eq!(get("one").await, Ok(None));
            assert_eq!(get("two").await, Ok(Some("made-up-2".to_string())));
        }
    }

    // These hit the real OS keychain (macOS prompts for access; Linux needs a
    // running Secret Service), so they are #[ignore]d in CI and run locally
    // with `cargo test -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn set_get_delete_round_trip() {
        let id = "markdraw-test-provider".to_string();
        ai_set_api_key(id.clone(), "secret-123".to_string())
            .await
            .unwrap();
        assert_eq!(
            ai_get_api_key(id.clone()).await.unwrap(),
            Some("secret-123".to_string())
        );
        ai_delete_api_key(id.clone()).await.unwrap();
        assert_eq!(ai_get_api_key(id.clone()).await.unwrap(), None);
        // delete is idempotent
        ai_delete_api_key(id).await.unwrap();
    }
}
