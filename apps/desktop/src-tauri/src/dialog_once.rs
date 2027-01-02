//! The dialog plugin, with one guard: a numbered `message` runs once.
//!
//! The updater's notices go through `plugin:dialog|message` with a `callId`
//! the page put in the payload. A call sent again after a page reload (the
//! fetch aborted, the same call re-sent by `postMessage`) answers as if
//! nothing happened, so no second dialog opens; the first call goes on to
//! the plugin untouched. Every other dialog command, and a `message` with
//! no id, forwards as today.

use std::sync::{Arc, Mutex};
use tauri::plugin::{Builder, Plugin, TauriPlugin};
use tauri::Runtime;

pub fn dialog_plugin<R: Runtime>() -> Box<dyn tauri::plugin::Plugin<R>> {
    Box::new(wrap(tauri_plugin_dialog::init()))
}

pub(crate) fn wrap<R: Runtime>(dialog: impl Plugin<R> + 'static) -> TauriPlugin<R, serde_json::Value> {
    let script = dialog.initialization_script_2().map(|script| script.script);
    let dialog = Arc::new(Mutex::new(dialog));
    let to_start = dialog.clone();
    let once = Arc::new(crate::invoke_once::Once::default());
    let mut builder = Builder::<R, serde_json::Value>::new("dialog")
        .setup(move |app, api| {
            let mut dialog = to_start.lock().map_err(|e| e.to_string())?;
            dialog.initialize(app, api.config().clone())
        })
        .invoke_handler(move |invoke| {
            if invoke.message.command() == "message"
                && crate::invoke_once::claim_numbered(&once, invoke.message.payload())
                    == Some(false)
            {
                invoke
                    .resolver
                    .respond(Ok::<(), tauri::ipc::InvokeError>(()));
                return true;
            }
            dialog
                .lock()
                .is_ok_and(|mut dialog| dialog.extend_api(invoke))
        });
    if let Some(script) = script {
        builder = builder.js_init_script(script);
    }
    builder.build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dialog_wrapper_keeps_the_plugin_name_and_script() {
        use tauri::plugin::Plugin;
        type Runtime = tauri::test::MockRuntime;
        let ours = wrap::<Runtime>(tauri_plugin_dialog::init());
        assert_eq!(ours.name(), "dialog");
        let theirs = tauri_plugin_dialog::init::<Runtime>();
        let script = |plugin: &dyn Plugin<Runtime>| {
            plugin
                .initialization_script_2()
                .map(|script| (script.script, script.for_main_frame_only))
        };
        assert_eq!(script(&ours), script(&theirs));
    }
}
