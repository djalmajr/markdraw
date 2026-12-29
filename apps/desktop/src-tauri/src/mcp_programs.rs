//! The MCP servers that the app starts as programs, from the start to the end.
//!
//! A task of its own holds each one, so that it ends whatever happens around it: the
//! server is switched off, removed or replaced, its connection is lost or never made,
//! or the app leaves. To end one:
//! 1. Its input closes, which is how the protocol tells a server to end.
//! 2. It has `Time::alone` for that. Once it ended, what it left behind is killed.
//! 3. Unix: it is asked with SIGTERM, with what it started, and all of them have
//!    `Time::asked`: a script ends at once, and the server that it started does not.
//! 4. It is killed, with what it started (`process_tree.rs`). The system can refuse
//!    that, or be late with it: after `MARGIN` nobody waits for it any more.
//!
//! Its output stays open all that time, so that it can finish an answer.
//!
//! The app waits for that when it leaves (`Programs::end_all`), so nothing here may run
//! before the text is safe. An app that is killed or crashes cannot do it: on Windows
//! the job ends the servers, elsewhere their input closes and nothing more.
use crate::process_tree::ProcessTree;
use std::{
    io,
    pin::Pin,
    process::Stdio,
    sync::{Arc, Mutex, MutexGuard, Weak},
    task::{Context, Poll, Waker},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{oneshot, watch},
    task::JoinHandle,
};

/// How long a server has to end.
#[derive(Clone, Copy)]
pub struct Time {
    /// By itself, once its input closed.
    alone: Duration,
    /// After SIGTERM.
    asked: Duration,
}

pub const USUAL: Time = Time {
    alone: Duration::from_secs(2),
    asked: Duration::from_millis(500),
};

/// The system waits for the app, which already took up to two seconds for the text.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub const SESSION_END: Time = Time {
    alone: Duration::from_millis(500),
    asked: Duration::from_millis(500),
};

/// For the kill itself, on a slow computer.
const MARGIN: Duration = Duration::from_millis(500);

/// For the program that a server had before. It ends in less, whatever it does.
const PLACE_LIMIT: Duration = USUAL
    .alone
    .saturating_add(USUAL.asked)
    .saturating_add(MARGIN)
    .saturating_add(MARGIN);

/// Between two looks at what a server started. Only the tests look now:
/// `process_tree::all_ended` does the waiting.
#[cfg(all(unix, test))]
const LOOK: Duration = Duration::from_millis(20);

#[derive(Default)]
struct State {
    /// The servers whose program did not end yet, or is about to start.
    running: Vec<String>,
    /// The servers whose program goes on after the kill, with its number. The next
    /// connection of each one says so, and the one after it starts a new program.
    left: Vec<(String, Option<u32>)>,
    /// The app leaves: every program ends, and no other one starts.
    leaving: Option<Time>,
}

/// All the programs of the app.
#[derive(Clone, Default)]
pub struct Programs(Arc<watch::Sender<State>>);

/// The only program of a server, until it is dropped.
pub struct Place {
    id: String,
    state: Arc<watch::Sender<State>>,
}

impl Drop for Place {
    fn drop(&mut self) {
        self.state
            .send_modify(|state| state.running.retain(|id| *id != self.id));
    }
}

/// A server that runs. It ends when this is dropped.
pub struct Program {
    end: oneshot::Sender<()>,
    ended: JoinHandle<()>,
}

impl Program {
    /// Returns once the server is gone.
    pub async fn end(self) {
        drop(self.end);
        let _ = self.ended.await;
    }
}

impl Place {
    /// Frees the place of a program that did not end. Nothing is signalled any more;
    /// it is only collected, whenever it ends.
    fn leave(self, mut child: Child) {
        let left = (self.id.clone(), child.id());
        let state = self.state.clone();
        state.send_modify(|state| state.left.push(left.clone()));
        drop(self);
        tokio::spawn(async move {
            let _ = child.wait().await;
            state.send_modify(|state| state.left.retain(|it| *it != left));
        });
    }

    /// Starts a server, and gives its output and its input. Call it in the async runtime.
    pub fn start(self, mut command: Command) -> io::Result<(Program, Output, Input)> {
        let mut tree = ProcessTree::new()?;
        ProcessTree::configure(&mut command);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        // On an error the child is dropped, and that kills it.
        tree.attach(&child)?;
        let missing = || io::Error::from(io::ErrorKind::BrokenPipe);
        let stdout = child.stdout.take().ok_or_else(missing)?;
        let stdin = child.stdin.take().ok_or_else(missing)?;

        let (lost, connection_lost) = oneshot::channel();
        let input = Input {
            pipe: Arc::new(Mutex::new(Pipe {
                stdin: Some(stdin),
                waiting: None,
            })),
            _lost: lost,
        };
        let pipe = Arc::downgrade(&input.pipe);
        let (give_back, given_back) = oneshot::channel();
        let output = Output {
            stdout: Some(stdout),
            give_back: Some(give_back),
        };
        let (end, asked) = oneshot::channel();
        let state = self.state.subscribe();
        let server = Server { tree, child };
        let ended = tokio::spawn(async move {
            let life = async {
                tokio::select! {
                    _ = asked => {}
                    _ = connection_lost => {}
                    _ = leaving(&state) => {}
                }
                close(&pipe);
                server.end(&state).await
            };
            // Nobody listens any more, but it may still write.
            let rest = async {
                if let Ok(mut stdout) = given_back.await {
                    let _ = tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await;
                }
                std::future::pending().await
            };
            let left = tokio::select! {
                left = life => left,
                left = rest => left,
            };
            match left {
                Some(child) => self.leave(child),
                None => drop(self),
            }
        });
        Ok((Program { end, ended }, output, input))
    }
}

impl Programs {
    /// Waits until the program that this server had before is gone. An error when it
    /// does not end: once for each program, so that the person can go on without it.
    pub async fn place(&self, id: &str) -> io::Result<Place> {
        let did_not_end = || io::Error::other(format!("MCP server did not end: {id}"));
        tokio::time::timeout(PLACE_LIMIT, self.free_place(id))
            .await
            .map_err(|_| did_not_end())??
            .ok_or_else(did_not_end)
    }

    /// None when the program before was left as it is.
    async fn free_place(&self, id: &str) -> io::Result<Option<Place>> {
        let mut state = self.0.subscribe();
        loop {
            let mut was_left = false;
            // In one step: a program that starts while the app leaves is either refused
            // or waited for, and two of the same server never run together.
            let is_in = self.0.send_if_modified(|state| {
                let is_free = state.leaving.is_none() && !state.running.iter().any(|it| it == id);
                if is_free {
                    let before = state.left.len();
                    state.left.retain(|(it, _)| it != id);
                    was_left = state.left.len() < before;
                }
                let is_in = is_free && !was_left;
                if is_in {
                    state.running.push(id.into());
                }
                is_in
            });
            if was_left {
                return Ok(None);
            }
            if is_in {
                return Ok(Some(Place {
                    id: id.into(),
                    state: self.0.clone(),
                }));
            }
            let is_leaving = state
                .wait_for(|state| {
                    state.leaving.is_some() || !state.running.iter().any(|it| it == id)
                })
                .await
                .map_or(true, |state| state.leaving.is_some());
            if is_leaving {
                return Err(io::Error::other("the app is leaving"));
            }
        }
    }

    /// Ends every server, and returns once they are gone: at once with none, and in
    /// the worst case after `time` and `MARGIN`. No other one starts. When the app
    /// already leaves, the servers keep the time of the first call, and so does this.
    /// Never call it in the async runtime, nor before the text of the person is safe.
    pub fn end_all(&self, mut time: Time) {
        self.0.send_modify(|state| {
            time = *state.leaving.get_or_insert(time);
        });
        let mut state = self.0.subscribe();
        if state.borrow().running.is_empty() {
            return;
        }
        tauri::async_runtime::block_on(async {
            let all = state.wait_for(|state| state.running.is_empty());
            let _ = tokio::time::timeout(time.alone + time.asked + MARGIN, all).await;
        });
    }
}

/// Returns when the app leaves, with the time that it gives.
async fn leaving(state: &watch::Receiver<State>) -> Time {
    let mut state = state.clone();
    let time = match state.wait_for(|state| state.leaving.is_some()).await {
        Ok(state) => state.leaving,
        // No `Programs` any more: nobody can say it.
        Err(_) => None,
    };
    match time {
        Some(time) => time,
        None => std::future::pending().await,
    }
}

/// The usual time, or less when the app leaves in a hurry meanwhile.
async fn time_is_over(state: &watch::Receiver<State>, part: fn(Time) -> Duration) {
    let in_a_hurry = async {
        let time = leaving(state).await;
        tokio::time::sleep(part(time)).await;
    };
    tokio::select! {
        _ = tokio::time::sleep(part(USUAL)) => {}
        _ = in_a_hurry => {}
    }
}

/// The fields drop in this order: the group is signalled while its leader is still
/// uncollected (`ProcessTree`).
struct Server {
    tree: ProcessTree,
    child: Child,
}

impl Server {
    /// Its input is closed by now. Gives the child back when it goes on after the kill.
    async fn end(mut self, state: &watch::Receiver<State>) -> Option<Child> {
        let is_known = {
            #[cfg(unix)]
            let exited = {
                let pid = self.child.id();
                async move {
                    match pid {
                        Some(pid) => crate::process_tree::leader_exited(pid as _).await,
                        None => false,
                    }
                }
            };
            // The job stays, whether the child is collected or not.
            #[cfg(not(unix))]
            let exited = async { self.child.wait().await.is_ok() };
            tokio::pin!(exited);

            #[cfg_attr(not(unix), allow(unused_mut))]
            let mut is_known = tokio::select! {
                is_known = &mut exited => Some(is_known),
                _ = time_is_over(state, |time| time.alone) => None,
            };
            #[cfg(unix)]
            if is_known.is_none() {
                self.tree.ask_to_end();
                let all_ended = match self.child.id() {
                    Some(id) => {
                        let all_ended =
                            crate::process_tree::all_ended(&self.tree, id as libc::pid_t);
                        tokio::select! {
                            is_known = all_ended => Some(is_known),
                            _ = time_is_over(state, |time| time.asked) => None,
                        }
                    }
                    // No leader to watch: nothing is signalled any more.
                    None => Some(false),
                };
                is_known = all_ended;
            }
            // Nobody collected it, so its number is its own.
            is_known.unwrap_or(true)
        };
        if !is_known {
            self.tree.leader_collected();
        }
        self.tree.kill();
        let end = tokio::time::timeout(MARGIN, self.child.wait()).await;
        end.is_err().then_some(self.child)
    }
}

/// The output of a server. When this is dropped, the output stays open and is read
/// until the server is gone.
pub struct Output {
    stdout: Option<ChildStdout>,
    give_back: Option<oneshot::Sender<ChildStdout>>,
}

impl Drop for Output {
    fn drop(&mut self) {
        if let (Some(stdout), Some(give_back)) = (self.stdout.take(), self.give_back.take()) {
            let _ = give_back.send(stdout);
        }
    }
}

impl AsyncRead for Output {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.stdout.as_mut() {
            Some(stdout) => Pin::new(stdout).poll_read(context, buffer),
            None => Poll::Ready(Ok(())),
        }
    }
}

/// The input of a server. It closes when this is dropped, and when the server must end,
/// whatever its connection is doing.
pub struct Input {
    pipe: Arc<Mutex<Pipe>>,
    /// Dropped with this: a server with no connection ends.
    _lost: oneshot::Sender<()>,
}

struct Pipe {
    stdin: Option<ChildStdin>,
    /// Who writes and waits for the server to read.
    waiting: Option<Waker>,
}

fn lock(pipe: &Mutex<Pipe>) -> MutexGuard<'_, Pipe> {
    pipe.lock().unwrap_or_else(|e| e.into_inner())
}

fn close(pipe: &Weak<Mutex<Pipe>>) {
    let Some(pipe) = pipe.upgrade() else {
        return;
    };
    let (stdin, waiting) = {
        let mut pipe = lock(&pipe);
        (pipe.stdin.take(), pipe.waiting.take())
    };
    drop(stdin);
    if let Some(waiting) = waiting {
        waiting.wake();
    }
}

impl Input {
    fn poll<T>(
        &self,
        context: &mut Context<'_>,
        act: impl FnOnce(Pin<&mut ChildStdin>, &mut Context<'_>) -> Poll<io::Result<T>>,
    ) -> Poll<io::Result<T>> {
        let mut pipe = lock(&self.pipe);
        let Some(stdin) = pipe.stdin.as_mut() else {
            return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
        };
        let done = act(Pin::new(stdin), context);
        pipe.waiting = done.is_pending().then(|| context.waker().clone());
        done
    }
}

impl AsyncWrite for Input {
    fn poll_write(
        self: Pin<&mut Self>,
        context: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.poll(context, |stdin, context| stdin.poll_write(context, bytes))
    }

    fn poll_flush(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.poll(context, |stdin, context| stdin.poll_flush(context))
    }

    fn poll_shutdown(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.poll(context, |stdin, context| stdin.poll_shutdown(context))
    }
}

#[cfg(test)]
pub(crate) mod tests;
