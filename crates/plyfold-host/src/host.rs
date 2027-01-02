//! What Plyfold is without its window: the engine, the settings and profiles, Remote, linked computers, terminals and
//! shells. The desktop app puts a window in front of it

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use plyfold_core::themes::Theme;
use plyfold_core::{CoreError, Engine, EngineOptions};
use plyfold_profile::{Config, SecretStore};
use serde_json::Value;

use crate::commands::settings::{AppSettings, command_limit, load_settings, suspend_after};
use crate::dispatch::Line;
use crate::{commands, in_use, link, registry, remote, shell, terminal};

/// Command errors are returned as strings (shown as-is in the UI)
pub type CmdResult<T> = Result<T, String>;

/// What the host tells the window in front of it, and the little it asks of it
pub trait Window: Send + Sync {
    /// Something happened: an event of this name goes to the page
    fn emit(&self, event: &str, payload: Value);

    /// A file of the page that phones open, as it was built into the program (`remote.html`, `assets/…`)
    fn page(&self, file: &str) -> Option<Vec<u8>>;

    /// Another theme was chosen. `plugin` is the theme itself when it is a plugin's and the plugin has it
    fn theme_changed(&self, name: &str, plugin: Option<Theme>);

    /// The person gave a session another name
    fn session_renamed(&self, id: &str, title: &str);
}

/// Nobody is in front of the host
pub struct NoWindow;

impl Window for NoWindow {
    fn emit(&self, _: &str, _: Value) {}

    fn page(&self, _: &str) -> Option<Vec<u8>> {
        None
    }

    fn theme_changed(&self, _: &str, _: Option<Theme>) {}

    fn session_renamed(&self, _: &str, _: &str) {}
}

pub struct HostOptions {
    /// Profiles, settings and plugins
    pub state_dir: PathBuf,
    pub secrets: Arc<dyn SecretStore>,
    pub window: Arc<dyn Window>,
    /// The version of Tauri around the host, for Settings → Info ("" without one)
    pub tauri: &'static str,
}

pub struct Host {
    pub engine: Engine,
    pub settings: RwLock<AppSettings>,
    pub config_path: PathBuf,
    pub state_dir: PathBuf,
    /// Where sessions (and the task queue) are kept: see data_dir
    pub data_dir: PathBuf,
    pub(crate) window: Arc<dyn Window>,
    pub(crate) links: link::Links,
    pub(crate) remote: Arc<remote::Remote>,
    pub(crate) terminals: terminal::Terminals,
    pub(crate) shells: shell::Shells,
    pub(crate) config: Arc<RwLock<Config>>,
    pub(crate) secrets: Arc<dyn SecretStore>,
    pub(crate) tauri: &'static str,
    /// Where its commands run, whichever thread calls them
    pub(crate) runtime: tokio::runtime::Handle,
    pub(crate) line: Line,
    /// Keeps other programs out of `data_dir`
    _taken: std::fs::File,
}

impl Host {
    /// Everything but Remote, which `start` turns on: the caller may have more to set up on the engine before anyone gets in
    pub async fn open(options: HostOptions) -> Result<Arc<Self>, Box<dyn std::error::Error>> {
        let HostOptions { state_dir, secrets, window, tauri } = options;
        install_tls();
        let config_path = state_dir.join("config.toml");
        let data_dir = data_dir(&state_dir);
        let taken = in_use::take(&data_dir).await?;
        let mut config = Config::load(&config_path)?;
        resolve_mock_agent(&mut config);
        let settings = load_settings(&state_dir.join("settings.json"));
        let shared_config = Arc::new(RwLock::new(config.clone()));
        let engine = Engine::open(EngineOptions {
            state_dir: state_dir.clone(),
            data_dir: Some(data_dir.clone()),
            config,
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
        engine.set_suspend_after(suspend_after(&settings));
        engine.set_command_limit(command_limit(&settings));
        tokio::spawn(engine.clone().suspend_idle_sessions());
        tokio::spawn(engine.clone().optimize_store());
        engine.enable_forms();
        engine.enable_background_tasks();
        engine.enable_subagents();
        let mailbox = match std::env::current_exe() {
            Ok(exe) => engine.enable_session_mailbox(exe).await,
            Err(error) => Err(error),
        };
        if let Err(error) = mailbox {
            eprintln!("Session mailbox could not start: {error}");
        }
        let remote = remote::Remote::new(engine.clone(), window.clone(), &data_dir);
        let links = link::Links::new(&data_dir, secrets.clone());
        // Before the server starts, so nothing left behind is let in
        links.clear_unfinished(&remote.devices);
        let host = Arc::new(Self {
            engine,
            settings: RwLock::new(settings),
            config_path,
            state_dir,
            data_dir,
            window,
            links,
            remote,
            terminals: terminal::Terminals::default(),
            shells: shell::Shells::default(),
            config: shared_config,
            secrets,
            tauri,
            runtime: tokio::runtime::Handle::current(),
            line: Line::default(),
            _taken: taken,
        });
        host.remote.belongs_to(&host);
        host.engine.set_elsewhere(Arc::new(link::Way(Arc::downgrade(&host))));
        Ok(host)
    }

    /// Let paired devices in, if the person has Remote on
    pub fn start(&self) {
        let on = self.settings.read().unwrap().remote;
        self.remote.set_enabled(on);
    }

    /// The same whatever the setting says, for a host that is there for nothing else
    pub fn serve(&self) {
        self.remote.set_enabled(true);
    }

    /// The devices on Remote's list, those that wait to be let in included
    pub fn devices(&self) -> Vec<remote::RemoteDevice> {
        remote::remote_devices(self)
    }

    /// The port Remote uses on this computer, and whether it has it yet, or why not
    pub fn listening(&self) -> (u16, Result<bool, String>) {
        self.remote.listening()
    }

    /// The language the person chose, if it is not the system's
    pub fn language(&self) -> Option<String> {
        Some(self.settings.read().unwrap().language.clone()).filter(|l| l != "auto")
    }

    /// End what runs here before the program does: agents, terminals, commands and clones. As when the app quits, sessions
    /// can be opened again at the next start, and Tailscale keeps the address
    pub async fn stop(&self) {
        self.remote.quit();
        self.terminals.stop_all();
        self.shells.stop_all();
        let clones = tokio::task::spawn_blocking(commands::github::stop_clones);
        self.engine.stop_agents().await;
        let _ = clones.await;
    }

    /// Reload config.toml and apply it to both the UI and the engine
    pub(crate) fn reload(&self) -> CmdResult<()> {
        let mut config = Config::load(&self.config_path).map_err(err)?;
        resolve_mock_agent(&mut config);
        self.engine.set_config(config.clone());
        *self.config.write().unwrap() = config;
        Ok(())
    }
}

/// Before anything makes an HTTPS client: without it, making one panics
#[expect(deprecated, reason = "ring has no post-quantum key exchange. The other provider needs more tools to build, and the updater brings ring anyway")]
pub fn install_tls() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

pub fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub fn expand_home(p: &str) -> String {
    let home = || std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE"));
    if p == "~" {
        return home().unwrap_or_else(|_| p.to_owned());
    }
    match p.strip_prefix("~/").or_else(|| cfg!(windows).then(|| p.strip_prefix("~\\")).flatten()) {
        Some(rest) => home().map_or_else(|_| p.to_owned(), |home| format!("{home}/{rest}")),
        None => p.to_string(),
    }
}

/// During development, use the mock agent in the workspace's target directory. A release build never swaps in a
/// program found next to it or named by an environment variable
pub(crate) fn resolve_mock_agent(config: &mut Config) {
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
pub async fn blocking<T: Send + 'static>(state: &Host, f: impl FnOnce(&Engine) -> Result<T, CoreError> + Send + 'static) -> CmdResult<T> {
    let engine = state.engine.clone();
    tokio::task::spawn_blocking(move || f(&engine)).await.map_err(err)?.map_err(err)
}

/// Where sessions are kept. A development build (npm run tauri dev) uses its own folder inside the state directory,
/// so running it beside the installed app never mixes their sessions; profiles and settings stay shared.
/// PLYFOLD_DATA_DIR overrides both
pub(crate) fn data_dir(state_dir: &Path) -> PathBuf {
    if let Some(d) = std::env::var_os("PLYFOLD_DATA_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(d);
    }
    if cfg!(debug_assertions) { state_dir.join("dev") } else { state_dir.to_path_buf() }
}

/// A host of its own in an empty folder, for tests
#[cfg(test)]
pub(crate) async fn empty() -> (Arc<Host>, tempfile::TempDir) {
    assert!(std::env::var_os("PLYFOLD_DATA_DIR").is_none(), "PLYFOLD_DATA_DIR would have the tests write to real sessions");
    let dir = tempfile::tempdir().unwrap();
    let options =
        HostOptions { state_dir: dir.path().to_path_buf(), secrets: Arc::new(plyfold_profile::MemoryStore::default()), window: Arc::new(NoWindow), tauri: "" };
    (Host::open(options).await.unwrap(), dir)
}

#[cfg(test)]
mod tests {
    use super::expand_home;

    #[test]
    fn the_home_folder_is_found_with_and_without_a_path_after_it() {
        let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap();
        assert_eq!(expand_home("~"), home);
        assert_eq!(expand_home("~/app"), format!("{home}/app"));
        assert_eq!(expand_home("~other"), "~other");
        assert_eq!(expand_home("/srv/app"), "/srv/app");
        #[cfg(windows)]
        assert_eq!(expand_home("~\\app"), format!("{home}/app"));
    }
}
