//! The partial re-read of the tree after a watcher event (MRK-441).
//!
//! After one change on the disk the page could re-read the whole root with
//! `read_dir`; in a folder of 40,000 files that costs far more than the
//! change is worth. The watcher already knows which paths changed. This
//! module takes those paths, re-reads only the folders that hold them, and
//! answers in a form the page can apply on the tree it has: a folder the
//! tree reads that no path asked about comes `kept`, without children, and
//! the page keeps what it has.
//!
//! The rules are the ones of `read_dir`, never a second copy: the walk
//! descends with `decide_folder` and reads folders with
//! `read_folder_entries_with_limit` and `read_one_level_entries`, sharing
//! the walk itself (`read_dir_walk`) for the folders that come complete.

use crate::folder_watch::{
    decide_folder_with_limit, gitignore_layers, is_closed_to_us,
    is_git_repository, read_one_level_entries, FolderAction, FolderEntry, GitignoreStack, HIDDEN_ENTRY_LIMIT,
};
use crate::{
    crash_recovery, file_entry, kept_dir, on_demand_dir, read_dir_walk, sort_entries, unread_dir,
    DirEntry, ReadDirOptions, WalkMode,
};
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

/// More folders answered than this and the whole read is cheaper than the
/// bookkeeping: the page re-reads the root as it does today (R4).
const MAX_ANSWERED_FOLDERS: usize = 200;

/// One folder the page must re-list: `path` is the folder relative to the
/// root (`""` is the root), `entries` its new entries in `read_dir` order.
#[derive(Serialize, Debug, Clone)]
pub struct FolderAnswer {
    pub path: String,
    pub entries: Vec<DirEntry>,
}

/// What `read_dir_changes` answers: `whole` with no folders when a part
/// cannot be right (R4), the folders to re-list otherwise.
#[derive(Serialize, Debug, Clone)]
pub struct ChangesAnswer {
    pub whole: bool,
    pub folders: Vec<FolderAnswer>,
}

fn whole_answer() -> ChangesAnswer {
    ChangesAnswer {
        whole: true,
        folders: Vec::new(),
    }
}

/// The command the page calls after `fs-tree-change`, with the options of
/// `read_dir` and `changed`: the changed paths relative to the root, with
/// `/`; `""` is the root.
#[tauri::command]
pub async fn read_dir_changes(
    path: String,
    include_hidden_entries: Option<bool>,
    respect_gitignore: Option<bool>,
    opened: Option<Vec<String>>,
    changed: Vec<String>,
) -> Result<ChangesAnswer, String> {
    let path = PathBuf::from(&path);
    let opened = opened.unwrap_or_default();
    let options = ReadDirOptions {
        include_hidden_entries: include_hidden_entries.unwrap_or(false),
        respect_gitignore: respect_gitignore.unwrap_or(false),
        opened: &opened,
    };
    read_dir_changes_at(&path, &options, &changed, HIDDEN_ENTRY_LIMIT)
}

/// The pure core: paths in, answer out. `hidden_entry_limit` is the line
/// for big dot folders; a test passes a small one.
pub(crate) fn read_dir_changes_at(
    root: &Path,
    options: &ReadDirOptions,
    changed: &[String],
    hidden_entry_limit: usize,
) -> Result<ChangesAnswer, String> {
    let opened_set: HashSet<&str> = options.opened.iter().map(String::as_str).collect();
    let root_stack = gitignore_layers(root, None);

    // Pass 1: the names that make a part impossible (R4) and the hostile
    // paths. None of them reads a folder: a weird path, the root itself, or
    // a rule file that changed or died asks for the whole read, which is
    // always right.
    let mut parents: HashSet<String> = HashSet::new();
    let mut full: HashSet<String> = HashSet::new();
    for path in changed {
        let Some(parts) = sanitize(path) else {
            return Ok(whole_answer());
        };
        // `.git` and `.gitignore` in any part of the path ask for the whole
        // read whatever the options: a rule file that changed or died moves
        // rules around the whole tree, and the cheap safe answer is a new
        // full read.
        if parts.iter().any(|p| *p == ".git") || parts.last().is_some_and(|p| *p == ".gitignore") {
            return Ok(whole_answer());
        }
        let rel = parts.join("/");
        let parent = if parts.len() > 1 {
            parts[..parts.len() - 1].join("/")
        } else {
            String::new()
        };
        parents.insert(parent);
        // A changed path that is a folder itself comes complete inside the
        // folder that holds it (R2). A `.gitignore` (changed or gone) asked
        // for the whole read above, so nothing here needs to tell a dead
        // rule file from any other missing path.
        if std::fs::symlink_metadata(root.join(&rel))
            .map(|meta| meta.is_dir())
            .unwrap_or(false)
        {
            full.insert(rel.clone());
        }
    }

    // Pass 2: one descent per folder that holds a change (R3). The descent
    // says which folder answers, or nothing when the tree reads no deeper.
    let mut plan: BTreeMap<String, FolderPlan> = BTreeMap::new();
    for parent in &parents {
        match descend(
            root,
            &root_stack,
            parent,
            options,
            &opened_set,
            hidden_entry_limit,
        ) {
            Ended::At(holder) => {
                plan.entry(holder.rel().to_string())
                    .or_insert(holder);
            }
            Ended::Nowhere => {}
            Ended::DotFolder { holder, folder } => {
                plan.entry(holder.rel().to_string()).or_insert(holder);
                full.insert(folder);
            }
        }
    }
    // A folder inside one that comes complete is not answered apart (R3):
    // a folder that comes complete is read whole inside the answer of the
    // folder that holds it.
    plan.retain(|rel, _| !covered_by_a_full_folder(rel, &full));
    // More folders answered than this and the whole read costs less (R4).
    if plan.len() > MAX_ANSWERED_FOLDERS {
        return Ok(whole_answer());
    }

    // Pass 3: read the answered folders. One that went away or refuses the
    // read mid-answer is answered by the folder above, complete or absent
    // there, and never takes the whole request down ([race]).
    let mut answers: Vec<FolderAnswer> = Vec::new();
    let mut pending = plan;
    while let Some((rel, folder)) = pending.pop_first() {
        let full_refs: HashSet<&str> = full.iter().map(String::as_str).collect();
        match folder.read(root, options, &opened_set, &full_refs, hidden_entry_limit) {
            Ok(entries) => answers.push(FolderAnswer {
                path: rel.clone(),
                entries,
            }),
            Err(error) => {
                // The folder stands complete (or absent) in the answer of
                // the one above it.
                full.insert(rel.clone());
                let Some(parent) = parent_of(&rel) else {
                    // The root itself cannot be read: as `read_dir` would
                    // fail on it, no answer is right.
                    return Err(error);
                };
                let parent = parent.to_string();
                let holder = folder
                    .parent_plan(&parent)
                    .unwrap_or_else(|| FolderPlan::at_root(&root_stack));
                pending.insert(parent.clone(), holder);
                answers.retain(|a| a.path != parent);
            }
        }
    }
    answers.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(ChangesAnswer {
        whole: false,
        folders: answers,
    })
}

/// The parts of a changed path, or `None` when it cannot name something
/// under the root. `""` is the root and asks the whole read (R4); an
/// absolute path, a Windows drive, a `..` or a path that collapses to
/// nothing is hostile and also asks the whole read: nothing outside the
/// root is ever read. Empty parts and `.` fold away: `a//b` and `a/` name
/// `a/b` and `a`. A backslash is the separator `read_dir` already folds to
/// `/`, so it folds the same way here.
fn sanitize(path: &str) -> Option<Vec<String>> {
    let folded;
    let path = if path.contains('\\') {
        folded = path.replace('\\', "/");
        folded.as_str()
    } else {
        path
    };
    if path.is_empty() || path.starts_with('/') {
        return None;
    }
    if path.len() > 1 && path.as_bytes()[1] == b':' && path.as_bytes()[0].is_ascii_alphabetic() {
        return None;
    }
    let parts: Vec<String> = path
        .split('/')
        .filter(|p| !p.is_empty() && *p != ".")
        .map(str::to_string)
        .collect();
    if parts.is_empty() || parts.iter().any(|p| *p == "..") {
        return None;
    }
    Some(parts)
}

/// Where a descent through one folder chain ended.
enum Ended {
    /// The folder that answers, with the chain that got there.
    At(FolderPlan),
    /// The tree reads no further: this path answers nothing (R3).
    Nowhere,
    /// A closed dot folder stopped the walk: the folder holding it answers,
    /// and the dot folder is re-decided inside it (R5).
    DotFolder { holder: FolderPlan, folder: String },
}

/// Walk the folder chain of one answered parent from the root, deciding
/// every folder on the way with the one rule, so a path under a closed or
/// hidden folder is found there (and answered for nothing).
fn descend(
    root: &Path,
    root_stack: &GitignoreStack,
    parent: &str,
    options: &ReadDirOptions,
    opened_set: &HashSet<&str>,
    hidden_entry_limit: usize,
) -> Ended {
    let mut plan = FolderPlan::at_root(root_stack);
    for part in parent.split('/').filter(|p| !p.is_empty()) {
        let rel = if plan.rel().is_empty() {
            part.to_string()
        } else {
            format!("{}/{}", plan.rel(), part)
        };
        let abs = root.join(&rel);
        // `symlink_metadata` does not follow links: a link to a folder is
        // not in the tree, and a folder gone under the event answers for
        // the nearest one above that is still there (R3, [race]).
        match std::fs::symlink_metadata(&abs) {
            Err(_) => return Ended::At(plan),
            Ok(meta) if meta.is_dir() => {}
            // A link, a file, anything the tree never reads inside.
            Ok(_) => return Ended::Nowhere,
        }
        // With "Show Hidden" off a dot folder is not in the tree at all:
        // a change inside it answers nothing, whatever the folder holds.
        if part.starts_with('.') && !options.include_hidden_entries {
            return Ended::Nowhere;
        }
        let action = if plan.tip().one_level {
            // Inside an opened folder only opened folders are read, and no
            // `.gitignore` filters anything: the person opened this folder.
            if opened_set.contains(rel.as_str()) {
                FolderAction::OneLevel
            } else {
                FolderAction::Closed
            }
        } else {
            decide_folder_with_limit(
                part,
                &abs,
                &rel,
                options,
                &plan.tip().stack,
                opened_set,
                hidden_entry_limit,
            )
        };
        match action {
            FolderAction::Walk => {
                let stack = gitignore_layers(&abs, Some(plan.tip().stack.clone()));
                plan.push(rel, stack, false);
            }
            FolderAction::OneLevel => plan.push(rel, plan.tip().stack.clone(), true),
            FolderAction::Closed => {
                // A dot folder the tree shows closed: a change inside it can
                // change how the folder itself shows (its entry count can
                // fall back under the line), so the folder holding it
                // answers and the dot folder is re-decided inside (R5). A
                // repository answers nothing for its insides, whatever
                // changed in them.
                if part.starts_with('.')
                    && options.include_hidden_entries
                    && !plan.tip().one_level
                    && !is_git_repository(&abs)
                {
                    return Ended::DotFolder {
                        holder: plan,
                        folder: rel,
                    };
                }
                return Ended::Nowhere;
            }
            FolderAction::Hidden => return Ended::Nowhere,
        }
    }
    Ended::At(plan)
}

/// The folder that answers and the chain that got there, so a failed read
/// can fall back to the folder above with its own `.gitignore` stack.
struct FolderPlan {
    chain: Vec<ChainStep>,
}

#[derive(Clone)]
struct ChainStep {
    rel: String,
    stack: GitignoreStack,
    one_level: bool,
}

impl FolderPlan {
    fn at_root(root_stack: &GitignoreStack) -> Self {
        FolderPlan {
            chain: vec![ChainStep {
                rel: String::new(),
                stack: root_stack.clone(),
                one_level: false,
            }],
        }
    }

    fn push(&mut self, rel: String, stack: GitignoreStack, one_level: bool) {
        self.chain.push(ChainStep {
            rel,
            stack,
            one_level,
        });
    }

    fn rel(&self) -> &str {
        self.chain.last().map(|s| s.rel.as_str()).unwrap_or("")
    }

    /// The folder the plan stands on: the last step of the chain.
    fn tip(&self) -> &ChainStep {
        self.chain.last().expect("a plan always holds a folder")
    }

    /// The plan truncated at `parent`, for the fallback answer.
    fn parent_plan(&self, parent: &str) -> Option<FolderPlan> {
        let at = self.chain.iter().rposition(|s| s.rel == parent)?;
        Some(FolderPlan {
            chain: self.chain[..=at].to_vec(),
        })
    }

    fn read(
        &self,
        root: &Path,
        options: &ReadDirOptions,
        opened_set: &HashSet<&str>,
        full: &HashSet<&str>,
        hidden_entry_limit: usize,
    ) -> Result<Vec<DirEntry>, String> {
        let step = self.chain.last().expect("a plan always holds a folder");
        let dir = if step.rel.is_empty() {
            root.to_path_buf()
        } else {
            root.join(&step.rel)
        };
        if step.one_level {
            read_opened_level(&dir, root, options, opened_set, full, false)
        } else {
            read_dir_walk(
                &dir,
                root,
                options,
                &step.stack,
                opened_set,
                WalkMode::Changes { full },
                hidden_entry_limit,
            )
        }
    }
}

/// The list of an opened folder: one level, `on_demand` inside — the rule
/// of `read_one_level` in lib.rs, but with the partial answer a folder no
/// changed path asked about comes `kept` and is not read at all. No
/// `.gitignore` filtering: the person opened this folder.
fn read_opened_level(
    dir: &Path,
    base: &Path,
    options: &ReadDirOptions,
    opened_set: &HashSet<&str>,
    full: &HashSet<&str>,
    complete: bool,
) -> Result<Vec<DirEntry>, String> {
    let mut entries = Vec::new();
    let mut failed: Option<String> = None;
    let result = read_one_level_entries(
        dir,
        base,
        options.include_hidden_entries,
        opened_set,
        &mut |entry| {
            if failed.is_some() {
                return;
            }
            match entry {
                FolderEntry::Folder {
                    name,
                    rel_path,
                    entry_path,
                    action,
                    ..
                } => match action {
                    FolderAction::OneLevel if complete || full.contains(rel_path.as_str()) => {
                        // An opened folder the person changed: one level as
                        // `read_dir` gives it. One the system refuses comes
                        // read and empty, as the others do.
                        let children = match read_opened_level(
                            entry_path,
                            base,
                            options,
                            opened_set,
                            full,
                            true,
                        ) {
                            Ok(children) => children,
                            // The folder went away under the event.
                            Err(_) if !entry_path.is_dir() => return,
                            Err(_) if is_closed_to_us(entry_path) => Vec::new(),
                            Err(error) => {
                                failed = Some(error);
                                return;
                            }
                        };
                        entries.push(on_demand_dir(name.to_string(), rel_path, children));
                    }
                    FolderAction::OneLevel => {
                        entries.push(kept_dir(name.to_string(), rel_path))
                    }
                    _ => entries.push(unread_dir(name.to_string(), rel_path)),
                },
                FolderEntry::File { name, rel_path } => {
                    entries.push(file_entry(name.to_string(), rel_path))
                }
                // A save in progress is noted, never listed (hidden or not).
                FolderEntry::Temporary { dir, name } => crash_recovery::note(dir, name),
            }
        },
    );
    if let Some(error) = failed {
        return Err(error);
    }
    result?;
    sort_entries(&mut entries);
    Ok(entries)
}

/// The folder above a relative path: `""` is the root, which has none.
fn parent_of(rel: &str) -> Option<&str> {
    if rel.is_empty() {
        return None;
    }
    Some(rel.rfind('/').map_or("", |at| &rel[..at]))
}

/// Whether `rel` is itself one of the folders that come complete, or
/// inside one: its answer is already part of the answer of the folder
/// above the complete one.
fn covered_by_a_full_folder(rel: &str, full: &HashSet<String>) -> bool {
    // Up from the folder: one event can name thousands of new ones.
    let mut at = Some(rel);
    while let Some(folder) = at {
        if full.contains(folder) {
            return true;
        }
        at = parent_of(folder);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::read_dir_recursive;
    use std::fs;
    use tempfile::tempdir;

    fn opts(hidden: bool, respect: bool) -> ReadDirOptions<'static> {
        ReadDirOptions {
            include_hidden_entries: hidden,
            respect_gitignore: respect,
            opened: &[],
        }
    }

    fn opts_opened(hidden: bool, respect: bool, opened: &[String]) -> ReadDirOptions<'_> {
        ReadDirOptions {
            include_hidden_entries: hidden,
            respect_gitignore: respect,
            opened,
        }
    }

    fn write(root: &Path, rel: &str, content: &str) {
        let path = root.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    /// A name `safe_write` reads as a save in progress.
    const TEMP: &str = ".markdraw-save-0123456789abcdef-note.md.tmp";

    fn answer_with(
        root: &Path,
        changed: &[&str],
        options: &ReadDirOptions,
        limit: usize,
    ) -> ChangesAnswer {
        let changed: Vec<String> = changed.iter().map(|p| p.to_string()).collect();
        read_dir_changes_at(root, options, &changed, limit).expect("the answer comes")
    }

    fn paths(answer: &ChangesAnswer) -> Vec<&str> {
        answer.folders.iter().map(|f| f.path.as_str()).collect()
    }

    fn list<'a>(answer: &'a ChangesAnswer, folder: &str) -> &'a [DirEntry] {
        answer.folders
            .iter()
            .find(|f| f.path == folder)
            .map(|f| f.entries.as_slice())
            .expect(folder)
    }

    fn find<'a>(entries: &'a [DirEntry], name: &str) -> &'a DirEntry {
        entries.iter().find(|e| e.name == name).expect(name)
    }

    fn names(entries: &[DirEntry]) -> Vec<&str> {
        entries.iter().map(|e| e.name.as_str()).collect()
    }

    fn json(entries: &[DirEntry]) -> serde_json::Value {
        serde_json::to_value(entries).unwrap()
    }

    /// The full read of the root: the oracle of every answer here (brief
    /// `Oracle`), taken from the production walk itself, never recomputed
    /// here. `read_dir` passes `folder_watch::HIDDEN_ENTRY_LIMIT`; a test
    /// that moves the dot-folder line passes its own limit here too, so
    /// the oracle sees the same tree the answer was asked about.
    fn whole_read(root: &Path, options: &ReadDirOptions) -> Vec<DirEntry> {
        read_dir_recursive(root, root, options).unwrap()
    }

    fn read_with_limit(
        dir: &Path,
        base: &Path,
        options: &ReadDirOptions,
        limit: usize,
    ) -> Vec<DirEntry> {
        let opened: HashSet<&str> = options.opened.iter().map(String::as_str).collect();
        let stack = gitignore_layers(dir, None);
        read_dir_walk(dir, base, options, &stack, &opened, WalkMode::All, limit).unwrap()
    }

    // ── R1: the command and its shape ─────────────────────────────────────

    #[test]
    fn r1_answers_the_folder_that_holds_the_change_with_its_new_list() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a.md", "a");
        write(root, "b/c.md", "c");
        write(root, "b/keep/d.md", "d");
        write(root, "b/new.md", "new");
        let answer = answer_with(root, &["b/new.md"], &opts(false, false), 2_000);
        assert!(!answer.whole);
        assert_eq!(paths(&answer), ["b"]);
        let entries = list(&answer, "b");
        assert_eq!(names(entries), ["keep", "c.md", "new.md"]);
        assert_eq!(find(entries, "new.md").path, "b/new.md");
        assert_eq!(find(entries, "new.md").kind, "file");
        let keep = find(entries, "keep");
        assert_eq!(keep.kind, "directory");
        assert!(keep.kept, "a folder no path asked about is kept");
        assert!(keep.children.is_none(), "kept comes without children");
        assert!(!keep.unread);
        // The entries the folder list carries for what it read are the
        // ones `read_dir` gives: the file compared in full, the kept
        // folder stands where `read_dir` reads deeper.
        let full = whole_read(root, &opts(false, false));
        let want = find(&full, "b").children.as_deref().unwrap();
        assert_eq!(
            json(std::slice::from_ref(find(entries, "new.md"))),
            json(std::slice::from_ref(find(want, "new.md"))),
            "the new file comes as read_dir gives it"
        );
        assert!(!find(want, "keep").kept, "read_dir knows no `kept`");
        assert_eq!(find(entries, "keep").name, find(want, "keep").name);
    }

    #[test]
    fn r1_the_root_answers_for_its_own_paths() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a.md", "a");
        fs::create_dir(root.join("b")).unwrap();
        write(root, "b/x.md", "x");
        let answer = answer_with(root, &["a.md"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), [""]);
        let entries = list(&answer, "");
        assert_eq!(names(entries), ["b", "a.md"]);
        assert!(find(entries, "b").kept);
        assert!(!find(entries, "a.md").kept);
    }

    // ── R2: kept, complete, and the read_dir rules ────────────────────────

    #[test]
    fn r2_a_folder_that_is_itself_changed_comes_complete_as_read_dir_gives_it() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "big/x.md", "x");
        write(root, "big/sub/y.md", "y");
        write(root, "note.md", "n");
        let answer = answer_with(root, &["big"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), [""]);
        let full = whole_read(root, &opts(false, false));
        let got = find(list(&answer, ""), "big");
        let want = find(&full, "big");
        assert_eq!(
            json(std::slice::from_ref(got)),
            json(std::slice::from_ref(want)),
            "a changed folder comes complete, as read_dir gives it"
        );
        assert!(got.children.as_ref().unwrap()[0].children.is_some());
    }

    #[test]
    fn r2_closed_and_temporary_entries_follow_the_read_dir_rules() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "node_modules/pkg/p.md", "p");
        write(root, ".cache/x.md", "x");
        write(root, "plain.md", "p");
        write(root, "plain2.md", "p");
        write(root, TEMP, "saving");
        let answer = answer_with(root, &["plain2.md"], &opts(false, false), 2_000);
        let entries = list(&answer, "");
        // A closed folder comes unread, not kept.
        let bulky = find(entries, "node_modules");
        assert!(bulky.unread);
        assert!(!bulky.kept);
        assert!(bulky.children.is_none());
        // A dot folder is not in the tree at all with "Show Hidden" off.
        assert!(!entries.iter().any(|e| e.name == ".cache"));
        // A save in progress is not a file of the person.
        assert!(!entries.iter().any(|e| e.name == TEMP));
    }

    #[test]
    fn r2_opened_folders_follow_the_read_dir_rule() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "op/f.md", "f");
        write(root, "op/deep/g.md", "g");
        write(root, "plain.md", "p");
        let opened: Vec<String> = ["op", "op/deep"].iter().map(|p| p.to_string()).collect();
        let options = opts_opened(false, false, &opened);
        // An opened folder no path asked about comes kept.
        let answer = answer_with(root, &["plain.md"], &options, 2_000);
        let op = find(list(&answer, ""), "op");
        assert!(op.kept);
        assert!(!op.on_demand);
        // The opened folder itself in `changed` comes as `read_dir` gives
        // it: an opened plain folder is a walked folder, read whole.
        let answer = answer_with(root, &["op"], &options, 2_000);
        let full = whole_read(root, &options);
        let op = find(list(&answer, ""), "op");
        assert_eq!(
            json(std::slice::from_ref(op)),
            json(std::slice::from_ref(find(&full, "op"))),
            "a changed opened folder comes as read_dir gives it"
        );
        // Opened matters where the folder would close: `node_modules`
        // opened by the person answers one level, `onDemand`.
        write(root, "node_modules/pkg/p.md", "p");
        let opened: Vec<String> = vec!["node_modules".into()];
        let options = opts_opened(false, false, &opened);
        let answer = answer_with(root, &["node_modules"], &options, 2_000);
        let nm = find(list(&answer, ""), "node_modules");
        assert!(nm.on_demand, "an opened closed-folder answers one level");
        assert_eq!(names(nm.children.as_deref().unwrap()), ["pkg"]);
        assert!(find(nm.children.as_deref().unwrap(), "pkg").unread);
    }

    #[test]
    fn r2_an_opened_folder_inside_an_opened_closed_one_comes_read_when_it_changed() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "node_modules/deep/old.md", "o");
        write(root, "node_modules/deep/new.md", "n");
        write(root, "node_modules/beside/other.md", "b");
        let opened = ["node_modules", "node_modules/deep", "node_modules/beside"].map(String::from);
        let options = opts_opened(false, false, &opened);
        let changed = ["node_modules/deep", "node_modules/deep/new.md"];
        let answer = answer_with(root, &changed, &options, 2_000);
        assert!(!answer.whole);
        assert_eq!(paths(&answer), ["node_modules"]);
        let deep = find(list(&answer, "node_modules"), "deep");
        assert!(!deep.kept, "the page would keep the list without the new file");
        assert_eq!(names(deep.children.as_deref().unwrap()), ["new.md", "old.md"]);
        assert!(find(list(&answer, "node_modules"), "beside").kept);
    }

    #[test]
    fn r2_no_changed_path_inside_the_answered_folder_comes_complete_its_own_way() {
        // A folder that holds a change and is itself in `changed` is read
        // whole: every folder inside it is read too, never left `kept`.
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a/b/deep/keep.md", "k");
        write(root, "a/new.md", "n");
        let answer = answer_with(root, &["a", "a/new.md"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), [""], "a is complete inside the root");
        let a = find(list(&answer, ""), "a");
        assert_eq!(json(std::slice::from_ref(a)), json(std::slice::from_ref(find(&whole_read(root, &opts(false, false)), "a"))));
        assert!(!find(a.children.as_deref().unwrap(), "b").kept);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_refuses_the_read_is_answered_by_the_one_above() {
        use std::os::unix::fs::PermissionsExt;
        for shut in ["a", "a/b", "a/b/c"] {
            let dir = tempdir().unwrap();
            let root = dir.path();
            write(root, "a/b/c/note.md", "n");
            write(root, "beside.md", "s");
            let mode = |bits| fs::set_permissions(root.join(shut), fs::Permissions::from_mode(bits)).unwrap();
            mode(0o000);
            let asked = std::panic::catch_unwind(|| {
                let answer = answer_with(root, &[&format!("{shut}/x.md")], &opts(false, false), 2_000);
                let above = shut.rsplit_once('/').map_or("", |(above, _)| above);
                let name = shut.rsplit('/').next().unwrap();
                assert_eq!(paths(&answer), [above], "{shut}");
                let folder = find(list(&answer, above), name);
                assert_eq!(folder.children.as_deref().map(<[_]>::len), Some(0), "{shut}");
            });
            mode(0o755);
            asked.unwrap();
        }
    }

    #[test]
    fn thousands_of_new_folders_in_one_event_are_one_answer() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut changed = vec!["new".to_string()];
        for i in 0..3_000 {
            write(root, &format!("new/f{i}/note.md"), "n");
            changed.push(format!("new/f{i}"));
            changed.push(format!("new/f{i}/note.md"));
        }
        let answer = read_dir_changes_at(root, &opts(false, false), &changed, 2_000).unwrap();
        assert!(!answer.whole);
        assert_eq!(paths(&answer), [""]);
        assert_eq!(json(list(&answer, "")), json(&whole_read(root, &opts(false, false))));
    }

    // ── R3: which folder answers ───────────────────────────────────────────

    #[test]
    fn r3_paths_inside_folders_the_tree_does_not_read_answer_nothing() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "node_modules/.lock", "l");
        write(root, ".cache/x", "x");
        write(root, ".hidden/x", "x");
        write(root, "tmp/y.md", "y");
        write(root, "root.md", "r");
        let answer = answer_with(
            root,
            &["node_modules/.lock", ".cache/x", ".hidden/x", "tmp/y.md"],
            &opts(false, false),
            2_000,
        );
        assert!(!answer.whole);
        assert!(answer.folders.is_empty(), "nothing visible changed: {answer:?}");
        // The same paths with "Show Hidden" on answer for `.cache`:
        let answer = answer_with(root, &[".cache/x"], &opts(true, false), 2_000);
        assert_eq!(paths(&answer), [".cache"]);
    }

    #[test]
    fn r3_a_gone_folder_answers_for_the_nearest_one_above() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a/old.md", "o");
        // a/b and a/b/c are not there: the change came from below them.
        let answer = answer_with(root, &["a/b/c/f.md"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), ["a"]);
        assert_eq!(names(list(&answer, "a")), ["old.md"]);
    }

    #[test]
    fn r3_a_gone_folder_above_the_root_level_answers_for_the_root() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "root.md", "r");
        let answer = answer_with(root, &["gone/deeper/f.md"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), [""]);
        assert_eq!(names(list(&answer, "")), ["root.md"]);
    }

    #[test]
    fn r3_the_same_folder_answers_once() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a/x.md", "x");
        write(root, "a/y.md", "y");
        write(root, "a/z.md", "z");
        let answer = answer_with(root, &["a/x.md", "a/y.md", "a/z.md"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), ["a"]);
    }

    #[test]
    fn r3_a_folder_inside_one_answered_complete_is_not_answered_apart() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a/b/f.md", "f");
        let answer = answer_with(root, &["a", "a/b/f.md"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), [""], "b answers inside a, not apart");
        let a = find(list(&answer, ""), "a");
        let b = find(a.children.as_deref().unwrap(), "b");
        assert_eq!(names(b.children.as_deref().unwrap()), ["f.md"]);
    }

    #[test]
    fn r3_opened_inside_a_closed_folder_answers_nothing() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "node_modules/pkg/f.md", "f");
        let opened: Vec<String> = vec!["node_modules/pkg".into()];
        let answer = answer_with(root, &["node_modules/pkg/f.md"], &opts_opened(false, false, &opened), 2_000);
        assert!(!answer.whole);
        assert!(answer.folders.is_empty(), "the tree reads no further than node_modules");
    }

    // ── R4: when the whole read is the only right answer ──────────────────

    #[test]
    fn r4_the_root_itself_changed_asks_for_the_whole_read() {
        let dir = tempdir().unwrap();
        let answer = answer_with(dir.path(), &[""], &opts(false, false), 2_000);
        assert!(answer.whole);
        assert!(answer.folders.is_empty());
    }

    #[test]
    fn r4_a_changed_gitignore_asks_for_the_whole_read() {
        let dir = tempdir().unwrap();
        write(dir.path(), "sub/.gitignore", "*.x\n");
        for path in [".gitignore", "sub/.gitignore"] {
            let answer = answer_with(dir.path(), &[path], &opts(true, true), 2_000);
            assert!(answer.whole, "{path}");
            assert!(answer.folders.is_empty());
        }
    }

    #[test]
    fn r4_a_deleted_gitignore_asks_for_the_whole_read_too() {
        let dir = tempdir().unwrap();
        write(dir.path(), "sub/.gitignore", "*.x\n");
        fs::remove_dir_all(dir.path().join("sub")).unwrap();
        let answer = answer_with(dir.path(), &["sub/.gitignore"], &opts(true, true), 2_000);
        assert!(answer.whole, "its rules left the stack");
    }

    #[test]
    fn r4_anything_named_dot_git_asks_for_the_whole_read() {
        let dir = tempdir().unwrap();
        write(dir.path(), "x/.git/info/exclude", "y\n");
        for path in ["x/.git", "x/.git/info/exclude", ".git/HEAD"] {
            let answer = answer_with(dir.path(), &[path], &opts(true, true), 2_000);
            assert!(answer.whole, "{path}");
        }
    }

    #[test]
    fn r4_more_than_two_hundred_folders_ask_for_the_whole_read() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let changed: Vec<String> = (0..201)
            .map(|i| {
                write(root, &format!("d{i}/f.md"), "f");
                format!("d{i}/f.md")
            })
            .collect();
        let refs: Vec<&str> = changed.iter().map(String::as_str).collect();
        let answer = answer_with(root, &refs, &opts(false, false), 2_000);
        assert!(answer.whole, "201 folders is more than the answer can pay for");
        assert!(answer.folders.is_empty(), "whole comes with no folders");
        // 200 folders still answer apart.
        fs::remove_dir_all(root.join("d200")).unwrap();
        let refs: Vec<&str> = changed[..200].iter().map(String::as_str).collect();
        let answer = answer_with(root, &refs, &opts(false, false), 2_000);
        assert!(!answer.whole);
        assert_eq!(answer.folders.len(), 200);
    }

    // ── R5: the dot folders with a life of their own ──────────────────────

    #[test]
    fn r5_a_change_inside_a_dot_folder_over_the_line_answers_for_the_folder_holding_it() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        // The line is 2; the subtree of .big holds three entries: e1.md,
        // sub and e2.md.
        write(root, ".big/e1.md", "1");
        write(root, ".big/sub/e2.md", "2");
        write(root, "root.md", "r");
        let answer = answer_with(root, &[".big/sub/f.md"], &opts(true, false), 2);
        assert_eq!(paths(&answer), [""], "the folder holding .big answers");
        let big = find(list(&answer, ""), ".big");
        assert!(big.unread, "re-decided with the new disk: still over the line");
        assert!(!big.kept);
    }

    #[test]
    fn r5_a_dot_folder_closed_by_the_line_comes_walked_again_when_it_falls_under() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, ".big/e1.md", "1");
        write(root, ".big/sub/e2.md", "2");
        let options = opts(true, false);
        let before = read_with_limit(root, root, &options, 2);
        assert!(find(&before, ".big").unread, "three entries: closed by the line");
        fs::remove_file(root.join(".big/e1.md")).unwrap();
        // The deleted path is the change; the subtree now holds two
        // entries, under the line: the walk runs through `.big` and the
        // folder that holds the change answers. `sub` comes `kept` — the
        // page never had it under the closed `.big`, and its rule for a
        // kept folder it does not have is to read it on the spot: with
        // that, applying the answer gives the whole read.
        let answer = answer_with(root, &[".big/e1.md"], &options, 2);
        assert_eq!(paths(&answer), [".big"]);
        assert!(find(list(&answer, ".big"), "sub").kept);
        let after = read_with_limit(root, root, &options, 2);
        assert_eq!(
            serde_json::to_value(apply(&before, &answer, &after, root, &options, 2)).unwrap(),
            serde_json::to_value(&after).unwrap()
        );
    }

    // ── the hostile, linked and renamed inputs ────────────────────────────

    #[test]
    fn hostile_paths_ask_for_the_whole_read_and_read_nothing() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a/f.md", "f");
        for path in ["..", "../outside", "/etc/passwd", "C:/x", "//", ".", "a/../.."] {
            let answer = answer_with(root, &[path], &opts(false, false), 2_000);
            assert!(answer.whole, "{path} must ask the whole read");
            assert!(answer.folders.is_empty(), "{path} reads no folder");
        }
    }

    #[test]
    fn empty_parts_fold_and_do_not_escape_the_root() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a/f.md", "f");
        write(root, "a/g.md", "g");
        // `a//f.md` names `a/f.md` and `a/` names the folder `a`: the root
        // answers once, with `a` complete inside it.
        let answer = answer_with(root, &["a//f.md", "a/"], &opts(false, false), 2_000);
        assert!(!answer.whole);
        assert_eq!(paths(&answer), [""]);
        let a = find(list(&answer, ""), "a");
        assert_eq!(names(a.children.as_deref().unwrap()), ["f.md", "g.md"]);
    }

    #[test]
    fn a_link_to_a_folder_stays_out_of_the_tree_even_under_a_change() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "real/f.md", "f");
        write(root, "real/new.md", "n");
        crate::test_links::link_dir(root.join("real"), root.join("link"));
        // A change inside a link: the tree reads nothing in a link.
        let answer = answer_with(root, &["link/f.md"], &opts(false, false), 2_000);
        assert!(!answer.whole);
        assert!(answer.folders.is_empty(), "a link holds no folder of the tree");
        // The link itself as the changed path: the root answers without it.
        let answer = answer_with(root, &["link"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), [""]);
        assert!(!list(&answer, "").iter().any(|e| e.name == "link"));
        // A path in the middle of a link answers nothing either.
        let answer = answer_with(root, &["link/deeper/f.md"], &opts(false, false), 2_000);
        assert!(answer.folders.is_empty());
    }

    // Only Linux: the disks of Windows and macOS find "b" by the name "B".
    #[cfg(target_os = "linux")]
    #[test]
    fn a_changed_path_with_another_case_answers_for_the_folder_above_here() {
        // "B" is not "b", so it stands where a gone folder stands and the
        // folder above answers.
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "b/f.md", "f");
        let answer = answer_with(root, &["B/f.md"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), [""]);
        assert!(find(list(&answer, ""), "b").kept);
    }

    #[test]
    fn a_renamed_folder_answers_with_the_old_name_gone_and_the_new_complete() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a/f.md", "f");
        fs::rename(root.join("a"), root.join("b")).unwrap();
        let answer = answer_with(root, &["a", "b"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), [""]);
        let full = whole_read(root, &opts(false, false));
        assert_eq!(
            json(list(&answer, "")),
            json(&full),
            "the root list is the whole-read list"
        );
        assert_eq!(names(find(list(&answer, ""), "b").children.as_deref().unwrap()), ["f.md"]);
    }

    #[test]
    fn a_folder_that_became_a_file_comes_as_a_file() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a/f.md", "f");
        fs::remove_dir_all(root.join("a")).unwrap();
        write(root, "a", "now a file");
        let answer = answer_with(root, &["a"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), [""]);
        let entry = find(list(&answer, ""), "a");
        assert_eq!(entry.kind, "file");
    }

    #[test]
    fn a_folder_deleted_and_remade_with_the_same_name_comes_complete() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "a/old.md", "o");
        fs::remove_dir_all(root.join("a")).unwrap();
        write(root, "a/new.md", "n");
        let answer = answer_with(root, &["a"], &opts(false, false), 2_000);
        assert_eq!(paths(&answer), [""]);
        let a = find(list(&answer, ""), "a");
        assert_eq!(names(a.children.as_deref().unwrap()), ["new.md"]);
    }

    // ── the shared rules and the wire shape ───────────────────────────────

    #[test]
    fn the_gitignore_stack_is_built_from_the_root_down() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, ".gitignore", "*.bak\n");
        write(root, "sub/real.md", "r");
        write(root, "sub/ignored.bak", "i");
        write(root, "sub/f.md", "f");
        let answer = answer_with(root, &["sub/f.md"], &opts(false, true), 2_000);
        let entries = list(&answer, "sub");
        assert_eq!(names(entries), ["f.md", "real.md"], "the rule of the root reaches sub");
        let full = whole_read(root, &opts(false, true));
        assert_eq!(
            json(entries),
            json(find(&full, "sub").children.as_deref().unwrap())
        );
    }

    #[test]
    fn the_answer_text_holds_every_kind_of_entry() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        write(root, "note.md", "n");
        write(root, "keep/x.md", "x");
        write(root, "node_modules/pkg/p.md", "p");
        write(root, "op/f.md", "f");
        write(root, "op/deep/g.md", "g");
        write(root, TEMP, "saving");
        let opened: Vec<String> = vec!["node_modules".into()];
        let answer = answer_with(root, &["node_modules"], &opts_opened(false, false, &opened), 2_000);
        // One answer, with the file, the kept folders, the unread folder
        // inside the on-demand one, and the temporary file left out.
        assert_eq!(
            serde_json::to_string(&answer).unwrap(),
            r#"{"whole":false,"folders":[{"path":"","entries":[{"name":"keep","kind":"directory","path":"keep","kept":true},{"name":"node_modules","kind":"directory","path":"node_modules","children":[{"name":"pkg","kind":"directory","path":"node_modules/pkg","unread":true}],"onDemand":true},{"name":"op","kind":"directory","path":"op","kept":true},{"name":"note.md","kind":"file","path":"note.md"}]}]}"#
        );
        // And the whole answer.
        let answer = answer_with(root, &[""], &opts(false, false), 2_000);
        assert_eq!(
            serde_json::to_string(&answer).unwrap(),
            r#"{"whole":true,"folders":[]}"#
        );
    }

    // ── the property test over made trees, options and changes ────────────

    use proptest::prelude::*;

    #[derive(Clone, Debug)]
    enum Op {
        /// A new file in a folder of the fixture.
        Touch(String, String),
        /// A new folder in a folder of the fixture.
        MkDir(String, String),
        /// A path gone, file or folder.
        Delete(String),
        /// A top folder renamed: both names in the change.
        Rename(String, String),
        /// The content of an existing file rewritten.
        Note(String),
        /// A save in progress appears in a folder of the fixture.
        Temp(String),
    }

    #[derive(Clone, Debug)]
    struct Fixture {
        hidden: bool,
        respect: bool,
        limit: usize,
        /// (parent rel, name, is dir) applied dirs first.
        nodes: Vec<(String, String, bool)>,
        gitignores: Vec<(String, String)>,
        opened: Vec<String>,
        ops: Vec<Op>,
    }

    fn arb_fixture() -> impl Strategy<Value = Fixture> {
        // A fresh strategy per use: one value cannot ask twice.
        let parents = || {
            prop::sample::select(&["", "a", "b", ".hidden", "node_modules"][..])
                .prop_map(|p| p.to_string())
        };
        let names = || {
            prop::sample::select(&["x.md", "keep", ".hidden", "dist", "n.md"][..])
                .prop_map(|n| n.to_string())
        };
        let nodes = prop::collection::vec((parents(), names(), any::<bool>()), 0..6);
        let ops = prop::collection::vec(
            prop_oneof![
                (parents(), names()).prop_map(|(d, n)| Op::Touch(d, n)),
                (parents(), names()).prop_map(|(d, n)| Op::MkDir(d, n)),
                prop::sample::select(
                    &["a", "b", "a/x.md", ".hidden", "node_modules", "gone.md"][..]
                )
                .prop_map(|p| Op::Delete(p.to_string())),
                (
                    prop::sample::select(&["a", "b"][..]),
                    prop::sample::select(&["z", "w"][..]),
                )
                    .prop_map(|(f, t)| Op::Rename(f.to_string(), t.to_string())),
                prop::sample::select(&["a/x.md", "b/x.md", ".gitignore"][..])
                    .prop_map(|p| Op::Note(p.to_string())),
                parents().prop_map(Op::Temp),
            ],
            1..3,
        );
        let gitignores = prop::collection::vec(
            (
                prop::sample::select(&["", "a", "b"][..]).prop_map(|p| p.to_string()),
                prop::sample::select(&["*.tmp2", "keep", "b/"][..]).prop_map(|p| p.to_string()),
            ),
            0..2,
        );
        let opened = prop::collection::vec(
            prop::sample::select(&["a", "b", "node_modules", "a/x.md"][..])
                .prop_map(|p| p.to_string()),
            0..2,
        );
        (
            any::<bool>(),
            any::<bool>(),
            prop::sample::select(&[1usize, 2, 3, 10_000][..]),
            nodes,
            gitignores,
            opened,
            ops,
        )
            .prop_map(|(hidden, respect, limit, nodes, gitignores, opened, ops)| Fixture {
                hidden,
                respect,
                limit,
                nodes,
                gitignores,
                opened,
                ops,
            })
    }

    /// The folders the tree of `entries` reads: every directory entry that
    /// came with children.
    fn readable(entries: &[DirEntry], found: &mut Vec<String>) {
        for e in entries {
            if e.kind == "directory" {
                if let Some(children) = &e.children {
                    found.push(e.path.clone());
                    readable(children, found);
                }
            }
        }
    }

    fn chain_of(path: &str) -> Vec<String> {
        let parts: Vec<&str> = path.split('/').collect();
        let mut chain = vec![String::new()];
        for i in 1..parts.len() {
            chain.push(parts[..i].join("/"));
        }
        chain
    }

    /// Applying an answer on the tree before the change, as the page will:
    /// whole takes the new read, a folder list replaces that folder's
    /// children after a `kept` entry takes back the old subtree it names.
    fn apply(
        before: &[DirEntry],
        answer: &ChangesAnswer,
        after: &[DirEntry],
        root: &Path,
        options: &ReadDirOptions,
        limit: usize,
    ) -> Vec<DirEntry> {
        if answer.whole {
            return after.to_vec();
        }
        let mut tree = before.to_vec();
        // Deepest folder first: a parent's list arrives with its children
        // `kept`, and the answer of one of those children must land in the
        // tree before the parent replaces the list around it.
        for folder in answer.folders.iter().rev() {
            let old = old_subtree(&tree, &folder.path);
            let new = resolve_kept(folder.entries.clone(), &old, root, options, limit);
            if folder.path.is_empty() {
                tree = new;
            } else if !patch(&mut tree, &folder.path, new) {
                panic!("the answer names {} and the tree does not read it", folder.path);
            }
        }
        tree
    }

    /// The children the tree had for `path` before the change.
    fn old_subtree(entries: &[DirEntry], path: &str) -> Vec<DirEntry> {
        if path.is_empty() {
            return entries.to_vec();
        }
        let (head, rest) = match path.split_once('/') {
            Some((h, r)) => (h, Some(r)),
            None => (path, None),
        };
        for e in entries {
            if e.kind == "directory" && e.name == head {
                let children = e.children.as_deref().unwrap_or(&[]);
                return match rest {
                    None => children.to_vec(),
                    Some(rest) => old_subtree(children, rest),
                };
            }
        }
        Vec::new()
    }

    /// A `kept` entry takes back the old subtree; one the page never had
    /// (a folder the change itself created or opened) is read from the
    /// disk on the spot. The same rules the page will follow, written here
    /// for the oracle alone.
    fn resolve_kept(
        new: Vec<DirEntry>,
        old: &[DirEntry],
        root: &Path,
        options: &ReadDirOptions,
        limit: usize,
    ) -> Vec<DirEntry> {
        new.into_iter()
            .map(|e| {
                if !e.kept {
                    return e;
                }
                match old.iter().find(|o| o.kind == "directory" && o.path == e.path) {
                    Some(o) => o.clone(),
                    None => {
                        let mut fresh = e.clone();
                        fresh.kept = false;
                        fresh.children =
                            Some(read_with_limit(&root.join(&e.path), root, options, limit));
                        fresh
                    }
                }
            })
            .collect()
    }

    fn patch(entries: &mut [DirEntry], path: &str, new: Vec<DirEntry>) -> bool {
        let (head, rest) = match path.split_once('/') {
            Some((h, r)) => (h, Some(r)),
            None => (path, None),
        };
        for e in entries.iter_mut() {
            if e.kind != "directory" || e.name != head {
                continue;
            }
            match (&rest, &mut e.children) {
                (None, _) => {
                    // The folder's list lands where the tree had a read
                    // list or an `unread` mark: either way it is read now.
                    e.children = Some(new.clone());
                    e.unread = false;
                    return true;
                }
                (Some(rest), Some(children)) => {
                    if patch(children, rest, new.clone()) {
                        return true;
                    }
                }
                _ => {}
            }
        }
        false
    }

    proptest! {
        // 500 cases normally; `PROPTEST_CASES=20000` for the wide run.
        #![proptest_config(ProptestConfig {
            cases: std::env::var("PROPTEST_CASES")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(500),
            failure_persistence: None,
            ..ProptestConfig::default()
        })]

        /// Oracle of the brief: `read_dir` of the whole root after the
        /// change. Applying the answer on the tree from before the change
        /// gives exactly that tree, with its order.
        #[test]
        fn prop_applying_the_answer_gives_the_whole_read(fixture in arb_fixture()) {
            let dir = tempdir().unwrap();
            let root = dir.path();
            // Build: dirs first, so a child meets its parent; then files.
            // A made fixture may collide a name with a folder or a rule
            // file: a node that does not land is simply not in the fixture,
            // the oracle reads the disk as it stands.
            for (parent, name, is_dir) in &fixture.nodes {
                if !parent.is_empty() && !root.join(parent).is_dir() {
                    continue;
                }
                if *is_dir {
                    let _ = fs::create_dir(root.join(parent).join(name));
                }
            }
            for (parent, name, is_dir) in &fixture.nodes {
                let at = root.join(parent).join(name);
                if !*is_dir && root.join(parent).is_dir() && !at.is_dir() {
                    let _ = fs::write(at, "made\n");
                }
            }
            for (folder, pattern) in &fixture.gitignores {
                let rel = if folder.is_empty() {
                    ".gitignore".to_string()
                } else {
                    format!("{folder}/.gitignore")
                };
                write(root, &rel, &format!("{pattern}\n"));
            }
            let options = opts_opened(fixture.hidden, fixture.respect, &fixture.opened);
            let before = read_with_limit(root, root, &options, fixture.limit);

            // One round of changes, and what the watcher would report.
            let mut changed: Vec<String> = Vec::new();
            for op in &fixture.ops {
                match op {
                    Op::Touch(parent, name) => {
                        let rel = if parent.is_empty() { name.clone() } else { format!("{parent}/{name}") };
                        // A folder cannot be written as a file: no change.
                        if root.join(&rel).is_dir() {
                            continue;
                        }
                        if fs::write(root.join(&rel), "new\n").is_ok() {
                            changed.push(rel);
                        }
                    }
                    Op::MkDir(parent, name) => {
                        let rel = if parent.is_empty() { name.clone() } else { format!("{parent}/{name}") };
                        let at = root.join(&rel);
                        // Taken by a file or an existing folder: no change.
                        if at.exists() || !root.join(parent).is_dir() {
                            continue;
                        }
                        if fs::create_dir(at).is_ok() {
                            changed.push(rel);
                        }
                    }
                    Op::Delete(rel) => {
                        let path = root.join(rel);
                        if path.is_dir() {
                            fs::remove_dir_all(&path).unwrap();
                        } else if path.is_file() {
                            fs::remove_file(&path).unwrap();
                        } else {
                            continue;
                        }
                        changed.push(rel.clone());
                    }
                    Op::Rename(from, to) => {
                        if !root.join(from).exists() || root.join(to).exists() {
                            continue;
                        }
                        fs::rename(root.join(from), root.join(to)).unwrap();
                        changed.push(from.clone());
                        changed.push(to.clone());
                    }
                    Op::Note(rel) => {
                        let path = root.join(rel);
                        if !path.is_file() {
                            continue;
                        }
                        fs::write(&path, "noted\n").unwrap();
                        changed.push(rel.clone());
                    }
                    Op::Temp(parent) => {
                        if !root.join(parent).is_dir() {
                            continue;
                        }
                        let rel = if parent.is_empty() { TEMP.to_string() } else { format!("{parent}/{TEMP}") };
                        fs::write(root.join(&rel), "saving\n").unwrap();
                        changed.push(rel);
                    }
                }
            }
            let after = read_with_limit(root, root, &options, fixture.limit);
            // A watcher only ever reports a change inside a folder it reads
            // — and a folder that reads nothing before reads nothing after,
            // unless its own path is reported: that flip belongs to the next
            // whole read, and the watcher could not have seen it here.
            let mut readable_before = vec![String::new()];
            readable(&before, &mut readable_before);
            let mut readable_after = vec![String::new()];
            readable(&after, &mut readable_after);
            let honest = changed.iter().all(|p| {
                let chain = chain_of(p);
                let held = chain.iter().all(|f| readable_before.contains(f));
                held || !chain.iter().all(|f| readable_after.contains(f))
            });
            prop_assume!(honest);
            let answer = read_dir_changes_at(root, &options, &changed, fixture.limit).unwrap();
            let applied = apply(&before, &answer, &after, root, &options, fixture.limit);
            prop_assert_eq!(
                serde_json::to_value(&applied).unwrap(),
                serde_json::to_value(&after).unwrap(),
                "options hidden={} respect={} limit={} changed={:?} answer={:?}",
                fixture.hidden,
                fixture.respect,
                fixture.limit,
                changed,
                answer,
            );
        }
    }

    // ── R6: the cost of one change in the made 40,000 files ───────────────

    fn count_read_folders(entries: &[DirEntry], count: &mut usize) {
        for e in entries {
            if e.kind == "directory" {
                if let Some(children) = &e.children {
                    *count += 1;
                    count_read_folders(children, count);
                }
            }
        }
    }

    /// The table of R6: the whole `read_dir` against `read_dir_changes`
    /// with one new file in a folder of 20, in the made folder of
    /// `.tmp/big-folder/make.ts <folder> 40000`, release build.
    #[test]
    #[ignore = "R6: set MARKDRAW_BENCH_FOLDER to a made folder of 40,000 files"]
    fn measure_read_dir_against_read_dir_changes() {
        use std::time::Instant;
        let root = PathBuf::from(std::env::var("MARKDRAW_BENCH_FOLDER").unwrap());
        let changed = "a0/b0/c0/new.md";
        write(&root, changed, "# new\n");
        let options = opts(false, false);

        let started = Instant::now();
        let full = whole_read(&root, &options);
        let whole_time = started.elapsed();
        let mut whole_folders = 1;
        count_read_folders(&full, &mut whole_folders);

        let started = Instant::now();
        let answer = answer_with(&root, &[changed], &options, crate::folder_watch::HIDDEN_ENTRY_LIMIT);
        let part_time = started.elapsed();
        let mut part_folders: usize = 0;
        for folder in &answer.folders {
            part_folders += 1;
            count_read_folders(&folder.entries, &mut part_folders);
        }

        fs::remove_file(root.join(changed)).unwrap();
        println!(
            "read_dir: {whole_time:?} folders read: {whole_folders}\nread_dir_changes: {part_time:?} folders read: {part_folders}"
        );
        assert!(!answer.whole);
        assert_eq!(paths(&answer), ["a0/b0/c0"]);
    }
}
