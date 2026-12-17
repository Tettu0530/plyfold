//! Confirming a quit while sessions work. The window decides (it knows which sessions are working and shows the
//! question); if it does not answer at once, as when it is stuck, the app quits anyway so it can always be quit.
//!
//! On macOS, Cmd+Q, the Dock and other apps quit through AppKit (`terminate:`), which never reaches Tauri's
//! ExitRequested, so `hook_terminate` answers AppKit's `applicationShouldTerminate:` the same way.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Emitter};

/// Set once the person (or the window) agreed to quit
static CONFIRMED: AtomicBool = AtomicBool::new(false);
/// The current request; the window answers with it
static REQUEST: AtomicU64 = AtomicU64::new(0);
static ANSWERED: AtomicU64 = AtomicU64::new(0);

pub const REQUESTED: &str = "quit-requested";
/// How long the window has to answer
const ANSWER_WITHIN: Duration = Duration::from_secs(3);

/// Whether to hold the quit and ask the window
pub fn ask(app: &AppHandle) -> bool {
    if CONFIRMED.load(Ordering::SeqCst) {
        return false;
    }
    let request = REQUEST.fetch_add(1, Ordering::SeqCst) + 1;
    if app.emit(REQUESTED, request).is_err() {
        return false;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(ANSWER_WITHIN).await;
        if ANSWERED.load(Ordering::SeqCst) < request {
            quit(&app);
        }
    });
    true
}

fn quit(app: &AppHandle) {
    CONFIRMED.store(true, Ordering::SeqCst);
    app.exit(0);
}

/// The window got the request (it may now ask the person, without a time limit)
#[tauri::command]
pub fn quit_answered(request: u64) {
    ANSWERED.fetch_max(request, Ordering::SeqCst);
}

/// Quit now: nothing is working, or the person confirmed
#[tauri::command]
pub fn quit_now(app: AppHandle) {
    quit(&app);
}

#[cfg(target_os = "macos")]
static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

/// Ask before AppKit quits. Call once from setup, on the main thread, after the app delegate exists
#[cfg(target_os = "macos")]
pub fn hook_terminate(app: &AppHandle) {
    use objc2::runtime::{AnyObject, Imp, Sel};
    use objc2::{class, msg_send, sel};

    /// NSTerminateCancel and NSTerminateNow
    const CANCEL: usize = 0;
    const NOW: usize = 1;

    unsafe extern "C-unwind" fn should_terminate(_this: *mut AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> usize {
        match APP.get() {
            Some(app) if ask(app) => CANCEL,
            _ => NOW,
        }
    }

    if APP.set(app.clone()).is_err() {
        return;
    }
    unsafe {
        let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let delegate: *mut AnyObject = msg_send![ns_app, delegate];
        if delegate.is_null() {
            return;
        }
        let cls = objc2::ffi::object_getClass(delegate) as *mut objc2::runtime::AnyClass;
        let imp: Imp = std::mem::transmute::<unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize, Imp>(should_terminate);
        objc2::ffi::class_replaceMethod(cls, sel!(applicationShouldTerminate:), imp, c"Q@:@".as_ptr());
    }
}
