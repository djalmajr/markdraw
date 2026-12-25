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
/// user's own password service. The `keyring` crate opens a connection and a
/// session per request, and gnome-keyring sometimes aborts on a new client's
/// `OpenSession`; the suite sends many of them, on every page reload.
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
    System(keyring::Entry),
    #[cfg(debug_assertions)]
    Memory(String, String),
}

impl SecretEntry {
    pub(crate) fn open(service: &str, account: &str) -> Result<Self, String> {
        // Lossy on purpose: a value that is not Unicode is a wrong value, not
        // an unset one.
        let store = std::env::var_os(STORE_ENV);
        match store_from(store.as_deref().map(|v| v.to_string_lossy()).as_deref())? {
            Store::System => keyring::Entry::new(service, account)
                .map(Self::System)
                .map_err(|e| e.to_string()),
            #[cfg(debug_assertions)]
            Store::Memory => Ok(Self::Memory(service.to_string(), account.to_string())),
        }
    }

    /// `None` when nothing is stored.
    pub(crate) fn get(&self) -> Result<Option<String>, String> {
        match self {
            Self::System(entry) => match entry.get_password() {
                Ok(secret) => Ok(Some(secret)),
                Err(keyring::Error::NoEntry) => Ok(None),
                Err(e) => Err(e.to_string()),
            },
            #[cfg(debug_assertions)]
            Self::Memory(service, account) => Ok(memory_entries()
                .get(&(service.clone(), account.clone()))
                .cloned()),
        }
    }

    pub(crate) fn set(&self, secret: &str) -> Result<(), String> {
        match self {
            Self::System(entry) => entry.set_password(secret).map_err(|e| e.to_string()),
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
            Self::System(entry) => match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(e) => Err(e.to_string()),
            },
            #[cfg(debug_assertions)]
            Self::Memory(service, account) => {
                memory_entries().remove(&(service.clone(), account.clone()));
                Ok(())
            }
        }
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
