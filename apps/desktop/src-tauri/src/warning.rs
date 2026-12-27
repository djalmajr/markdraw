//! What the app tells whoever started it, on the terminal.
//!
//! That terminal can be closed while the app goes on (`markdraw & disown`). The macros
//! that print then panic, which ends the app, or loses what the person was doing. A
//! warning is never worth that. Whatever the app writes goes through here; the test
//! below refuses the macros.
use std::io::Write;

/// Writes one line, or nothing when nobody can read it.
pub fn warn(message: impl std::fmt::Display) {
    // In one piece: lines of two threads do not mix.
    let line = format!("{message}\n");
    let _ = std::io::stderr().write_all(line.as_bytes());
}

#[cfg(test)]
mod tests {
    use crate::child_env::every_program::{found_in_the_app, matches_in};

    /// Ways to write to the terminal around [`super::warn`].
    const PRINTS: &[&str] = &[
        r"\b(e?print(ln)?|dbg)\s*!",
        // The macros by another name.
        r"\bstd\s*::\s*(e?print(ln)?|dbg)\b",
        r"\bstd(out|err)\s*\(\s*\)",
    ];

    fn prints_in(code: &str) -> Vec<String> {
        matches_in(code, PRINTS)
    }

    #[test]
    fn the_search_sees_every_way_to_print() {
        for print in [
            "println!(1)",
            "print!(1)",
            "eprint!(1)",
            "std::eprintln!(1)",
            "eprintln !(1)",
            "dbg!(1)",
            "use std::println as say;",
            "writeln!(io::stderr(), 1)",
            "std::io::stdout().lock()",
        ] {
            assert!(!prints_in(print).is_empty(), "{print}");
        }
        for other in [
            "warn(1)",
            "command.stdout(Stdio::null())",
            "child.stderr.take()",
            "// eprintln!(1)",
            "#[cfg(test)]\nmod tests {\n    println!(1);\n}",
            "writeln!(file, 1)",
        ] {
            assert_eq!(prints_in(other), [] as [&str; 0], "{other}");
        }
    }

    #[test]
    fn every_warning_goes_through_this_file() {
        assert_eq!(
            found_in_the_app(prints_in),
            [
                // The protocol of `markdraw mcp`, which handles a failure itself.
                "mcp_server/mod.rs: stdout()",
                "warning.rs: stderr()",
            ],
            "a closed terminal ends the app there: use warning::warn"
        );
    }

    /// Real programs on a real terminal that is closed.
    #[cfg(unix)]
    mod terminal {
        use super::super::warn;
        use std::{
            fs::File,
            io::{Read, Write},
            os::fd::{FromRawFd, OwnedFd},
            path::Path,
            process::{Command, Stdio},
            time::{Duration, Instant},
        };

        const HOW: &str = "MARKDRAW_TEST_WARNING";
        const FILE: &str = "MARKDRAW_TEST_WARNING_FILE";

        #[test]
        #[ignore = "started by the other tests"]
        fn a_program_that_warns() {
            let Ok(how) = std::env::var(HOW) else {
                return;
            };
            match &*how {
                "macro" => eprintln!("one"),
                "restart" => {
                    let file = std::env::var_os(FILE).unwrap();
                    let is_first = std::fs::File::create_new(&file).is_ok();
                    warn("one");
                    if is_first {
                        // As after an update: the same output, and the same arguments.
                        let app = tauri::test::mock_app();
                        tauri::process::restart(&tauri::Manager::env(&app));
                    }
                    std::fs::write(file, "warned again").unwrap();
                }
                _ => {
                    warn("one");
                    warn(format!("two {}", 2));
                }
            }
            std::process::exit(42);
        }

        fn program(how: &str) -> Command {
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args(["warning::tests::terminal::a_program_that_warns", "--exact"])
                .args(["--ignored", "--nocapture"])
                .env(HOW, how)
                .stdin(Stdio::null())
                // Of the test program itself, which prints there.
                .stdout(Stdio::null());
            command
        }

        /// The side of the window, and the side of the programs.
        fn terminal() -> (File, OwnedFd) {
            let (mut window, mut inside) = (-1, -1);
            let none = std::ptr::null_mut();
            // SAFETY: two live numbers to write to, and nothing else is asked. Both are
            // new, and get one owner each.
            unsafe {
                let made = libc::openpty(
                    &mut window,
                    &mut inside,
                    none,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                );
                assert_eq!(made, 0);
                // Or the programs of this test would hold the window open.
                for end in [window, inside] {
                    libc::fcntl(end, libc::F_SETFD, libc::FD_CLOEXEC);
                }
                (File::from_raw_fd(window), OwnedFd::from_raw_fd(inside))
            }
        }

        fn on_a_closed_terminal(mut command: Command) -> Option<i32> {
            let (window, inside) = terminal();
            command.stderr(inside);
            drop(window);
            command.status().unwrap().code()
        }

        #[test]
        fn a_warning_on_a_closed_terminal_ends_nothing() {
            assert_eq!(on_a_closed_terminal(program("warn")), Some(42));
            // The macro does: the terminal is really closed.
            assert_ne!(on_a_closed_terminal(program("macro")), Some(42));
        }

        #[test]
        fn a_warning_on_an_open_terminal_is_one_line() {
            let (mut window, inside) = terminal();
            // macOS throws away what nobody read when the last program closes the
            // terminal, so this one keeps it open, and says where the text ends.
            let mut open = File::from(inside.try_clone().unwrap());
            let mut command = program("warn");
            command.stderr(inside);
            assert_eq!(command.status().unwrap().code(), Some(42));
            open.write_all(b"END").unwrap();
            let mut seen = Vec::new();
            while !seen.ends_with(b"END") {
                let mut byte = [0];
                window.read_exact(&mut byte).unwrap();
                seen.push(byte[0]);
            }
            assert_eq!(String::from_utf8(seen).unwrap(), "one\r\ntwo 2\r\nEND");
        }

        #[test]
        fn the_app_opens_itself_again_on_a_closed_terminal() {
            let folder = tempfile::tempdir().unwrap();
            let file = folder.path().join("seen");
            let mut command = program("restart");
            command.env(FILE, &file);
            assert_eq!(on_a_closed_terminal(command), Some(0));
            let read = |file: &Path| std::fs::read_to_string(file).unwrap();
            let deadline = Instant::now() + Duration::from_secs(20);
            while read(&file) != "warned again" {
                assert!(Instant::now() < deadline, "the second one did not go on");
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
}
