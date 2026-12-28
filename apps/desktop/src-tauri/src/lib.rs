//! The Plyfold desktop app: exposes the engine as Tauri commands and streams EngineEvents to the UI

mod browser;
mod commands;
mod dirs;
mod event_stream;
mod files;
mod link;
mod link_host;
#[cfg(target_os = "macos")]
mod menu;
mod notifications;
mod open_artifact;
mod platform;
mod plugin_registry;
mod quit;
mod registry;
mod remote;
mod remote_git;
mod remote_manage;
mod remote_push;
mod remote_serve;
mod shell;
mod shell_path;
mod single_flight;
mod tasks;
mod terminal;
mod window_theme;

pub use shell_path::adopt_login_path;

use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use plyfold_core::{Engine, EngineOptions};
use plyfold_profile::{Config, KeychainStore, MemoryStore, SecretStore, default_state_dir};
use tauri::Manager;

const KEYCHAIN_SERVICE: &str = "plyfold";

struct AppState {
    links: link::Links,
    remote: Arc<remote::Remote>,
    engine: Engine,
    artifact: Option<open_artifact::Runtime>,
    terminals: terminal::Terminals,
    shells: shell::Shells,
    /// Where sessions (and the task queue) are kept: see data_dir
    data_dir: PathBuf,
    config: Arc<RwLock<Config>>,
    config_path: PathBuf,
    secrets: Arc<dyn SecretStore>,
    state_dir: PathBuf,
    settings: RwLock<commands::settings::AppSettings>,
}

impl AppState {
    /// Reload config.toml and apply it to both the UI and the engine
    fn reload(&self) -> CmdResult<()> {
        let mut config = Config::load(&self.config_path).map_err(err)?;
        resolve_mock_agent(&mut config);
        self.engine.set_config(config.clone());
        *self.config.write().unwrap() = config;
        Ok(())
    }
}

/// Command errors are returned as strings (shown as-is in the UI)
type CmdResult<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn expand_home(p: &str) -> String {
    match p.strip_prefix("~/") {
        Some(rest) => std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).map_or_else(|_| p.to_owned(), |home| format!("{home}/{rest}")),
        None => p.to_string(),
    }
}

/// During development, use the mock agent in the workspace's target directory. A release build never swaps in a
/// program found next to it or named by an environment variable
fn resolve_mock_agent(config: &mut Config) {
    if !cfg!(debug_assertions) {
        return;
    }
    let Some(mock) = config.agents.get_mut("mock") else { return };
    if mock.command != "plyfold-mock-agent" {
        return;
    }
    let candidates = [
        std::env::var("PLYFOLD_MOCK_AGENT").ok().map(PathBuf::from),
        std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("plyfold-mock-agent"))),
    ];
    if let Some(found) = candidates.into_iter().flatten().find(|p| p.exists()) {
        mock.command = found.display().to_string();
    }
}

/// Run synchronous Git, network, and storage work on the blocking pool.
async fn blocking<T: Send + 'static>(
    state: &AppState,
    f: impl FnOnce(&plyfold_core::Engine) -> Result<T, plyfold_core::CoreError> + Send + 'static,
) -> CmdResult<T> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || f(&engine)).await.map_err(err)?.map_err(err)
}

/// Where sessions are kept. A development build (npm run tauri dev) uses its own folder inside the state directory,
/// so running it beside the installed app never mixes their sessions; profiles and settings stay shared.
/// PLYFOLD_DATA_DIR overrides both
fn data_dir(state_dir: &std::path::Path) -> PathBuf {
    if let Some(d) = std::env::var_os("PLYFOLD_DATA_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(d);
    }
    if cfg!(debug_assertions) { state_dir.join("dev") } else { state_dir.to_path_buf() }
}

pub fn run() {
    // Before anything makes an HTTPS client: without it, making one panics
    let _ = rustls::crypto::ring::default_provider().install_default();
    // The manual test launcher supplies a separate state directory and uses only mock profiles.
    let test_dir = if cfg!(debug_assertions) { std::env::var_os("PLYFOLD_TEST_STATE_DIR").filter(|dir| !dir.is_empty()).map(PathBuf::from) } else { None };
    let mut context = tauri::generate_context!();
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
            commands::plugins::opened_packages(app, argv.into_iter().skip(1).map(PathBuf::from));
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
            let config_path = state_dir.join("config.toml");
            let data_dir = data_dir(&state_dir);
            let mut config = Config::load(&config_path)?;
            resolve_mock_agent(&mut config);
            let settings = commands::settings::load_settings(&state_dir.join("settings.json"));
            let shared_config = Arc::new(RwLock::new(config.clone()));
            let engine = Engine::open(EngineOptions {
                state_dir: state_dir.clone(),
                data_dir: Some(data_dir.clone()),
                config: config.clone(),
                secrets: secrets.clone(),
                stall_after: Duration::from_secs(settings.stall_seconds),
            })?;
            engine.set_provisioner(Arc::new(registry::Provisioner {
                state_dir: state_dir.clone(),
                config_path: config_path.clone(),
                shared: shared_config.clone(),
            }));
            engine.set_resume_after_limit(settings.resume_after_limit);
            engine.set_subagents_via_plyfold(settings.subagents_via_plyfold);
            engine.set_suspend_after(commands::settings::suspend_after(&settings));
            tauri::async_runtime::spawn(engine.clone().suspend_idle_sessions());
            tauri::async_runtime::spawn(engine.clone().optimize_store());
            engine.enable_forms();
            engine.enable_background_tasks();
            engine.enable_subagents();
            if let Err(error) = std::env::current_exe().and_then(|exe| tauri::async_runtime::block_on(engine.enable_session_mailbox(exe))) {
                eprintln!("Session mailbox could not start: {error}");
            }
            let artifact = open_artifact::Runtime::find(app, &data_dir);
            if let Some(runtime) = &artifact {
                engine.enable_artifact_mcp(runtime.mcp());
                runtime.start_bridge(engine.clone(), app.handle().clone());
            }

            // Forward engine events to the main UI webview (never child browser webviews) and keep Open Artifact's
            // session registry in sync
            event_stream::forward(engine.clone(), app.handle().clone(), artifact.clone());

            if let Some(window) = app.get_webview_window("main") {
                window_theme::apply(&window, &settings.theme, engine.plugin_theme(&settings.theme));
            }
            let remote = remote::Remote::new(engine.clone(), app.handle().clone(), &data_dir);
            let links = link::Links::new(&data_dir, secrets.clone());
            // Before the server starts, so nothing left behind is let in
            links.clear_unfinished(&remote.devices);
            remote.set_enabled(settings.remote);
            engine.set_elsewhere(Arc::new(link::Way(app.handle().clone())));
            app.manage(AppState {
                engine,
                links,
                remote,
                artifact,
                terminals: terminal::Terminals::default(),
                shells: shell::Shells::default(),
                data_dir,
                config: shared_config,
                config_path,
                secrets,
                state_dir,
                settings: RwLock::new(settings),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            quit::quit_answered,
            link::link_list,
            link::link_add,
            link::link_found,
            link::link_state,
            link::link_remove,
            link::link_invoke,
            link::link_stream,
            link::link_follow,
            remote::remote_status,
            remote::remote_pair,
            remote::remote_unpair,
            remote::remote_waiting,
            remote::remote_rename,
            remote::remote_set_access,
            quit::quit_now,
            commands::sessions::notify,
            commands::sessions::set_attention_badge,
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
            terminal::start_terminal,
            terminal::write_terminal,
            terminal::resize_terminal,
            terminal::stop_terminal,
            shell::start_shell,
            shell::stop_shell,
            commands::profiles::list_profiles,
            commands::profiles::profile_quota,
            commands::plugins::list_plugins,
            commands::plugins::approve_plugin,
            commands::plugins::set_plugin_hooks,
            commands::plugins::set_plugin_secret,
            commands::plugins::plugin_secrets_set,
            commands::plugins::plugin_commands,
            commands::plugins::expand_plugin_command,
            commands::plugins::open_plugins_folder,
            commands::plugins::take_opened_packages,
            commands::plugins::preview_plugin_package,
            commands::plugins::install_plugin_package,
            commands::plugins::discard_plugin_package,
            commands::plugins::registry_plugins,
            commands::plugins::preview_registry_plugin,
            commands::plugins::remove_plugin,
            commands::plugins::list_providers,
            commands::plugins::provider_models,
            commands::sessions::list_sessions,
            commands::sessions::session_history,
            commands::sessions::transcript_pages,
            commands::sessions::prompt_image,
            commands::sessions::save_transcript_pages,
            commands::sessions::usage_summary,
            commands::local_files::complete_dirs,
            commands::local_files::list_dir,
            commands::local_files::file_states,
            commands::local_files::file_patch,
            commands::local_files::search_files,
            commands::local_files::read_image,
            commands::local_files::read_text_file,
            commands::local_files::file_hash,
            commands::local_files::write_text_file,
            commands::local_files::read_file_bytes,
            commands::local_files::open_file_default,
            commands::local_files::search_contents,
            commands::sessions::trash_session,
            commands::sessions::restore_session,
            commands::sessions::set_run_group,
            commands::sessions::arrange_session,
            commands::sessions::empty_trash,
            commands::repos::list_repos,
            commands::git::folder_is_git,
            commands::git::init_git,
            commands::git::start_branches,
            commands::git::untrusted_repo,
            commands::github::github_link,
            commands::github::github_item,
            commands::github::github_repos,
            commands::github::github_repo_of,
            commands::github::github_list,
            commands::github::github_clone,
            commands::github::github_cancel_clone,
            commands::github::github_start,
            commands::git::trust_repo,
            commands::repos::list_tasks,
            commands::sessions::scheduled_resumes,
            commands::sessions::resume_now,
            commands::sessions::cancel_resume,
            commands::sessions::set_reviewer,
            commands::sessions::review_now,
            commands::sessions::hand_over,
            commands::profiles::shared_mcp,
            commands::profiles::save_shared_mcp,
            commands::repos::save_tasks,
            commands::repos::rename_repo,
            commands::repos::save_repo_settings,
            commands::repos::repo_file_config,
            commands::repos::answer_setup,
            commands::repos::rerun_setup,
            commands::repos::setup_progress,
            commands::local_files::open_file_in_editor,
            commands::local_files::open_url,
            commands::local_files::reveal_file,
            commands::sessions::start_session,
            commands::sessions::reopen_session,
            commands::sessions::suspend_session,
            commands::sessions::resume_session,
            commands::sessions::restart_session,
            commands::sessions::reset_context,
            commands::sessions::write_handoff,
            commands::sessions::change_folder,
            commands::sessions::fork_session,
            commands::sessions::rewind_session,
            commands::sessions::fork_session_at,
            commands::sessions::start_chat,
            commands::sessions::open_side_chat,
            commands::sessions::close_side_chat,
            commands::sessions::list_cli_sessions,
            commands::comparisons::compare_verdict,
            commands::comparisons::compare_summary,
            commands::comparisons::comparison_selection,
            commands::comparisons::combine_comparison,
            commands::comparisons::compare_candidates,
            commands::comparisons::preview_combine,
            commands::comparisons::comparison_review,
            commands::comparisons::candidate_evidence,
            commands::comparisons::comparison_revision,
            commands::comparisons::save_candidate_checks,
            commands::comparisons::check_report,
            commands::plugins::has_context_breakdown,
            commands::plugins::context_breakdown,
            commands::comparisons::record_comparison,
            commands::comparisons::comparison_history,
            commands::comparisons::set_comparison_reason,
            commands::comparisons::delete_comparison,
            commands::profiles::registry_agents,
            commands::profiles::add_registry_agent,
            commands::profiles::remove_registry_agent,
            commands::profiles::agents,
            commands::profiles::update_agent,
            commands::profiles::reset_agent,
            commands::profiles::save_agent,
            commands::sessions::adopt_cli_session,
            commands::sessions::close_session,
            commands::sessions::delete_session,
            commands::sessions::unmerged_commits,
            commands::sessions::worktree_sizes,
            commands::sessions::prompt,
            commands::sessions::steer_prompt,
            commands::sessions::prepare_session_message,
            commands::sessions::prepare_profile_task,
            commands::sessions::waiting_mail,
            commands::sessions::send_mail_now,
            commands::sessions::drop_mail,
            commands::sessions::cancel,
            commands::sessions::cancel_subagent,
            commands::workflows::workflows,
            commands::workflows::ultra_runs,
            commands::workflows::rename_workflow,
            commands::workflows::workflow_script,
            commands::workflows::workflow_activity,
            commands::workflows::request_ultra_workflow,
            commands::workflows::approve_workflow,
            commands::workflows::continue_ultra_workflow,
            commands::workflows::deny_workflow,
            commands::workflows::answer_workflow,
            commands::workflows::stop_workflow,
            commands::sessions::answer_form,
            commands::sessions::respond_permission,
            commands::sessions::set_by_category,
            commands::sessions::get_approval_mode,
            commands::sessions::set_approval_mode,
            commands::sessions::session_info,
            commands::git::session_diff,
            commands::git::session_diff_stats,
            commands::git::candidate_diff_snapshot,
            commands::git::diff_branches,
            commands::profiles::profile_detail,
            commands::profiles::save_profile,
            commands::profiles::save_daily_limit,
            commands::profiles::set_profile_key,
            commands::profiles::delete_profile,
            commands::profiles::check_profile,
            commands::profiles::profile_options,
            commands::sessions::rename_session,
            commands::git::worktree_status,
            commands::git::rename_branch,
            commands::git::commit_session,
            commands::git::merge_session,
            commands::git::discard_session_changes,
            commands::git::create_pr,
            commands::git::gh_status,
            commands::plugins::branch_status,
            commands::plugins::source_items,
            commands::git::git_info,
            commands::git::git_history,
            commands::git::git_checkout,
            commands::git::git_fetch,
            commands::git::git_push,
            commands::git::git_pull,
            commands::git::git_sync,
            commands::git::git_abort,
            commands::git::commit_message,
            commands::git::pull_request,
            commands::git::open_in_editor,
            commands::settings::get_settings,
            commands::settings::save_settings,
            commands::settings::refresh_window_theme,
            commands::settings::app_info,
            commands::settings::reveal_path,
            commands::settings::set_ui_lang,
        ])
        .build(context)
        .expect("failed to start Plyfold")
        .run(|app, event| match event {
            // Quitting (Cmd+Q, the menu, or closing the window): ask the window first, which confirms when sessions
            // are still working. Plyfold's own exit (code set) goes through
            tauri::RunEvent::Exit => commands::github::stop_clones(),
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
                let follows = app.state::<AppState>().settings.read().unwrap().theme == "system";
                if let Some(window) = app.get_webview_window("main").filter(|_| follows) {
                    window_theme::system_changed(&window, theme);
                }
            }
            tauri::RunEvent::Ready => commands::plugins::opened_packages(app, std::env::args_os().skip(1).map(PathBuf::from)),
            // A package double-clicked in Finder, whether or not the app was running
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => commands::plugins::opened_packages(app, urls.into_iter().filter_map(|u| u.to_file_path().ok())),
            _ => {}
        });
}
