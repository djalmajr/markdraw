//! Keeps another page from ever taking the place of the app (`page_access.rs`).
//!
//! WKWebView asks its delegate about every navigation, of the window and of
//! each frame, with `webView:decidePolicyForNavigationAction:decisionHandler:`.
//! `wry` answers it by asking our `on_navigation` with the address alone, in
//! the same call, on the main thread
//! (`wry-0.58.2/src/wkwebview/navigation.rs`, `navigation_policy`), and does
//! not say which one asks. This file puts a method of ours in the place of
//! that one, on the class of the delegate that `wry` gives to the web view, as
//! `mac_quit.rs` adds one to the delegate of the application. It reads the
//! target frame of the action, keeps the answer in `page_access::ASKED` for
//! the time of the call, and calls the method of `wry` with the same
//! arguments. It decides nothing and does not touch the handler: `wry` still
//! calls it once.

use crate::page_access::{Asked, ASKED};
use crate::warning::warn;
use core::ffi::c_void;
use objc2::{
    ffi::{
        class_getInstanceMethod, class_replaceMethod, method_getImplementation,
        method_getTypeEncoding,
    },
    msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Bool, Imp, Sel},
    sel,
};
use std::{ffi::CStr, sync::OnceLock};

/// Ours and the one of `wry` both: `(self, :, webview, action, handler)`.
type Policy =
    unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject, *mut AnyObject);

/// The declaration of this method on `WKNavigationDelegate`: void, `(self, :,
/// webview, action, handler)` with three objects, the handler a block —
/// `v@:@@@?`, which is also the type `wry` registered.
const ENCODING: &CStr = c"v@:@@@?";

/// The method of `wry`, kept to call it under ours. Set before the put.
static ORIGINAL: OnceLock<Policy> = OnceLock::new();
/// The outcome of the first web view: the method is put once for the class,
/// and a failure writes one line to the log, as `mac_quit.rs` does.
static INSTALLED: OnceLock<Result<(), &'static str>> = OnceLock::new();

/// Puts our method on the class of the delegate of this web view, unless it
/// was put before. `webview` is the WKWebView of a live webview, as
/// `with_webview` hands it (`print_page.rs`).
pub fn watch(webview: *mut c_void) {
    let first = INSTALLED.get().is_none();
    let outcome = *INSTALLED.get_or_init(|| install(webview));
    if let (true, Err(reason)) = (first, outcome) {
        warn(format!("Another page may still take the place of the app: {reason}"));
    }
}

fn install(webview: *mut c_void) -> Result<(), &'static str> {
    // SAFETY: `webview` is the live WKWebView that `with_webview` gave to us,
    // and this reads one property of it, on the main thread. The delegate is
    // one that the web view keeps while it lives, and a class, once
    // registered, lives as long as the process — no reference is needed past
    // the reading of it here.
    let delegate: *mut AnyObject =
        unsafe { msg_send![webview.cast::<AnyObject>(), navigationDelegate] };
    let Some(delegate) = (unsafe { delegate.as_ref() }) else {
        return Err("the web view has no delegate of its own");
    };
    add_to_class(delegate.class())
}

/// Takes the method of `wry` from the class and puts ours in its place, with
/// the type that the class already has.
fn add_to_class(class: &AnyClass) -> Result<(), &'static str> {
    let name = sel!(webView:decidePolicyForNavigationAction:decisionHandler:);
    // SAFETY: a registered class and a selector of the runtime; what is read
    // of the method lives with the class, which is for ever registered.
    let (original, encoding) = unsafe {
        let method = class_getInstanceMethod(class, name);
        if method.is_null() {
            return Err("the delegate has no method to ask about a navigation");
        }
        (
            // The runtime keeps any method as this plain pointer; the encoding
            // checked just below says it answers as `decide_policy` does.
            std::mem::transmute::<Imp, Policy>(
                method_getImplementation(method).ok_or("that method has no implementation")?,
            ),
            CStr::from_ptr(method_getTypeEncoding(method)),
        )
    };
    if encoding != ENCODING {
        return Err("that method is not of the shape this file reads");
    }
    ORIGINAL.set(original).map_err(|_| "the method was put already")?;
    // SAFETY: ours answers the message with the same types it came with — the
    // encoding is the one of `decide_policy`, checked just above against the
    // method of the class — and hands the message on, untouched, to the
    // implementation that was there. The class lives as long as the process.
    let put = unsafe {
        class_replaceMethod(
            std::ptr::from_ref(class).cast_mut(),
            name,
            // The runtime takes any method by transmuting it to `Imp`.
            std::mem::transmute::<Policy, Imp>(decide_policy),
            ENCODING.as_ptr(),
        )
    };
    // `None` only tells that the method was not on this class itself, which
    // the read above ruled out for the classes we meet; the put itself cannot
    // fail on a registered class.
    debug_assert!(put.is_some(), "the class had the method itself");
    Ok(())
}

/// What the class answers now, where the method of `wry` was.
unsafe extern "C-unwind" fn decide_policy(
    delegate: *mut AnyObject,
    name: Sel,
    webview: *mut AnyObject,
    action: *mut AnyObject,
    handler: *mut AnyObject,
) {
    let _hold = Hold::answer(target(action));
    let original = ORIGINAL
        .get()
        .expect("the method is put with the one it takes the place of");
    // SAFETY: the implementation that was on the class, of the encoding
    // checked in `add_to_class`, which is the one of this function; the five
    // arguments are the ones of a message of ObjC, as WebKit sent them.
    unsafe { original(delegate, name, webview, action, handler) };
}

/// Who the action says asks: the window, one frame of the page, or nothing
/// that can be read of it.
unsafe fn target(action: *mut AnyObject) -> Asked {
    let Some(action) = (unsafe { action.as_ref() }) else {
        return Asked::NoTarget;
    };
    // An action that cannot say what it targets is taken for one that targets
    // nothing: the rule of today answers it.
    let answers = |who: &AnyObject, what: Sel| -> bool {
        // SAFETY: every object answers `respondsToSelector:`.
        let does: Bool = unsafe { msg_send![who, respondsToSelector: what] };
        does.as_bool()
    };
    if !answers(action, sel!(targetFrame)) {
        return Asked::NoTarget;
    }
    // SAFETY: `targetFrame` answers a frame or nothing.
    let frame: Option<Retained<AnyObject>> = unsafe { msg_send![action, targetFrame] };
    let Some(frame) = frame else {
        return Asked::NoTarget;
    };
    if !answers(&frame, sel!(isMainFrame)) {
        return Asked::NoTarget;
    }
    // SAFETY: a frame answers `isMainFrame` with a `BOOL`.
    let main: Bool = unsafe { msg_send![&*frame, isMainFrame] };
    if main.as_bool() {
        Asked::Window
    } else {
        Asked::Frame
    }
}

/// The answer of one question, with what was there before it: a question
/// inside another leaves the answer of the outer one standing, and the thread
/// is left empty after the outer one — also when a call ends by unwinding.
struct Hold(Option<Asked>);

impl Hold {
    fn answer(asked: Asked) -> Self {
        Self(ASKED.with(|cell| cell.replace(Some(asked))))
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        ASKED.with(|asked| asked.set(self.0));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::{
        ClassType,
        ffi::{class_addMethod, class_getInstanceMethod, method_getTypeEncoding},
        rc::Retained,
        runtime::ClassBuilder,
    };
    use objc2_foundation::NSObject;
    use std::cell::{Cell, RefCell};

    fn name() -> Sel {
        sel!(webView:decidePolicyForNavigationAction:decisionHandler:)
    }

    thread_local! {
        /// What the method that takes the place of the one of `wry` saw of
        /// the answer, in the order it saw it.
        static SEEN: RefCell<Vec<Option<Asked>>> = const { RefCell::new(Vec::new()) };
        static YES: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
        static NO: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
        /// The delegate and the action of a frame, for the call inside the
        /// first one.
        static DEEP: RefCell<Option<(Retained<AnyObject>, Retained<AnyObject>)>> =
            const { RefCell::new(None) };
        static NESTED: Cell<bool> = const { Cell::new(false) };
    }

    type One = unsafe extern "C-unwind" fn(*mut AnyObject, Sel) -> Bool;
    type Two = unsafe extern "C-unwind" fn(*mut AnyObject, Sel) -> Option<Retained<AnyObject>>;

    unsafe extern "C-unwind" fn yes(_: *mut AnyObject, _: Sel) -> Bool {
        Bool::YES
    }

    unsafe extern "C-unwind" fn no(_: *mut AnyObject, _: Sel) -> Bool {
        Bool::NO
    }

    /// The frame of the window, as the action of the window answers.
    unsafe extern "C-unwind" fn the_window(_: *mut AnyObject, _: Sel) -> Option<Retained<AnyObject>> {
        YES.with(held)
    }

    /// The frame of a page, as the action of a frame answers.
    unsafe extern "C-unwind" fn the_frame(_: *mut AnyObject, _: Sel) -> Option<Retained<AnyObject>> {
        NO.with(held)
    }

    /// The action of a load that targets nothing.
    unsafe extern "C-unwind" fn the_nothing(
        _: *mut AnyObject,
        _: Sel,
    ) -> Option<Retained<AnyObject>> {
        None
    }

    /// The frame, as a message that takes one for its own.
    fn held(from: &RefCell<Option<Retained<AnyObject>>>) -> Option<Retained<AnyObject>> {
        let Some(frame) = from.borrow().clone() else {
            return None;
        };
        // SAFETY: `into_raw` gives the reference back, which `from_raw` takes
        // again: one more for the message.
        unsafe { Retained::from_raw(Retained::into_raw(frame)) }
    }

    /// The stand-in for the method of `wry`: of the same shape, and it says
    /// what the thread held while it was called, and inside that answer.
    unsafe extern "C-unwind" fn wry_like(
        _delegate: *mut AnyObject,
        _name: Sel,
        webview: *mut AnyObject,
        _action: *mut AnyObject,
        handler: *mut AnyObject,
    ) {
        SEEN.with(|seen| seen.borrow_mut().push(ASKED.with(|asked| asked.get())));
        let again = ASKED.with(|asked| asked.get()) == Some(Asked::Window)
            && !NESTED.with(|nested| nested.get());
        if again {
            NESTED.with(|nested| nested.set(true));
            let (delegate, frame_action) = DEEP
                .with(|deep| deep.borrow().clone())
                .expect("the call inside another");
            // The frame asks, inside the answer of the window.
            let _: () = unsafe {
                msg_send![&*delegate,
                    webView: webview,
                    decidePolicyForNavigationAction: &*frame_action,
                    decisionHandler: handler]
            };
            NESTED.with(|nested| nested.set(false));
            // The answer of the window stands again under the one of the frame.
            SEEN.with(|seen| seen.borrow_mut().push(ASKED.with(|asked| asked.get())));
        }
    }

    fn imp_one(method: One) -> Imp {
        // SAFETY: the runtime takes any method by transmuting it to `Imp`;
        // a pointer to a function has the width of one function pointer.
        unsafe { std::mem::transmute(method) }
    }

    fn imp_two(method: Two) -> Imp {
        // SAFETY: as in `imp_one`.
        unsafe { std::mem::transmute(method) }
    }

    fn imp_policy(method: Policy) -> Imp {
        // SAFETY: as in `imp_one`.
        unsafe { std::mem::transmute(method) }
    }

    fn object(name: &CStr, method: Sel, what: Imp, encoding: &CStr) -> Retained<AnyObject> {
        let class = ClassBuilder::new(name, NSObject::class())
            .unwrap()
            .register();
        // SAFETY: the function has the shape the encoding declares, and the
        // class was made here.
        let added: Bool =
            unsafe { class_addMethod(std::ptr::from_ref(class).cast_mut(), method, what, encoding.as_ptr()) };
        assert!(added.as_bool(), "the test class refused the method {method}");
        // SAFETY: `new` of a class made from NSObject, with nothing of its own.
        unsafe { msg_send![class, new] }
    }

    fn frame(name: &CStr, main: Bool) -> Retained<AnyObject> {
        let main: One = if main.as_bool() { yes } else { no };
        object(name, sel!(isMainFrame), imp_one(main), c"B@:")
    }

    fn action(name: &CStr, target: Two) -> Retained<AnyObject> {
        object(name, sel!(targetFrame), imp_two(target), c"@@:")
    }

    fn encoding_of(class: &AnyClass) -> &'static CStr {
        // SAFETY: a registered class and a selector of the runtime.
        unsafe {
            let method = class_getInstanceMethod(class, name());
            assert!(!method.is_null(), "the test class lost its method");
            CStr::from_ptr(method_getTypeEncoding(method))
        }
    }

    /// The method is put with the type that the class already has; it says
    /// who asked — the window, a frame, nothing — and gives the message over
    /// to the method that was there, also with one call inside another; the
    /// thread is left empty after.
    #[test]
    fn it_tells_who_asks_and_leaves_the_answer_to_wry() {
        let yes = frame(c"MarkdrawMacNavFrameYes", Bool::YES);
        let no = frame(c"MarkdrawMacNavFrameNo", Bool::NO);
        YES.with(|held| *held.borrow_mut() = Some(yes));
        NO.with(|held| *held.borrow_mut() = Some(no));
        let window = action(c"MarkdrawMacNavActionWindow", the_window);
        let frame_action = action(c"MarkdrawMacNavActionFrame", the_frame);
        let no_action = action(c"MarkdrawMacNavActionNothing", the_nothing);

        let class = ClassBuilder::new(c"MarkdrawMacNavDelegate", NSObject::class())
            .unwrap()
            .register();
        // The method of the same shape, of the type that `wry` registers.
        // SAFETY: the stand-in has the shape the encoding declares.
        let added: Bool = unsafe {
            class_addMethod(
                std::ptr::from_ref(class).cast_mut(),
                name(),
                imp_policy(wry_like),
                ENCODING.as_ptr(),
            )
        };
        assert!(added.as_bool());
        let before = encoding_of(class);
        assert_eq!(before, ENCODING, "the test class stands with the real one");

        let delegate: Retained<AnyObject> =
            // SAFETY: `new` of a class made from NSObject, with nothing of its own.
            unsafe { msg_send![class, new] };

        assert_eq!(add_to_class(class), Ok(()));
        assert_eq!(
            encoding_of(class),
            before,
            "the method is registered with the type the class had"
        );
        assert!(
            add_to_class(class).is_err(),
            "the method is not put a second time"
        );

        DEEP.with(|deep| *deep.borrow_mut() = Some((delegate.clone(), frame_action.clone())));
        let webview = delegate.clone();
        let nobody: *mut AnyObject = std::ptr::null_mut();

        // The window asks, and inside that answer the frame.
        let _: () = unsafe {
            msg_send![&*delegate,
                webView: &*webview,
                decidePolicyForNavigationAction: &*window,
                decisionHandler: nobody]
        };
        assert_eq!(
            SEEN.with(|seen| seen.take()),
            vec![Some(Asked::Window), Some(Asked::Frame), Some(Asked::Window)],
            "the stand-in of the method of `wry` did not see, in order, the window, the frame inside it, the window again"
        );
        assert!(
            ASKED.with(|asked| asked.get()).is_none(),
            "nothing is kept after the call"
        );

        // A frame alone, and the action that targets nothing.
        for (each, expected) in [
            (&*frame_action, Some(Asked::Frame)),
            (&*no_action, Some(Asked::NoTarget)),
        ] {
            let _: () = unsafe {
                msg_send![&*delegate,
                    webView: &*webview,
                    decidePolicyForNavigationAction: each,
                    decisionHandler: nobody]
            };
            assert_eq!(SEEN.with(|seen| seen.take()), vec![expected]);
            assert!(
                ASKED.with(|asked| asked.get()).is_none(),
                "nothing is kept after the call"
            );
        }
    }
}
