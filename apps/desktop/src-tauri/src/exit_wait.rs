//! The waits of the main thread while the app ends.
//!
//! On macOS a worker of the async runtime that gives an answer to the page waits for the
//! main thread. When every worker is there and the main thread waits for the runtime,
//! nothing goes on, not even the clock of the runtime: a `timeout` in it never ends, and
//! the app stays for ever. A wait here has a clock of its own.

use std::{future::Future, time::Duration};

/// Waits for `done`, for `limit` at most. `done` needs nothing of a runtime, as a change
/// of a `watch` channel. Never call it in the async runtime.
pub fn at_most(limit: Duration, done: impl Future) {
    let clock = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build();
    if let Ok(clock) = clock {
        clock.block_on(async {
            let _ = tokio::time::timeout(limit, done).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{process::Command, time::Instant};

    const CHILD: &str = "MARKDRAW_TEST_EXIT_WAIT";

    /// In a process of its own: it holds the only worker of the runtime that all the
    /// tests share.
    #[test]
    fn a_wait_ends_with_every_worker_held() {
        if std::env::var_os(CHILD).is_some() {
            let (held, is_held) = std::sync::mpsc::channel();
            tauri::async_runtime::spawn(async move {
                held.send(()).unwrap();
                std::thread::sleep(Duration::from_secs(60));
            });
            is_held.recv().unwrap();
            at_most(Duration::from_millis(100), std::future::pending::<()>());
            // Not the end of the test: the runtime would wait for its worker.
            std::process::exit(0);
        }
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "exit_wait::tests::a_wait_ends_with_every_worker_held",
            ])
            .env(CHILD, "1")
            .env("TOKIO_WORKER_THREADS", "1")
            .spawn()
            .unwrap();
        let start = Instant::now();
        let ended = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break Some(status);
            }
            if start.elapsed() > Duration::from_secs(20) {
                child.kill().unwrap();
                child.wait().unwrap();
                break None;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(ended.is_some_and(|status| status.success()), "{ended:?}");
    }

    #[test]
    fn a_wait_ends_as_soon_as_it_is_done() {
        let (tell, mut told) = tokio::sync::watch::channel(false);
        let start = Instant::now();
        let teller = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            tell.send(true).unwrap();
            // The end of the channel would end the wait too.
            tell
        });
        at_most(Duration::from_secs(30), told.wait_for(|told| *told));
        let took = start.elapsed();
        assert!(took >= Duration::from_millis(50), "{took:?}");
        assert!(took < Duration::from_secs(15), "{took:?}");
        assert!(*teller.join().unwrap().borrow());
    }

    /// `tauri-plugin-http` writes its cookies when the app ends, and waits with no limit.
    #[test]
    fn the_http_plugin_keeps_no_cookies() {
        assert!(!include_str!("../Cargo.lock").contains("name = \"cookie_store\""));
    }
}
