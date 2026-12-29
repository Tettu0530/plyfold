//! Plyfold without its window: what the desktop app and any other way of running it have in common. It never depends on
//! Tauri

mod commands;
mod dirs;
mod dispatch;
mod files;
mod host;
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
pub use shell_path::adopt_login_path;

use host::resolve_mock_agent;
