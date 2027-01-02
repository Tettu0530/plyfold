//! The Plyfold desktop app: the window in front of the host (crates/plyfold-host), and what needs this computer's desktop

mod browser;
mod desktop;
mod event_stream;
mod front;
#[cfg(target_os = "macos")]
mod menu;
mod notifications;
mod open_artifact;
mod platform;
mod quit;
mod window_theme;

pub use plyfold_host::{adopt_login_path, ran_as_session_mailbox};

use std::path::PathBuf;
use std::sync::Arc;

use plyfold_host::{CmdResult, Host, HostOptions, InUse, err};
use plyfold_profile::{KeychainStore, MemoryStore, SecretStore, default_state_dir};
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

const KEYCHAIN_SERVICE: &str = "plyfold";

struct AppState {
    host: Arc<Host>,
    artifact: Option<open_artifact::Runtime>,
}

/// tauri.conf.json, the page and the capabilities, as built in. In one place, since the macro may stand only once in a program
fn context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

pub fn run() {
    plyfold_host::install_tls();
    // The manual test launcher supplies a separate state directory and uses only mock profiles.
    let test_dir = if cfg!(debug_assertions) { std::env::var_os("PLYFOLD_TEST_STATE_DIR").filter(|dir| !dir.is_empty()).map(PathBuf::from) } else { None };
    let mut context = context();
    if test_dir.is_some() {
        for window in &mut context.config_mut().app.windows {
            window.title = "Plyfold — Test".into();
            window.incognito = true;
        }
    }
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::with_tab_shortcuts).on_menu_event(menu::handle_tab_shortcut);
    // Windows and Linux start a second process to open a file; hand its package to the running window instead. Not in
    // debug builds or the test launcher, which run beside the installed app
    #[cfg(not(target_os = "macos"))]
    let builder = if cfg!(debug_assertions) || test_dir.is_some() {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            desktop::opened_packages(app, argv.into_iter().skip(1).map(PathBuf::from));
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
    };
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            quit::hook_terminate(app.handle());
            notifications::setup(app.handle());
            let secrets: Arc<dyn SecretStore> =
                if test_dir.is_some() { Arc::new(MemoryStore::default()) } else { Arc::new(KeychainStore::new(KEYCHAIN_SERVICE)) };
            let state_dir = test_dir.unwrap_or_else(default_state_dir);
            let window = Arc::new(front::MainWindow(app.handle().clone()));
            let host = match tauri::async_runtime::block_on(Host::open(HostOptions { state_dir, secrets, window, tauri: tauri::VERSION })) {
                Ok(host) => host,
                // Say so, with nothing behind the message, and end once it was read
                Err(error) if error.is::<InUse>() => {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.hide();
                    }
                    let app = app.handle().clone();
                    app.dialog().message(error.to_string()).title("Plyfold").kind(MessageDialogKind::Error).show(move |_| std::process::exit(1));
                    return Ok(());
                }
                Err(error) => return Err(error),
            };
            let engine = &host.engine;
            let artifact = open_artifact::Runtime::find(app, &host.data_dir);
            if let Some(runtime) = &artifact {
                engine.enable_artifact_mcp(runtime.mcp());
                runtime.start_bridge(engine.clone(), app.handle().clone());
            }

            // Forward engine events to the main UI webview (never child browser webviews) and keep Open Artifact's
            // session registry in sync
            event_stream::forward(engine.clone(), app.handle().clone(), artifact.clone());

            if let Some(window) = app.get_webview_window("main") {
                let theme = host.settings.read().unwrap().theme.clone();
                window_theme::apply(&window, &theme, engine.plugin_theme(&theme));
            }
            app.manage(AppState { host: host.clone(), artifact });
            host.start();
            Ok(())
        })
        .invoke_handler(front::with_host(tauri::generate_handler![
            quit::quit_answered,
            quit::quit_now,
            desktop::notify,
            desktop::set_attention_badge,
            browser::browser_open,
            browser::browser_bounds,
            browser::browser_show,
            browser::browser_navigate,
            browser::browser_reload,
            browser::browser_history,
            browser::browser_close,
            open_artifact::open_artifact_view,
            open_artifact::open_artifact_library,
            open_artifact::list_artifacts,
            desktop::open_plugins_folder,
            desktop::take_opened_packages,
            desktop::open_file_default,
            desktop::open_file_in_editor,
            desktop::open_url,
            desktop::save_markdown_file,
            desktop::reveal_file,
            desktop::open_in_editor,
            desktop::refresh_window_theme,
            desktop::reveal_path,
            desktop::set_ui_lang,
        ]))
        .build(context)
        .expect("failed to start Plyfold")
        .run(|app, event| match event {
            // Quitting (Cmd+Q, the menu, or closing the window): ask the window first, which confirms when sessions
            // are still working. Plyfold's own exit (code set) goes through
            tauri::RunEvent::Exit => plyfold_host::stop_clones(),
            tauri::RunEvent::ExitRequested { api, code: None, .. } => {
                if quit::ask(app) {
                    api.prevent_exit();
                }
            }
            tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { api, .. }, .. } if label == "main" => {
                if quit::ask(app) {
                    api.prevent_close();
                }
            }
            // Launched to open a package (Windows and Linux pass it as an argument)
            tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::ThemeChanged(theme), .. } if label == "main" => {
                let follows = app.try_state::<AppState>().is_some_and(|s| s.host.settings.read().unwrap().theme == plyfold_host::SYSTEM_THEME);
                if let Some(window) = app.get_webview_window("main").filter(|_| follows) {
                    window_theme::system_changed(&window, theme);
                }
            }
            tauri::RunEvent::Ready => desktop::opened_packages(app, std::env::args_os().skip(1).map(PathBuf::from)),
            // A package double-clicked in Finder, whether or not the app was running
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => desktop::opened_packages(app, urls.into_iter().filter_map(|u| u.to_file_path().ok())),
            _ => {}
        });
}
