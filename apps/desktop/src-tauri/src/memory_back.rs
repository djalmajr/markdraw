//! Gives back to the system the memory that the app freed.
//!
//! glibc keeps what is freed between two blocks in use. To read a very large folder asks
//! for hundreds of MB for a moment, and the app kept them for as long as it was open.
use std::time::Duration;

const MB: u64 = 1024 * 1024;
/// How much more than after the last time is worth the work.
const WORTH: u64 = 64 * MB;
/// More than this between two looks: the app is still at work.
const AT_WORK: u64 = 8 * MB;
const BETWEEN_LOOKS: Duration = Duration::from_secs(5);

/// When to give back, by how much memory the app has at each look.
#[derive(Default)]
struct Looks {
    last: u64,
    /// The least it had since it last gave back.
    least: Option<u64>,
}

impl Looks {
    fn is_time(&mut self, now: u64) -> bool {
        let is_quiet = now.abs_diff(std::mem::replace(&mut self.last, now)) < AT_WORK;
        // At the start nothing was given back yet: all of it may be worth it.
        let least = self.least.get_or_insert(0);
        *least = now.min(*least);
        is_quiet && now - *least >= WORTH
    }

    /// What is left is in use: only what comes over it counts from here.
    fn gave_back(&mut self, now: u64) {
        (self.last, self.least) = (now, Some(now));
    }
}

/// The memory of this process that is in RAM, in bytes.
fn resident() -> Option<u64> {
    let pages = std::fs::read_to_string("/proc/self/statm").ok()?;
    let pages: u64 = pages.split(' ').nth(1)?.parse().ok()?;
    // SAFETY: it only reads a number of the system.
    let size = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).ok()?;
    Some(pages * size)
}

fn give_back() {
    // SAFETY: it takes the locks of the allocator, and moves no block in use.
    unsafe { libc::malloc_trim(0) };
}

/// Looks for as long as the app is open.
pub fn watch() {
    let looks = || {
        let mut looks = Looks::default();
        loop {
            // A look that fails once, as with too many files open, does not end the others.
            if let Some(now) = resident().filter(|now| looks.is_time(*now)) {
                give_back();
                looks.gave_back(resident().unwrap_or(now));
            }
            std::thread::sleep(BETWEEN_LOOKS);
        }
    };
    if let Err(error) = std::thread::Builder::new().name("memory-back".into()).stack_size(64 * 1024).spawn(looks) {
        crate::warning::warn(format!("The app will not give memory back: {error}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The looks at which the app gives back, when each time it goes down to `left`.
    fn times(looks_in_mb: &[u64], left: u64) -> Vec<usize> {
        let mut looks = Looks::default();
        let mut given = Vec::new();
        for (at, now) in looks_in_mb.iter().enumerate() {
            if looks.is_time(now * MB) {
                given.push(at);
                looks.gave_back(left * MB);
            }
        }
        given
    }

    #[test]
    fn it_gives_back_once_when_the_work_ends() {
        // The start, a large folder that is read, and quiet.
        assert_eq!(times(&[60, 400, 900, 960, 962, 380, 380, 381], 380), [4]);
        // The same again later.
        assert_eq!(times(&[960, 961, 380, 700, 900, 903, 380, 380], 380), [1, 5]);
    }

    #[test]
    fn it_does_not_work_for_little_nor_again_for_what_is_in_use() {
        assert_eq!(times(&[960, 960, 960, 1000, 1000, 1020, 1020], 960), [1]);
        // What is in use went down by itself: the next work counts from there.
        assert_eq!(times(&[960, 960, 300, 300, 370, 370], 960), [1, 5]);
    }

    /// Blocks that stay between the ones that go: glibc alone gives nothing of it back.
    #[test]
    fn what_was_freed_goes_back_to_the_system() {
        let blocks: Vec<Box<[u8; 4000]>> = (0..50_000).map(|at| Box::new([at as u8; 4000])).collect();
        let stay: Vec<_> = blocks.into_iter().enumerate().filter(|(at, _)| at % 500 == 0).map(|(_, block)| block).collect();
        let before = resident().unwrap();
        give_back();
        let after = resident().unwrap();
        assert!(before > after + 100 * MB, "{} MB, and then {} MB", before / MB, after / MB);
        assert!(stay.iter().enumerate().all(|(at, block)| block[0] == (at * 500) as u8));
    }
}
