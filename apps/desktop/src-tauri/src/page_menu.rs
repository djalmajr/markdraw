//! Takes out of the menu of the right button, on Windows, what loads a page again.
//!
//! WebView2 loads the page of the window, which is the app, also when the menu is
//! the one of a frame. The text that was not saved is lost with it. The browser
//! keys that do the same are off in the configuration of the window
//! (`crate::tauri_context`).
//!
//! The rest of the menu stays as the engine makes it.

/// The names of the engine, which are the same in every language: "the English
/// label of the menu item in lower camel case" (`ICoreWebView2ContextMenuItem`).
/// Its documentation does not list them all, and the label is "Refresh".
const LOADS_A_PAGE: &[&str] = &["back", "forward", "reload", "refresh"];

#[derive(Debug, PartialEq, Eq)]
enum Item {
    Entry(String),
    Line,
}

/// The places to take out, the last one first, so that each is still right when
/// its turn comes. A line goes too when it would be the first or follow another.
fn unwanted(items: &[Item]) -> Vec<usize> {
    let loads =
        |item: &Item| matches!(item, Item::Entry(name) if LOADS_A_PAGE.contains(&name.as_str()));
    if !items.iter().any(loads) {
        return Vec::new();
    }
    let mut after_line = true;
    let mut places = Vec::new();
    for (place, item) in items.iter().enumerate() {
        let goes = loads(item) || (*item == Item::Line && after_line);
        if goes {
            places.push(place);
        } else {
            after_line = *item == Item::Line;
        }
    }
    places.reverse();
    places
}

#[cfg(windows)]
pub use engine::plugin;

#[cfg(windows)]
mod engine {
    use super::{unwanted, Item};
    use tauri::plugin::{Builder, TauriPlugin};
    use tauri::Runtime;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2ContextMenuItemCollection, ICoreWebView2Controller, ICoreWebView2_11,
        COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR,
        COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SUBMENU,
    };
    use webview2_com::{take_pwstr, ContextMenuRequestedEventHandler};
    use windows_core::{Interface, Result, PWSTR};

    /// For every webview, whenever it is made.
    pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
        Builder::new("page-menu")
            .on_webview_ready(|webview| {
                let watched = webview.with_webview(|platform| {
                    // SAFETY: the webview is alive and this is its thread.
                    if let Err(error) = unsafe { watch(&platform.controller()) } {
                        crate::warning::warn(format!("The menu of a page keeps Refresh: {error}"));
                    }
                });
                if let Err(error) = watched {
                    crate::warning::warn(format!("The menu of a page keeps Refresh: {error}"));
                }
            })
            .build()
    }

    /// The webview keeps the handler for as long as it lives.
    unsafe fn watch(controller: &ICoreWebView2Controller) -> Result<()> {
        let handler = ContextMenuRequestedEventHandler::create(Box::new(|_, args| {
            let Some(args) = args else { return Ok(()) };
            if let Err(error) = args.MenuItems().and_then(|items| clean(&items)) {
                crate::warning::warn(format!("The menu of a page could not be read: {error}"));
                // No menu: one that loads the app again loses text.
                args.SetHandled(true)?;
            }
            Ok(())
        }));
        let webview = controller.CoreWebView2()?.cast::<ICoreWebView2_11>()?;
        webview.add_ContextMenuRequested(&handler, &mut 0)
    }

    unsafe fn clean(items: &ICoreWebView2ContextMenuItemCollection) -> Result<()> {
        let mut count = 0;
        items.Count(&mut count)?;
        let mut found = Vec::new();
        for place in 0..count {
            let item = items.GetValueAtIndex(place)?;
            let mut kind = COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND::default();
            item.Kind(&mut kind)?;
            if kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR {
                found.push(Item::Line);
                continue;
            }
            if kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SUBMENU {
                clean(&item.Children()?)?;
            }
            let mut name = PWSTR::null();
            item.Name(&mut name)?;
            found.push(Item::Entry(take_pwstr(name)));
        }
        for place in unwanted(&found) {
            items.RemoveValueAtIndex(place as u32)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What is left of a menu. "-" is a line.
    fn left(menu: &[&str]) -> Vec<String> {
        let mut menu: Vec<String> = menu.iter().map(|&name| name.to_owned()).collect();
        let items: Vec<Item> = menu
            .iter()
            .map(|name| match name.as_str() {
                "-" => Item::Line,
                name => Item::Entry(name.to_owned()),
            })
            .collect();
        for place in unwanted(&items) {
            menu.remove(place);
        }
        menu
    }

    /// The menu of 0.27.0-2 over a page, in both names the entry can have.
    #[test]
    fn the_menu_of_a_page_has_nothing_that_loads_it_again() {
        for reload in ["reload", "refresh"] {
            let menu = [
                "back",
                "forward",
                reload,
                "-",
                "saveAs",
                "print",
                "-",
                "moreTools",
            ];
            assert_eq!(left(&menu), ["saveAs", "print", "-", "moreTools"]);
        }
    }

    #[test]
    fn no_line_is_left_beside_another_one() {
        let menu = ["copy", "-", "reload", "-", "print"];
        assert_eq!(left(&menu), ["copy", "-", "print"]);
    }

    #[test]
    fn the_menus_of_selected_text_and_of_a_field_stay_as_they_are() {
        let selected = ["copy", "-", "print", "-", "inspectElement"];
        assert_eq!(left(&selected), selected);
        let field = [
            "emoji",
            "-",
            "undo",
            "redo",
            "-",
            "cut",
            "copy",
            "paste",
            "-",
            "-",
            "selectAll",
        ];
        assert_eq!(left(&field), field);
    }
}
