//! The main window and the host behind it (crates/plyfold-host): what the host tells the window, and the page's way to the host's
//! commands

use plyfold_core::themes::Theme;
use plyfold_host::{Reply, Sink, Window, dispatch, stream};
use serde::Deserialize as _;
use serde_json::Value;
use tauri::ipc::{Channel, Invoke, InvokeBody, InvokeError, JavaScriptChannelId, Response};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::{AppState, window_theme};

pub(crate) struct MainWindow(pub(crate) AppHandle);

impl Window for MainWindow {
    fn emit(&self, event: &str, payload: Value) {
        let _ = self.0.emit_to("main", event, payload);
    }

    fn page(&self, file: &str) -> Option<Vec<u8>> {
        self.0.asset_resolver().get(file.to_string()).map(|a| a.bytes)
    }

    fn theme_changed(&self, name: &str, plugin: Option<Theme>) {
        if let Some(window) = self.0.get_webview_window("main") {
            window_theme::apply(&window, name, plugin);
        }
    }

    fn session_renamed(&self, id: &str, title: &str) {
        if let Some(runtime) = self.0.try_state::<AppState>().and_then(|s| s.artifact.clone()) {
            runtime.sync_session_renamed(id, title);
        }
    }
}

/// The page's one way to the host's commands: `host`, with the command's name, its arguments, and a channel when it
/// reports while it runs
const HOST: &str = "host";

/// Handle `host` here and leave the rest to `commands`, for the app's own page only. Not a `#[tauri::command]`: an async one gets to its arguments on
/// another thread, where calls made in a row are no longer in order
pub(crate) fn with_host<R: Runtime>(commands: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        // Never a page in the browser pane, whatever the capabilities say
        if invoke.message.webview_ref().label() != "main" {
            invoke.resolver.reject("The app can only be called from the main window");
            return true;
        }
        if invoke.message.command() != HOST {
            return commands(invoke);
        }
        let Invoke { message, resolver, .. } = invoke;
        let call = match message.payload() {
            InvokeBody::Json(call) => call,
            InvokeBody::Raw(_) => &Value::Null,
        };
        let Some(cmd) = call["cmd"].as_str() else {
            resolver.reject("No command was named");
            return true;
        };
        // Not there when another Plyfold has the folder (lib.rs)
        let Some(host) = message.webview_ref().try_state::<AppState>().map(|state| state.host.clone()) else {
            resolver.reject("Plyfold is not open");
            return true;
        };
        let args = call["args"].clone();
        let output = match call.get("output").map(JavaScriptChannelId::deserialize) {
            Some(Err(error)) => {
                resolver.reject(error.to_string());
                return true;
            }
            Some(Ok(id)) => Some(id.channel_on::<_, Response>(message.webview())),
            None => None,
        };
        match output {
            Some(channel) => {
                let answer = stream(&host, cmd, args, sink(channel));
                resolver.respond_async(async move { answer.await.map(response).map_err(InvokeError) });
            }
            None => {
                let answer = dispatch(&host, cmd, args);
                resolver.respond_async(async move { answer.await.map(response).map_err(InvokeError) });
            }
        }
        true
    }
}

fn response(reply: Reply) -> Response {
    match reply {
        Reply::Json(text) => Response::new(text),
        Reply::Bytes(bytes) => Response::new(bytes),
    }
}

fn sink(channel: Channel<Response>) -> Sink {
    Sink::new(move |reply| channel.send(response(reply)).is_ok())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::path::Path;
    use std::sync::Arc;

    use plyfold_host::{COMMANDS, Host, HostOptions, NoWindow, STREAMS};
    use plyfold_profile::MemoryStore;
    use serde_json::json;
    use tauri::ipc::{CallbackFn, InvokeResponseBody};
    use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder, mock_context, noop_assets};
    use tauri::webview::InvokeRequest;

    use super::*;

    /// The commands registered in lib.rs
    fn registered() -> BTreeSet<&'static str> {
        let list = include_str!("lib.rs").split_once("generate_handler![").unwrap().1.split_once(']').unwrap().0;
        list.split(',').filter_map(|entry| entry.trim().rsplit("::").next()).filter(|name| !name.is_empty()).collect()
    }

    /// The names in one of ipc.ts's sets
    fn names_in(set: &str) -> BTreeSet<&'static str> {
        let ipc = include_str!("../../src/lib/ipc.ts");
        let list = ipc.split_once(&format!("const {set} = new Set([")).unwrap().1.split_once(']').unwrap().0;
        list.split('"').skip(1).step_by(2).collect()
    }

    fn sources(dir: &Path, found: &mut Vec<(String, String)>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.display().to_string();
            if path.is_dir() {
                sources(&path, found);
            } else if (name.ends_with(".ts") || name.ends_with(".tsx")) && !name.contains(".test.") {
                found.push((name, std::fs::read_to_string(&path).unwrap()));
            }
        }
    }

    /// The commands a file of the page calls: what is quoted in `invoke<…>("name"`, `invokeOn(pc, "name"`, … before the
    /// arguments. A call that names none gives ""
    fn calls(source: &str) -> Vec<String> {
        let mut found = Vec::new();
        for (at, _) in source.match_indices("invoke") {
            let word = |c: char| c.is_alphanumeric() || c == '_' || c == '"';
            if source[..at].ends_with(word) {
                continue;
            }
            let mut rest = &source[at + "invoke".len()..];
            rest = ["On", "Each"].iter().find_map(|end| rest.strip_prefix(end)).unwrap_or(rest);
            if rest.starts_with('<') {
                let mut depth = 0;
                let end = rest.char_indices().find(|(at, c)| {
                    depth += match c {
                        '<' => 1,
                        // Not the arrow of a function's type
                        '>' if !rest[..*at].ends_with('=') => -1,
                        _ => 0,
                    };
                    depth == 0
                });
                rest = &rest[end.unwrap().0 + 1..];
            }
            let Some(rest) = rest.strip_prefix('(') else { continue };
            let head = &rest[..rest.find(['{', ';', ')']).unwrap_or(rest.len())];
            let mut names: Vec<String> = head.split('"').skip(1).step_by(2).map(String::from).collect();
            if names.is_empty() {
                names.push(String::new());
            }
            found.append(&mut names);
        }
        found
    }

    #[test]
    fn finds_what_the_page_calls() {
        let source = r#"invoke("a"); invoke<Record<string, () => void>>("b", { x: "no" }); invokeOn<T>(pc, "c"); invokeEach("d", ids);
            invoke(on ? "e" : "f", {}); import { invoke } from "x"; reinvoke("no"); invoke(cmd, args)"#;
        assert_eq!(calls(source), ["a", "b", "c", "d", "e", "f", ""]);
    }

    #[test]
    fn every_command_the_page_calls_is_there() {
        let (registered, desktop) = (registered(), names_in("DESKTOP"));
        let host: BTreeSet<&str> = COMMANDS.iter().chain(STREAMS).copied().collect();
        assert_eq!(registered.intersection(&host).collect::<Vec<_>>(), Vec::<&&str>::new());

        let mut files = Vec::new();
        sources(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../src"), &mut files);
        let (mut called, mut direct) = (BTreeSet::new(), BTreeSet::new());
        for (file, source) in &files {
            // The one that passes them on, by whatever name it is given
            if file.ends_with("ipc.ts") {
                continue;
            }
            // Past ipc.ts, only what lib.rs registers answers
            let past = source.contains("@tauri-apps/api/core");
            for name in calls(source) {
                assert!(!name.is_empty(), "{file}: a call that names no command cannot be checked");
                let known = if past { registered.contains(name.as_str()) } else { desktop.contains(name.as_str()) || host.contains(name.as_str()) };
                assert!(known, "{file}: {name}");
                if past {
                    direct.insert(name)
                } else {
                    called.insert(name)
                };
            }
        }
        assert!(called.len() > 150, "found only {}", called.len());
        // ipc.ts knows each command of the app that goes through it
        let through: BTreeSet<&str> = registered.iter().copied().filter(|name| !direct.contains(*name)).collect();
        assert_eq!(through, desktop);
        // It calls this one itself, for the others
        let streams: BTreeSet<&str> = STREAMS.iter().copied().filter(|name| *name != "link_stream").collect();
        assert_eq!(names_in("STREAMS"), streams);
    }

    #[test]
    fn the_capabilities_are_for_the_apps_own_page_only() {
        // Without its windows, which a test does not open
        let mut context = crate::context();
        context.config_mut().app.windows.clear();
        let app = mock_builder().build(context).unwrap();
        let window = tauri::window::WindowBuilder::new(&app, "main").build().unwrap();
        let ask = |label: &str| {
            let page = tauri::webview::WebviewBuilder::new(label, Default::default());
            let webview = window.add_child(page, tauri::LogicalPosition::new(0, 0), tauri::LogicalSize::new(9, 9)).unwrap();
            let request = InvokeRequest {
                cmd: "plugin:app|version".into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" }.parse().unwrap(),
                body: InvokeBody::Json(json!({})),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            };
            let (tx, rx) = std::sync::mpsc::channel();
            webview.on_message(request, Box::new(move |_, _, response, _, _| tx.send(matches!(response, tauri::ipc::InvokeResponse::Ok(_))).unwrap()));
            rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap()
        };
        assert!(ask("main"));
        // The browser pane is another webview of the same window
        assert!(!ask("browser-1"));
    }

    #[test]
    fn the_app_answers_the_main_webview_only() {
        assert!(std::env::var_os("PLYFOLD_DATA_DIR").is_none(), "PLYFOLD_DATA_DIR would have the tests write to real sessions");
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.bin");
        std::fs::write(&file, [0u8, 255]).unwrap();
        let options =
            HostOptions { state_dir: dir.path().to_path_buf(), secrets: Arc::new(MemoryStore::default()), window: Arc::new(NoWindow), tauri: tauri::VERSION };
        let host = tauri::async_runtime::block_on(Host::open(options)).unwrap();
        let app = mock_builder()
            .manage(AppState { host, artifact: None })
            .invoke_handler(with_host(|invoke| {
                invoke.resolver.resolve("the app's own");
                true
            }))
            .build(mock_context(noop_assets()))
            .unwrap();
        let ask = |label: &str, cmd: &str, body: Value| {
            let window = app.get_webview_window(label).unwrap_or_else(|| tauri::WebviewWindowBuilder::new(&app, label, Default::default()).build().unwrap());
            let request = InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" }.parse().unwrap(),
                body: InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            };
            get_ipc_response(&window, request).map(|body| match body {
                InvokeResponseBody::Json(text) => json!(text),
                InvokeResponseBody::Raw(bytes) => json!(bytes),
            })
        };
        let list = json!({ "cmd": "list_sessions", "args": {} });
        assert_eq!(ask("main", "host", list.clone()), Ok(json!("[]")));
        let refused = Err(json!("The app can only be called from the main window"));
        assert_eq!(ask("browser-1", "host", list), refused);
        assert_eq!(ask("browser-1", "open_url", json!({ "url": "https://example.com" })), refused);
        assert_eq!(ask("main", "host", json!({ "cmd": "read_file_bytes", "args": { "path": file, "max": 9 } })), Ok(json!([0, 255])));
        assert_eq!(ask("main", "host", json!({ "cmd": "quit_now", "args": {} })), Err(json!("Command quit_now not found")));
        assert_eq!(ask("main", "host", json!({})), Err(json!("No command was named")));
        // With a channel, it is one of the commands that report
        let shell = json!({ "cmd": "start_shell", "args": { "session": "none", "command": "true" }, "output": "__CHANNEL__:7" });
        assert!(ask("main", "host", shell).unwrap_err().as_str().is_some_and(|error| !error.contains("not found: start_shell")));
        assert_eq!(ask("main", "host", json!({ "cmd": "list_sessions", "args": {}, "output": "x" })).map_err(|e| e.is_string()), Err(true));
        assert_eq!(ask("main", "quit_now", json!({})), Ok(json!("\"the app's own\"")));
    }
}
