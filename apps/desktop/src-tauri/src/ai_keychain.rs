//! OS keychain storage for AI provider API keys, plus read/write of the AI
//! config file (DJA-11E).
//!
//! API keys NEVER touch the config JSON or localStorage — they live only in the
//! platform secure store (macOS Keychain, Windows Credential Manager, Linux
//! Secret Service) via the cross-platform `keyring` crate. The `ai.json` config
//! holds the provider catalog WITHOUT keys.

use tauri::{AppHandle, Manager};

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

fn entry(provider_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(&service(), provider_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ai_set_api_key(provider_id: String, key: String) -> Result<(), String> {
    entry(&provider_id)?
        .set_password(&key)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ai_get_api_key(provider_id: String) -> Result<Option<String>, String> {
    match entry(&provider_id)?.get_password() {
        Ok(password) => Ok(Some(password)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn ai_delete_api_key(provider_id: String) -> Result<(), String> {
    // Deleting a key that isn't there is a no-op, not an error.
    match entry(&provider_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

/// `<app_config_dir>/ai.json` — the provider catalog (never the keys).
fn config_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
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
pub async fn ai_write_config(app: AppHandle, contents: String) -> Result<(), String> {
    let path = config_path(&app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, contents).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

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
