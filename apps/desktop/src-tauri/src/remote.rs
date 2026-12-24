//! Plyfold Remote: a small web server on this computer that lets paired phones follow and steer the sessions.
//!
//! It is off until turned on in Settings, listens on 127.0.0.1 only (Tailscale Serve, or another proxy the person sets
//! up, brings it to their own devices), and is a list of what may be done: reading sessions, and for a device allowed to
//! operate, sending a prompt, stopping a turn, and answering a permission or a question. Files, settings, keys, plugins,
//! terminals and merging have no route here. A phone pairs with a code shown on this computer, is let in by someone at
//! it, and keeps a token in a cookie; only its hash is stored.
//!
//! The conversation is sent as the session's log, by event id: a phone that comes back asks for what follows the last
//! id it has, so nothing is lost or shown twice.

use std::collections::{HashSet, VecDeque};
use std::convert::Infallible;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Query, Request, State as Shared};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use plyfold_core::{CoreError, Engine, EngineEvent, FormAnswer, Waiting};
use plyfold_store::EventRecord;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};
use tokio::sync::{OnceCell, broadcast, mpsc, watch};

use crate::{AppState, CmdResult, err, platform};

/// Fixed, because `tailscale serve` is pointed at it once. A development build runs beside the installed app
const PORT: u16 = if cfg!(debug_assertions) { 47821 } else { 47820 };
const COOKIE: &str = "plyfold_remote";
const CODE_LIFE: Duration = Duration::from_secs(10 * 60);
const CODE_TRIES: u8 = 5;
const MAX_DEVICES: usize = 16;
/// How much of a conversation a phone gets at first
const LOG_BUDGET: usize = 600 * 1024;
/// Longer texts inside tool calls (file contents, output) are cut for the phone
const MAX_TEXT: usize = 3000;
const MAX_PROMPT: usize = 20_000;
/// The longest prompt a phone may send, and the largest request that carries one
const MAX_SENT_PROMPT: usize = 100_000;
const MAX_BODY: usize = 512 * 1024;
const MAX_SENT: usize = 64;
/// What a permission is for must be seen whole to be allowed. Longer than this, it can only be refused from a phone
const MAX_DETAIL: usize = 60_000;
/// Changes are gathered this long before they are sent
const GATHER: Duration = Duration::from_millis(200);
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

#[derive(Clone, Serialize, Deserialize)]
struct Device {
    id: String,
    name: String,
    token_hash: String,
    created_at: i64,
    last_seen: i64,
    /// Someone at this computer let it in. Until then the code it entered opens nothing
    #[serde(default)]
    approved: bool,
    #[serde(default)]
    access: Access,
}

/// What a device may do. Operating is as good as running commands here: the agent does what it is told
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Access {
    #[default]
    View,
    Operate,
}

struct Pairing {
    code: String,
    until: Instant,
    tries: u8,
}

pub(crate) struct Remote {
    engine: Engine,
    app: AppHandle,
    path: PathBuf,
    devices: Mutex<Vec<Device>>,
    pairing: Mutex<Option<Pairing>>,
    /// Names this computer may be reached by besides localhost (its tailnet name)
    hosts: RwLock<HashSet<String>>,
    wanted: watch::Sender<bool>,
    /// Changes when a device is removed or the server stops, so open connections check themselves
    epoch: watch::Sender<u64>,
    listening: Mutex<Result<bool, String>>,
    sent: Mutex<Sent>,
}

/// The latest prompts by device and the phone's own id for them, so one sent again over a poor connection runs once
#[derive(Default)]
struct Sent(VecDeque<(String, Arc<OnceCell<()>>)>);

impl Sent {
    fn cell(&mut self, key: String) -> Arc<OnceCell<()>> {
        if let Some((_, cell)) = self.0.iter().find(|(k, _)| *k == key) {
            return cell.clone();
        }
        if self.0.len() >= MAX_SENT {
            self.0.pop_front();
        }
        let cell = Arc::new(OnceCell::new());
        self.0.push_back((key, cell.clone()));
        cell
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn random_hex(bytes: usize) -> Result<String, getrandom::Error> {
    let mut buf = vec![0; bytes];
    getrandom::fill(&mut buf)?;
    Ok(hex(&buf))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hash(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

impl Remote {
    pub(crate) fn new(engine: Engine, app: AppHandle, data_dir: &Path) -> Arc<Self> {
        let path = data_dir.join("remote.json");
        let devices = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        let remote = Arc::new(Self {
            engine,
            app,
            path,
            devices: Mutex::new(devices),
            pairing: Mutex::new(None),
            hosts: RwLock::default(),
            wanted: watch::Sender::new(false),
            epoch: watch::Sender::new(0),
            listening: Mutex::new(Ok(false)),
            sent: Mutex::default(),
        });
        tauri::async_runtime::spawn(remote.clone().run());
        remote
    }

    pub(crate) fn set_enabled(&self, on: bool) {
        self.wanted.send_if_modified(|v| std::mem::replace(v, on) != on);
        if !on {
            *self.pairing.lock().unwrap() = None;
        }
    }

    /// Serve while turned on, for as long as the app runs
    async fn run(self: Arc<Self>) {
        let mut wanted = self.wanted.subscribe();
        loop {
            if wanted.wait_for(|on| *on).await.is_err() {
                return;
            }
            let address = SocketAddr::from((Ipv4Addr::LOCALHOST, PORT));
            match tokio::net::TcpListener::bind(address).await {
                Ok(listener) => {
                    *self.listening.lock().unwrap() = Ok(true);
                    tauri::async_runtime::spawn(self.clone().learn_host());
                    let mut stop = self.wanted.subscribe();
                    let stopped = async move {
                        let _ = stop.wait_for(|on| !*on).await;
                    };
                    let served = async { axum::serve(listener, router(self.clone())).await };
                    // Dropping the server closes the listener; open connections end when the epoch changes
                    tokio::select! { _ = served => {}, () = stopped => {} }
                    *self.listening.lock().unwrap() = Ok(false);
                    self.epoch.send_modify(|e| *e += 1);
                }
                Err(error) => {
                    *self.listening.lock().unwrap() = Err(error.to_string());
                    // Try again: the port may be held by an instance that is quitting
                    let _ = tokio::time::timeout(Duration::from_secs(5), wanted.wait_for(|on| !*on)).await;
                }
            }
        }
    }

    async fn learn_host(self: Arc<Self>) {
        let network = tailscale().await;
        self.know(&network);
    }

    fn know(&self, network: &Network) {
        if let Network::Ready { name, .. } = network {
            *self.hosts.write().unwrap() = HashSet::from([name.clone()]);
        }
    }

    fn save(&self, devices: &[Device]) -> std::io::Result<()> {
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(devices)?)?;
        #[cfg(unix)]
        std::fs::set_permissions(&tmp, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        std::fs::rename(tmp, &self.path)
    }

    /// The device a request comes from, by the token in its cookie
    fn device(&self, headers: &HeaderMap) -> Option<Device> {
        let wanted = hash(cookie(headers)?);
        self.devices.lock().unwrap().iter().find(|d| d.token_hash == wanted).cloned()
    }

    /// What a device may do now. None: it was removed, or nobody has let it in
    fn access(&self, id: &str) -> Option<Access> {
        self.devices.lock().unwrap().iter().find(|d| d.id == id && d.approved).map(|d| d.access)
    }

    /// The device behind a request that changes something, if it may do so in this session
    fn operator(&self, headers: &HeaderMap, session: &str) -> Result<String, StatusCode> {
        let device = self.device(headers).ok_or(StatusCode::UNAUTHORIZED)?;
        if !device.approved || device.access != Access::Operate {
            return Err(StatusCode::FORBIDDEN);
        }
        if !self.engine.store().get_session(session).is_ok_and(|s| visible(&s)) {
            return Err(StatusCode::NOT_FOUND);
        }
        Ok(device.id)
    }

    fn seen(&self, id: &str) {
        let mut devices = self.devices.lock().unwrap();
        if let Some(d) = devices.iter_mut().find(|d| d.id == id) {
            d.last_seen = now_ms();
            let _ = self.save(&devices);
        }
    }

    fn take_code(&self, code: &str) -> bool {
        take_code(&mut self.pairing.lock().unwrap(), code, Instant::now())
    }

    fn add_device(&self, name: String) -> Result<String, String> {
        let token = random_hex(32).map_err(err)?;
        let at = now_ms();
        let device =
            Device { id: random_hex(8).map_err(err)?, name, token_hash: hash(&token), created_at: at, last_seen: at, approved: false, access: Access::View };
        let mut devices = self.devices.lock().unwrap();
        if devices.len() >= MAX_DEVICES {
            return Err("Too many devices".into());
        }
        let mut next = devices.clone();
        next.push(device);
        self.save(&next).map_err(err)?;
        *devices = next;
        Ok(token)
    }

    fn allowed_host(&self, host: &str) -> bool {
        host == format!("127.0.0.1:{PORT}") || host == format!("localhost:{PORT}") || self.hosts.read().unwrap().contains(host)
    }
}

/// Check a code. It works once, and a few wrong ones end it
fn take_code(pairing: &mut Option<Pairing>, code: &str, now: Instant) -> bool {
    let Some(p) = pairing.as_mut() else { return false };
    let right = p.until > now && p.code == code;
    p.tries += 1;
    if right || p.until <= now || p.tries >= CODE_TRIES {
        *pairing = None;
    }
    right
}

fn cookie(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|pair| pair.trim().strip_prefix(COOKIE)?.strip_prefix('='))
}

fn router(remote: Arc<Remote>) -> axum::Router {
    axum::Router::new()
        .route("/api/me", get(me))
        .route("/api/pair", post(pair))
        .route("/api/events", get(events))
        .route("/api/prompt", post(prompt).layer(DefaultBodyLimit::max(MAX_BODY)))
        .route("/api/stop", post(stop))
        .route("/api/permission", post(permission))
        .route("/api/form", post(form).layer(DefaultBodyLimit::max(MAX_BODY)))
        .fallback(page)
        .layer(DefaultBodyLimit::max(1024))
        .layer(middleware::from_fn_with_state(remote.clone(), guard))
        .with_state(remote)
}

/// Only this page, on a name this computer is known by, may call the server
fn same_site(headers: &HeaderMap, method: &Method, allowed: impl Fn(&str) -> bool) -> bool {
    let text = |name: header::HeaderName| headers.get(name).and_then(|v| v.to_str().ok());
    let Some(host) = text(header::HOST).filter(|h| allowed(h)) else { return false };
    let scheme = if host.starts_with("127.0.0.1:") || host.starts_with("localhost:") { "http" } else { "https" };
    match text(header::ORIGIN) {
        Some(origin) => origin == format!("{scheme}://{host}"),
        None => *method == Method::GET,
    }
}

async fn guard(Shared(remote): Shared<Arc<Remote>>, request: Request, next: Next) -> Response {
    let ok = same_site(request.headers(), request.method(), |h| remote.allowed_host(h));
    let mut response = if ok { next.run(request).await } else { StatusCode::FORBIDDEN.into_response() };
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.entry(header::CACHE_CONTROL).or_insert(HeaderValue::from_static("no-store"));
    response
}

/// The phone's page and its files, and nothing else of the app
fn page_file(path: &str) -> Option<&str> {
    if path == "/" {
        return Some("remote.html");
    }
    let file = path.strip_prefix('/')?;
    let plain = file.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'/')) && !file.contains("..");
    (plain && (file.starts_with("assets/") || file.starts_with("remote/"))).then_some(file)
}

async fn page(Shared(remote): Shared<Arc<Remote>>, request: Request) -> Response {
    let Some(file) = (*request.method() == Method::GET).then(|| page_file(request.uri().path())).flatten() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // A development build has no bundled page: serve the last `npm run build`
    let bytes = if cfg!(debug_assertions) {
        tokio::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist").join(file)).await.ok()
    } else {
        remote.app.asset_resolver().get(file.to_string()).map(|a| a.bytes)
    };
    let Some(bytes) = bytes else { return StatusCode::NOT_FOUND.into_response() };
    let kind = match file.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("woff2") => "font/woff2",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("webmanifest") => "application/manifest+json",
        _ => "application/octet-stream",
    };
    // Built files carry a hash in their names
    let cache = if file.starts_with("assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    ([(header::CONTENT_TYPE, kind), (header::CACHE_CONTROL, cache)], Body::from(bytes)).into_response()
}

async fn me(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap) -> Response {
    match remote.device(&headers) {
        Some(device) => Json(json!({ "approved": device.approved })).into_response(),
        None => StatusCode::UNAUTHORIZED.into_response(),
    }
}

#[derive(Deserialize)]
struct PairBody {
    code: String,
}

/// What to call a phone in the list of devices
fn device_name(headers: &HeaderMap) -> &'static str {
    let agent = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).unwrap_or_default();
    ["iPhone", "iPad", "Android", "Macintosh", "Windows", "Linux"].into_iter().find(|n| agent.contains(n)).map_or("Browser", |n| match n {
        "Macintosh" => "Mac",
        n => n,
    })
}

async fn pair(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<PairBody>) -> Response {
    if !remote.take_code(body.code.trim()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match remote.add_device(device_name(&headers).into()) {
        Ok(token) => {
            let cookie = format!("{COOKIE}={token}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict");
            ([(header::SET_COOKIE, cookie)], StatusCode::NO_CONTENT).into_response()
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
struct PromptBody {
    session: String,
    /// The phone's own id for this message
    id: String,
    text: String,
}

#[derive(Deserialize)]
struct StopBody {
    session: String,
}

#[derive(Deserialize)]
struct PermissionBody {
    session: String,
    id: String,
    option: String,
}

#[derive(Deserialize)]
struct FormBody {
    session: String,
    id: String,
    answer: FormAnswer,
}

/// Why something was not done, for the phone to say
fn refusal(error: &CoreError) -> (StatusCode, &'static str) {
    match error {
        CoreError::UnknownPermission(_) | CoreError::FormClosed => (StatusCode::CONFLICT, "answered"),
        CoreError::Busy(_) => (StatusCode::CONFLICT, "busy"),
        CoreError::NotRunning(_) => (StatusCode::CONFLICT, "stopped"),
        _ => (StatusCode::INTERNAL_SERVER_ERROR, "failed"),
    }
}

/// Do something in the engine to its end, even if the phone goes away meanwhile, and answer with how it went
async fn act(work: impl Future<Output = Result<(), CoreError>> + Send + 'static) -> Response {
    match tauri::async_runtime::spawn(work).await {
        Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(error)) => {
            let (status, reason) = refusal(&error);
            (status, Json(json!({ "reason": reason, "message": error.to_string() }))).into_response()
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn prompt(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<PromptBody>) -> Response {
    let device = match remote.operator(&headers, &body.session) {
        Ok(device) => device,
        Err(status) => return status.into_response(),
    };
    if body.text.trim().is_empty() || body.text.chars().count() > MAX_SENT_PROMPT || body.id.is_empty() || body.id.len() > 64 {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let cell = remote.sent.lock().unwrap().cell(format!("{device} {}", body.id));
    let engine = remote.engine.clone();
    act(async move { cell.get_or_try_init(|| engine.prompt_from_outside(&body.session, &body.text)).await.map(|_| ()) }).await
}

async fn stop(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<StopBody>) -> Response {
    if let Err(status) = remote.operator(&headers, &body.session) {
        return status.into_response();
    }
    let engine = remote.engine.clone();
    act(async move { engine.cancel(&body.session).await }).await
}

async fn permission(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<PermissionBody>) -> Response {
    if let Err(status) = remote.operator(&headers, &body.session) {
        return status.into_response();
    }
    let engine = remote.engine.clone();
    // Only the answers this phone was shown. One that is gone is reported by the engine as answered
    let asked = engine.waiting().into_iter().find(|w| w.session_id == body.session && w.id == body.id);
    if asked.is_some_and(|w| !Asked::new(&w).answers.iter().any(|a| a.id == body.option)) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    act(async move { engine.respond_permission(&body.session, &body.id, Some(&body.option)).await }).await
}

async fn form(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<FormBody>) -> Response {
    if let Err(status) = remote.operator(&headers, &body.session) {
        return status.into_response();
    }
    let engine = remote.engine.clone();
    act(async move { engine.answer_form(&body.session, &body.id, body.answer).await }).await
}

/// Something that waits for an answer, as a phone shows it
#[derive(Serialize)]
struct Asked {
    session_id: String,
    id: String,
    kind: &'static str,
    title: String,
    /// The whole command that would run
    command: Option<String>,
    /// For anything but a command: everything the agent said it would do
    detail: Option<String>,
    /// Too long to show whole, so it can only be refused
    cut: bool,
    answers: Vec<Answer>,
    schema: Option<Value>,
}

#[derive(Serialize)]
struct Answer {
    id: String,
    name: String,
    kind: String,
}

impl Asked {
    fn new(w: &Waiting) -> Self {
        let call = w.tool_call.as_ref();
        let input = call.map(|c| &c["rawInput"]);
        let command = input.and_then(|i| ["command", "cmd", "CommandLine"].iter().find_map(|k| i.get(k))).and_then(|c| match c {
            Value::String(s) => Some(s.clone()),
            Value::Array(_) => Some(c.to_string()),
            _ => None,
        });
        let full = |v: &Value| v.as_object().is_some_and(|o| !o.is_empty()) || v.as_array().is_some_and(|a| !a.is_empty());
        let detail = call
            .filter(|_| command.is_none())
            .and_then(|c| [&c["rawInput"], &c["content"], &c["locations"]].into_iter().find(|v| full(v)))
            .and_then(|v| serde_json::to_string_pretty(v).ok());
        let cut = [&command, &detail].into_iter().flatten().any(|t| t.chars().count() > MAX_DETAIL);
        // Allowing for good is left to the computer
        let allow = w.options.iter().find(|o| o.kind == "allow_once").filter(|_| !cut);
        let reject = w.options.iter().find(|o| o.kind.starts_with("reject"));
        let answers = allow.into_iter().chain(reject).map(|o| Answer { id: o.option_id.clone(), name: o.name.clone(), kind: o.kind.clone() }).collect();
        let shorten = |t: Option<String>| t.map(|t| self::cut(&t, MAX_DETAIL));
        Self {
            session_id: w.session_id.clone(),
            id: w.id.clone(),
            kind: w.kind,
            title: w.title.clone(),
            command: shorten(command),
            detail: shorten(detail),
            cut,
            answers,
            schema: w.schema.clone(),
        }
    }
}

#[derive(Deserialize)]
struct EventsQuery {
    /// The conversation on screen
    session: Option<String>,
    /// The latest event of it the phone has
    #[serde(default)]
    after: i64,
}

/// The sessions and what waits for an answer, then the open conversation, then both again as they change
async fn events(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Query(query): Query<EventsQuery>) -> Response {
    let Some(device) = remote.device(&headers) else { return StatusCode::UNAUTHORIZED.into_response() };
    if !device.approved {
        return StatusCode::FORBIDDEN.into_response();
    }
    remote.seen(&device.id);
    let (tx, rx) = mpsc::channel(4);
    tauri::async_runtime::spawn(feed(remote, device.id, query, tx));
    let stream = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|e| (Ok::<_, Infallible>(e), rx)) });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))).into_response()
}

/// Whether an event changes the list, and whether it changes the open conversation
fn touches(event: &EngineEvent, open: Option<&str>) -> (bool, bool) {
    use EngineEvent as E;
    let is_open = |id: &String| open == Some(id);
    match event {
        E::Update { session_id, .. } | E::Notice { session_id, .. } => (false, is_open(session_id)),
        E::Status { session_id, .. }
        | E::PermissionRequested { session_id, .. }
        | E::PermissionResolved { session_id, .. }
        | E::FormRequested { session_id, .. }
        | E::FormResolved { session_id, .. }
        | E::TurnEnded { session_id, .. } => (true, is_open(session_id)),
        E::SessionCreated { .. } | E::Renamed { .. } | E::WorkspaceChanged { .. } => (true, false),
        _ => (false, false),
    }
}

async fn feed(remote: Arc<Remote>, device: String, query: EventsQuery, tx: mpsc::Sender<Event>) {
    let mut engine_events = remote.engine.subscribe();
    let mut epoch = remote.epoch.subscribe();
    let (mut list, mut log) = (true, query.session.is_some());
    let mut after = query.after;
    let mut due = tokio::time::Instant::now();
    loop {
        tokio::select! {
            () = tx.closed() => return,
            _ = epoch.changed() => {
                if !*remote.wanted.borrow() || remote.access(&device).is_none() {
                    return;
                }
                // What the device may do can have changed
                list = true;
            }
            event = engine_events.recv() => {
                let (l, g) = match event {
                    Ok(event) => touches(&event, query.session.as_deref()),
                    Err(broadcast::error::RecvError::Lagged(_)) => (true, query.session.is_some()),
                    Err(broadcast::error::RecvError::Closed) => return,
                };
                if (l || g) && !list && !log {
                    due = tokio::time::Instant::now() + GATHER;
                }
                list |= l;
                log |= g;
            }
            () = tokio::time::sleep_until(due), if list || log => {
                if std::mem::take(&mut list) {
                    let engine = remote.engine.clone();
                    let Some(access) = remote.access(&device) else { return };
                    let Ok(Some(event)) = tauri::async_runtime::spawn_blocking(move || state_event(&engine, access)).await else { return };
                    if tx.send(event).await.is_err() {
                        return;
                    }
                }
                if std::mem::take(&mut log) && let Some(session) = query.session.clone() {
                    let engine = remote.engine.clone();
                    let Ok(sent) = tauri::async_runtime::spawn_blocking(move || log_event(&engine, &session, after)).await else { return };
                    if let Some((event, upto)) = sent {
                        after = upto;
                        if tx.send(event).await.is_err() {
                            return;
                        }
                    }
                }
            }
        }
    }
}

/// The session list, with only what the phone shows (folders by name, not by path)
fn state_event(engine: &Engine, access: Access) -> Option<Event> {
    let folder = |path: &str| path.rsplit(['/', '\\']).find(|p| !p.is_empty()).unwrap_or_default().to_string();
    let sessions: Vec<Value> = engine
        .store()
        .list_sessions()
        .ok()?
        .into_iter()
        .filter(visible)
        .map(|s| {
            json!({
                "id": s.id, "title": s.title, "agent": s.agent, "profile": s.profile, "status": s.status, "chat": s.chat,
                "branch": s.branch, "folder": s.repo_path.as_deref().filter(|_| !s.chat).map(folder), "updated_at": s.updated_at,
            })
        })
        .collect();
    let shown: HashSet<&str> = sessions.iter().filter_map(|s| s["id"].as_str()).collect();
    let waiting: Vec<_> = engine.waiting().iter().filter(|w| shown.contains(w.session_id.as_str())).map(Asked::new).collect();
    Event::default().event("state").json_data(json!({ "access": access, "sessions": sessions, "waiting": waiting })).ok()
}

/// Sessions a person would look for: not in the trash, and not a side chat or a reviewer
fn visible(s: &plyfold_store::SessionRecord) -> bool {
    s.trashed_at.is_none() && s.side_of.is_none() && !s.review
}

/// What the conversation gained since `after`, or its latest part when the phone has nothing or is far behind
fn log_event(engine: &Engine, session: &str, after: i64) -> Option<(Event, i64)> {
    let store = engine.store();
    if !store.get_session(session).is_ok_and(|s| visible(&s)) {
        return None;
    }
    if after > 0 {
        let history = store.history_since(session, after, 5000, shrink).ok()?;
        if history.events.iter().map(|e| e.payload.len()).sum::<usize>() <= LOG_BUDGET {
            if history.upto == after {
                return None;
            }
            let data = json!({ "session": session, "reset": false, "events": history.events, "upto": history.upto });
            return Some((Event::default().event("log").json_data(data).ok()?, history.upto));
        }
    }
    let (history, cut) = store.history_tail(session, LOG_BUDGET, shrink).ok()?;
    let data = json!({ "session": session, "reset": true, "cut": cut, "events": history.events, "upto": history.upto });
    Some((Event::default().event("log").json_data(data).ok()?, history.upto))
}

/// Cut what a phone does not show (images, whole files, long output) out of an event. False drops the event
fn shrink(ev: &mut EventRecord) -> bool {
    if ev.payload.contains("\"available_commands_update\"") {
        return false;
    }
    if ev.payload.len() <= MAX_TEXT {
        return true;
    }
    let Ok(mut v) = serde_json::from_str::<Value>(&ev.payload) else {
        // A long note
        ev.payload = cut(&ev.payload, MAX_TEXT);
        return true;
    };
    let spoken = matches!(v["params"]["update"]["sessionUpdate"].as_str(), Some("agent_message_chunk" | "agent_thought_chunk"));
    let limit = if spoken || v["method"] == "session/prompt" { MAX_PROMPT } else { MAX_TEXT };
    trim(&mut v, limit);
    ev.payload = v.to_string();
    true
}

fn cut(text: &str, limit: usize) -> String {
    match text.char_indices().nth(limit) {
        Some((at, _)) => format!("{}…", &text[..at]),
        None => text.to_string(),
    }
}

fn trim(v: &mut Value, limit: usize) {
    match v {
        Value::String(s) if s.len() > limit => *s = cut(s, limit),
        Value::Array(a) => a.iter_mut().for_each(|v| trim(v, limit)),
        Value::Object(o) => {
            let binary = o.get("data").is_some_and(Value::is_string) && (o.contains_key("mimeType") || o.contains_key("media_type"));
            for (key, v) in o.iter_mut() {
                if (binary && key == "data") || key == "blob" {
                    *v = Value::String(String::new());
                } else {
                    trim(v, limit);
                }
            }
        }
        _ => {}
    }
}

/// How this computer can be reached from the person's other devices
enum Network {
    Missing,
    Stopped,
    Ready { name: String, serving: bool },
}

async fn tailscale_json(args: &[&str]) -> Option<Value> {
    let places: &[&str] = if cfg!(target_os = "macos") {
        &["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"]
    } else if cfg!(windows) {
        &["C:\\Program Files\\Tailscale\\tailscale.exe"]
    } else {
        &["/usr/bin/tailscale", "/usr/local/bin/tailscale"]
    };
    let program = places.iter().find(|p| Path::new(p).is_file())?;
    let mut command = tokio::process::Command::from(platform::command(program));
    // The macOS app's binary is the app itself unless told to act as the command line tool
    command.args(args).env("TAILSCALE_BE_CLI", "1").stdin(std::process::Stdio::null()).kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output()).await.ok()?.ok()?;
    Some(serde_json::from_slice(&output.stdout).unwrap_or(Value::Null))
}

async fn tailscale() -> Network {
    let Some(status) = tailscale_json(&["status", "--json"]).await else { return Network::Missing };
    let name = status["Self"]["DNSName"].as_str().unwrap_or_default().trim_end_matches('.').to_string();
    if status["BackendState"] != "Running" || name.is_empty() {
        return Network::Stopped;
    }
    let serve = tailscale_json(&["serve", "status", "--json"]).await.unwrap_or_default();
    let target = &serve["Web"][format!("{name}:443")]["Handlers"]["/"]["Proxy"];
    let serving = target.as_str().is_some_and(|t| t == format!("http://127.0.0.1:{PORT}") || t == format!("http://localhost:{PORT}"));
    Network::Ready { name, serving }
}

#[derive(Serialize)]
pub(crate) struct RemoteDevice {
    id: String,
    name: String,
    created_at: i64,
    last_seen: i64,
    approved: bool,
    access: Access,
}

#[derive(Serialize)]
pub(crate) struct RemoteStatus {
    listening: bool,
    /// Why the server could not start
    error: Option<String>,
    port: u16,
    /// "missing" / "stopped" / "ready"
    tailscale: &'static str,
    /// Whether `tailscale serve` points at this server
    serving: bool,
    /// What to open on the phone
    address: Option<String>,
    /// The address as a QR code (SVG)
    qr: Option<String>,
    devices: Vec<RemoteDevice>,
}

/// For Settings → Remote
#[tauri::command]
pub(crate) async fn remote_status(state: State<'_, AppState>) -> CmdResult<RemoteStatus> {
    let remote = state.remote.clone();
    let network = tailscale().await;
    remote.know(&network);
    let (tailscale, serving, address) = match network {
        Network::Missing => ("missing", false, None),
        Network::Stopped => ("stopped", false, None),
        Network::Ready { name, serving } => ("ready", serving, Some(format!("https://{name}/"))),
    };
    let qr = address.as_ref().and_then(|a| {
        let code = qrcode::QrCode::new(a).ok()?;
        Some(code.render::<qrcode::render::svg::Color>().min_dimensions(160, 160).build())
    });
    let (listening, error) = match remote.listening.lock().unwrap().clone() {
        Ok(on) => (on, None),
        Err(e) => (false, Some(e)),
    };
    let devices = remote
        .devices
        .lock()
        .unwrap()
        .iter()
        .map(|d| RemoteDevice {
            id: d.id.clone(),
            name: d.name.clone(),
            created_at: d.created_at,
            last_seen: d.last_seen,
            approved: d.approved,
            access: d.access,
        })
        .collect();
    Ok(RemoteStatus { listening, error, port: PORT, tailscale, serving, address, qr, devices })
}

#[derive(Serialize)]
pub(crate) struct PairingCode {
    code: String,
    expires_at: i64,
}

/// A new code for one phone. An earlier code stops working
#[tauri::command]
pub(crate) fn remote_pair(state: State<'_, AppState>) -> CmdResult<PairingCode> {
    let mut bytes = [0; 8];
    getrandom::fill(&mut bytes).map_err(err)?;
    let code = format!("{:06}", u64::from_le_bytes(bytes) % 1_000_000);
    *state.remote.pairing.lock().unwrap() = Some(Pairing { code: code.clone(), until: Instant::now() + CODE_LIFE, tries: 0 });
    Ok(PairingCode { code, expires_at: now_ms() + CODE_LIFE.as_millis() as i64 })
}

/// Remove a device; a connection it has open ends at once
#[tauri::command]
pub(crate) fn remote_unpair(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    let remote = &state.remote;
    {
        let mut devices = remote.devices.lock().unwrap();
        let next: Vec<Device> = devices.iter().filter(|d| d.id != id).cloned().collect();
        remote.save(&next).map_err(err)?;
        *devices = next;
    }
    remote.epoch.send_modify(|e| *e += 1);
    Ok(())
}

/// Let a device in, or change what it may do. A connection it has open follows at once
#[tauri::command]
pub(crate) fn remote_set_access(state: State<'_, AppState>, id: String, access: Access) -> CmdResult<()> {
    let remote = &state.remote;
    {
        let mut devices = remote.devices.lock().unwrap();
        let mut next = devices.clone();
        let Some(device) = next.iter_mut().find(|d| d.id == id) else { return Ok(()) };
        (device.approved, device.access) = (true, access);
        remote.save(&next).map_err(err)?;
        *devices = next;
    }
    remote.epoch.send_modify(|e| *e += 1);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use plyfold_core::PermissionChoice;
    use plyfold_store::EventKind;

    fn event(payload: String) -> EventRecord {
        EventRecord { id: 1, session_id: "s".into(), ts: 0, kind: EventKind::FrameIn, payload }
    }

    #[test]
    fn serves_only_the_phone_page() {
        assert_eq!(page_file("/"), Some("remote.html"));
        assert_eq!(page_file("/assets/remote-a1.js"), Some("assets/remote-a1.js"));
        for other in ["/index.html", "/assets/../index.html", "/assets/%2e%2e/x", "/theme.js", "//etc/passwd", "/remote.html/.."] {
            assert_eq!(page_file(other), None, "{other}");
        }
    }

    #[test]
    fn refuses_other_hosts_and_origins() {
        let check = |host: &str, origin: Option<&str>, method: Method| {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, host.parse().unwrap());
            if let Some(o) = origin {
                h.insert(header::ORIGIN, o.parse().unwrap());
            }
            same_site(&h, &method, |h| h == "pc.example.ts.net")
        };
        assert!(check("pc.example.ts.net", None, Method::GET));
        assert!(check("pc.example.ts.net", Some("https://pc.example.ts.net"), Method::POST));
        assert!(!check("pc.example.ts.net", None, Method::POST));
        assert!(!check("pc.example.ts.net", Some("https://evil.example"), Method::GET));
        assert!(!check("pc.example.ts.net", Some("http://pc.example.ts.net"), Method::POST));
        assert!(!check("evil.example", None, Method::GET));
    }

    #[test]
    fn a_code_works_once_and_not_after_wrong_tries_or_time() {
        let now = Instant::now();
        let fresh = || Some(Pairing { code: "123456".into(), until: now + CODE_LIFE, tries: 0 });
        let mut p = fresh();
        assert!(!take_code(&mut p, "000000", now));
        assert!(take_code(&mut p, "123456", now));
        assert!(!take_code(&mut p, "123456", now));
        let mut p = fresh();
        for _ in 0..CODE_TRIES {
            assert!(!take_code(&mut p, "000000", now));
        }
        assert!(!take_code(&mut p, "123456", now));
        assert!(!take_code(&mut fresh(), "123456", now + CODE_LIFE));
    }

    #[test]
    fn a_device_from_before_approval_existed_opens_nothing() {
        let d: Device = serde_json::from_value(json!({ "id": "a", "name": "iPhone", "token_hash": "x", "created_at": 1, "last_seen": 1 })).unwrap();
        assert!(!d.approved);
        assert_eq!(d.access, Access::View);
    }

    #[tokio::test]
    async fn a_message_sent_again_runs_once_unless_it_failed() {
        let mut sent = Sent::default();
        let runs = std::cell::Cell::new(0);
        let run = |ok: bool| {
            runs.set(runs.get() + 1);
            async move { if ok { Ok(()) } else { Err(()) } }
        };
        assert!(sent.cell("a".into()).get_or_try_init(|| run(false)).await.is_err());
        for _ in 0..3 {
            assert!(sent.cell("a".into()).get_or_try_init(|| run(true)).await.is_ok());
        }
        assert_eq!(runs.get(), 2);
        for i in 0..MAX_SENT * 2 {
            sent.cell(i.to_string());
        }
        assert_eq!(sent.0.len(), MAX_SENT);
    }

    #[test]
    fn a_permission_shows_the_whole_command_and_only_answers_for_this_time() {
        let option = |id: &str, kind: &str| PermissionChoice { option_id: id.into(), name: id.into(), kind: kind.into() };
        let asked = |input: Value| {
            Asked::new(&Waiting {
                session_id: "s".into(),
                id: "p".into(),
                kind: "permission",
                title: "Run".into(),
                tool_call: Some(json!({ "rawInput": input })),
                options: vec![option("always", "allow_always"), option("once", "allow_once"), option("no", "reject_once")],
                schema: None,
            })
        };
        let ids = |a: &Asked| a.answers.iter().map(|a| a.id.clone()).collect::<Vec<_>>();
        let long = format!("echo {}; rm -rf build", "a".repeat(MAX_TEXT * 2));
        let a = asked(json!({ "command": long }));
        assert_eq!(a.command.as_deref(), Some(long.as_str()));
        assert_eq!(ids(&a), ["once", "no"]);
        assert_eq!(asked(json!({ "cmd": ["rm", "-rf", "a b"] })).command.as_deref(), Some(r#"["rm","-rf","a b"]"#));

        let edit = asked(json!({ "file_path": "/a", "new_string": "b" }));
        assert!(edit.command.is_none() && edit.detail.unwrap().contains("new_string"));

        // Too long to be read whole: it cannot be allowed
        let a = asked(json!({ "command": "a".repeat(MAX_DETAIL + 1) }));
        assert!(a.cut);
        assert_eq!(ids(&a), ["no"]);
    }

    #[test]
    fn reads_its_cookie_among_others() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, "a=1; plyfold_remote=abc; plyfold_remote_x=2".parse().unwrap());
        assert_eq!(cookie(&h), Some("abc"));
        h.insert(header::COOKIE, "plyfold_remote_x=2".parse().unwrap());
        assert_eq!(cookie(&h), None);
    }

    #[test]
    fn shrinks_files_and_images_but_keeps_answers() {
        let long = "あ".repeat(10_000);
        let mut tool = event(json!({"method": "session/update", "params": {"update": {"sessionUpdate": "tool_call", "rawOutput": long}}}).to_string());
        assert!(shrink(&mut tool));
        let v: Value = serde_json::from_str(&tool.payload).unwrap();
        assert_eq!(v["params"]["update"]["rawOutput"].as_str().unwrap().chars().count(), MAX_TEXT + 1);

        let mut answer = event(
            json!({"method": "session/update", "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "a".repeat(10_000)}}}})
                .to_string(),
        );
        let before = answer.payload.clone();
        assert!(shrink(&mut answer));
        assert_eq!(answer.payload, before);

        let mut image = event(
            json!({"method": "session/prompt", "params": {"prompt": [{"type": "image", "mimeType": "image/png", "data": "A".repeat(9000)}]}}).to_string(),
        );
        assert!(shrink(&mut image));
        assert!(image.payload.len() < 200);
        assert!(!shrink(&mut event(r#"{"params":{"update":{"sessionUpdate":"available_commands_update"}}}"#.into())));
    }
}
