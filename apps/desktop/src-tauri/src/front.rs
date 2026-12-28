//! The main window and the host behind it (crates/plyfold-host): what the host tells the window, and the page's way to the host's
//! commands

use plyfold_core::themes::Theme;
use plyfold_host::{Reply, Sink, Window, dispatch, stream};
use serde::Deserialize as _;
use serde_json::Value;
use tauri::ipc::{Channel, Invoke, InvokeBody, InvokeError, JavaScriptChannelId, Response};
use tauri::{AppHandle, Emitter, Manager};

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

/// Handle `host` here and leave the rest to `commands`. Not a `#[tauri::command]`: an async one gets to its arguments on
/// another thread, where calls made in a row are no longer in order
pub(crate) fn with_host(commands: impl Fn(Invoke) -> bool + Send + Sync + 'static) -> impl Fn(Invoke) -> bool + Send + Sync + 'static {
    move |invoke| {
        if invoke.message.command() != HOST {
            return commands(invoke);
        }
        let Invoke { message, resolver, .. } = invoke;
        // Never a page in the browser pane, whatever the capabilities say
        if message.webview_ref().label() != "main" {
            resolver.reject("The host can only be called from the main window");
            return true;
        }
        let call = match message.payload() {
            InvokeBody::Json(call) => call,
            InvokeBody::Raw(_) => &Value::Null,
        };
        let Some(cmd) = call["cmd"].as_str() else {
            resolver.reject("No command was named");
            return true;
        };
        let host = message.webview_ref().state::<AppState>().host.clone();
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
