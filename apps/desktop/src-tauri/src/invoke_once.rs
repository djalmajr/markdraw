//! A `call_id` runs once: the first call with it proceeds, a second with the
//! same id does nothing. Tauri re-sends the command by `postMessage` after a
//! page reload aborts the first `fetch`, so the same call arrives twice
//! (tauri-apps/tauri#14154).
//!
//! The memory is bounded: the last 512 ids, the oldest leaving first. A
//! repetition does not push another id out. An empty id counts as no id:
//! it always runs and is never recorded. The lock is held only for the
//! claim, never while the command runs.

use std::collections::{HashSet, VecDeque};
use std::sync::Mutex;

const CAPACITY: usize = 512;

#[derive(Default)]
struct Seen {
    order: VecDeque<String>,
    known: HashSet<String>,
}

#[derive(Default)]
pub struct Once {
    seen: Mutex<Seen>,
}

impl Once {
    /// True for the first call with this id, which is recorded; false for a
    /// repetition, which changes nothing. An empty id always returns true.
    pub fn claim(&self, call_id: &str) -> bool {
        if call_id.is_empty() {
            return true;
        }
        let mut seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        if seen.known.contains(call_id) {
            return false;
        }
        if seen.order.len() >= CAPACITY {
            if let Some(oldest) = seen.order.pop_front() {
                seen.known.remove(&oldest);
            }
        }
        seen.known.insert(call_id.to_owned());
        seen.order.push_back(call_id.to_owned());
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn the_first_call_with_an_id_runs_and_the_second_does_not() {
        let once = Once::default();
        assert!(once.claim("call-1"));
        assert!(!once.claim("call-1"));
        assert!(!once.claim("call-1"));
    }

    #[test]
    fn two_calls_with_different_ids_both_run() {
        let once = Once::default();
        assert!(once.claim("call-1"));
        assert!(once.claim("call-2"));
        assert!(once.claim("call-3"));
    }

    #[test]
    fn an_empty_id_counts_as_none() {
        let once = Once::default();
        assert!(once.claim(""));
        assert!(once.claim(""));
        assert!(once.claim("call-1"));
    }

    #[test]
    fn the_513th_id_pushes_out_the_first_and_only_the_first() {
        let once = Once::default();
        for i in 0..CAPACITY {
            assert!(once.claim(&format!("id-{i}")), "id-{i} is new");
        }
        assert!(once.claim("id-512"), "the 513th id is new");
        // The first id left; the rest stay. Check before re-claiming id-0,
        // which would push out id-1 in turn.
        assert!(!once.claim("id-1"), "id-1 is still remembered");
        assert!(!once.claim("id-512"), "the 513th id is still remembered");
        assert!(once.claim("id-0"), "id-0 was pushed out");
    }

    #[test]
    fn a_repetition_does_not_push_another_id_out() {
        let once = Once::default();
        for i in 0..CAPACITY {
            assert!(once.claim(&format!("id-{i}")));
        }
        // The newest id, repeated: nothing leaves.
        assert!(!once.claim(&format!("id-{}", CAPACITY - 1)));
        assert!(once.claim("new-id"));
        // Only the oldest left, not the repeated one.
        assert!(once.claim("id-0"), "id-0 was pushed out by new-id");
        assert!(!once.claim(&format!("id-{}", CAPACITY - 1)));
    }

    #[test]
    fn only_one_of_many_concurrent_claims_runs() {
        let once = Arc::new(Once::default());
        let mut handles = Vec::new();
        for _ in 0..16 {
            let once = Arc::clone(&once);
            handles.push(std::thread::spawn(move || once.claim("same-id")));
        }
        let won = handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .filter(|&won| won)
            .count();
        assert_eq!(won, 1);
    }
}
