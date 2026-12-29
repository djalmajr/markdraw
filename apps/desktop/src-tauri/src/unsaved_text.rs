//! The text of the page that is not on the disk, kept for the page that comes
//! back when the process that draws it ends (`page_rule.rs`, every system).
//!
//! It is only here, in the memory of the app, and ends with it: never on the
//! disk, in a log or in the text of an error, for it can hold a password. So
//! nothing in this file has `Debug`.
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, MutexGuard};

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Content {
    text: String,
    /// The text it was typed over.
    base: String,
}

/// One tab. Only the page reads `place`.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Unsaved {
    key: String,
    place: serde_json::Value,
    /// Absent in a list the page sends: the text of this key did not change.
    #[serde(default)]
    content: Option<Content>,
}

/// What a page gets when it starts.
#[derive(PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Kept {
    /// The number of this page, which its lists must carry.
    page: u64,
    /// The process of the page before this one ended by itself.
    came_back: bool,
    tabs: Vec<Unsaved>,
}

#[derive(Default)]
struct List {
    page: u64,
    tabs: Vec<Unsaved>,
}

#[derive(Default)]
pub struct UnsavedText(Mutex<List>);

impl UnsavedText {
    fn list(&self) -> MutexGuard<'_, List> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether a page that ended left text in the memory of the app.
    pub fn has_tabs(&self) -> bool {
        !self.list().tabs.is_empty()
    }

    /// A new page starts: from now on, only its lists count.
    pub fn read(&self, came_back: bool) -> Kept {
        let mut list = self.list();
        list.page += 1;
        Kept {
            page: list.page,
            came_back,
            tabs: list.tabs.clone(),
        }
    }

    /// `tabs` takes the place of the whole list. False when a text that "did not
    /// change" is not here: the page then sends all of them.
    pub fn replace(&self, page: u64, tabs: Vec<Unsaved>) -> bool {
        let mut list = self.list();
        if page != list.page {
            // Late, from a page that ended: the one that came back has the list.
            return true;
        }
        let mut before = std::mem::take(&mut list.tabs);
        let sent = tabs.len();
        list.tabs = tabs
            .into_iter()
            .filter_map(|mut tab| {
                if tab.content.is_none() {
                    let same = before.iter_mut().find(|old| old.key == tab.key)?;
                    tab.content = same.content.take();
                }
                tab.content.is_some().then_some(tab)
            })
            .collect();
        list.tabs.len() == sent
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// As it comes from the page.
    fn tab(key: &str, text: Option<&str>) -> Unsaved {
        let mut tab = json!({ "key": key, "place": { "path": format!("{key}.md") } });
        if let Some(text) = text {
            tab["content"] = json!({ "text": text, "base": "disk" });
        }
        serde_json::from_value(tab).unwrap()
    }

    /// As the page gets it.
    fn read(kept: &UnsavedText) -> serde_json::Value {
        serde_json::to_value(kept.read(false)).unwrap()
    }

    fn texts(kept: &UnsavedText) -> Vec<(String, String)> {
        let list = read(kept);
        let text = |tab: &serde_json::Value| {
            let of = |value: &serde_json::Value| value.as_str().unwrap().to_owned();
            (of(&tab["key"]), of(&tab["content"]["text"]))
        };
        list["tabs"].as_array().unwrap().iter().map(text).collect()
    }

    fn pairs<const N: usize>(all: [(&str, &str); N]) -> Vec<(String, String)> {
        all.map(|(key, text)| (key.into(), text.into())).to_vec()
    }

    #[test]
    fn has_tabs_tells_whether_text_waits_in_memory() {
        let kept = UnsavedText::default();
        assert!(!kept.has_tabs());
        kept.read(false);
        kept.replace(1, vec![tab("a", Some("one"))]);
        assert!(kept.has_tabs());
        kept.replace(1, vec![]);
        assert!(!kept.has_tabs());
    }

    #[test]
    fn the_next_page_gets_the_list_as_it_was_sent() {
        let kept = UnsavedText::default();
        assert_eq!(
            read(&kept),
            json!({ "page": 1, "cameBack": false, "tabs": [] })
        );
        assert!(kept.replace(1, vec![tab("a", Some("")), tab("b", Some("two"))]));
        let sent = |key: &str, text: &str| json!({ "key": key, "place": { "path": format!("{key}.md") }, "content": { "text": text, "base": "disk" } });
        let list = json!([sent("a", ""), sent("b", "two")]);
        assert_eq!(
            serde_json::to_value(kept.read(true)).unwrap(),
            json!({ "page": 2, "cameBack": true, "tabs": list })
        );
        // Not only once: that page can end too, before it says anything.
        assert_eq!(read(&kept)["tabs"], list);
    }

    #[test]
    fn a_text_that_did_not_change_stays_and_one_that_is_not_named_leaves() {
        let kept = UnsavedText::default();
        kept.read(false);
        kept.replace(1, vec![tab("a", Some("one")), tab("b", Some("two"))]);
        assert!(kept.replace(1, vec![tab("c", Some("three")), tab("a", None)]));
        assert_eq!(texts(&kept), pairs([("c", "three"), ("a", "one")]));
        assert!(kept.replace(2, vec![]));
        assert_eq!(texts(&kept), []);
    }

    #[test]
    fn a_text_that_is_not_here_is_asked_for() {
        let kept = UnsavedText::default();
        kept.read(false);
        assert!(!kept.replace(1, vec![tab("a", None), tab("b", Some("two"))]));
        assert_eq!(texts(&kept), pairs([("b", "two")]));
    }

    #[test]
    fn a_list_of_a_page_that_ended_changes_nothing() {
        let kept = UnsavedText::default();
        kept.read(false);
        kept.replace(1, vec![tab("a", Some("one"))]);
        kept.read(true);
        kept.replace(2, vec![]);
        kept.replace(1, vec![tab("a", Some("late"))]);
        assert_eq!(texts(&kept), []);
    }
}
