//! A program and everything it starts, ended together. A list of models
//! (`model_list.rs`), a question to a shell (`cli_agent.rs`) and an MCP server
//! (`mcp_programs.rs`) use it.

use std::time::Duration;
use tokio::process::Command;

/// The whole process tree of one program, so that "the program is stopped" means
/// the program AND whatever it started, not just the direct child.
///
/// * Unix: the program is spawned as leader of its own process group
///   (`process_group(0)`); [`ProcessTree::kill`] SIGKILLs the group.
/// * Windows: a Job Object with `KILL_ON_JOB_CLOSE`. The program is created
///   suspended, assigned to the job and only then resumed, so it cannot create a
///   descendant before the job owns it; [`ProcessTree::kill`] terminates the job
///   and closing the handle (drop, or the end of the app however it comes) does too.
///
/// Dropping the guard kills the tree, so a cancelled future cleans up as well.
/// `kill` is idempotent.
///
/// Reach of the guarantee: the *process group* (Unix) or the *job* (Windows). A
/// program that deliberately detaches a helper into another session (`setsid`) or
/// another group is outside it.
///
/// Group-id identity (Unix): a process-group id is only guaranteed not to be
/// reused while some member of the group — the leader, alive or zombie, included
/// — still exists. So `killpg` is sent only while the leader has NOT been
/// collected. Every path honours that:
///
/// * timeout, oversized stdout, read error, cancellation: the leader is
///   uncollected (alive or zombie) and the group is signalled;
/// * the program exits by itself (success or error status): [`leader_exited`]
///   observes the exit WITHOUT collecting it (`waitid(WNOWAIT)`), the group is
///   signalled while the zombie leader still reserves the id, and only then does
///   `Child::wait` (the single collector) reap it, so a helper it left
///   behind does not outlive the call;
/// * once the leader is collected, or when its state cannot be observed,
///   [`ProcessTree::leader_collected`] drops the id and nothing is signalled any
///   more: the group may be empty and its number recycled by an unrelated
///   process.
pub(crate) struct ProcessTree {
    #[cfg(unix)]
    pgid: Option<libc::pid_t>,
    /// The group-kill syscall; a field only so tests can record the calls.
    #[cfg(unix)]
    killpg: fn(libc::pid_t),
    #[cfg(windows)]
    job: job::Job,
    killed: bool,
}

#[cfg(unix)]
pub(crate) fn real_killpg(pgid: libc::pid_t) {
    // SAFETY: plain syscall; callers pass the group this tree created and only
    // while its leader is still uncollected (see [`ProcessTree`]).
    unsafe {
        libc::killpg(pgid, libc::SIGKILL);
    }
}

impl ProcessTree {
    pub(crate) fn new() -> std::io::Result<Self> {
        Ok(Self {
            #[cfg(unix)]
            pgid: None,
            #[cfg(unix)]
            killpg: real_killpg,
            #[cfg(windows)]
            job: job::Job::new()?,
            killed: false,
        })
    }

    /// A tree whose group kills go through `killpg` (tests only).
    #[cfg(all(unix, test))]
    pub(crate) fn with_killpg(killpg: fn(libc::pid_t)) -> Self {
        let mut tree = Self::new().expect("a Unix tree has nothing to create");
        tree.killpg = killpg;
        tree
    }

    /// Configure `cmd` so the spawned process leads (Unix) or is held for (Windows)
    /// this tree.
    pub(crate) fn configure(cmd: &mut Command) {
        #[cfg(unix)]
        cmd.process_group(0);
        #[cfg(windows)]
        cmd.creation_flags(job::CREATE_NO_WINDOW | job::CREATE_SUSPENDED);
        #[cfg(not(any(unix, windows)))]
        let _ = cmd;
    }

    /// The tree of a program that was started as leader of its own group, by its
    /// number. The caller holds the uncollected child.
    #[cfg(unix)]
    pub(crate) fn of_leader(pid: u32) -> std::io::Result<Self> {
        let mut tree = Self::new()?;
        tree.pgid = Some(pid as libc::pid_t);
        Ok(tree)
    }

    /// Take ownership of the freshly spawned `child`. Fails closed: on error the
    /// caller must kill the child.
    pub(crate) fn attach(&mut self, child: &tokio::process::Child) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            self.pgid = child.id().map(|id| id as libc::pid_t);
            Ok(())
        }
        #[cfg(windows)]
        {
            let handle = child
                .raw_handle()
                .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound))?;
            self.job.adopt_and_resume(handle)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = child;
            Ok(())
        }
    }

    /// The direct child (the group leader) has been collected, or its state could
    /// not be observed: its group id no longer proves anything, so the group is
    /// never signalled again. A Windows
    /// job is a handle, not a number, and stays killable.
    pub(crate) fn leader_collected(&mut self) {
        #[cfg(unix)]
        {
            self.pgid = None;
        }
    }

    /// Asks the group to end (SIGTERM), under the same rule as [`ProcessTree::kill`].
    /// Windows has nothing like it for a program with no window.
    #[cfg(unix)]
    pub(crate) fn ask_to_end(&self) {
        if let Some(pgid) = self.pgid.filter(|_| !self.killed) {
            // SAFETY: plain syscall; the leader of the group is uncollected.
            unsafe {
                libc::killpg(pgid, libc::SIGTERM);
            }
        }
    }

    /// Whether nobody is left in the group but its leader, which ended and is
    /// uncollected. False when that cannot be known.
    #[cfg(unix)]
    pub(crate) fn is_over(&self) -> bool {
        // Read twice: a program can start another one and end while the first list is read.
        self.pgid
            .is_some_and(|group| everyone_ended(group) && everyone_ended(group))
    }

    pub(crate) fn kill(&mut self) {
        if std::mem::replace(&mut self.killed, true) {
            return;
        }
        #[cfg(unix)]
        if let Some(pgid) = self.pgid {
            (self.killpg)(pgid);
        }
        #[cfg(windows)]
        self.job.terminate();
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        self.kill();
    }
}

/// Linux counts the leader that ended as one more to signal, so the group is read.
#[cfg(target_os = "linux")]
fn everyone_ended(group: libc::pid_t) -> bool {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return false;
    };
    for entry in entries {
        let Ok(entry) = entry else {
            return false;
        };
        if !entry.file_name().as_encoded_bytes()[0].is_ascii_digit() {
            continue;
        }
        let stat = match std::fs::read(entry.path().join("stat")) {
            Ok(stat) => String::from_utf8_lossy(&stat).into_owned(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            // It ended between the two calls.
            Err(e) if e.raw_os_error() == Some(libc::ESRCH) => continue,
            Err(_) => return false,
        };
        // `pid (name) state parent group ...`: the name can have anything in it.
        let Some((_, fields)) = stat.rsplit_once(')') else {
            return false;
        };
        let mut fields = fields.split_ascii_whitespace();
        let is_marked = matches!(fields.next(), Some("Z" | "X"));
        let its_group = fields.nth(1).and_then(|field| field.parse().ok());
        // The mark is of its first thread: the others can still work.
        let threads = fields.nth(14).and_then(|field| field.parse::<u32>().ok());
        let has_ended = is_marked && threads.is_some_and(|threads| threads <= 1);
        if its_group == Some(group) && !has_ended {
            return false;
        }
    }
    true
}

/// macOS finds nobody to signal when all ended. It says so with `EPERM` while the leader
/// is uncollected, and with `ESRCH` after that: to take only `ESRCH` would never end.
#[cfg(all(unix, not(target_os = "linux")))]
fn everyone_ended(group: libc::pid_t) -> bool {
    // SAFETY: plain syscall; 0 sends nothing, and the leader is uncollected.
    unsafe { libc::killpg(group, 0) != 0 }
}

/// Block until the process `pid` — a child of this process — has exited, WITHOUT
/// collecting it: the zombie stays, so its pid (and the group id it leads) stays
/// reserved. `true` once the exit is observed; `false` when it cannot be (the
/// child was already collected, `ECHILD`), in which case the group id proves
/// nothing and the caller must not signal it. Only `waitid` with `WEXITED |
/// WNOWAIT`, available in `libc` on Linux and macOS.
#[cfg(unix)]
pub(crate) fn leader_exited_blocking(pid: libc::pid_t) -> bool {
    loop {
        // SAFETY: an all-zero `siginfo_t` is a valid value and `waitid` only
        // writes into it.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        // SAFETY: plain syscall on a live out-pointer; `WNOWAIT` leaves the
        // child collectable.
        let rc = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if rc == 0 {
            return true;
        }
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return false;
        }
    }
}

/// Whether the child `pid` ended well, or none while it runs. As
/// [`leader_exited_blocking`], it does not collect the child, and an error means that
/// the number proves nothing.
#[cfg(unix)]
pub(crate) fn leader_ended_well(pid: u32) -> std::io::Result<Option<bool>> {
    // SAFETY: as in `leader_exited_blocking`. With `WNOHANG` and nothing to tell, the
    // zeroed structure stays as it is.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        let options = libc::WEXITED | libc::WNOWAIT | libc::WNOHANG;
        if libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, options) != 0 {
            return Err(std::io::Error::last_os_error());
        }
        let ended = info.si_pid() != 0;
        Ok(ended.then(|| info.si_code == libc::CLD_EXITED && info.si_status() == 0))
    }
}

/// [`leader_exited_blocking`] on the blocking pool. Dropping the future (a
/// cancelled call) leaves that thread waiting until the leader dies, which the
/// group kill of the dropped [`ProcessTree`] guarantees.
#[cfg(unix)]
pub(crate) async fn leader_exited(pid: libc::pid_t) -> bool {
    tokio::task::spawn_blocking(move || leader_exited_blocking(pid))
        .await
        .unwrap_or(false)
}

/// Whether the leader of `tree` ended and nothing of its group is left: the
/// leader is watched without collecting it, then the group is read until it
/// is over. `false` when the exit cannot be observed (somebody else collected
/// the leader): the group id then proves nothing, and nothing is signalled.
/// The caller bounds this with its own time, and asks or kills after it.
#[cfg(unix)]
pub(crate) async fn all_ended(tree: &ProcessTree, pid: libc::pid_t) -> bool {
    let known = leader_exited(pid).await;
    while known && !tree.is_over() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    known
}

/// Windows Job Object plumbing, declared against kernel32/ntdll directly: the
/// crate's `windows-sys` features do not include `Win32_System_JobObjects`.
/// Struct layouts are checked against `windows-sys` in the module's tests.
#[cfg(windows)]
mod job {
    use std::ffi::c_void;

    pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    pub const CREATE_SUSPENDED: u32 = 0x0000_0004;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;

    type Handle = *mut c_void;

    #[repr(C)]
    struct BasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct IoCounters {
        counters: [u64; 6],
    }

    #[repr(C)]
    struct ExtendedLimitInformation {
        basic: BasicLimitInformation,
        io: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(
            job: Handle,
            class: i32,
            info: *const c_void,
            length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn TerminateJobObject(job: Handle, exit_code: u32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtResumeProcess(process: Handle) -> i32;
    }

    pub struct Job(Handle);

    // SAFETY: a job handle is a process-wide kernel handle usable from any thread.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        pub fn new() -> std::io::Result<Self> {
            // SAFETY: null attributes/name are documented as valid.
            let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if handle.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            let job = Job(handle);
            let mut info: ExtendedLimitInformation = unsafe { std::mem::zeroed() };
            info.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: `info` is a live, correctly laid out structure of the
            // stated length.
            let ok = unsafe {
                SetInformationJobObject(
                    job.0,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&raw const info).cast(),
                    std::mem::size_of::<ExtendedLimitInformation>() as u32,
                )
            };
            if ok == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(job)
        }

        /// Put the suspended process in the job, then let it run.
        pub fn adopt_and_resume(&self, process: Handle) -> std::io::Result<()> {
            // SAFETY: both handles are live; `process` is owned by the caller's
            // `Child`.
            if unsafe { AssignProcessToJobObject(self.0, process) } == 0 {
                return Err(std::io::Error::last_os_error());
            }
            // SAFETY: as above. NtResumeProcess resumes every suspended thread of
            // the process (the one `CREATE_SUSPENDED` left behind).
            if unsafe { NtResumeProcess(process) } < 0 {
                return Err(std::io::Error::from(std::io::ErrorKind::Other));
            }
            Ok(())
        }

        pub fn terminate(&self) {
            // SAFETY: live job handle.
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // KILL_ON_JOB_CLOSE terminates whatever is still in the job.
            // SAFETY: the handle is owned by this value and closed once.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_leader_that_ended_is_seen_and_stays_to_be_collected() {
        for (script, well) in [("exit 0", true), ("exit 3", false), ("kill -9 $$", false)] {
            let mut child = crate::child_env::command("/bin/sh")
                .args(["-c", &format!("read line; {script}")])
                .stdin(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            assert_eq!(leader_ended_well(child.id()).unwrap(), None, "{script}");
            drop(child.stdin.take());
            assert!(leader_exited_blocking(child.id() as _));
            assert_eq!(
                leader_ended_well(child.id()).unwrap(),
                Some(well),
                "{script}"
            );
            assert_eq!(child.wait().unwrap().success(), well);
            assert!(leader_ended_well(child.id()).is_err());
        }
    }

    /// The one that starts another program ends while the group is read, which happens
    /// in one of eight: so there are many of them.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_group_is_not_over_while_one_program_hands_over_to_another() {
        use std::os::unix::process::CommandExt;
        let hand_over = |ends_in: u32| {
            let script = format!("(sleep 0.0{ends_in}; sleep 0.4 & exit 0) & exit 0");
            let mut leader = crate::child_env::command("/bin/sh")
                .args(["-c", &script])
                .process_group(0)
                .spawn()
                .unwrap();
            let start = std::time::Instant::now();
            let tree = ProcessTree::of_leader(leader.id()).unwrap();
            assert!(leader_exited_blocking(leader.id() as _));
            while !tree.is_over() {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            let took = start.elapsed().as_millis();
            drop(tree);
            leader.wait().unwrap();
            assert!(took >= 400, "{took} ms");
        };
        std::thread::scope(|threads| {
            for thread in 0..8 {
                threads
                    .spawn(move || (0..12).for_each(|n| hand_over(20 + (n * 7 + thread * 3) % 60)));
            }
        });
    }

    #[test]
    fn a_group_is_over_when_the_last_one_ended_and_not_when_the_leader_did() {
        use std::os::unix::process::CommandExt;
        // What the leader leaves goes on until the input closes.
        let mut leader = crate::child_env::command("/bin/sh")
            .args(["-c", "exec 3<&0; (read line <&3) & exit 0"])
            .stdin(std::process::Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let tree = ProcessTree::of_leader(leader.id()).unwrap();
        assert!(leader_exited_blocking(leader.id() as _));
        assert!(!tree.is_over());
        drop(leader.stdin.take());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !tree.is_over() {
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        drop(tree);
        leader.wait().unwrap();
    }

    /// Whether the group is over while a program that says "ready" waits in it for the
    /// end of its input, and after it. The leader of the group ended before.
    #[cfg(target_os = "linux")]
    fn over_during_and_after(mut leader: std::process::Command) -> (bool, bool) {
        use std::io::{BufRead, BufReader};
        use std::os::unix::process::CommandExt;
        let mut leader = leader
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        let tree = ProcessTree::of_leader(leader.id()).unwrap();
        let output = BufReader::new(leader.stdout.take().unwrap());
        let mut told = output.lines().map(|line| line.unwrap());
        let told = told.find(|line| line == "ready" || line == "no");
        assert!(leader_exited_blocking(leader.id() as _));
        let during = tree.is_over();
        drop(leader.stdin.take());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !tree.is_over() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let after = tree.is_over();
        drop(tree);
        leader.wait().unwrap();
        assert_eq!(told.as_deref(), Some("ready"));
        (during, after)
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_program_is_alive_whatever_its_name_has() {
        let script = r#"exec 3<&0
            (printf %s "$0" >/proc/self/comm; echo ready; read line <&3) & exit 0"#;
        for name in ["a b", ") Z 1 1 (x", "x) Z 1 1", "((", "))"] {
            let mut leader = crate::child_env::command("/bin/sh");
            leader.args(["-c", script, name]);
            assert_eq!(over_during_and_after(leader), (false, true), "{name}");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_program_whose_first_thread_ended_is_alive() {
        let mut leader = crate::child_env::command("/bin/sh");
        leader
            .args(["-c", r#"exec 3<&0; "$0" "$@" <&3 & exit 0"#])
            .arg(std::env::current_exe().unwrap())
            .args(["process_tree::tests::first_thread_ends", "--exact"])
            .args(["--ignored", "--nocapture"])
            .env("MARKDRAW_TEST_FIRST_THREAD", "1");
        assert_eq!(over_during_and_after(leader), (false, true));
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "started by the test above"]
    fn first_thread_ends() {
        if std::env::var_os("MARKDRAW_TEST_FIRST_THREAD").is_none() {
            return;
        }
        extern "C" fn end_this_thread(_: libc::c_int) {
            // SAFETY: a plain syscall, which a handler may do.
            unsafe { libc::syscall(libc::SYS_exit, 0) };
        }
        // SAFETY: a test does not run on the first thread, whose number is the one of the
        // program; that thread only waits for this one.
        unsafe {
            let handler = end_this_thread as extern "C" fn(libc::c_int);
            libc::signal(libc::SIGUSR1, handler as libc::sighandler_t);
            let program = libc::getpid();
            libc::syscall(libc::SYS_tgkill, program, program, libc::SIGUSR1);
        }
        let has_ended = || {
            let stat = std::fs::read_to_string("/proc/self/stat").unwrap();
            stat.rsplit_once(')').unwrap().1.starts_with(" Z")
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !has_ended() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        println!("\n{}", if has_ended() { "ready" } else { "no" });
        let _ = std::io::stdin().read_line(&mut String::new());
        std::process::exit(0);
    }
}
