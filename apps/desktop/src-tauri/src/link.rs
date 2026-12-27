//! This person's other computers: the side that works on one of them.
//!
//! A linked computer's sessions are shown in this window beside its own. What the page asks about them goes to that
//! computer through here (link_host.rs answers there), and what its engine reports comes back as "link-engine" events.
//! Linking goes both ways: once someone at the other computer approved, each can work on the other, and removing it on
//! one side removes it on both. The tokens stay in the OS credential store and never reach the page.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::header;
use base64::Engine as _;
use plyfold_core::delegate::DelegateResult;
use plyfold_core::errand::{Elsewhere, ElsewhereError, Errand, ErrandEnd, Place, Reply};
use plyfold_profile::SecretStore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::oneshot;

use crate::link_host::ErrandCall;
use crate::remote::{COMPUTER, COOKIE, Devices, Remote, random_hex, write_private};
use crate::{AppState, CmdResult, err};

const MAX_LINKS: usize = 16;
/// Says which version asks, and which refused: the two work together only as the same one (link_host.rs)
pub(crate) const VERSION: &str = "x-plyfold-version";
/// The other side sends at least an empty line every 15 s
const SILENCE: Duration = Duration::from_secs(40);
const RETRY: Duration = Duration::from_secs(3);

#[derive(Clone, Serialize, Deserialize)]
struct Link {
    id: String,
    name: String,
    /// `https://name.tailnet.ts.net`, without a slash at the end
    address: String,
    /// The other computer's place in this one's list of devices
    device: String,
    /// It asked to be linked, and nobody here has approved it
    #[serde(default)]
    pending: bool,
}

pub(crate) struct Links {
    path: PathBuf,
    secrets: Arc<dyn SecretStore>,
    links: Mutex<Vec<Link>>,
    /// False when links.json is there but could not be read: which devices are linked is then not known
    readable: bool,
    /// The engine feed of each linked computer, by the link's id
    feeds: Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>,
    client: Option<reqwest::Client>,
}

impl Links {
    pub(crate) fn new(data_dir: &Path, secrets: Arc<dyn SecretStore>) -> Self {
        let path = data_dir.join("links.json");
        let links: Option<Vec<Link>> = match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).ok(),
            Err(error) => (error.kind() == std::io::ErrorKind::NotFound).then(Vec::new),
        };
        // No limit on the whole request: a turn's prompt or a git fetch takes as long as it takes. Never a proxy: it
        // would see the token's connection
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .tcp_keepalive(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .ok();
        Self { path, secrets, readable: links.is_some(), links: Mutex::new(links.unwrap_or_default()), feeds: Mutex::default(), client }
    }

    fn get(&self, id: &str) -> CmdResult<Link> {
        self.links.lock().unwrap().iter().find(|l| l.id == id).cloned().ok_or_else(|| "This computer is not linked".into())
    }

    fn request(&self, link: &Link, method: reqwest::Method, path: &str) -> CmdResult<reqwest::RequestBuilder> {
        if link.pending {
            return Err("This computer is not approved".into());
        }
        self.signed(link, method, path)
    }

    fn signed(&self, link: &Link, method: reqwest::Method, path: &str) -> CmdResult<reqwest::RequestBuilder> {
        let cookie = self.secrets.get(&account(&link.id)).map_err(err)?;
        Ok(self.plain(&link.address, method, path)?.header(header::COOKIE, cookie))
    }

    fn plain(&self, address: &str, method: reqwest::Method, path: &str) -> CmdResult<reqwest::RequestBuilder> {
        let client = self.client.as_ref().ok_or("Could not set up the connection")?;
        Ok(client.request(method, format!("{address}{path}")).header(header::ORIGIN, address).header(VERSION, env!("CARGO_PKG_VERSION")))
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
    let (name, port) = host.split_once(':').map_or((host.as_str(), None), |(name, port)| (name, Some(port)));
    let plain = name.contains('.') && !name.starts_with('.') && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'));
    let port_ok = port.is_none_or(|p| p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u16>().is_ok_and(|p| p != 0));
    (plain && port_ok).then(|| format!("https://{host}"))
}

/// The computer's name in the network
fn name_of(address: &str) -> String {
    let host = address.split("://").nth(1).unwrap_or_default();
    host.split(['.', ':']).next().filter(|n| *n != "127").unwrap_or(host).to_string()
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum LinkState {
    Ready,
    /// Paired, but nobody there has approved it (or it was removed)
    Waiting,
    /// The two are not the same version: theirs, and whether this one is the older
    Version {
        theirs: String,
        update_here: bool,
    },
    Unreachable,
}

#[derive(Deserialize)]
struct Hello {
    version: String,
    full: bool,
}

/// Whether version `a` came before `b` ("0.9.1" before "0.10.0")
fn older(a: &str, b: &str) -> bool {
    let parts = |v: &str| v.split(['.', '-', '+']).take(3).map(|n| n.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    parts(a) < parts(b)
}

async fn hello(request: reqwest::RequestBuilder) -> LinkState {
    let Ok(reply) = request.timeout(Duration::from_secs(90)).send().await else { return LinkState::Unreachable };
    // A version from before linking answers "not found"
    if reply.status() == reqwest::StatusCode::NOT_FOUND {
        return LinkState::Version { theirs: String::new(), update_here: false };
    }
    let body = reply.bytes().await.unwrap_or_default();
    match serde_json::from_slice::<Hello>(&body) {
        Ok(h) if h.version != env!("CARGO_PKG_VERSION") => LinkState::Version { update_here: older(env!("CARGO_PKG_VERSION"), &h.version), theirs: h.version },
        Ok(h) if h.full => LinkState::Ready,
        Ok(_) => LinkState::Waiting,
        Err(_) => LinkState::Unreachable,
    }
}

#[derive(Serialize)]
pub(crate) struct LinkInfo {
    id: String,
    name: String,
    address: String,
    device: String,
    pending: bool,
}

impl From<Link> for LinkInfo {
    fn from(l: Link) -> Self {
        Self { id: l.id, name: l.name, address: l.address, device: l.device, pending: l.pending }
    }
}

#[tauri::command]
pub(crate) fn link_list(state: State<'_, AppState>) -> Vec<LinkInfo> {
    state.links.links.lock().unwrap().iter().cloned().map(LinkInfo::from).collect()
}

#[derive(Serialize)]
pub(crate) struct Found {
    address: String,
    name: String,
    /// "waiting" when it can be linked: nobody has approved this computer there yet
    state: LinkState,
}

/// The person's other computers that are on in their network and not linked yet, and whether Plyfold answers there
#[tauri::command]
pub(crate) async fn link_found(state: State<'_, AppState>) -> CmdResult<Vec<Found>> {
    let status = crate::remote_serve::json(&["status", "--json"]).await.unwrap_or_default();
    let known: Vec<String> = state.links.links.lock().unwrap().iter().map(|l| l.address.clone()).collect();
    let hosts = crate::remote::peers(&status).into_iter().filter_map(|p| Some(p["host"].as_str()?.to_string()));
    let mut asked = tokio::task::JoinSet::new();
    for (i, host) in hosts.take(MAX_LINKS).enumerate() {
        // The ports Remote is served on (remote_serve.rs)
        let addresses = [format!("https://{host}"), format!("https://{host}:8443"), format!("https://{host}:10443")];
        if addresses.iter().any(|a| known.contains(a)) {
            continue;
        }
        let requests: Vec<_> =
            addresses.into_iter().filter_map(|a| state.links.plain(&a, reqwest::Method::GET, "/api/link/hello").ok().map(|r| (a, r))).collect();
        asked.spawn(async move {
            let mut found = Found { address: format!("https://{host}"), name: name_of(&format!("https://{host}")), state: LinkState::Unreachable };
            for (address, request) in requests {
                match tokio::time::timeout(FIND_WAIT, hello(request)).await.unwrap_or(LinkState::Unreachable) {
                    LinkState::Unreachable => {}
                    // Any other web server answers so too
                    LinkState::Version { theirs, .. } if theirs.is_empty() => {}
                    state => {
                        (found.address, found.state) = (address, state);
                        break;
                    }
                }
            }
            (i, found)
        });
    }
    let mut found = Vec::new();
    while let Some(one) = asked.join_next().await {
        found.extend(one.ok());
    }
    found.sort_by_key(|(i, _)| *i);
    Ok(found.into_iter().map(|(_, f)| f).collect())
}

/// What this computer is called, for the other one's list of devices
async fn own_name() -> String {
    let output = tokio::process::Command::from(crate::platform::command("hostname")).stdin(std::process::Stdio::null()).output().await;
    let name = output.map(|o| String::from_utf8_lossy(&o.stdout).trim().trim_end_matches(".local").to_string()).unwrap_or_default();
    if name.is_empty() { "Computer".into() } else { name }
}

/// Link with another computer by the code it shows. Someone there still has to approve it. It may then work here too: that
/// is what whoever adds it here agrees to
#[tauri::command]
pub(crate) async fn link_add(app: AppHandle, state: State<'_, AppState>, address: String, code: String) -> CmdResult<LinkInfo> {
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
        LinkState::Version { theirs, .. } => return Err(version_error(&theirs)),
        LinkState::Unreachable => return Err(unreachable_error()),
        LinkState::Ready | LinkState::Waiting => {}
    }
    let Some(own) = state.remote.own_address().await else {
        return Err(plyfold_i18n::tr!(
            "先に、このパソコンのリモートをオンにして準備が終わるまで待ってください",
            "First turn on Remote on this computer and wait until it is ready",
            "请先开启这台电脑的远程功能，并等待准备完成",
            "Primero activa Remote en este equipo y espera a que esté listo",
            "Primeiro ative o Remote neste computador e aguarde até ficar pronto",
            "Activez d'abord Remote sur cet ordinateur et attendez qu'il soit prêt",
            "먼저 이 컴퓨터의 원격을 켜고 준비될 때까지 기다리세요",
            "Сначала включите Remote на этом компьютере и дождитесь готовности"
        ));
    };
    let name = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(own_name().await);
    let link = links.join(&state.remote.devices, address.clone(), async |back| pair(links, &address, code.trim(), &name, &own, back).await).await?;
    follow(&app, &link);
    Ok(link.into())
}

/// Hand in the code, and with it the way back: this computer's address and what the other one shows to get in. Returns
/// the cookie that gets this one in there
async fn pair(links: &Links, address: &str, code: &str, name: &str, own: &str, back: &str) -> CmdResult<String> {
    let reply = links
        .plain(address, reqwest::Method::POST, "/api/pair")?
        .header(header::CONTENT_TYPE, "application/json")
        .header(COMPUTER, name)
        .body(json!({ "code": code, "back": { "address": own, "cookie": back } }).to_string())
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|_| unreachable_error())?;
    let cookie = reply
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok()?.split(';').next().map(str::to_string))
        .filter(|c| reply.status().is_success() && is_cookie(c));
    let Some(cookie) = cookie else {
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
    Ok(cookie)
}

fn is_cookie(cookie: &str) -> bool {
    let Some((name, token)) = cookie.split_once('=') else { return false };
    let plain = name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    name.starts_with(COOKIE) && plain && token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())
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

/// Unlink on both sides. A computer that does not answer finds out when it next asks
#[tauri::command]
pub(crate) async fn link_remove(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    let link = state.links.get(&id)?;
    // Also when it is refused here before it was ever approved: the person there is waiting for an answer
    if let Ok(request) = state.links.signed(&link, reqwest::Method::POST, "/api/link/leave") {
        let _ = request.timeout(Duration::from_secs(10)).send().await;
    }
    state.links.drop_device(&link.device)?;
    state.remote.forget(&link.device).map_err(err)
}

/// Ask a linked computer to run a command, as the page would ask this app
#[tauri::command]
pub(crate) async fn link_invoke(state: State<'_, AppState>, pc: String, cmd: String, args: Value) -> Result<Response, Value> {
    let link = state.links.get(&pc)?;
    let reply = call(&state.links, &link, "/api/link/invoke", &cmd, &args).await?;
    let json = reply.headers().get(header::CONTENT_TYPE).is_some_and(|t| t.as_bytes().starts_with(b"application/json"));
    let status = reply.status();
    let theirs = version_of(&reply);
    let body = reply.bytes().await.map_err(|_| unreachable_error())?;
    match status.as_u16() {
        200 if json => Ok(Response::new(String::from_utf8_lossy(&body).into_owned())),
        200 => Ok(Response::new(body.to_vec())),
        422 => Err(serde_json::from_slice(&body).unwrap_or_else(|_| "Failed".into())),
        code => Err(refused(code, &theirs).into()),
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

/// Work sent to a linked computer by naming one of its profiles (plyfold_core::errand)
pub(crate) struct Way(pub(crate) AppHandle);

const FIND_WAIT: Duration = Duration::from_secs(5);
const ERRAND_WAIT: Duration = Duration::from_secs(120);

/// Ask a linked computer about work sent there
async fn errand<T: serde::de::DeserializeOwned>(app: &AppHandle, pc: &str, call: &ErrandCall) -> Result<T, ElsewhereError> {
    let state = app.state::<AppState>();
    let link = state.links.get(pc).map_err(ElsewhereError::Refused)?;
    let request = state.links.request(&link, reqwest::Method::POST, "/api/link/errand").map_err(ElsewhereError::Refused)?;
    let body = serde_json::to_string(call).map_err(|e| ElsewhereError::Refused(e.to_string()))?;
    let reply = request.header(header::CONTENT_TYPE, "application/json").body(body).timeout(ERRAND_WAIT).send().await;
    let reply = reply.map_err(|e| {
        // It never got there: not the same as no answer, after which the work may have started
        if e.is_connect() && matches!(call, ErrandCall::Start(_)) {
            ElsewhereError::Refused(unreachable_error())
        } else {
            ElsewhereError::Unreachable(unreachable_error())
        }
    })?;
    let status = reply.status().as_u16();
    let theirs = version_of(&reply);
    let body = reply.bytes().await.map_err(|_| ElsewhereError::Unreachable(unreachable_error()))?;
    match status {
        200 => serde_json::from_slice(&body).map_err(|e| ElsewhereError::Refused(e.to_string())),
        422 => Err(ElsewhereError::Refused(serde_json::from_slice(&body).unwrap_or_else(|_| "Failed".into()))),
        502..=504 => Err(ElsewhereError::Unreachable(unreachable_error())),
        // One was updated while the work went on: the answer waits until the other is too
        426 if matches!(call, ErrandCall::Ended { .. }) => Err(ElsewhereError::Unreachable(version_error(&theirs))),
        code => Err(ElsewhereError::Refused(refused(code, &theirs))),
    }
}

impl Elsewhere for Way {
    fn start(&self, computer: &str, work: Errand) -> Reply<DelegateResult> {
        let (app, pc) = (self.0.clone(), computer.to_string());
        Box::pin(async move { errand(&app, &pc, &ErrandCall::Start(work)).await })
    }

    fn ended(&self, computer: &str, session: &str) -> Reply<Option<ErrandEnd>> {
        let (app, pc, session) = (self.0.clone(), computer.to_string(), session.to_string());
        Box::pin(async move { errand(&app, &pc, &ErrandCall::Ended { session }).await })
    }

    /// As the page marks it (lib/computerMark.ts)
    fn known_as(&self, computer: &str, session: &str) -> String {
        format!("pc-{computer}!{session}")
    }
}

/// The person named a linked computer's profile in a message of session `from`: find where the work can be done there, and
/// give the handle its agent hands it over with
pub(crate) async fn grant(app: &AppHandle, from: &str, pc: &str, profile: &str) -> CmdResult<String> {
    let state = app.state::<AppState>();
    let link = state.links.get(pc)?;
    let repo = state.engine.store().get_session(from).map_err(err)?.repo_path.ok_or("Not in a repository")?;
    let folder = Path::new(&repo).file_name().unwrap_or_default().to_string_lossy().into_owned();
    let origin = tauri::async_runtime::spawn_blocking(move || plyfold_worktree::origin_key(Path::new(&repo))).await.map_err(err)?;
    let (agent, repo): (String, String) = errand(app, pc, &ErrandCall::Place { profile: profile.into(), origin, folder }).await.map_err(|e| match e {
        ElsewhereError::Unreachable(text) | ElsewhereError::Refused(text) => format!("{}: {text}", link.name),
    })?;
    let place = Place { computer: link.id, computer_name: link.name, profile: profile.into(), agent, repo };
    state.engine.grant_errand(from, place).map_err(err)
}

fn version_of(reply: &reqwest::Response) -> String {
    reply.headers().get(VERSION).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string()
}

fn refused(status: u16, theirs: &str) -> String {
    match status {
        426 => version_error(theirs),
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
pub(crate) async fn link_stream(
    app: AppHandle,
    state: State<'_, AppState>,
    pc: String,
    cmd: String,
    args: Value,
    output: Channel<Response>,
) -> Result<Value, Value> {
    let link = state.links.get(&pc)?;
    let reply = call(&state.links, &link, "/api/link/stream", &cmd, &args).await?;
    if !reply.status().is_success() {
        return Err(refused(reply.status().as_u16(), &version_of(&reply)).into());
    }
    let (tx, rx) = oneshot::channel();
    tauri::async_runtime::spawn(async move {
        let mut lines = Lines { reply, rest: Vec::new() };
        let mut tx = Some(tx);
        let mut ended = false;
        // Looked at now and then, so an unlinked computer's terminals end
        while let Some(line) = loop {
            match tokio::time::timeout(Duration::from_secs(5), lines.next(None)).await {
                Ok(line) => break line,
                Err(_) if app.state::<AppState>().links.get(&pc).is_ok() => {}
                Err(_) => break None,
            }
        } {
            let Ok(mut value) = serde_json::from_slice::<Value>(&line) else { continue };
            // An empty piece ends a terminal, "exit" a command. Leaving then closes the stream there too
            ended |= value["b"] == "" || value["c"]["kind"] == "exit";
            let sent = if let Some(b) = value["b"].as_str() {
                output.send(Response::new(base64::engine::general_purpose::STANDARD.decode(b).unwrap_or_default()))
            } else if value.get("c").is_some() {
                output.send(Response::new(value["c"].to_string()))
            } else {
                let result = if value.get("e").is_some() { Err(value["e"].take()) } else { Ok(value["r"].take()) };
                if let Some(tx) = tx.take() {
                    let _ = tx.send(result);
                }
                if ended {
                    return;
                }
                continue;
            };
            if sent.is_err() {
                return;
            }
            if ended && tx.is_none() {
                return;
            }
        }
        // The connection went, and with it what ran on it
        let lost = plyfold_i18n::tr!(
            "相手のパソコンとの接続が切れたため、終了しました",
            "Ended because the connection to the other computer was lost",
            "与另一台电脑的连接已断开，已结束",
            "Terminó porque se perdió la conexión con el otro equipo",
            "Encerrado porque a conexão com o outro computador foi perdida",
            "Terminé, car la connexion à l'autre ordinateur a été perdue",
            "다른 컴퓨터와의 연결이 끊겨 종료되었습니다",
            "Завершено: соединение с другим компьютером потеряно"
        );
        if cmd == "start_terminal" {
            let _ = output.send(Response::new(format!("\r\n{lost}\r\n").into_bytes()));
            let _ = output.send(Response::new(Vec::new()));
        } else if cmd == "start_shell" {
            let _ = output.send(Response::new(json!({ "kind": "output", "data": format!("\n{lost}\n") }).to_string()));
            let _ = output.send(Response::new(json!({ "kind": "exit", "code": null, "truncated": false }).to_string()));
        }
    });
    rx.await.unwrap_or_else(|_| Err(unreachable_error().into()))
}

#[derive(Clone, Serialize)]
struct Connected {
    pc: String,
    connected: bool,
}

#[derive(Clone, Serialize)]
struct Reported {
    pc: String,
    event: Value,
}

/// Follow every linked computer, from the start of the app
#[tauri::command]
pub(crate) fn link_follow(app: AppHandle, state: State<'_, AppState>) {
    let links: Vec<Link> = state.links.links.lock().unwrap().iter().filter(|l| !l.pending).cloned().collect();
    for link in links {
        follow(&app, &link);
    }
}

/// Pass a linked computer's engine events on to the page for as long as it is linked. Each connection starts with "link"
/// true and ends with "link" false; after a gap the page reads that computer's sessions anew
fn follow(app: &AppHandle, link: &Link) {
    let (id, app) = (link.id.clone(), app.clone());
    let feed = tauri::async_runtime::spawn({
        let (id, app) = (id.clone(), app.clone());
        async move {
            loop {
                let state = app.state::<AppState>();
                let Ok(link) = state.links.get(&id) else { return };
                let reply = match state.links.request(&link, reqwest::Method::GET, "/api/link/events") {
                    Ok(r) => tokio::time::timeout(SILENCE, r.send()).await.ok().and_then(Result::ok),
                    Err(_) => None,
                };
                if let Some(reply) = reply.filter(|r| r.status().is_success()) {
                    let _ = app.emit_to("main", "link", Connected { pc: id.clone(), connected: true });
                    let mut lines = Lines { reply, rest: Vec::new() };
                    while let Some(line) = lines.next(Some(SILENCE)).await {
                        if let Ok(event) = serde_json::from_slice::<Value>(&line) {
                            let _ = app.emit_to("main", "link-engine", Reported { pc: id.clone(), event });
                        }
                    }
                }
                let _ = app.emit_to("main", "link", Connected { pc: id.clone(), connected: false });
                tokio::time::sleep(RETRY).await;
            }
        }
    });
    if let Some(old) = app.state::<AppState>().links.feeds.lock().unwrap().insert(id, feed) {
        old.abort();
    }
}

/// Tell the page that the list of linked computers is another one
fn changed(app: &AppHandle) {
    let _ = app.emit_to("main", "links", ());
}

/// Another computer paired and gave the way back. Nothing is asked of it until someone here approves
pub(crate) fn offered(app: &AppHandle, device: &str, back: &Back) -> CmdResult<()> {
    let links = &app.state::<AppState>().links;
    let address = address(&back.address).filter(|_| is_cookie(&back.cookie)).ok_or("Not an address of a computer")?;
    if links.links.lock().unwrap().len() >= MAX_LINKS {
        return Err("Too many computers".into());
    }
    let link = Link { id: random_hex(8).map_err(err)?, name: name_of(&address), address, device: device.into(), pending: true };
    links.secrets.set(&account(&link.id), &back.cookie).map_err(err)?;
    links.change(|all| all.push(link))?;
    changed(app);
    Ok(())
}

/// Someone here let the computer in: from now on it goes both ways
pub(crate) fn approved(app: &AppHandle, device: &str) -> CmdResult<()> {
    let links = &app.state::<AppState>().links;
    links.change(|all| all.iter_mut().filter(|l| l.device == device).for_each(|l| l.pending = false))?;
    let link = links.links.lock().unwrap().iter().find(|l| l.device == device).cloned();
    if let Some(link) = link {
        follow(app, &link);
    }
    changed(app);
    Ok(())
}

/// The other computer unlinked this one
pub(crate) fn left(app: &AppHandle, remote: &Remote, device: &str) -> CmdResult<()> {
    app.state::<AppState>().links.drop_device(device)?;
    remote.forget(device).map_err(err)?;
    changed(app);
    Ok(())
}

/// The way back that comes with a pairing code
#[derive(Deserialize)]
pub(crate) struct Back {
    address: String,
    cookie: String,
}

impl Links {
    /// Link with the computer at `address`. `pair` gives it the cookie it will show here and returns the one it gives out.
    /// Its cookie works only once the link is saved, and whatever fails before that leaves nothing behind
    async fn join(&self, devices: &Devices, address: String, pair: impl AsyncFnOnce(&str) -> CmdResult<String>) -> CmdResult<Link> {
        let name = name_of(&address);
        let (device, back) = devices.add_linking(name.clone())?;
        let made = async {
            let cookie = pair(&back).await?;
            let link = Link { id: random_hex(8).map_err(err)?, name, address, device: device.clone(), pending: false };
            let saved = self.secrets.set(&account(&link.id), &cookie).map_err(err).and_then(|()| self.change(|all| all.push(link.clone())));
            if saved.is_err() {
                let _ = self.secrets.delete(&account(&link.id));
            }
            saved?;
            // Refused there in the meantime
            if !devices.let_in(&device).map_err(err)? {
                return Err(refused(403, ""));
            }
            Ok(link)
        }
        .await;
        if made.is_err() {
            if self.of_device(&device).is_some() {
                let _ = self.drop_device(&device);
            }
            let _ = devices.forget(&device);
        }
        made
    }

    /// Forget the computers that an app which ended in the middle of linking left in the list of devices: those no link
    /// belongs to, and those a link made here was saved for but that were not let in. A computer that asked to be linked
    /// has a pending link (`offered`) and keeps its place, approved or not
    pub(crate) fn clear_unfinished(&self, devices: &Devices) {
        if !self.readable {
            return;
        }
        let links = self.links.lock().unwrap().clone();
        let of = |device: &str| links.iter().find(|l| l.device == device);
        let left = devices.computers().into_iter().filter(|(id, approved)| of(id).is_none_or(|l| !l.pending && !approved));
        let left: Vec<String> = left.map(|(id, _)| id).collect();
        if left.is_empty() {
            return;
        }
        for id in left.iter().filter(|id| of(id).is_some()) {
            let _ = self.drop_device(id);
        }
        devices.clear(&left);
    }

    /// Forget the link that belongs to a device, its token, and end its feed
    fn drop_device(&self, device: &str) -> CmdResult<()> {
        let gone: Vec<String> = self.links.lock().unwrap().iter().filter(|l| l.device == device).map(|l| l.id.clone()).collect();
        self.change(|all| all.retain(|l| l.device != device))?;
        for id in gone {
            if let Some(feed) = self.feeds.lock().unwrap().remove(&id) {
                feed.abort();
            }
            let _ = self.secrets.delete(&account(&id));
        }
        Ok(())
    }

    /// Two computers of the same name could not be told apart after an @
    pub(crate) fn rename(&self, device: &str, name: &str) -> CmdResult<()> {
        let key = |n: &str| n.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect::<String>();
        let taken = {
            let links = self.links.lock().unwrap();
            if !links.iter().any(|l| l.device == device) {
                return Ok(());
            }
            links.iter().any(|l| l.device != device && key(&l.name) == key(name))
        };
        if taken {
            return Err(plyfold_i18n::tr!(
                "この名前は、別のパソコンに付けられています",
                "Another computer already has this name",
                "另一台电脑已使用此名称",
                "Otro equipo ya tiene este nombre",
                "Outro computador já tem este nome",
                "Un autre ordinateur porte déjà ce nom",
                "다른 컴퓨터가 이미 이 이름을 사용합니다",
                "Это имя уже есть у другого компьютера"
            ));
        }
        self.change(|all| all.iter_mut().filter(|l| l.device == device).for_each(|l| l.name = name.to_string()))
    }

    pub(crate) fn of_device(&self, device: &str) -> Option<String> {
        self.links.lock().unwrap().iter().find(|l| l.device == device).map(|l| l.id.clone())
    }
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderMap;
    use plyfold_profile::ProfileError;

    use super::*;

    /// A credential store that can be looked into, and told to refuse
    #[derive(Default)]
    struct Kept {
        all: Mutex<HashMap<String, String>>,
        refuses: bool,
    }

    impl SecretStore for Kept {
        fn get(&self, account: &str) -> Result<String, ProfileError> {
            self.all.lock().unwrap().get(account).cloned().ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound).into())
        }
        fn set(&self, account: &str, value: &str) -> Result<(), ProfileError> {
            if self.refuses {
                return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied).into());
            }
            self.all.lock().unwrap().insert(account.into(), value.into());
            Ok(())
        }
        fn delete(&self, account: &str) -> Result<(), ProfileError> {
            self.all.lock().unwrap().remove(account);
            Ok(())
        }
    }

    /// A data folder of its own, removed at the end
    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("plyfold-link-{}", random_hex(8).unwrap()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn write(&self, file: &str, value: &Value) {
            std::fs::write(self.0.join(file), value.to_string()).unwrap();
        }

        /// Both lists as an app that starts here reads them
        fn open(&self, secrets: &Arc<Kept>) -> (Links, Devices) {
            let _ = rustls::crypto::ring::default_provider().install_default();
            (Links::new(&self.0, secrets.clone()), Devices::open(&self.0))
        }

        fn ids(&self) -> Vec<String> {
            Devices::open(&self.0).all_ids()
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn with(cookie: &str) -> HeaderMap {
        HeaderMap::from_iter([(header::COOKIE, cookie.parse().unwrap())])
    }

    const THERE: &str = "https://mac.tail1.ts.net";

    fn theirs() -> String {
        format!("{COOKIE}={}", "a1".repeat(32))
    }

    #[tokio::test]
    async fn a_linked_computer_gets_in_only_once_the_link_is_made() {
        let (folder, secrets) = (Folder::new(), Arc::new(Kept::default()));
        let (links, devices) = folder.open(&secrets);
        let mut shown = String::new();
        let link = links.join(&devices, THERE.into(), async |back| {
            shown = back.to_string();
            assert!(devices.nobody(&with(back)), "it opens nothing while the other computer has not answered");
            assert!(devices.nobody_waits(), "nobody here is asked about it");
            Ok(theirs())
        });
        let link = link.await.unwrap();
        // The same cookie the other computer was refused with a moment ago
        assert_eq!(devices.controls(&with(&shown)), Ok(link.device.clone()));
        assert_eq!(secrets.get(&account(&link.id)).unwrap(), theirs());
        // And after a restart
        let (links, devices) = folder.open(&secrets);
        links.clear_unfinished(&devices);
        assert_eq!(devices.controls(&with(&shown)), Ok(link.device.clone()));
        assert!(!links.get(&link.id).unwrap().pending);
    }

    #[tokio::test]
    async fn a_link_that_fails_leaves_nothing_behind() {
        let (folder, secrets) = (Folder::new(), Arc::new(Kept::default()));
        let (links, devices) = folder.open(&secrets);
        let nothing = |shown: &str| {
            assert!(!shown.is_empty() && devices.nobody(&with(shown)));
            assert!(devices.all_ids().is_empty() && folder.ids().is_empty());
            assert!(links.links.lock().unwrap().is_empty() && secrets.all.lock().unwrap().is_empty());
        };

        let mut shown = String::new();
        let refused = links.join(&devices, THERE.into(), async |back| {
            shown = back.to_string();
            Err("The code is wrong".into())
        });
        assert_eq!(refused.await.err().as_deref(), Some("The code is wrong"));
        nothing(&shown);

        let late = links.join(&devices, THERE.into(), async |back| {
            shown = back.to_string();
            let answer = tokio::time::timeout(Duration::from_millis(20), std::future::pending::<String>()).await;
            assert!(devices.nobody(&with(back)));
            answer.map_err(|_| "No answer".into())
        });
        assert_eq!(late.await.err().as_deref(), Some("No answer"));
        nothing(&shown);

        // Someone there refuses before this computer has let it in
        let left = links.join(&devices, THERE.into(), async |back| {
            shown = back.to_string();
            devices.forget(&devices.leaves(&with(back)).unwrap()).unwrap();
            Ok(theirs())
        });
        assert!(left.await.is_err());
        nothing(&shown);
    }

    #[tokio::test]
    async fn a_link_that_cannot_be_saved_is_undone() {
        // The credential store refuses
        let (folder, secrets) = (Folder::new(), Arc::new(Kept { refuses: true, ..Kept::default() }));
        let (links, devices) = folder.open(&secrets);
        assert!(links.join(&devices, THERE.into(), async |_| Ok(theirs())).await.is_err());
        assert!(folder.ids().is_empty() && links.links.lock().unwrap().is_empty());

        // links.json cannot be written: a folder is in its place
        let (folder, secrets) = (Folder::new(), Arc::new(Kept::default()));
        std::fs::create_dir_all(folder.0.join("links.json/x")).unwrap();
        let (links, devices) = folder.open(&secrets);
        assert!(links.join(&devices, THERE.into(), async |_| Ok(theirs())).await.is_err());
        assert!(folder.ids().is_empty() && links.links.lock().unwrap().is_empty() && secrets.all.lock().unwrap().is_empty());
    }

    fn device(id: &str, computer: bool, approved: bool) -> Value {
        let access = if computer && approved { "full" } else { "view" };
        json!({ "id": id, "name": id, "token_hash": id, "created_at": 1, "last_seen": 1, "approved": approved, "access": access, "computer": computer })
    }

    fn saved_link(id: &str, device: &str, pending: bool) -> Value {
        json!({ "id": id, "name": id, "address": THERE, "device": device, "pending": pending })
    }

    #[test]
    fn what_an_unfinished_link_left_is_cleared_and_nothing_else() {
        let (folder, secrets) = (Folder::new(), Arc::new(Kept::default()));
        folder.write(
            "remote.json",
            &json!([
                device("phone", false, true),
                device("new-phone", false, false),
                device("added-here", true, true),
                device("asked-us", true, true),
                device("asking", true, false),
                device("approving", true, true),
                device("left-by-0.32.0", true, true),
                device("left", true, false),
                device("not-let-in", true, false),
            ]),
        );
        folder.write(
            "links.json",
            &json!([
                saved_link("1", "added-here", false),
                saved_link("2", "asked-us", false),
                saved_link("3", "asking", true),
                // Approved, and the app ended before the link was too
                saved_link("4", "approving", true),
                saved_link("5", "not-let-in", false),
            ]),
        );
        for id in 1..=5 {
            secrets.set(&account(&id.to_string()), &theirs()).unwrap();
        }
        let (links, devices) = folder.open(&secrets);
        links.clear_unfinished(&devices);
        let kept = ["phone", "new-phone", "added-here", "asked-us", "asking", "approving"];
        assert_eq!(devices.all_ids(), kept);
        assert_eq!(folder.ids(), kept);
        let ids: Vec<String> = Links::new(&folder.0, secrets.clone()).links.lock().unwrap().iter().map(|l| l.id.clone()).collect();
        assert_eq!(ids, ["1", "2", "3", "4"]);
        assert!(secrets.get(&account("4")).is_ok() && secrets.get(&account("5")).is_err());
    }

    #[test]
    fn the_first_link_ever_is_cleared_too_but_not_on_a_guess() {
        let (folder, secrets) = (Folder::new(), Arc::new(Kept::default()));
        folder.write("remote.json", &json!([device("phone", false, true), device("pc", true, true)]));
        // A list that cannot be read says nothing about which computers are linked
        std::fs::write(folder.0.join("links.json"), "[{").unwrap();
        let (links, devices) = folder.open(&secrets);
        links.clear_unfinished(&devices);
        assert_eq!(folder.ids(), ["phone", "pc"]);
        // No list at all: none was ever saved
        std::fs::remove_file(folder.0.join("links.json")).unwrap();
        let (links, devices) = folder.open(&secrets);
        links.clear_unfinished(&devices);
        assert_eq!(folder.ids(), ["phone"]);
    }

    #[test]
    fn two_computers_never_have_the_same_name() {
        let dir = std::env::temp_dir().join(format!("plyfold-links-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let link = |id: &str, name: &str| Link { id: id.into(), name: name.into(), address: String::new(), device: format!("d-{id}"), pending: false };
        let links = Links {
            path: dir.join("links.json"),
            secrets: Arc::new(plyfold_profile::MemoryStore::default()),
            links: Mutex::new(vec![link("a", "mac-studio"), link("b", "win")]),
            readable: true,
            feeds: Mutex::default(),
            client: None,
        };
        assert!(links.rename("d-b", "Mac Studio").is_err());
        links.rename("d-b", "Office PC").unwrap();
        links.rename("d-a", "Mac Studio").unwrap();
        let names: Vec<String> = links.links.lock().unwrap().iter().map(|l| l.name.clone()).collect();
        assert_eq!(names, ["Mac Studio", "Office PC"]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_older_one_is_told_to_update() {
        assert!(older("0.9.1", "0.10.0") && older("0.32.0", "0.32.1"));
        assert!(!older("0.32.0", "0.32.0") && !older("1.0.0", "0.99.9"));
    }

    #[test]
    fn an_address_is_https_and_nothing_but_a_host() {
        assert_eq!(address(" https://pc.tail1.ts.net/ ").as_deref(), Some("https://pc.tail1.ts.net"));
        assert_eq!(address("PC.tail1.ts.net").as_deref(), Some("https://pc.tail1.ts.net"));
        assert_eq!(address("https://pc.tail1.ts.net:8443/").as_deref(), Some("https://pc.tail1.ts.net:8443"));
        for bad in [
            "pc.ts.net:",
            "pc.ts.net:0",
            "pc.ts.net:99999",
            "pc.ts.net:80:80",
            "",
            "pc",
            "http://pc.tail1.ts.net",
            "https://a@b.ts.net",
            "https://pc.ts.net/x",
            "https://pc.ts.net?x",
            "file:///etc",
            ".ts.net",
        ] {
            assert_eq!(address(bad), None, "{bad}");
        }
    }

    #[test]
    fn only_a_token_of_plyfolds_is_kept_as_a_cookie() {
        let token = "a1".repeat(32);
        assert!(is_cookie(&format!("plyfold_remote={token}")));
        assert!(is_cookie(&format!("plyfold_remote_47822={token}")));
        for bad in [format!("other={token}"), "plyfold_remote=".into(), format!("plyfold_remote={token}; x=1"), format!("plyfold_remote\r\nx={token}")] {
            assert!(!is_cookie(&bad), "{bad}");
        }
    }
}
