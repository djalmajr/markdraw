//! Lets the page answer when macOS asks the app to end (`system_quit.rs`).
//!
//! The delegate that tao gives to `NSApplication` has no
//! `applicationShouldTerminate:`, so AppKit ends the process at once: Tauri then
//! sends `RunEvent::Exit`, never `ExitRequested`, and the page hears nothing.
//! This file adds that method to the class of the delegate.
//!
//! The way out of the app itself (`exit`, the restart of an update) stops the
//! event loop and never comes here.
use crate::{
    page_rule::{ask_to_end, load_for_close, CloseDecision, PageEnds},
    system_quit::{Answer, SystemQuit, LIMIT},
    unsaved_text::UnsavedText,
    warning::warn,
};
use dispatch2::{DispatchQueue, DispatchTime};
use objc2::{
    ffi::class_addMethod,
    runtime::{AnyClass, AnyObject, Imp, Sel},
    sel, MainThreadMarker,
};
use objc2_app_kit::{NSApplication, NSApplicationTerminateReply};
use std::{sync::OnceLock, time::Instant};
use tauri::{AppHandle, Emitter, Manager};

static APP: OnceLock<AppHandle> = OnceLock::new();

type ShouldTerminate =
    unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> NSApplicationTerminateReply;

/// For the whole life of the app. Call it before the event loop runs.
pub fn watch(app: &AppHandle) {
    let _ = APP.set(app.clone());
    if let Err(reason) = add_to_delegate() {
        warn(format!(
            "Quit of the Dock and the end of the session do not ask about unsaved text: {reason}"
        ));
    }
}

fn add_to_delegate() -> Result<(), &'static str> {
    let main_thread = MainThreadMarker::new().ok_or("not on the main thread")?;
    let ns_app = NSApplication::sharedApplication(main_thread);
    let delegate = ns_app.delegate().ok_or("the application has no delegate")?;
    let object: &AnyObject = (*delegate).as_ref();
    add_to_class(object.class(), should_terminate)?;
    // The same object again: AppKit may keep what a delegate answers to from the
    // moment it was set. `delegate` keeps it alive in between.
    ns_app.setDelegate(None);
    ns_app.setDelegate(Some(&delegate));
    Ok(())
}

fn add_to_class(class: &AnyClass, method: ShouldTerminate) -> Result<(), &'static str> {
    let name = sel!(applicationShouldTerminate:);
    if class.responds_to(name) {
        return Err("the delegate already has applicationShouldTerminate:");
    }
    // SAFETY: the way the Objective-C runtime takes any method. It calls it back
    // with the types given below, which are the ones of `ShouldTerminate`.
    let imp = unsafe { std::mem::transmute::<ShouldTerminate, Imp>(method) };
    // SAFETY: the class is registered and lives as long as the process. The types
    // are of `NSUInteger (id, SEL, id)`, the declaration of this method.
    let added = unsafe {
        class_addMethod(
            std::ptr::from_ref(class).cast_mut(),
            name,
            imp,
            c"Q@:@".as_ptr(),
        )
    };
    if added.as_bool() {
        Ok(())
    } else {
        Err("the system refused the method")
    }
}

/// AppKit calls it on the main thread. After `TerminateLater` it runs the event
/// loop, and waits for `reply`.
unsafe extern "C-unwind" fn should_terminate(
    _delegate: *mut AnyObject,
    _name: Sel,
    _application: *mut AnyObject,
) -> NSApplicationTerminateReply {
    let Some(app) = APP.get() else {
        return NSApplicationTerminateReply::TerminateNow;
    };
    // The page is dead, and kept text waits: bring it back, and let the next
    // Quit ask as usual. Nothing kept ends the app, as in `page_rule.rs`.
    let ends = app.state::<PageEnds>();
    if ends.is_dead() {
        let has_kept = app.state::<UnsavedText>().has_tabs();
        return match ends.close_decision(has_kept, Instant::now()) {
            CloseDecision::End => NSApplicationTerminateReply::TerminateNow,
            CloseDecision::Wait => NSApplicationTerminateReply::TerminateCancel,
            CloseDecision::BringBack => {
                load_for_close(app);
                NSApplicationTerminateReply::TerminateCancel
            }
            CloseDecision::Ask => {
                ask_to_end(app);
                NSApplicationTerminateReply::TerminateCancel
            }
        };
    }
    let Some(request) = app.state::<SystemQuit>().begin() else {
        // The one before it gets the answer, which can end the app all the same.
        return NSApplicationTerminateReply::TerminateCancel;
    };
    let timer = DispatchTime::try_from(LIMIT).map(|when| {
        DispatchQueue::main().after(when, move || {
            if let Some(answer) = app.state::<SystemQuit>().time_is_over(request) {
                reply(answer);
            }
        })
    });
    if !matches!(timer, Ok(Ok(()))) {
        // Without a limit, a page that hangs would keep the app for ever.
        return NSApplicationTerminateReply::TerminateNow;
    }
    // No page hears it while none is loaded: the limit then ends the app.
    let _ = app.emit("system-quit", request);
    NSApplicationTerminateReply::TerminateLater
}

/// Not at once: the answer can end the process, and the command that brings it
/// runs inside a call of the page or of tao.
pub fn reply(answer: Answer) {
    DispatchQueue::main().exec_async(move || {
        if let Some(main_thread) = MainThreadMarker::new() {
            NSApplication::sharedApplication(main_thread)
                .replyToApplicationShouldTerminate(answer == Answer::End);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::{msg_send, rc::Retained, runtime::ClassBuilder, ClassType};
    use objc2_foundation::NSObject;

    unsafe extern "C-unwind" fn later(
        _: *mut AnyObject,
        _: Sel,
        _: *mut AnyObject,
    ) -> NSApplicationTerminateReply {
        NSApplicationTerminateReply::TerminateLater
    }

    unsafe extern "C-unwind" fn cancel(
        _: *mut AnyObject,
        _: Sel,
        _: *mut AnyObject,
    ) -> NSApplicationTerminateReply {
        NSApplicationTerminateReply::TerminateCancel
    }

    #[test]
    fn it_adds_the_method_once_and_never_replaces_one() {
        let class = ClassBuilder::new(c"MarkdrawTestDelegate", NSObject::class())
            .unwrap()
            .register();
        assert!(!class.responds_to(sel!(applicationShouldTerminate:)));
        assert_eq!(add_to_class(class, later), Ok(()));
        assert!(add_to_class(class, cancel).is_err());

        // SAFETY: `new` of a class made from NSObject, with nothing of its own.
        let delegate: Retained<AnyObject> = unsafe { msg_send![class, new] };
        let nobody: Option<&AnyObject> = None;
        // SAFETY: the types of the method that was added.
        let answer: NSApplicationTerminateReply =
            unsafe { msg_send![&*delegate, applicationShouldTerminate: nobody] };
        assert_eq!(answer, NSApplicationTerminateReply::TerminateLater);
    }
}
