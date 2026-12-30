//! Plyfold without its window: what the desktop app and any other way of running it have in common. It never depends on
//! Tauri

mod commands;
#[cfg(unix)]
pub mod control;
mod dirs;
mod dispatch;
mod files;
mod host;
mod in_use;
mod link;
mod link_host;
mod pairing;
mod platform;
mod plugin_registry;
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

pub use commands::github::stop_clones;
pub use commands::settings::{AppSettings, SYSTEM_THEME, THEMES};
pub use dispatch::{COMMANDS, Reply, STREAMS, Sink, dispatch, stream};
pub use host::{CmdResult, Host, HostOptions, NoWindow, Window, blocking, err, expand_home, install_tls};
pub use in_use::InUse;
pub use remote::{Access, PairingCode, RemoteDevice, RemoteStatus};
pub use shell_path::{adopt_login_path, adopt_login_path_in};

use host::resolve_mock_agent;

/// The first thing in `main` of every program that opens a host: an agent starts this same program as its way to the
/// session mailbox (`Engine::enable_session_mailbox`). True when that is what it was started for, and it is done
pub fn ran_as_session_mailbox() -> bool {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--session-mailbox")) {
        return false;
    }
    let mut args = args.filter_map(|arg| arg.into_string().ok());
    if let (Some(port), Some(session), Some(token), Some(key_file)) = (args.next().and_then(|arg| arg.parse().ok()), args.next(), args.next(), args.next()) {
        let _ = plyfold_core::mailbox::run_stdio(port, session, token, key_file.into());
    }
    true
}
