//! Shared test doubles for the `main` webview: records every event the
//! server emits and can answer from inside `emit`, which is exactly when a
//! request is registered but its receiver has not been polled yet.
use super::{platform::Endpoint, Confirm, MainEmitter, Registry};
use serde_json::Value;
use std::{
    io,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
    time::Duration,
};

/// One test at a time may have an endpoint on Windows, where the pipe is named
/// after the user and not after the folder. Take the turn before the endpoint,
/// so that it is given back after it. Elsewhere the tests run side by side.
pub(super) async fn endpoint_turn() -> Option<tokio::sync::MutexGuard<'static, ()>> {
    static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    if cfg!(windows) {
        Some(TURN.lock().await)
    } else {
        None
    }
}

/// The product's own start. On Windows the pipe of an endpoint that was dropped
/// closes a moment later, when its task ends, and until then a new one gets
/// ERROR_ACCESS_DENIED (5) from the system: wait for it. A refusal of the
/// endpoint itself carries no system code and is returned at once.
pub(super) async fn start_endpoint(
    directory: &Path,
    registry: Arc<Registry>,
) -> io::Result<Endpoint> {
    for _ in 0..500 {
        match Endpoint::start(directory, registry.clone()) {
            Err(error) if cfg!(windows) && error.raw_os_error() == Some(5) => {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            started => return started,
        }
    }
    panic!("the pipe of another endpoint is still open (is Markdraw running?)");
}

type Hook = Box<dyn Fn(&Registry, &str, &Value) + Send + Sync>;

pub(super) struct Fake {
    pub(super) events: Mutex<Vec<(String, Value)>>,
    pub(super) deliver: AtomicBool,
    registry: OnceLock<Weak<Registry>>,
    hook: Mutex<Option<Hook>>,
}
impl Fake {
    pub(super) fn attach(registry: &Arc<Registry>) -> Arc<Self> {
        let fake = Arc::new(Self {
            events: Mutex::default(),
            deliver: AtomicBool::new(true),
            registry: OnceLock::new(),
            hook: Mutex::default(),
        });
        fake.registry.set(Arc::downgrade(registry)).ok();
        registry.attach_window(fake.clone());
        fake
    }
    pub(super) fn on_emit(&self, hook: impl Fn(&Registry, &str, &Value) + Send + Sync + 'static) {
        *self.hook.lock().unwrap() = Some(Box::new(hook));
    }
    pub(super) fn named(&self, event: &str) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == event)
            .map(|(_, payload)| payload.clone())
            .collect()
    }
}
impl MainEmitter for Fake {
    fn emit(&self, event: &str, payload: Value) -> bool {
        self.events
            .lock()
            .unwrap()
            .push((event.to_owned(), payload.clone()));
        if !self.deliver.load(Ordering::SeqCst) {
            return false;
        }
        if let (Some(registry), Some(hook)) = (
            self.registry.get().and_then(Weak::upgrade),
            self.hook.lock().unwrap().as_ref(),
        ) {
            hook(&registry, event, &payload);
        }
        true
    }
}

/// The native "turn masking off?" dialog, simulated: answers `answer`, counts
/// how often it was shown, and can run a hook while it is "open".
pub(super) struct FakeConfirm {
    pub(super) answer: AtomicBool,
    pub(super) shown: AtomicUsize,
    during: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}
impl FakeConfirm {
    pub(super) fn new(answer: bool) -> Arc<Self> {
        Arc::new(Self {
            answer: AtomicBool::new(answer),
            shown: AtomicUsize::new(0),
            during: Mutex::default(),
        })
    }
    pub(super) fn attach(registry: &Registry, answer: bool) -> Arc<Self> {
        let confirm = Self::new(answer);
        registry.attach_confirm(confirm.clone());
        confirm
    }
    pub(super) fn while_open(&self, hook: impl Fn() + Send + Sync + 'static) {
        *self.during.lock().unwrap() = Some(Box::new(hook));
    }
    pub(super) fn shown(&self) -> usize {
        self.shown.load(Ordering::SeqCst)
    }
}
impl FakeConfirm {
    /// What the app's own dialog would do, callable where a closure is wanted.
    pub(super) fn disable_masking_for_test(&self) -> bool {
        Confirm::disable_masking(self)
    }
}
impl Confirm for FakeConfirm {
    fn disable_masking(&self) -> bool {
        self.shown.fetch_add(1, Ordering::SeqCst);
        if let Some(hook) = self.during.lock().unwrap().as_ref() {
            hook();
        }
        self.answer.load(Ordering::SeqCst)
    }
}
