//! Another computer's Plyfold in a window of this one: the side that is sitting here.
//!
//! Each linked computer gets a window of its own ("pc-<id>") with this app's page in it. What the page asks of the app
//! goes to the other computer through here (link_host.rs answers there), and what that computer's engine reports comes
//! back as this window's "engine" events. The token it gave us stays in the OS credential store and never reaches the page.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::header;
use base64::Engine as _;
use plyfold_profile::SecretStore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::ipc::{Channel, Response};
use tauri::{Emitter, Manager, State, Webview, WebviewWindowBuilder};
use tokio::sync::oneshot;

use crate::remote::{COMPUTER, COOKIE, random_hex, write_private};
use crate::{AppState, CmdResult, err};

const PREFIX: &str = "pc-";
const MAX_LINKS: usize = 16;
/// The other side sends at least an empty line every 15 s
const SILENCE: Duration = Duration::from_secs(40);
const RETRY: Duration = Duration::from_secs(3);

#[derive(Clone, Serialize, Deserialize)]
struct Link {
    id: String,
    name: String,
    /// `https://name.tailnet.ts.net`, without a slash at the end
    address: String,
}

pub(crate) struct Links {
    path: PathBuf,
    secrets: Arc<dyn SecretStore>,
    links: Mutex<Vec<Link>>,
    /// The engine feed of each open window, by its label
    feeds: Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>,
    client: Option<reqwest::Client>,
}

impl Links {
    pub(crate) fn new(data_dir: &Path, secrets: Arc<dyn SecretStore>) -> Self {
        let path = data_dir.join("links.json");
        let links = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        let _ = rustls::crypto::ring::default_provider().install_default();
        // No limit on the whole request: a turn's prompt or a git fetch takes as long as it takes. Never a proxy: it
        // would see the token's connection
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .tcp_keepalive(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .ok();
        Self { path, secrets, links: Mutex::new(links), feeds: Mutex::default(), client }
    }

    fn get(&self, id: &str) -> CmdResult<Link> {
        self.links.lock().unwrap().iter().find(|l| l.id == id).cloned().ok_or_else(|| "This computer is not linked".into())
    }

    /// The computer a window is for
    fn of(&self, window: &Webview) -> CmdResult<Link> {
        self.get(window.label().strip_prefix(PREFIX).ok_or("Not a linked computer's window")?)
    }

    fn request(&self, link: &Link, method: reqwest::Method, path: &str) -> CmdResult<reqwest::RequestBuilder> {
        let token = self.secrets.get(&account(&link.id)).map_err(err)?;
        Ok(self.plain(&link.address, method, path)?.header(header::COOKIE, format!("{COOKIE}={token}")))
    }

    fn plain(&self, address: &str, method: reqwest::Method, path: &str) -> CmdResult<reqwest::RequestBuilder> {
        let client = self.client.as_ref().ok_or("Could not set up the connection")?;
        Ok(client.request(method, format!("{address}{path}")).header(header::ORIGIN, address))
    }

    fn change(&self, edit: impl FnOnce(&mut Vec<Link>)) -> CmdResult<()> {
        let mut links = self.links.lock().unwrap();
        let mut next = links.clone();
        edit(&mut next);
        write_private(&self.path, &serde_json::to_vec_pretty(&next).map_err(err)?).map_err(err)?;
        *links = next;
        Ok(())
    }
}

fn account(id: &str) -> String {
    format!("link/{id}")
}

/// What was typed or pasted, as the address requests go to. HTTPS only, except to this computer itself while developing
fn address(typed: &str) -> Option<String> {
    let typed = typed.trim().trim_end_matches('/');
    if cfg!(debug_assertions)
        && let Some(port) = typed.strip_prefix("http://127.0.0.1:")
    {
        return port.parse::<u16>().ok().map(|p| format!("http://127.0.0.1:{p}"));
    }
    let host = typed.strip_prefix("https://").unwrap_or(typed).to_ascii_lowercase();
    let (name, port) = host.split_once(':').unwrap_or((&host, "443"));
    let plain = port.parse::<u16>().is_ok()
        && name.contains('.')
        && !name.starts_with('.')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'));
    plain.then(|| format!("https://{host}"))
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LinkState {
    Ready,
    /// Paired, but nobody there has approved it (or it was removed)
    Waiting,
    /// The two are not the same version
    Version(String),
    Unreachable,
}

#[derive(Deserialize)]
struct Hello {
    version: String,
    full: bool,
}

async fn hello(request: reqwest::RequestBuilder) -> LinkState {
    let Ok(reply) = request.timeout(Duration::from_secs(90)).send().await else { return LinkState::Unreachable };
    // A version from before linking answers "not found"
    if reply.status() == reqwest::StatusCode::NOT_FOUND {
        return LinkState::Version(String::new());
    }
    let body = reply.bytes().await.unwrap_or_default();
    match serde_json::from_slice::<Hello>(&body) {
        Ok(h) if h.version != env!("CARGO_PKG_VERSION") => LinkState::Version(h.version),
        Ok(h) if h.full => LinkState::Ready,
        Ok(_) => LinkState::Waiting,
        Err(_) => LinkState::Unreachable,
    }
}

fn from_main(window: &Webview) -> CmdResult<()> {
    if window.label() == "main" { Ok(()) } else { Err("Linking requires the main window".into()) }
}

#[derive(Serialize)]
pub(crate) struct LinkInfo {
    id: String,
    name: String,
    address: String,
}

impl From<Link> for LinkInfo {
    fn from(l: Link) -> Self {
        Self { id: l.id, name: l.name, address: l.address }
    }
}

#[tauri::command]
pub(crate) fn link_list(state: State<'_, AppState>) -> Vec<LinkInfo> {
    state.links.links.lock().unwrap().iter().cloned().map(LinkInfo::from).collect()
}

/// What this computer is called, for the other one's list of devices
pub(crate) async fn own_name() -> String {
    let output = tokio::process::Command::from(crate::platform::command("hostname")).stdin(std::process::Stdio::null()).output().await;
    let name = output.map(|o| String::from_utf8_lossy(&o.stdout).trim().trim_end_matches(".local").to_string()).unwrap_or_default();
    if name.is_empty() { "Computer".into() } else { name }
}

/// Pair with another computer by the code it shows. Someone there still has to approve it
#[tauri::command]
pub(crate) async fn link_add(window: Webview, state: State<'_, AppState>, address: String, code: String) -> CmdResult<LinkInfo> {
    from_main(&window)?;
    let links = &state.links;
    let address = self::address(&address).ok_or_else(|| {
        plyfold_i18n::tr!(
            "アドレスは https:// で始まる形で入力してください",
            "Enter an address that starts with https://",
            "请输入以 https:// 开头的地址",
            "Introduce una dirección que empiece por https://",
            "Digite um endereço que comece com https://",
            "Saisissez une adresse commençant par https://",
            "https://로 시작하는 주소를 입력하세요",
            "Введите адрес, начинающийся с https://"
        )
    })?;
    {
        let known = links.links.lock().unwrap();
        if known.len() >= MAX_LINKS || known.iter().any(|l| l.address == address) {
            return Err(plyfold_i18n::tr!(
                "このパソコンはすでに登録されています",
                "This computer is already linked",
                "这台电脑已经关联",
                "Este equipo ya está vinculado",
                "Este computador já está vinculado",
                "Cet ordinateur est déjà associé",
                "이미 연결된 컴퓨터입니다",
                "Этот компьютер уже привязан"
            ));
        }
    }
    match hello(links.plain(&address, reqwest::Method::GET, "/api/link/hello")?).await {
        LinkState::Version(theirs) => return Err(version_error(&theirs)),
        LinkState::Unreachable => return Err(unreachable_error()),
        LinkState::Ready | LinkState::Waiting => {}
    }
    let name = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(own_name().await);
    let reply = links
        .plain(&address, reqwest::Method::POST, "/api/pair")?
        .header(header::CONTENT_TYPE, "application/json")
        .header(COMPUTER, name)
        .body(json!({ "code": code.trim() }).to_string())
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|_| unreachable_error())?;
    let token = reply
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok()?.split(';').next()?.split_once('=').filter(|(name, _)| name.starts_with(COOKIE)).map(|(_, token)| token.to_string()))
        .filter(|t| reply.status().is_success() && !t.is_empty() && t.bytes().all(|b| b.is_ascii_hexdigit()));
    let Some(token) = token else {
        return Err(plyfold_i18n::tr!(
            "コードが違うか、期限が切れています。相手のパソコンで新しいコードを発行してください",
            "The code is wrong or has expired. Get a new one on the other computer",
            "验证码错误或已过期。请在另一台电脑上获取新的验证码",
            "El código es incorrecto o ha caducado. Obtén uno nuevo en el otro equipo",
            "O código está errado ou expirou. Gere um novo no outro computador",
            "Le code est incorrect ou a expiré. Obtenez-en un nouveau sur l'autre ordinateur",
            "코드가 틀렸거나 만료되었습니다. 다른 컴퓨터에서 새 코드를 발급하세요",
            "Код неверен или истёк. Получите новый на другом компьютере"
        ));
    };
    let host = address.split("://").nth(1).unwrap_or_default();
    let name = host.split(['.', ':']).next().filter(|n| *n != "127").unwrap_or(host).to_string();
    let link = Link { id: random_hex(8).map_err(err)?, name, address };
    links.secrets.set(&account(&link.id), &token).map_err(err)?;
    links.change(|all| all.push(link.clone()))?;
    Ok(link.into())
}

fn unreachable_error() -> String {
    plyfold_i18n::tr!(
        "接続できませんでした。相手のパソコンで Plyfold のリモートと Tailscale がオンになっているか確認してください",
        "Could not connect. Check that Remote in Plyfold and Tailscale are on at the other computer",
        "无法连接。请确认另一台电脑上的 Plyfold 远程功能和 Tailscale 已开启",
        "No se pudo conectar. Comprueba que Remote en Plyfold y Tailscale estén activados en el otro equipo",
        "Não foi possível conectar. Verifique se o Remote no Plyfold e o Tailscale estão ativados no outro computador",
        "Connexion impossible. Vérifiez que Remote dans Plyfold et Tailscale sont activés sur l'autre ordinateur",
        "연결할 수 없습니다. 다른 컴퓨터에서 Plyfold의 원격과 Tailscale이 켜져 있는지 확인하세요",
        "Не удалось подключиться. Проверьте, что на другом компьютере включены Remote в Plyfold и Tailscale"
    )
}

fn version_error(theirs: &str) -> String {
    let ours = env!("CARGO_PKG_VERSION");
    let theirs = if theirs.is_empty() { "—" } else { theirs };
    plyfold_i18n::tr!(
        "Plyfold のバージョンが違います（このパソコン: {ours}、相手: {theirs}）。両方を同じバージョンに更新してください",
        "The two run different versions of Plyfold (here: {ours}, there: {theirs}). Update both to the same one",
        "两台电脑的 Plyfold 版本不同（本机：{ours}，对方：{theirs}）。请更新到相同版本",
        "Las versiones de Plyfold son distintas (aquí: {ours}, allí: {theirs}). Actualiza ambas a la misma",
        "As versões do Plyfold são diferentes (aqui: {ours}, lá: {theirs}). Atualize ambas para a mesma",
        "Les versions de Plyfold diffèrent (ici : {ours}, là-bas : {theirs}). Mettez les deux à la même version",
        "Plyfold 버전이 다릅니다(이 컴퓨터: {ours}, 상대: {theirs}). 둘 다 같은 버전으로 업데이트하세요",
        "Версии Plyfold различаются (здесь: {ours}, там: {theirs}). Обновите обе до одной версии"
    )
}

#[tauri::command]
pub(crate) async fn link_state(state: State<'_, AppState>, id: String) -> CmdResult<LinkState> {
    let link = state.links.get(&id)?;
    Ok(hello(state.links.request(&link, reqwest::Method::GET, "/api/link/hello")?).await)
}

#[tauri::command]
pub(crate) async fn link_remove(window: Webview, state: State<'_, AppState>, id: String) -> CmdResult<()> {
    from_main(&window)?;
    let label = format!("{PREFIX}{id}");
    if let Some(open) = window.app_handle().get_webview_window(&label) {
        let _ = open.destroy();
    }
    state.links.closed(&label);
    state.links.change(|all| all.retain(|l| l.id != id))?;
    let _ = state.links.secrets.delete(&account(&id));
    Ok(())
}

/// Open the window of a linked computer, or bring it to the front.
/// Async: on Windows, making a window from a command that is not deadlocks
#[tauri::command]
pub(crate) async fn link_open(window: Webview, state: State<'_, AppState>, id: String) -> CmdResult<()> {
    from_main(&window)?;
    let link = state.links.get(&id)?;
    match hello(state.links.request(&link, reqwest::Method::GET, "/api/link/hello")?).await {
        LinkState::Ready => {}
        LinkState::Version(theirs) => return Err(version_error(&theirs)),
        LinkState::Unreachable => return Err(unreachable_error()),
        LinkState::Waiting => {
            return Err(plyfold_i18n::tr!(
                "相手のパソコンの「設定 → 連携」で、このパソコンを承認してください",
                "Approve this computer in Settings → Connections on the other one",
                "请在另一台电脑的“设置 → 连接”中批准这台电脑",
                "Aprueba este equipo en Ajustes → Conexiones del otro",
                "Aprove este computador em Configurações → Conexões do outro",
                "Approuvez cet ordinateur dans Réglages → Connexions sur l'autre",
                "다른 컴퓨터의 설정 → 연결에서 이 컴퓨터를 승인하세요",
                "Одобрите этот компьютер в разделе «Настройки → Подключения» на другом"
            ));
        }
    }
    let app = window.app_handle();
    let label = format!("{PREFIX}{id}");
    if let Some(open) = app.get_webview_window(&label) {
        let _ = open.unminimize();
        return open.set_focus().map_err(err);
    }
    // The same frame as the main window's on this OS
    let mut config = app.config().app.windows.first().cloned().ok_or("No window to copy")?;
    config.label = label;
    config.title = format!("{} — Plyfold", link.name);
    WebviewWindowBuilder::from_config(app, &config).map_err(err)?.initialization_script(page_setup(&link)).build().map_err(err)?;
    Ok(())
}

/// Runs before the page: says whose window it is, and keeps what the page stores (layout, drafts) apart from the
/// other windows', which share the page's origin
fn page_setup(link: &Link) -> String {
    let pc = json!({ "id": link.id, "name": link.name });
    format!(
        r#"(() => {{
  if (window.top !== window) return;
  const pc = {pc};
  Object.defineProperty(window, "__PLYFOLD_PC__", {{ value: Object.freeze(pc) }});
  const all = window.localStorage;
  const prefix = "pc:" + pc.id + ":";
  const own = () => Object.keys(all).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  // The look is this computer's, whichever computer the window is for
  const key = (k) => (String(k) === "plyfold.theme" ? "plyfold.theme" : prefix + k);
  const storage = {{
    getItem: (k) => all.getItem(key(k)),
    setItem: (k, v) => all.setItem(key(k), v),
    removeItem: (k) => all.removeItem(key(k)),
    clear: () => own().forEach((k) => all.removeItem(prefix + k)),
    key: (i) => own()[i] ?? null,
    get length() {{ return own().length; }},
  }};
  Object.defineProperty(window, "localStorage", {{ value: storage }});
}})();"#
    )
}

/// Ask the other computer to run a command, as this window's page would ask its own app
#[tauri::command]
pub(crate) async fn link_invoke(window: Webview, state: State<'_, AppState>, cmd: String, args: Value) -> Result<Response, Value> {
    let link = state.links.of(&window)?;
    let reply = call(&state.links, &link, "/api/link/invoke", &cmd, &args).await?;
    let json = reply.headers().get(header::CONTENT_TYPE).is_some_and(|t| t.as_bytes().starts_with(b"application/json"));
    let status = reply.status();
    let body = reply.bytes().await.map_err(|_| unreachable_error())?;
    match status.as_u16() {
        200 if json => Ok(Response::new(String::from_utf8_lossy(&body).into_owned())),
        200 => Ok(Response::new(body.to_vec())),
        422 => Err(serde_json::from_slice(&body).unwrap_or_else(|_| "Failed".into())),
        code => Err(refused(code).into()),
    }
}

async fn call(links: &Links, link: &Link, path: &str, cmd: &str, args: &Value) -> CmdResult<reqwest::Response> {
    links
        .request(link, reqwest::Method::POST, path)?
        .header(header::CONTENT_TYPE, "application/json")
        .body(json!({ "cmd": cmd, "args": args }).to_string())
        .send()
        .await
        .map_err(|_| unreachable_error())
}

fn refused(status: u16) -> String {
    match status {
        401 | 403 => plyfold_i18n::tr!(
            "相手のパソコンで、このパソコンの承認が取り消されています",
            "This computer is no longer approved on the other one",
            "另一台电脑已取消对这台电脑的批准",
            "Este equipo ya no está aprobado en el otro",
            "Este computador não está mais aprovado no outro",
            "Cet ordinateur n'est plus approuvé sur l'autre",
            "다른 컴퓨터에서 이 컴퓨터의 승인이 취소되었습니다",
            "Этот компьютер больше не одобрен на другом"
        ),
        404 => plyfold_i18n::tr!(
            "この操作は、相手のパソコンで直接行ってください",
            "Do this on the other computer itself",
            "请在另一台电脑上直接执行此操作",
            "Haz esto directamente en el otro equipo",
            "Faça isto diretamente no outro computador",
            "Faites-le directement sur l'autre ordinateur",
            "이 작업은 다른 컴퓨터에서 직접 하세요",
            "Сделайте это на самом другом компьютере"
        ),
        502..=504 => unreachable_error(),
        code => format!("HTTP {code}"),
    }
}

/// The lines of a reply, whole ones only
struct Lines {
    reply: reqwest::Response,
    rest: Vec<u8>,
}

impl Lines {
    /// None: it ended, or said nothing for `limit`
    async fn next(&mut self, limit: Option<Duration>) -> Option<Vec<u8>> {
        loop {
            if let Some(end) = self.rest.iter().position(|b| *b == b'\n') {
                let mut line: Vec<u8> = self.rest.drain(..=end).collect();
                line.pop();
                return Some(line);
            }
            let chunk = match limit {
                Some(limit) => tokio::time::timeout(limit, self.reply.chunk()).await.ok()?,
                None => self.reply.chunk().await,
            };
            self.rest.extend_from_slice(&chunk.ok()??);
        }
    }
}

/// A command that reports while it runs: `output` gets what it sends, and the call returns what it returned. What it
/// left running there (a terminal) ends when this stream does
#[tauri::command]
pub(crate) async fn link_stream(window: Webview, state: State<'_, AppState>, cmd: String, args: Value, output: Channel<Response>) -> Result<Value, Value> {
    let link = state.links.of(&window)?;
    let reply = call(&state.links, &link, "/api/link/stream", &cmd, &args).await?;
    if !reply.status().is_success() {
        return Err(refused(reply.status().as_u16()).into());
    }
    let (tx, rx) = oneshot::channel();
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    let bytes = cmd == "start_terminal";
    tauri::async_runtime::spawn(async move {
        let mut lines = Lines { reply, rest: Vec::new() };
        let mut tx = Some(tx);
        // Looked at now and then, so a closed window does not leave its terminals running
        while let Some(line) = loop {
            match tokio::time::timeout(Duration::from_secs(5), lines.next(None)).await {
                Ok(line) => break line,
                Err(_) if app.get_webview_window(&label).is_some() => {}
                Err(_) => break None,
            }
        } {
            let Ok(mut value) = serde_json::from_slice::<Value>(&line) else { continue };
            let sent = if let Some(b) = value["b"].as_str() {
                output.send(Response::new(base64::engine::general_purpose::STANDARD.decode(b).unwrap_or_default()))
            } else if value.get("c").is_some() {
                output.send(Response::new(value["c"].to_string()))
            } else {
                let result = if value.get("e").is_some() { Err(value["e"].take()) } else { Ok(value["r"].take()) };
                if let Some(tx) = tx.take() {
                    let _ = tx.send(result);
                }
                continue;
            };
            if sent.is_err() {
                return;
            }
        }
        // The connection went: nothing more comes from that terminal
        if bytes {
            let _ = output.send(Response::new(Vec::new()));
        }
    });
    rx.await.unwrap_or_else(|_| Err(unreachable_error().into()))
}

/// Pass the other computer's engine events on to this window for as long as it is open. Each connection starts with
/// "link" true and ends with "link" false; after a gap the page reads everything anew
#[tauri::command]
pub(crate) fn link_events(window: Webview, state: State<'_, AppState>) -> CmdResult<()> {
    let link = state.links.of(&window)?;
    let label = window.label().to_string();
    let app = window.app_handle().clone();
    let feed = tauri::async_runtime::spawn({
        let label = label.clone();
        async move {
            while app.get_webview_window(&label).is_some() {
                let request = app.state::<AppState>().links.request(&link, reqwest::Method::GET, "/api/link/events");
                let reply = match request {
                    Ok(r) => tokio::time::timeout(SILENCE, r.send()).await.ok().and_then(Result::ok),
                    Err(_) => None,
                };
                if let Some(reply) = reply.filter(|r| r.status().is_success()) {
                    let _ = app.emit_to(label.as_str(), "link", true);
                    let mut lines = Lines { reply, rest: Vec::new() };
                    while let Some(line) = lines.next(Some(SILENCE)).await {
                        if let Ok(event) = serde_json::from_slice::<Value>(&line) {
                            let _ = app.emit_to(label.as_str(), "engine", event);
                        }
                    }
                }
                let _ = app.emit_to(label.as_str(), "link", false);
                tokio::time::sleep(RETRY).await;
            }
        }
    });
    if let Some(old) = state.links.feeds.lock().unwrap().insert(label, feed) {
        old.abort();
    }
    Ok(())
}

impl Links {
    /// A window closed: stop its feed
    pub(crate) fn closed(&self, label: &str) {
        if let Some(feed) = self.feeds.lock().unwrap().remove(label) {
            feed.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_is_https_and_nothing_but_a_host() {
        assert_eq!(address(" https://pc.tail1.ts.net/ ").as_deref(), Some("https://pc.tail1.ts.net"));
        assert_eq!(address("pc.tail1.ts.net:8443/").as_deref(), Some("https://pc.tail1.ts.net:8443"));
        assert_eq!(address("PC.tail1.ts.net").as_deref(), Some("https://pc.tail1.ts.net"));
        for bad in ["", "pc", "http://pc.tail1.ts.net", "https://a@b.ts.net", "https://pc.ts.net/x", "https://pc.ts.net?x", "file:///etc", ".ts.net"] {
            assert_eq!(address(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_name_cannot_break_out_of_the_page_setup() {
        let link = Link { id: "a1".into(), name: "x\"; alert(1); \"\\".into(), address: String::new() };
        assert!(page_setup(&link).contains(r#""name":"x\"; alert(1); \"\\""#));
    }
}
