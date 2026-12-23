use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tauri::{State, Webview, ipc::Channel};

use crate::{AppState, CmdResult, err};

#[derive(Default)]
pub struct Terminals {
    next: AtomicU32,
    sessions: Arc<Mutex<HashMap<u32, Terminal>>>,
}

struct Terminal {
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = self.killer.kill();
    }
}

/// The shortest gap between two output messages of one terminal
const COALESCE_WINDOW: Duration = Duration::from_millis(16);
/// The most output one message carries
const MAX_COALESCED_BYTES: usize = 64 * 1024;

/// Pass what `rx` receives on to `send`, merged: output after a quiet spell goes at once (a key's echo is not held
/// back), and output that follows within COALESCE_WINDOW of the last message waits for the window to end, up to
/// MAX_COALESCED_BYTES. Ends when `rx` closes or `send` returns false
fn coalesce(rx: std::sync::mpsc::Receiver<Vec<u8>>, mut send: impl FnMut(Vec<u8>) -> bool) {
    use std::sync::mpsc::{RecvTimeoutError, TryRecvError};
    let mut last_sent: Option<Instant> = None;
    loop {
        let Ok(mut pending) = rx.recv() else { return };
        let deadline = last_sent.map(|at| at + COALESCE_WINDOW);
        let mut closed = false;
        while pending.len() < MAX_COALESCED_BYTES {
            let wait = deadline.map_or(Duration::ZERO, |d| d.saturating_duration_since(Instant::now()));
            // Past the window: take only what is already queued
            let next = if wait.is_zero() {
                rx.try_recv().map_err(|e| match e {
                    TryRecvError::Empty => RecvTimeoutError::Timeout,
                    TryRecvError::Disconnected => RecvTimeoutError::Disconnected,
                })
            } else {
                rx.recv_timeout(wait)
            };
            match next {
                Ok(more) => pending.extend_from_slice(&more),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    closed = true;
                    break;
                }
            }
        }
        if !send(pending) {
            return;
        }
        last_sent = Some(Instant::now());
        if closed {
            return;
        }
    }
}

fn size(rows: u16, cols: u16) -> PtySize {
    PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 }
}

/// The "session" a terminal opened from the app header names when no session's folder applies: the home folder
const HOME_TERMINAL: &str = "~";

fn home_dir() -> CmdResult<String> {
    std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).map_err(|_| "The home folder is not known".to_string())
}

fn require_main(window: &Webview) -> CmdResult<()> {
    if window.label() != "main" {
        return Err("Terminal access requires the main window".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn start_terminal(
    window: Webview,
    state: State<'_, AppState>,
    session: String,
    rows: u16,
    cols: u16,
    output: Channel<tauri::ipc::Response>,
) -> CmdResult<u32> {
    require_main(&window)?;
    // A session's worktree, else its folder; with neither (an everyday conversation), the home folder
    let cwd = if session == HOME_TERMINAL {
        home_dir()?
    } else {
        let record = state.engine.store().get_session(&session).map_err(err)?;
        match record.worktree_path.or(record.repo_path) {
            Some(dir) => dir,
            None => home_dir()?,
        }
    };
    let mut command = CommandBuilder::new_default_prog();
    command.cwd(Path::new(&cwd));
    spawn(&state, command, rows, cols, output)
}

/// What opening a session's conversation in its agent's CLI started
#[derive(serde::Serialize)]
pub struct AgentCliTerminal {
    terminal: u32,
    /// Opened as a copy of the conversation, because the session was in a turn
    forked: bool,
}

/// Open the session's conversation in its agent's own CLI (`claude --resume`, `codex resume`), in a terminal
#[tauri::command]
pub async fn start_agent_cli(
    window: Webview,
    state: State<'_, AppState>,
    session: String,
    rows: u16,
    cols: u16,
    output: Channel<tauri::ipc::Response>,
) -> CmdResult<AgentCliTerminal> {
    require_main(&window)?;
    let cli = state.engine.agent_cli(&session).await.map_err(err)?;
    let mut command = CommandBuilder::new(&cli.program);
    command.args(&cli.args);
    command.cwd(&cli.cwd);
    for name in &cli.env_remove {
        command.env_remove(name);
    }
    for (name, value) in &cli.env_set {
        command.env(name, value);
    }
    let terminal = spawn(&state, command, rows, cols, output)?;
    Ok(AgentCliTerminal { terminal, forked: cli.forked })
}

/// Run `command` in a new pseudo-terminal whose output goes to `output`
fn spawn(state: &State<'_, AppState>, mut command: CommandBuilder, rows: u16, cols: u16, output: Channel<tauri::ipc::Response>) -> CmdResult<u32> {
    let pair = native_pty_system().openpty(size(rows, cols)).map_err(err)?;
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;
    command.env("TERM", "xterm-256color");
    let mut child = pair.slave.spawn_command(command).map_err(|e| {
        plyfold_i18n::tr!(
            "起動できません: {e}",
            "Cannot start: {e}",
            "无法启动：{e}",
            "No se puede iniciar: {e}",
            "Não é possível iniciar: {e}",
            "Impossible de démarrer : {e}",
            "시작할 수 없습니다: {e}",
            "Не удаётся запустить: {e}"
        )
    })?;
    drop(pair.slave);
    let terminal = Terminal { master: pair.master, writer: Arc::new(Mutex::new(writer)), killer: child.clone_killer() };
    let id = state.terminals.next.fetch_add(1, Ordering::Relaxed);
    state.terminals.sessions.lock().unwrap().insert(id, terminal);

    let sessions = Arc::downgrade(&state.terminals.sessions);
    std::thread::spawn(move || {
        // A PTY read often returns a line or less, so a burst of output (a build log, cat) arrives as thousands of
        // reads. The forwarder merges them into one message per ~16 ms or 64 KiB, like the chunk forwarder does
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(256);
        let forwarder = {
            let output = output.clone();
            std::thread::spawn(move || coalesce(rx, |bytes| output.send(tauri::ipc::Response::new(bytes)).is_ok()))
        };
        let mut buffer = [0u8; 16384];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    // Fails once the forwarder stopped because the window is gone
                    if tx.send(buffer[..count].to_vec()).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        drop(tx);
        // Everything read goes out before the end of the stream
        let _ = forwarder.join();
        if let Some(sessions) = sessions.upgrade() {
            sessions.lock().unwrap().remove(&id);
        }
        drop(reader);
        let _ = child.wait();
        // Empty binary frame signals EOF to the frontend terminal view
        let _ = output.send(tauri::ipc::Response::new(Vec::new()));
    });
    Ok(id)
}

#[tauri::command]
pub async fn write_terminal(window: Webview, state: State<'_, AppState>, terminal: u32, data: Vec<u8>) -> CmdResult<()> {
    require_main(&window)?;
    let writer = state.terminals.sessions.lock().unwrap().get(&terminal).map(|session| Arc::clone(&session.writer));
    if let Some(writer) = writer {
        tauri::async_runtime::spawn_blocking(move || writer.lock().unwrap().write_all(&data)).await.map_err(err)?.map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn resize_terminal(window: Webview, state: State<'_, AppState>, terminal: u32, rows: u16, cols: u16) -> CmdResult<()> {
    require_main(&window)?;
    if let Some(session) = state.terminals.sessions.lock().unwrap().get(&terminal) {
        session.master.resize(size(rows, cols)).map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn stop_terminal(window: Webview, state: State<'_, AppState>, terminal: u32) -> CmdResult<()> {
    require_main(&window)?;
    state.terminals.sessions.lock().unwrap().remove(&terminal);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_after_a_quiet_spell_goes_at_once_and_a_burst_is_merged() {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(256);
        let sent = Arc::new(Mutex::new(Vec::<(Instant, Vec<u8>)>::new()));
        let forwarder = {
            let sent = sent.clone();
            std::thread::spawn(move || {
                coalesce(rx, |bytes| {
                    sent.lock().unwrap().push((Instant::now(), bytes));
                    true
                })
            })
        };
        let start = Instant::now();
        tx.send(b"a".to_vec()).unwrap();
        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(sent.lock().unwrap().len(), 1, "a key's echo is not held back");
        for _ in 0..1000 {
            tx.send(vec![b'x'; 100]).unwrap();
        }
        drop(tx);
        forwarder.join().unwrap();
        let sent = sent.lock().unwrap();
        assert!(sent[0].0 - start < COALESCE_WINDOW);
        let total: usize = sent.iter().map(|(_, b)| b.len()).sum();
        assert_eq!(total, 1 + 100_000);
        // 100 kB in messages of at most 64 KiB, not a thousand
        assert!(sent.len() <= 4, "{} messages", sent.len());
        assert!(sent.iter().all(|(_, b)| b.len() <= MAX_COALESCED_BYTES + 100));
    }
}
