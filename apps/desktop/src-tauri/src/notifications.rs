//! System notifications. On macOS, inside the app bundle, they go through UNUserNotificationCenter (the current API),
//! which lets a click open the session the notification is about. Elsewhere (Windows, Linux, and `tauri dev`, which
//! runs outside a bundle) they go through the notification plugin, and a click only brings the app forward.
// Clicks are only reported on macOS; elsewhere the click path is unused
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

/// What a notification is about
#[derive(Debug, Clone, Deserialize)]
pub struct Notice {
    pub title: String,
    pub body: String,
    /// The session a click opens
    #[serde(default)]
    pub session: Option<String>,
    /// Posted without a sound (a turn that finished well: nothing waits on the person)
    #[serde(default)]
    pub quiet: bool,
}

/// Sent to the window when a notification is clicked
#[derive(Debug, Clone, Serialize)]
pub struct Opened {
    pub session: Option<String>,
}

pub const OPENED: &str = "notification-opened";

/// Call once at start, before notifications are posted, so a click that launches the app is seen
pub fn setup(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    mac::setup(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

pub fn post(app: &AppHandle, notice: Notice) {
    #[cfg(target_os = "macos")]
    if mac::post(&notice) {
        return;
    }
    use tauri_plugin_notification::NotificationExt;
    if let Err(e) = app.notification().builder().title(&notice.title).body(&notice.body).show() {
        eprintln!("cannot show a notification: {e}");
    }
}

/// The most the Dock badge shows; more reads as this number
const BADGE_MAX: u32 = 999;

/// What the Dock badge shows for `count` items waiting on the person: nothing at zero
pub fn badge_count(count: u32) -> Option<i64> {
    (count > 0).then(|| i64::from(count.min(BADGE_MAX)))
}

/// Show on the app's icon how many things wait on the person. Only the macOS Dock has a number badge Plyfold uses;
/// Windows' taskbar takes an overlay image and Linux depends on the desktop, so those show nothing
pub fn set_badge(app: &AppHandle, count: u32) {
    #[cfg(target_os = "macos")]
    if let Some(w) = app.get_webview_window("main")
        && let Err(e) = w.set_badge_count(badge_count(count))
    {
        eprintln!("cannot set the Dock badge: {e}");
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, count);
}

fn opened(app: &AppHandle, session: Option<String>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    let _ = app.emit(OPENED, Opened { session });
}

/// A request's identifier carries the session a click opens: `plyfold/<n>/<session>`
fn identifier(n: u64, session: Option<&str>) -> String {
    format!("plyfold/{n}/{}", session.unwrap_or(""))
}

fn session_of(identifier: &str) -> Option<String> {
    let rest = identifier.strip_prefix("plyfold/")?;
    let (_, session) = rest.split_once('/')?;
    (!session.is_empty()).then(|| session.to_string())
}

#[cfg(target_os = "macos")]
mod mac {
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicU64, Ordering};

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObjectProtocol, ProtocolObject};
    use objc2::{AllocAnyThread, DefinedClass, define_class, msg_send};
    use objc2_foundation::{NSBundle, NSError, NSObject, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
        UNNotificationSound, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use tauri::AppHandle;

    use super::Notice;

    pub struct Ivars {
        app: AppHandle,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "PlyfoldNotificationDelegate"]
        #[ivars = Ivars]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                // Posted while the app was in the background and it came forward meanwhile: still show it
                handler.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::Sound,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(&self, _center: &UNUserNotificationCenter, response: &UNNotificationResponse, handler: &block2::DynBlock<dyn Fn()>) {
                let id = response.notification().request().identifier().to_string();
                super::opened(&self.ivars().app, super::session_of(&id));
                handler.call(());
            }
        }
    );

    struct Center {
        center: Retained<UNUserNotificationCenter>,
        // The center keeps its delegate weakly
        _delegate: Retained<Delegate>,
    }
    // Both are used from any thread by the system; UNUserNotificationCenter is thread-safe
    unsafe impl Send for Center {}
    unsafe impl Sync for Center {}

    static CENTER: OnceLock<Option<Center>> = OnceLock::new();
    static NEXT: AtomicU64 = AtomicU64::new(1);

    /// UNUserNotificationCenter needs an app bundle (it throws without one, as under `tauri dev`)
    fn in_bundle() -> bool {
        let bundle = NSBundle::mainBundle();
        bundle.bundleIdentifier().is_some() && bundle.bundlePath().to_string().ends_with(".app")
    }

    pub fn setup(app: &AppHandle) {
        CENTER.get_or_init(|| {
            if !in_bundle() {
                return None;
            }
            let center = UNUserNotificationCenter::currentNotificationCenter();
            let delegate: Retained<Delegate> = {
                let this = Delegate::alloc().set_ivars(Ivars { app: app.clone() });
                unsafe { msg_send![super(this), init] }
            };
            center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            let done = RcBlock::new(|granted: Bool, _error: *mut NSError| {
                if !granted.as_bool() {
                    eprintln!("notifications are not allowed for Plyfold");
                }
            });
            center.requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound, &done);
            Some(Center { center, _delegate: delegate })
        });
    }

    /// False when this API is not available here, so the caller falls back
    pub fn post(notice: &Notice) -> bool {
        let Some(Some(c)) = CENTER.get() else { return false };
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&notice.title));
        content.setBody(&NSString::from_str(&notice.body));
        if !notice.quiet {
            content.setSound(Some(&UNNotificationSound::defaultSound()));
        }
        if let Some(session) = &notice.session {
            // Notification Center groups a session's notifications together
            content.setThreadIdentifier(&NSString::from_str(session));
        }
        let id = super::identifier(NEXT.fetch_add(1, Ordering::Relaxed), notice.session.as_deref());
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(&id), &content, None);
        let done = RcBlock::new(|error: *mut NSError| {
            if let Some(error) = unsafe { error.as_ref() } {
                eprintln!("cannot show a notification: {}", error.localizedDescription());
            }
        });
        c.center.addNotificationRequest_withCompletionHandler(&request, Some(&done));
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{badge_count, identifier, session_of};

    #[test]
    fn the_badge_is_empty_at_zero_and_capped() {
        assert_eq!(badge_count(0), None);
        assert_eq!(badge_count(1), Some(1));
        assert_eq!(badge_count(42), Some(42));
        assert_eq!(badge_count(5000), Some(999));
    }

    #[test]
    fn the_identifier_carries_the_session() {
        assert_eq!(session_of(&identifier(3, Some("s1a2"))), Some("s1a2".into()));
        assert_eq!(session_of(&identifier(4, None)), None);
        assert_eq!(session_of("other"), None);
    }
}
