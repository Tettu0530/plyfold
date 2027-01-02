//! Plyfold Remote: a small web server on this computer that lets paired phones follow and steer the sessions.
//!
//! It is off until turned on in Settings, listens on 127.0.0.1 only (Tailscale Serve, or another proxy the person sets
//! up, brings it to their own devices), and is a list of what may be done: reading sessions and their changes, and for a
//! device allowed to operate, starting a session, sending a prompt, switching the mode or model, stopping a turn,
//! answering a permission or a question, and starting, answering or stopping a workflow. A device with full access also
//! uses Git (remote_git.rs). Writing files, settings, keys, plugins and terminals have no route for a phone. A phone pairs with a code shown on this computer, is let in by
//! someone at it, and keeps a token in a cookie; only its hash is stored.
//!
//! The conversation is sent as the session's log, by event id: a phone that comes back asks for what follows the last
//! id it has, so nothing is lost or shown twice.

use std::collections::{HashMap, HashSet, VecDeque};
use std::convert::Infallible;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock, RwLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Query, Request, State as Shared};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use base64::Engine as _;
use plyfold_core::setup::{self, SetupProgress};
use plyfold_core::{Attachment, Category, ConfigOption, CoreError, Engine, EngineEvent, FormAnswer, SessionInfo, StartSession, Waiting};
use plyfold_store::{EventKind, EventRecord, SessionStatus, WorkflowRecord, WorkflowStatus};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, OnceCell, broadcast, mpsc, watch};

use crate::pairing::{self, Shared as PairingKey};
use crate::remote_manage::{folder_of, known_branch};
use crate::remote_push::{self, Sender, Subscription};
use crate::remote_serve::{self, Network, Reach};
use crate::{CmdResult, Host, Window, err, link, platform};

/// Fixed, because `tailscale serve` is pointed at it once. A development build runs beside the installed app
static PORT: LazyLock<u16> = LazyLock::new(|| {
    if cfg!(debug_assertions) {
        // Two development builds at once, to try one phone with both or link one to the other
        std::env::var("PLYFOLD_REMOTE_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(47821)
    } else {
        47820
    }
});
pub(crate) const COOKIE: &str = "plyfold_remote";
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
/// Photos the phone has already made smaller
const MAX_IMAGES: usize = 4;
/// The changes of one file, and of all files, that are sent whole
const MAX_PATCH: usize = 200 * 1024;
const MAX_PATCHES: usize = 1024 * 1024;
const MAX_COMMANDS: usize = 200;
const MAX_FILES: usize = 20;
/// The workflows of the open session a phone gets
const MAX_WORKFLOWS: usize = 10;
const MAX_IMAGE: usize = 3 * 1024 * 1024;
const MAX_MESSAGE: usize = MAX_BODY + MAX_IMAGES * (MAX_IMAGE / 3 * 4 + 1024);
const MAX_SENT: usize = 64;
/// What a permission is for must be seen whole to be allowed. Longer than this, it can only be refused from a phone
const MAX_DETAIL: usize = 60_000;
/// Someone who used this computer this recently is still at it, and sees its own notifications
const AT_COMPUTER: Duration = Duration::from_secs(60);
/// A phone says it is on screen every 10 seconds
const ON_SCREEN: Duration = Duration::from_secs(15);
/// News that asks for nothing is dropped if the person stays at the computer or on the page this long
const NEWS_LIFE: Duration = Duration::from_secs(120);
const NOTIFY_CHECK: Duration = Duration::from_secs(5);
/// How often to see that Tailscale still passes devices on, and to try again when it does not
const SERVED_CHECK: Duration = Duration::from_secs(60);
const REACH_CHECK: Duration = Duration::from_secs(30);
/// Changes are gathered this long before they are sent
const GATHER: Duration = Duration::from_millis(200);
/// How long a built `state` payload may be reused across phones when nothing newer arrived
const STATE_CACHE_TTL: Duration = Duration::from_secs(2);
/// How the phone's page and this server talk. A page kept from one computer may meet a newer or older one: raise it when
/// a page would misread what the other sends
const PROTOCOL: u32 = 1;

/// What the page may do. `others`: this person's other computers, which it also talks to
fn csp(others: &str) -> String {
    format!(
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:{others}; font-src 'self' data:; connect-src 'self'{others}; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    )
}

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
    /// The page it paired from, when that was another computer's: a phone keeps one page for all of them
    #[serde(default, skip_serializing_if = "Option::is_none")]
    page: Option<String>,
    /// Another computer's Plyfold rather than a phone's page. Only one of these can get full control
    #[serde(default)]
    computer: bool,
    /// Where its notifications go, if it wants them
    #[serde(default, skip_serializing_if = "Option::is_none")]
    push: Option<Subscription>,
    /// This computer is linking with it right now, and has not yet got what gets it in there (link.rs). Until then its
    /// token opens nothing, and nobody is asked to approve it. Not saved: the next start clears what is left
    #[serde(skip)]
    linking: bool,
}

/// The paired devices, kept in remote.json
pub(crate) struct Devices {
    path: PathBuf,
    list: Mutex<Vec<Device>>,
}

/// What a device may do. Operating is as good as running commands here: the agent does what it is told
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    #[default]
    View,
    Operate,
    /// A phone also commits, pushes and merges (remote_git.rs). A linked computer works here as if sitting at this one,
    /// terminals included (link_host.rs)
    Full,
}

struct Pairing {
    code: String,
    until: Instant,
    tries: u8,
    /// What a computer that wants to be linked has to prove next (pairing.rs)
    asked: Option<PairingKey>,
}

#[derive(PartialEq, Eq)]
struct StateMeta {
    computer: Option<String>,
    labels: Vec<(String, String)>,
    sort: String,
    chat_name: String,
    order: Vec<String>,
}

struct CachedState {
    built_at: Instant,
    meta: StateMeta,
    base: Value,
    rendered: [Option<Arc<String>>; 3],
}

impl CachedState {
    fn render(&mut self, access: Access) -> Arc<String> {
        let index = match access {
            Access::View => 0,
            Access::Operate => 1,
            Access::Full => 2,
        };
        if let Some(json) = &self.rendered[index] {
            return json.clone();
        }
        // A page from before there was a third level (0.33) knows only the first two
        let (shown_access, full) = if access == Access::Full { (Access::Operate, true) } else { (access, false) };
        let mut data = self.base.clone();
        data["access"] = json!(shown_access);
        data["full"] = json!(full);
        let json = Arc::new(serde_json::to_string(&data).unwrap_or_default());
        self.rendered[index] = Some(json.clone());
        json
    }
}

pub(crate) struct Remote {
    engine: Engine,
    window: Arc<dyn Window>,
    /// The host it is part of, once that is there
    host: OnceLock<Weak<Host>>,
    pub(crate) devices: Devices,
    pairing: Mutex<Option<Pairing>>,
    /// Names this computer may be reached by besides localhost (its tailnet name)
    hosts: RwLock<HashSet<String>>,
    wanted: watch::Sender<bool>,
    /// The program ends, which is not the person turning Remote off
    quitting: AtomicBool,
    /// Changes when a device is removed or the server stops, so open connections check themselves
    epoch: watch::Sender<u64>,
    listening: Mutex<Result<bool, String>>,
    sent: Mutex<Sent>,
    /// When each device last said its page is on screen
    on_screen: Mutex<HashMap<String, Instant>>,
    push_key: Mutex<Option<Arc<Sender>>>,
    /// What this computer is called, for a phone with several
    name: OnceLock<String>,
    /// How far having Tailscale pass devices on has come
    reach: watch::Sender<Reach>,
    /// The first request to the address is on its way, which gets the certificate
    warming: AtomicBool,
    look_again: Notify,
    /// Shared `state` SSE payload across connected phones
    state_cache: Mutex<Option<CachedState>>,
}

/// The latest prompts by device and the phone's own id for them, so one sent again over a poor connection runs once.
/// Each keeps what was answered: nothing for a message, the session for a new one
#[derive(Default)]
struct Sent(VecDeque<(String, Arc<OnceCell<String>>)>);

impl Sent {
    fn cell(&mut self, key: String) -> Arc<OnceCell<String>> {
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

pub(crate) fn random_hex(bytes: usize) -> Result<String, getrandom::Error> {
    let mut buf = vec![0; bytes];
    getrandom::fill(&mut buf)?;
    Ok(hex(&buf))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hash(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

impl Remote {
    pub(crate) fn new(engine: Engine, window: Arc<dyn Window>, data_dir: &Path) -> Arc<Self> {
        let remote = Arc::new(Self {
            engine,
            window,
            host: OnceLock::new(),
            devices: Devices::open(data_dir),
            pairing: Mutex::new(None),
            hosts: RwLock::default(),
            wanted: watch::Sender::new(false),
            quitting: AtomicBool::new(false),
            epoch: watch::Sender::new(0),
            listening: Mutex::new(Ok(false)),
            sent: Mutex::default(),
            on_screen: Mutex::default(),
            push_key: Mutex::default(),
            name: OnceLock::new(),
            reach: watch::Sender::new(Reach::Trying),
            warming: AtomicBool::new(false),
            look_again: Notify::new(),
            state_cache: Mutex::new(None),
        });
        tokio::spawn(remote.clone().run());
        tokio::spawn(remote.clone().announce());
        remote
    }

    pub(crate) fn set_enabled(&self, on: bool) {
        self.wanted.send_if_modified(|v| std::mem::replace(v, on) != on);
        if !on {
            *self.pairing.lock().unwrap() = None;
        }
    }

    pub(crate) fn listening(&self) -> (u16, Result<bool, String>) {
        (*PORT, self.listening.lock().unwrap().clone())
    }

    /// Let nobody in any more, and leave the address in Tailscale for the next start
    pub(crate) fn quit(&self) {
        self.quitting.store(true, Ordering::Relaxed);
        self.set_enabled(false);
    }

    /// Serve while turned on, for as long as the app runs
    async fn run(self: Arc<Self>) {
        let mut wanted = self.wanted.subscribe();
        loop {
            if wanted.wait_for(|on| *on).await.is_err() {
                return;
            }
            let address = SocketAddr::from((Ipv4Addr::LOCALHOST, *PORT));
            match tokio::net::TcpListener::bind(address).await {
                Ok(listener) => {
                    *self.listening.lock().unwrap() = Ok(true);
                    let _ = self.name.set(self.own_name().await);
                    let mut stop = self.wanted.subscribe();
                    let stopped = async move {
                        let _ = stop.wait_for(|on| !*on).await;
                    };
                    let served = async { axum::serve(listener, router(self.clone())).await };
                    // Dropping the server closes the listener; open connections end when the epoch changes
                    tokio::select! {
                        _ = served => {}
                        () = stopped => if !self.quitting.load(Ordering::Relaxed) {
                            remote_serve::withdraw(*PORT).await;
                        },
                        () = self.keep_reachable() => {}
                    }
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

    async fn own_name(&self) -> String {
        let output = tokio::process::Command::from(platform::command("hostname")).stdin(std::process::Stdio::null()).output().await;
        let name = output.map(|o| String::from_utf8_lossy(&o.stdout).trim().trim_end_matches(".local").to_string()).unwrap_or_default();
        let name = if name.is_empty() { "Computer".into() } else { name };
        if *PORT == 47831 { format!("{name} (Test)") } else { name }
    }

    /// Have Tailscale pass this person's devices on to this server, now and whenever it is found not to
    async fn keep_reachable(&self) {
        let mut answered = None;
        loop {
            let network = remote_serve::look(*PORT).await;
            self.know(&network);
            let wait = match &network {
                Network::Ready { address: Some(address), .. } => {
                    self.reach.send_replace(Reach::Ready);
                    if answered.as_ref() != Some(address) {
                        // The certificate is made for the first one who asks, and takes a while: not the phone
                        self.warming.store(true, Ordering::Relaxed);
                        remote_serve::warm(address).await;
                        self.warming.store(false, Ordering::Relaxed);
                        answered = Some(address.clone());
                    }
                    SERVED_CHECK
                }
                Network::Ready { address: None, .. } => {
                    let reach = remote_serve::serve(&network, *PORT).await;
                    let served = reach == Reach::Ready;
                    self.reach.send_replace(reach);
                    if served { Duration::ZERO } else { REACH_CHECK }
                }
                Network::Missing | Network::Stopped => REACH_CHECK,
            };
            // Sooner when someone looks at the settings: they may just have allowed it
            let _ = tokio::time::timeout(wait, self.look_again.notified()).await;
        }
    }

    fn know(&self, network: &Network) {
        if let Network::Ready { address, .. } = network {
            *self.hosts.write().unwrap() = address.iter().cloned().collect();
        }
    }

    fn device(&self, headers: &HeaderMap) -> Option<Device> {
        self.devices.behind(headers)
    }

    fn access(&self, id: &str) -> Option<Access> {
        self.devices.access(id)
    }

    pub(crate) fn operates(&self, headers: &HeaderMap) -> Result<String, StatusCode> {
        self.devices.operates(headers)
    }

    pub(crate) fn controls(&self, headers: &HeaderMap) -> Result<String, StatusCode> {
        self.devices.controls(headers)
    }

    /// Whether it still has it
    pub(crate) fn in_control(&self, id: &str) -> bool {
        self.devices.in_control(id)
    }

    pub(crate) fn belongs_to(&self, host: &Arc<Host>) {
        let _ = self.host.set(Arc::downgrade(host));
    }

    /// None while the app starts or ends
    pub(crate) fn host(&self) -> Option<Arc<Host>> {
        self.host.get()?.upgrade()
    }

    pub(crate) fn window(&self) -> &dyn Window {
        &*self.window
    }

    pub(crate) fn engine(&self) -> &Engine {
        &self.engine
    }

    /// Changes when a device is removed or may do something else, and when the server stops
    pub(crate) fn epoch(&self) -> watch::Receiver<u64> {
        self.epoch.subscribe()
    }

    /// Whether the device behind a request may read this session
    fn reads(&self, headers: &HeaderMap, session: &str) -> Result<(), StatusCode> {
        let device = self.device(headers).ok_or(StatusCode::UNAUTHORIZED)?;
        if !device.approved {
            return Err(StatusCode::FORBIDDEN);
        }
        if !self.engine.store().get_session(session).is_ok_and(|s| visible(&s)) {
            return Err(StatusCode::NOT_FOUND);
        }
        Ok(())
    }

    /// The same, for something done in this session
    fn operator(&self, headers: &HeaderMap, session: &str) -> Result<String, StatusCode> {
        let device = self.operates(headers)?;
        if !self.engine.store().get_session(session).is_ok_and(|s| visible(&s)) {
            return Err(StatusCode::NOT_FOUND);
        }
        Ok(device)
    }

    /// The same, for something that takes full access
    pub(crate) fn full(&self, headers: &HeaderMap, session: &str) -> Result<(), StatusCode> {
        self.devices.full(headers)?;
        self.reads(headers, session)
    }

    pub(crate) fn seen(&self, id: &str) {
        let _ = self.devices.change(id, |d| d.last_seen = now_ms());
    }

    fn take_code(&self, code: &str) -> bool {
        take_code(&mut self.pairing.lock().unwrap(), code, Instant::now())
    }

    /// Where this person's other devices reach this computer, when they can
    pub(crate) async fn own_address(&self) -> Option<String> {
        if !matches!(*self.listening.lock().unwrap(), Ok(true)) {
            return None;
        }
        if cfg!(debug_assertions) && std::env::var_os("PLYFOLD_REMOTE_PORT").is_some() {
            return Some(format!("http://127.0.0.1:{}", *PORT));
        }
        match remote_serve::look(*PORT).await {
            Network::Ready { address, .. } => address.map(|a| format!("https://{a}")),
            _ => None,
        }
    }

    fn allowed_host(&self, host: &str) -> bool {
        host == format!("127.0.0.1:{}", *PORT) || host == format!("localhost:{}", *PORT) || self.hosts.read().unwrap().contains(host)
    }

    fn csp(&self) -> String {
        csp(&self.hosts.read().unwrap().iter().filter_map(|h| tailnet(h)).map(|t| format!(" https://*.{t}:*")).collect::<String>())
    }
}

impl Devices {
    pub(crate) fn open(data_dir: &Path) -> Self {
        let path = data_dir.join("remote.json");
        let list = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        Self { path, list: Mutex::new(list) }
    }

    fn save(&self, devices: &[Device]) -> std::io::Result<()> {
        write_private(&self.path, &serde_json::to_vec_pretty(devices)?)
    }

    /// The device a request comes from, by the token in its cookie. Every route asks here first, so one this computer is
    /// still linking with is nobody to all of them
    fn behind(&self, headers: &HeaderMap) -> Option<Device> {
        self.by_token(headers).filter(|d| !d.linking)
    }

    fn by_token(&self, headers: &HeaderMap) -> Option<Device> {
        let wanted = hash(cookie(headers)?);
        self.list.lock().unwrap().iter().find(|d| d.token_hash == wanted).cloned()
    }

    /// What a device may do now. None: it was removed, or nobody has let it in
    fn access(&self, id: &str) -> Option<Access> {
        self.list.lock().unwrap().iter().find(|d| d.id == id && d.approved).map(|d| d.access)
    }

    /// The device behind a request that changes something, if it may do so at all
    fn operates(&self, headers: &HeaderMap) -> Result<String, StatusCode> {
        let device = self.behind(headers).ok_or(StatusCode::UNAUTHORIZED)?;
        if !device.approved || device.access == Access::View {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok(device.id)
    }

    /// The device behind a request, if it was given full access
    fn full(&self, headers: &HeaderMap) -> Result<Device, StatusCode> {
        let device = self.behind(headers).ok_or(StatusCode::UNAUTHORIZED)?;
        if !device.approved || device.access != Access::Full {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok(device)
    }

    /// The linked computer behind a request, if it may work here. A phone never may, whatever its access: its page has no
    /// use for a terminal, and a browser keeps its cookie less well
    pub(crate) fn controls(&self, headers: &HeaderMap) -> Result<String, StatusCode> {
        self.full(headers).and_then(|d| if d.computer { Ok(d.id) } else { Err(StatusCode::FORBIDDEN) })
    }

    fn in_control(&self, id: &str) -> bool {
        self.list.lock().unwrap().iter().any(|d| d.id == id && d.approved && d.computer && d.access == Access::Full)
    }

    /// The computer that asks to be unlinked. Also one that refuses while this computer is still linking with it: all it
    /// can do is give up its own place
    pub(crate) fn leaves(&self, headers: &HeaderMap) -> Option<String> {
        self.controls(headers).ok().or_else(|| self.by_token(headers).filter(|d| d.linking).map(|d| d.id))
    }

    /// The device's id and the token it shows from now on. It may do nothing yet
    fn add(&self, name: String, page: Option<String>, computer: bool, linking: bool) -> Result<(String, String), String> {
        let token = random_hex(32).map_err(err)?;
        let at = now_ms();
        let device = Device {
            id: random_hex(8).map_err(err)?,
            name,
            token_hash: hash(&token),
            created_at: at,
            last_seen: at,
            approved: false,
            access: Access::View,
            page,
            computer,
            push: None,
            linking,
        };
        let id = device.id.clone();
        let mut devices = self.list.lock().unwrap();
        if devices.len() >= MAX_DEVICES {
            return Err("Too many devices".into());
        }
        let mut next = devices.clone();
        next.push(device);
        self.save(&next).map_err(err)?;
        *devices = next;
        Ok((id, token))
    }

    /// Make a place for a computer that someone here is linking with. What it will show to get in, as a cookie, opens
    /// nothing until `let_in`
    pub(crate) fn add_linking(&self, name: String) -> Result<(String, String), String> {
        let (id, token) = self.add(name, None, true, true)?;
        Ok((id, format!("{}={token}", *OWN_COOKIE)))
    }

    /// The link with this computer is made and saved: it may work here from now on. False if it left meanwhile
    pub(crate) fn let_in(&self, id: &str) -> std::io::Result<bool> {
        let mut there = false;
        self.change(id, |d| {
            there = true;
            (d.approved, d.access, d.linking) = (true, Access::Full, false);
        })?;
        Ok(there)
    }

    pub(crate) fn forget(&self, id: &str) -> std::io::Result<()> {
        let mut devices = self.list.lock().unwrap();
        let next: Vec<Device> = devices.iter().filter(|d| d.id != id).cloned().collect();
        self.save(&next)?;
        *devices = next;
        Ok(())
    }

    fn change(&self, id: &str, change: impl FnOnce(&mut Device)) -> std::io::Result<()> {
        let mut devices = self.list.lock().unwrap();
        let mut next = devices.clone();
        let Some(device) = next.iter_mut().find(|d| d.id == id) else { return Ok(()) };
        change(device);
        self.save(&next)?;
        *devices = next;
        Ok(())
    }

    /// The devices the person here is shown and asked about
    fn shown(&self) -> Vec<Device> {
        self.list.lock().unwrap().iter().filter(|d| !d.linking).cloned().collect()
    }

    /// The ids of all computers on the list, and whether each was let in
    pub(crate) fn computers(&self) -> Vec<(String, bool)> {
        self.list.lock().unwrap().iter().filter(|d| d.computer).map(|d| (d.id.clone(), d.approved)).collect()
    }

    /// Take these off the list, even if that cannot be saved now: the next start then does it again
    pub(crate) fn clear(&self, ids: &[String]) {
        let mut devices = self.list.lock().unwrap();
        devices.retain(|d| !ids.contains(&d.id));
        if let Err(error) = self.save(&devices) {
            eprintln!("could not save the list of devices: {error}");
        }
    }
}

#[cfg(test)]
impl Devices {
    /// Whether all that the routes ask about a request says no
    pub(crate) fn nobody(&self, headers: &HeaderMap) -> bool {
        let known = self.by_token(headers).is_some_and(|d| self.access(&d.id).is_some());
        self.behind(headers).is_none() && self.operates(headers).is_err() && self.controls(headers).is_err() && !known
    }

    pub(crate) fn nobody_waits(&self) -> bool {
        self.shown().iter().all(|d| d.approved)
    }

    pub(crate) fn all_ids(&self) -> Vec<String> {
        self.list.lock().unwrap().iter().map(|d| d.id.clone()).collect()
    }
}

/// Write a file only this person can read, whole or not at all
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&tmp)?.write_all(bytes)?;
    std::fs::rename(tmp, path)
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

/// A computer begins to link: the answer to its message, and the proof that this one knows the code. Each time counts as
/// a try, since it tells whether one guess was right
fn begin_link(pairing: &mut Option<Pairing>, host: &str, message: &str, now: Instant) -> Option<(String, String)> {
    let p = pairing.as_mut()?;
    if p.until <= now || p.tries >= CODE_TRIES {
        *pairing = None;
        return None;
    }
    p.tries += 1;
    let (message, proof, asked) = pairing::answer(&p.code, host, message)?;
    p.asked = Some(asked);
    Some((message, proof))
}

/// Whether the computer that began to link knows the code and vouches for `back`. The code works once
fn end_link(pairing: &mut Option<Pairing>, back: &link::Back, proof: &str, now: Instant) -> bool {
    let Some(p) = pairing.as_mut() else { return false };
    let right = p.asked.take().is_some_and(|key| p.until > now && key.vouched(&back.address, &back.cookie, proof));
    if right {
        *pairing = None;
    }
    right
}

/// Development builds share the installed app's host name, and so its set of cookies: each has one of its own
static OWN_COOKIE: LazyLock<String> = LazyLock::new(|| if cfg!(debug_assertions) { format!("{COOKIE}_{}", *PORT) } else { COOKIE.into() });

fn cookie(headers: &HeaderMap) -> Option<&str> {
    let named = |name: &str| {
        let mut pairs = headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(';'));
        pairs.find_map(|pair| pair.trim().strip_prefix(name)?.strip_prefix('='))
    };
    named(&OWN_COOKIE)
}

/// The person's own network, from a computer's name in it: `pc.example.ts.net` is in `example.ts.net`
fn tailnet(host: &str) -> Option<&str> {
    let (host, port) = host.split_once(':').unwrap_or((host, "443"));
    let (name, net) = host.split_once('.')?;
    let own = net.strip_suffix(".ts.net")?;
    let plain = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    (plain(name) && plain(own) && port.parse::<u16>().is_ok()).then_some(net)
}

/// The page of another of this person's computers, when a request comes from one. A phone keeps one page and talks to
/// each computer directly. Being in the network is not enough: `guard` also asks that the phone paired from that page
fn other_page(headers: &HeaderMap, allowed: impl Fn(&str) -> bool) -> Option<String> {
    let text = |name: header::HeaderName| headers.get(name).and_then(|v| v.to_str().ok());
    let host = text(header::HOST).filter(|h| allowed(h))?;
    let origin = text(header::ORIGIN)?;
    let from = origin.strip_prefix("https://")?;
    (from != host && tailnet(from)? == tailnet(host)?).then(|| origin.to_string())
}

/// Whether another site's page makes the browser ask for this without saying so (an image, a script)
fn unnamed_page(headers: &HeaderMap) -> bool {
    !headers.contains_key(header::ORIGIN) && headers.get("sec-fetch-site").is_some_and(|v| v == "same-site" || v == "cross-site")
}

/// The server on a port of its own, and its address
#[cfg(test)]
pub(crate) async fn served(remote: &Arc<Remote>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let host = listener.local_addr().unwrap().to_string();
    remote.hosts.write().unwrap().insert(host.clone());
    let app = router(remote.clone());
    tokio::spawn(async move { axum::serve(listener, app).await });
    format!("http://{host}")
}

fn router(remote: Arc<Remote>) -> axum::Router {
    axum::Router::new()
        .route("/api/me", get(me))
        .route("/api/pair", post(pair))
        .route("/api/pair/begin", post(link_begin))
        .route("/api/leave", post(leave))
        .route("/api/computers", get(computers))
        .route("/api/events", get(events))
        .route("/api/prompt", post(prompt).layer(DefaultBodyLimit::max(MAX_MESSAGE)))
        .route("/api/new", get(choices))
        .route("/api/option", post(option))
        .route("/api/changes", get(changes))
        .route("/api/image", get(image))
        .route("/api/start", post(start).layer(DefaultBodyLimit::max(MAX_MESSAGE)))
        .route("/api/stop", post(stop))
        .route("/api/push", get(push_state).post(set_push).layer(DefaultBodyLimit::max(8 * 1024)))
        .route("/api/screen", post(screen))
        .route("/api/permission", post(permission))
        .route("/api/workflow", post(workflow).layer(DefaultBodyLimit::max(MAX_BODY)))
        .route("/api/files", get(files))
        .route("/api/form", post(form).layer(DefaultBodyLimit::max(MAX_BODY)))
        .merge(crate::link_host::routes())
        .merge(crate::remote_manage::routes())
        .merge(crate::remote_git::routes())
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
    let path = request.uri().path();
    let api = path.starts_with("/api/");
    let own = same_site(request.headers(), request.method(), |h| remote.allowed_host(h)) && !(api && unnamed_page(request.headers()));
    let other = other_page(request.headers(), |h| remote.allowed_host(h)).filter(|_| api);
    // A message with photos is large: it is read only from a device that may send one
    let large = matches!(path, "/api/prompt" | "/api/start");
    let mut response = if !own && other.is_none() {
        StatusCode::FORBIDDEN.into_response()
    } else if other.is_some() && *request.method() == Method::OPTIONS {
        // The browser asks first, without the cookie, whether that page may call at all
        let headers = [
            (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, POST"),
            (header::ACCESS_CONTROL_ALLOW_HEADERS, "content-type"),
            (header::ACCESS_CONTROL_MAX_AGE, "600"),
        ];
        (headers, StatusCode::NO_CONTENT).into_response()
    } else if other.is_some() && path != "/api/pair" && remote.device(request.headers()).is_none_or(|d| d.page != other) {
        StatusCode::UNAUTHORIZED.into_response()
    } else {
        match remote.operates(request.headers()) {
            Err(status) if large => status.into_response(),
            _ => next.run(request).await,
        }
    };
    let headers = response.headers_mut();
    if let Some(origin) = other.and_then(|o| HeaderValue::from_str(&o).ok()) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.insert(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, HeaderValue::from_static("true"));
    }
    headers.append(header::VARY, HeaderValue::from_static("origin"));
    if let Ok(csp) = HeaderValue::from_str(&remote.csp()) {
        headers.insert(header::CONTENT_SECURITY_POLICY, csp);
    }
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
    // At the top, because a service worker only looks after pages below its own address
    if path == "/sw.js" {
        return Some("remote/sw.js");
    }
    let file = path.strip_prefix('/')?;
    let plain = file.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'/')) && !file.contains("..");
    (plain && (file.starts_with("assets/") || file.starts_with("remote/"))).then_some(file)
}

async fn page(Shared(remote): Shared<Arc<Remote>>, request: Request) -> Response {
    let Some(file) = (*request.method() == Method::GET).then(|| page_file(request.uri().path())).flatten() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // A development build of the app has no bundled page: serve the last `npm run build`
    let built = if cfg!(debug_assertions) {
        tokio::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/desktop/dist").join(file)).await.ok()
    } else {
        None
    };
    let bytes = built.or_else(|| remote.window.page(file));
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
    /// From a phone, whose page this computer serves
    code: Option<String>,
    /// Another computer proves the code instead (see link_begin), and says how to get to it: linking goes both ways
    proof: Option<String>,
    back: Option<link::Back>,
}

#[derive(Deserialize)]
struct BeginBody {
    message: String,
}

/// Another computer wants to link. It learns whether this one knows the code before it hands anything over
async fn link_begin(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<BeginBody>) -> Response {
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
    match begin_link(&mut remote.pairing.lock().unwrap(), host, &body.message, Instant::now()) {
        Some((message, proof)) => Json(json!({ "message": message, "proof": proof })).into_response(),
        None => StatusCode::FORBIDDEN.into_response(),
    }
}

/// What to call a phone in the list of devices
fn device_name(headers: &HeaderMap) -> &'static str {
    let agent = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).unwrap_or_default();
    ["iPhone", "iPad", "Android", "Macintosh", "Windows", "Linux"].into_iter().find(|n| agent.contains(n)).map_or("Browser", |n| match n {
        "Macintosh" => "Mac",
        n => n,
    })
}

/// A linked computer says its own name, encoded because a header takes plain text only
pub(crate) const COMPUTER: &str = "x-plyfold-computer";

fn computer_name(header: &str) -> String {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(header).unwrap_or_default();
    let name: String = String::from_utf8_lossy(&bytes).chars().filter(|c| !c.is_control()).take(60).collect();
    if name.trim().is_empty() { "Computer".into() } else { name.trim().into() }
}

async fn pair(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<PairBody>) -> Response {
    let known = match (&body.code, &body.proof, &body.back) {
        (Some(code), None, None) => remote.take_code(code.trim()),
        (None, Some(proof), Some(back)) => {
            let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
            link::same_network(&back.address, host) && end_link(&mut remote.pairing.lock().unwrap(), back, proof, Instant::now())
        }
        _ => return StatusCode::BAD_REQUEST.into_response(),
    };
    if !known {
        return StatusCode::FORBIDDEN.into_response();
    }
    let page = other_page(&headers, |h| remote.allowed_host(h));
    // The same phone pairing again takes its own place in the list
    if let Some(before) = remote.device(&headers) {
        let _ = remote.forget(&before.id);
    }
    let computer = headers.get(COMPUTER).and_then(|v| v.to_str().ok()).map(computer_name);
    let name = computer.clone().unwrap_or_else(|| device_name(&headers).into());
    if computer.is_some() != body.back.is_some() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match remote.devices.add(name, page, computer.is_some(), false) {
        Ok((id, token)) => {
            if let Some(back) = &body.back
                && remote.host().is_none_or(|host| link::offered(&host, &id, back).is_err())
            {
                let _ = remote.forget(&id);
                return StatusCode::BAD_REQUEST.into_response();
            }
            let cookie = format!("{}={token}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict", *OWN_COOKIE);
            remote.devices_changed();
            ([(header::SET_COOKIE, cookie)], StatusCode::NO_CONTENT).into_response()
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// The phone no longer wants this computer
async fn leave(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap) -> StatusCode {
    let Some(device) = remote.device(&headers) else { return StatusCode::NO_CONTENT };
    remote.forget(&device.id).map_or(StatusCode::INTERNAL_SERVER_ERROR, |()| StatusCode::NO_CONTENT)
}

/// The person's other computers that are on now, for a phone to add one without typing its address
async fn computers(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap) -> Response {
    if remote.device(&headers).is_none_or(|d| !d.approved) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let status = remote_serve::json(&["status", "--json"]).await.unwrap_or_default();
    Json(peers(&status)).into_response()
}

pub(crate) fn peers(status: &Value) -> Vec<Value> {
    let own = status["Self"]["DNSName"].as_str().map(|n| n.trim_end_matches('.')).and_then(tailnet);
    let mut found: Vec<Value> = status["Peer"]
        .as_object()
        .into_iter()
        .flat_map(|peers| peers.values())
        .filter(|p| p["Online"] == true && matches!(p["OS"].as_str(), Some("macOS" | "windows" | "linux")))
        .filter_map(|p| {
            let host = p["DNSName"].as_str()?.trim_end_matches('.');
            (own.is_some() && tailnet(host) == own).then(|| json!({ "host": host, "name": p["HostName"].as_str().unwrap_or(host) }))
        })
        .collect();
    found.sort_by_key(|p| p["name"].as_str().unwrap_or_default().to_lowercase());
    found
}

#[derive(Deserialize)]
struct PromptBody {
    session: String,
    /// The phone's own id for this message
    id: String,
    text: String,
    #[serde(default)]
    images: Vec<String>,
    /// Files named with @, by their path in the session's folder
    #[serde(default)]
    files: Vec<String>,
    /// Another session, or profiles, the message is for
    #[serde(default)]
    to: Option<Recipients>,
}

#[derive(Deserialize)]
struct StartBody {
    /// The phone's own id for this session
    id: String,
    /// One of the folders `choices` gave. None: a conversation without one
    #[serde(default)]
    folder: Option<String>,
    /// One of the profiles it gave
    profile: String,
    worktree: bool,
    /// The branch the worktree starts from, when not the usual one
    #[serde(default)]
    base: Option<String>,
    text: String,
    #[serde(default)]
    images: Vec<String>,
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
        CoreError::UntrustedRepo(_) => (StatusCode::CONFLICT, "untrusted"),
        _ => (StatusCode::INTERNAL_SERVER_ERROR, "failed"),
    }
}

pub(crate) fn refused(error: &CoreError) -> Response {
    let (status, reason) = refusal(error);
    (status, Json(json!({ "reason": reason, "message": error.to_string() }))).into_response()
}

/// Do something in the engine to its end, even if the phone goes away meanwhile, and answer with how it went
pub(crate) async fn act(work: impl Future<Output = Result<(), CoreError>> + Send + 'static) -> Response {
    match tokio::spawn(work).await {
        Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(error)) => refused(&error),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn prompt(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<PromptBody>) -> Response {
    let device = match remote.operator(&headers, &body.session) {
        Ok(device) => device,
        Err(status) => return status.into_response(),
    };
    let Some(mut attached) = message(&body.id, &body.text, &body.images) else { return StatusCode::BAD_REQUEST.into_response() };
    if body.files.len() > MAX_FILES {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let cell = remote.sent.lock().unwrap().cell(format!("{device} {}", body.id));
    let engine = remote.engine.clone();
    act(async move {
        if !body.files.is_empty() {
            let root = root_of(&engine, &body.session);
            // One that is gone since it was picked stays in the text only
            attached.extend(body.files.iter().filter_map(|f| inside(root.as_deref()?, f)).map(|path| Attachment::File { path }));
        }
        let text = match &body.to {
            None => body.text.clone(),
            Some(Recipients::Session { session }) => engine.prepare_session_message(&body.session, session, &body.text)?,
            Some(Recipients::Profiles { profiles }) => engine.prepare_profile_task(&body.session, profiles, &body.text)?,
        };
        let run = async || engine.prompt_from_outside(&body.session, &text, &attached).await.map(|()| String::new());
        cell.get_or_try_init(run).await.map(|_| ())
    })
    .await
}

/// The photos of a message that can be sent: it says or shows something, and all of it is within the limits
fn message(id: &str, text: &str, images: &[String]) -> Option<Vec<Attachment>> {
    let fits = !id.is_empty() && id.len() <= 64 && text.chars().count() <= MAX_SENT_PROMPT && images.len() <= MAX_IMAGES;
    if !fits || (text.trim().is_empty() && images.is_empty()) {
        return None;
    }
    let image = |data: &String| {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data).ok().filter(|b| b.len() <= MAX_IMAGE)?;
        let mime = plyfold_core::attach::sniff_image(&bytes)?.to_string();
        Some(Attachment::Image { data: data.clone(), mime, name: None })
    };
    images.iter().map(image).collect()
}

/// Who a message is for, when not the session's own agent
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Recipients {
    Session { session: String },
    Profiles { profiles: Vec<plyfold_core::mailbox::MentionedProfile> },
}

/// Where a session works
fn root_of(engine: &Engine, session: &str) -> Option<PathBuf> {
    let s = engine.store().get_session(session).ok()?;
    s.worktree_path.or(s.repo_path).map(PathBuf::from)
}

/// The full path of a file the phone named, if it is one in `root`
fn inside(root: &Path, file: &str) -> Option<String> {
    let path = root.join(file).canonicalize().ok()?;
    (path.is_file() && path.starts_with(root.canonicalize().ok()?)).then(|| root.join(file).to_string_lossy().into_owned())
}

#[derive(Deserialize)]
struct FilesQuery {
    session: String,
    #[serde(default)]
    q: String,
}

/// Files to name with @, by their path in the session's folder
async fn files(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Query(query): Query<FilesQuery>) -> Response {
    if let Err(status) = remote.operator(&headers, &query.session) {
        return status.into_response();
    }
    let engine = remote.engine.clone();
    let found = tokio::task::spawn_blocking(move || match root_of(&engine, &query.session) {
        Some(root) if root.is_dir() => {
            engine.check_repo(&root)?;
            Ok(crate::files::INDEX.search(&root, &query.q, 30).into_iter().filter(|h| !h.directory).map(|h| h.path).collect())
        }
        _ => Ok(Vec::new()),
    });
    match found.await {
        Ok(Ok(found)) => Json::<Vec<String>>(found).into_response(),
        Ok(Err(error)) => refused(&error),
        Err(_) => Json(Vec::<String>::new()).into_response(),
    }
}

#[derive(Deserialize)]
struct WorkflowBody {
    id: String,
    #[serde(flatten)]
    act: WorkflowAct,
}

#[derive(Deserialize)]
#[serde(tag = "act", rename_all = "snake_case")]
enum WorkflowAct {
    Allow { access: Option<plyfold_store::Access> },
    Deny,
    Stop,
    Answer { answer: Value },
}

async fn workflow(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<WorkflowBody>) -> Response {
    let known = remote.engine.workflow(&body.id).ok();
    if let Err(status) = remote.operator(&headers, known.as_ref().map_or("", |w| &w.session_id)) {
        return status.into_response();
    }
    // What was not shown whole is allowed on the computer
    if matches!(body.act, WorkflowAct::Allow { .. }) && known.as_ref().is_none_or(too_long) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if let (WorkflowAct::Allow { access }, Some(w)) = (&body.act, &known)
        && raises_to_unrestricted(*access, w.governance.access)
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let engine = remote.engine.clone();
    act(async move {
        match body.act {
            WorkflowAct::Allow { access } => engine.approve_workflow(&body.id, access),
            WorkflowAct::Deny => engine.deny_workflow(&body.id).await,
            WorkflowAct::Stop => engine.stop_workflow(&body.id).await,
            WorkflowAct::Answer { answer } => engine.answer_workflow(&body.id, answer),
        }
    })
    .await
}

/// Unrestricted access is chosen on the computer, where its warning is shown; a phone allows it only when it was
fn raises_to_unrestricted(access: Option<plyfold_store::Access>, asked: plyfold_store::Access) -> bool {
    use plyfold_store::Access;
    access == Some(Access::Unrestricted) && asked != Access::Unrestricted
}

/// Whether a phone gets only a part of what the person is asked to allow
fn too_long(w: &WorkflowRecord) -> bool {
    let long = |t: &str| t.chars().count() > MAX_DETAIL;
    long(&w.script) || long(&w.inputs.to_string()) || w.ultra.as_ref().is_some_and(|u| long(&u.goal)) || long(&w.governance.commands.join("\n"))
}

struct EmptyObject;

impl Serialize for EmptyObject {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        serializer.serialize_map(Some(0))?.end()
    }
}

/// Serialize `value` pretty-printed, stopping as soon as `limit` characters have been written
fn pretty_cut(value: &Value, limit: usize) -> String {
    struct Bounded {
        buf: Vec<u8>,
        chars: usize,
        limit: usize,
        cut: bool,
    }
    impl std::io::Write for Bounded {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            if data.is_ascii() {
                let rem = self.limit - self.chars;
                if data.len() > rem {
                    self.buf.extend_from_slice(&data[..rem]);
                    self.chars = self.limit;
                    self.cut = true;
                    return Err(std::io::Error::other("limit"));
                }
                self.buf.extend_from_slice(data);
                self.chars += data.len();
                return Ok(data.len());
            }
            for &b in data {
                if (b & 0xC0) != 0x80 {
                    if self.chars == self.limit {
                        self.cut = true;
                        return Err(std::io::Error::other("limit"));
                    }
                    self.chars += 1;
                }
                self.buf.push(b);
            }
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut out = Bounded { buf: Vec::with_capacity(1024), chars: 0, limit, cut: false };
    match serde_json::to_writer_pretty(&mut out, value) {
        Ok(()) => String::from_utf8(out.buf).unwrap_or_default(),
        Err(_) if out.cut => {
            let mut s = String::from_utf8(out.buf).unwrap_or_default();
            s.push('…');
            s
        }
        Err(_) => String::new(),
    }
}

#[derive(Serialize)]
struct RemoteWorkflowView<'a> {
    id: &'a str,
    session_id: &'a str,
    title: &'a str,
    script: &'a str,
    inputs: &'a Value,
    profile: &'a Option<String>,
    concurrency: u32,
    status: WorkflowStatus,
    phase: &'a Option<String>,
    log: &'a [String],
    agents: &'a [plyfold_store::WorkflowAgent],
    result: Option<String>,
    error: &'a Option<String>,
    created_at: i64,
    finished_at: Option<i64>,
    governance: &'a plyfold_store::WorkflowGovernance,
    audit: [(); 0],
    tokens: u64,
    question: &'a Option<plyfold_store::WorkflowQuestion>,
    state: EmptyObject,
    ultra: &'a Option<plyfold_store::UltraState>,
    cut: bool,
}

/// A workflow as a phone shows it: what is asked in full, and of the rest what fits on its screen
fn workflow_view(w: &WorkflowRecord) -> Value {
    let pending = w.status == WorkflowStatus::Pending;
    let view = RemoteWorkflowView {
        id: &w.id,
        session_id: &w.session_id,
        title: &w.title,
        script: if pending { &w.script } else { "" },
        inputs: if pending { &w.inputs } else { &Value::Null },
        profile: &w.profile,
        concurrency: w.concurrency,
        status: w.status,
        phase: &w.phase,
        log: &w.log[w.log.len().saturating_sub(40)..],
        agents: &w.agents,
        result: w.result.as_ref().map(|r| pretty_cut(r, MAX_DETAIL)),
        error: &w.error,
        created_at: w.created_at,
        finished_at: w.finished_at,
        governance: &w.governance,
        audit: [],
        tokens: w.tokens,
        question: &w.question,
        state: EmptyObject,
        ultra: &w.ultra,
        // Only what waits to be allowed is asked in full
        cut: pending && too_long(w),
    };
    let mut v = serde_json::to_value(view).unwrap_or_default();
    trim(&mut v, MAX_DETAIL);
    if let Some(agents) = v["agents"].as_array_mut() {
        agents.iter_mut().for_each(|a| trim(a, 600));
    }
    v
}

/// A folder's id for the phone, which is not told its path
pub(crate) fn folder_id(path: &str) -> String {
    hash(path)[..16].to_string()
}

/// Folders sessions have worked in that are still there, the latest first
pub(crate) fn folders(engine: &Engine) -> Vec<String> {
    let mut sessions: Vec<_> = engine.store().list_sessions().unwrap_or_default().into_iter().filter(|s| !s.chat && s.side_of.is_none()).collect();
    sessions.sort_by_key(|s| std::cmp::Reverse(s.updated_at));
    let mut seen = HashSet::new();
    let known = engine.known_repos().unwrap_or_default();
    sessions.into_iter().filter_map(|s| s.repo_path).chain(known).filter(|p| seen.insert(p.clone()) && Path::new(p).is_dir()).collect()
}

/// The last part of a path, with the one before it when another folder has the same name
fn folder_names(paths: &[String]) -> Vec<String> {
    let parts = |path: &str| path.rsplit(['/', '\\']).filter(|p| !p.is_empty()).take(2).map(str::to_string).collect::<Vec<_>>();
    let all: Vec<_> = paths.iter().map(|p| parts(p)).collect();
    all.iter()
        .map(|p| {
            let same = all.iter().filter(|q| q.first() == p.first()).count() > 1;
            p.iter().take(if same { 2 } else { 1 }).rev().cloned().collect::<Vec<_>>().join("/")
        })
        .collect()
}

/// What a new session can be started with
async fn choices(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap) -> Response {
    if let Err(status) = remote.operates(&headers) {
        return status.into_response();
    }
    let Some(state) = remote.host() else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
    let engine = remote.engine.clone();
    let Ok(paths) = tokio::task::spawn_blocking(move || folders(&engine)).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let names = folder_names(&paths);
    let folders: Vec<_> =
        paths.iter().zip(names).map(|(path, name)| json!({ "id": folder_id(path), "name": name, "git": crate::dirs::is_git(Path::new(path)) })).collect();
    let profiles: Vec<_> = state
        .config
        .read()
        .unwrap()
        .profiles
        .iter()
        .map(|(name, p)| json!({ "name": name, "label": p.label.as_deref().unwrap_or(name), "agent": p.agent }))
        .collect();
    let profile = state.settings.read().unwrap().default_profile.clone();
    Json(json!({ "folders": folders, "profiles": profiles, "profile": profile })).into_response()
}

/// Start a session and send its first message. Answers with the session; `unsent` says why the message did not go
async fn start(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<StartBody>) -> Response {
    let device = match remote.operates(&headers) {
        Ok(device) => device,
        Err(status) => return status.into_response(),
    };
    let Some(images) = message(&body.id, &body.text, &body.images) else { return StatusCode::BAD_REQUEST.into_response() };
    let Some(state) = remote.host() else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
    if !state.config.read().unwrap().profiles.contains_key(&body.profile) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let mode = state.settings.read().unwrap().default_mode.clone();
    let cell = remote.sent.lock().unwrap().cell(format!("{device} {}", body.id));
    let engine = remote.engine.clone();
    let folder_given = body.folder.is_some();
    // To its end, even if the phone goes away meanwhile. Asked again, it gives the session it made
    let done = tokio::spawn(async move {
        cell.get_or_try_init(async || {
            let title = title_of(&body.text);
            let id = if let Some(folder) = body.folder {
                let from = engine.clone();
                let place = tokio::task::spawn_blocking(move || {
                    let repo = folder_of(&from, &folder).ok_or_else(|| CoreError::Io(std::io::ErrorKind::NotFound.into()))?;
                    let worktree = body.worktree && crate::dirs::is_git(Path::new(&repo));
                    let base = known_branch(&from, &repo, body.base.filter(|_| worktree))?;
                    Ok::<_, CoreError>((repo, worktree, base))
                });
                let (repo, worktree, base) = place.await.map_err(|_| CoreError::Io(std::io::ErrorKind::Other.into()))??;
                let branch_hint = Some(body.text.clone()).filter(|t| worktree && !t.trim().is_empty());
                let request = StartSession { title, branch_hint, profile: body.profile.clone(), repo: repo.into(), worktree, base, delegate_of: None };
                engine.start_session(request).await?.id
            } else {
                engine.start_chat(&body.profile, &title).await?.id
            };
            let first = async {
                // As in the window, a conversation without a folder starts as its agent does
                if folder_given {
                    use_mode(&engine, &id, &mode).await?;
                }
                engine.prompt_from_outside(&id, &body.text, &images).await
            };
            let unsent = first.await.err().map(|e| e.to_string());
            Ok::<_, CoreError>(json!({ "session": id, "unsent": unsent }).to_string())
        })
        .await
        .cloned()
    });
    match done.await {
        Ok(Ok(made)) => ([(header::CONTENT_TYPE, "application/json")], made).into_response(),
        Ok(Err(error)) => refused(&error),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// A session is called by the first line of its first message, as in the window
fn title_of(text: &str) -> String {
    let line: String = text.trim().lines().next().unwrap_or_default().chars().take(40).collect();
    if line.is_empty() {
        return plyfold_i18n::tr!("新しいセッション", "New session", "新会话", "Nueva sesión", "Nova sessão", "Nouvelle session", "새 세션", "Новая сессия");
    }
    line
}

/// The mode Settings gives new sessions, for an agent that has it
async fn use_mode(engine: &Engine, id: &str, mode: &str) -> Result<(), CoreError> {
    let Some(info) = engine.session_info(id).filter(|_| !mode.is_empty()) else { return Ok(()) };
    if let Some(option) = info.option(Category::Mode) {
        if option.current.as_deref() != Some(mode) && option.choices.iter().any(|c| c.value == mode) {
            return engine.set_config_option(id, &option.id, mode).await;
        }
    } else if info.current_mode.as_deref() != Some(mode) && info.modes.iter().any(|m| m.value == mode) {
        return engine.set_mode(id, mode).await;
    }
    Ok(())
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
    /// Everything else the agent said it would do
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
        let command_key = ["command", "cmd", "CommandLine"].into_iter().find(|k| input.is_some_and(|i| i.get(k).is_some()));
        let command = input.zip(command_key).and_then(|(i, k)| match &i[k] {
            Value::String(s) => Some(s.clone()),
            c @ Value::Array(_) => Some(c.to_string()),
            _ => None,
        });
        // What goes with a command, such as the file an editing tool's "create" writes or a command's folder. The
        // agent's own words about it and how long it may take change nothing about what is allowed
        let runs = call.is_none_or(|c| c["kind"].is_null() || c["kind"] == "execute");
        let rest = input.filter(|_| command.is_some()).and_then(Value::as_object).map(|i| {
            let said = |k: &str| Some(k) == command_key || runs && matches!(k, "description" | "timeout");
            Value::Object(i.iter().filter(|(k, v)| !said(k) && !v.is_null()).map(|(k, v)| (k.clone(), v.clone())).collect())
        });
        let full = |v: &Value| v.as_object().is_some_and(|o| !o.is_empty()) || v.as_array().is_some_and(|a| !a.is_empty());
        let detail = match &rest {
            Some(rest) => Some(rest).filter(|v| full(v)),
            None => call.and_then(|c| [&c["rawInput"], &c["content"], &c["locations"]].into_iter().find(|v| full(v))),
        }
        .and_then(|v| serde_json::to_string_pretty(v).ok());
        // A change to a file that the input only names
        let unsaid = call.filter(|c| full(&c["rawInput"])).map(|c| unsaid_changes(&c["rawInput"], &c["content"]));
        let unsaid = unsaid.filter(|c| !c.is_empty()).and_then(|c| serde_json::to_string_pretty(&c).ok());
        let detail = [detail, unsaid].into_iter().flatten().reduce(|a, b| format!("{a}\n\n{b}"));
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

/// The diffs in `content` with a new line that no text of the input has
fn unsaid_changes<'a>(input: &Value, content: &'a Value) -> Vec<&'a Value> {
    fn lines<'v>(v: &'v Value, into: &mut HashSet<&'v str>) {
        match v {
            // As it is, and as a patch has it
            Value::String(s) => into.extend(s.lines().flat_map(|l| [l.trim(), l.strip_prefix('+').unwrap_or(l).trim()])),
            Value::Array(a) => a.iter().for_each(|v| lines(v, into)),
            Value::Object(o) => o.values().for_each(|v| lines(v, into)),
            _ => {}
        }
    }
    let mut said = HashSet::new();
    lines(input, &mut said);
    let diffs = content.as_array().into_iter().flatten().filter(|c| c["type"] == "diff");
    diffs
        .filter(|c| {
            let old: HashSet<&str> = c["oldText"].as_str().unwrap_or_default().lines().map(str::trim).collect();
            c["newText"].as_str().unwrap_or_default().lines().map(str::trim).any(|l| !l.is_empty() && !old.contains(l) && !said.contains(l))
        })
        .collect()
}

/// Something worth telling a phone about
#[derive(Clone, PartialEq, Eq, Debug)]
struct News {
    session: String,
    body: String,
    /// The permission or question it is about: told only while that waits
    ask: Option<String>,
    /// A workflow or session waits for the person
    urgent: bool,
}

/// What the watcher remembers, to tell a change from a repeat
#[derive(Default)]
struct Known {
    stalled: HashSet<String>,
    /// A workflow's status, and whether it had asked something
    workflows: HashMap<String, (WorkflowStatus, bool)>,
}

/// The kinds of notifications turned on in Settings, shared with this computer's own
struct Kinds {
    permission: bool,
    turn_end: bool,
    delegate: bool,
    limit: bool,
    stalled: bool,
    workflow: bool,
}

/// What an event is worth telling. Never what was said or would be run: a notification shows on a locked screen
fn news(event: &EngineEvent, known: &mut Known, on: &Kinds, is_delegate: impl Fn(&str) -> bool, in_workflow: impl Fn(&str) -> bool) -> Option<News> {
    use EngineEvent as E;
    let tell = |session: &String, body: String, ask: Option<&String>, urgent: bool| Some(News { session: session.clone(), body, ask: ask.cloned(), urgent });
    match event {
        E::PermissionRequested { session_id, permission_id, .. } if on.permission => tell(
            session_id,
            plyfold_i18n::tr!(
                "権限確認待ちです",
                "Waiting for permission",
                "等待授权",
                "Esperando permiso",
                "Aguardando permissão",
                "En attente d'autorisation",
                "권한 확인 대기 중",
                "Ожидает разрешения"
            ),
            Some(permission_id),
            true,
        ),
        E::Setup { session_id, progress: Some(SetupProgress::Asking { commands, .. }) } if on.permission => tell(
            session_id,
            plyfold_i18n::tr!(
                "セットアップコマンドの実行許可",
                "Setup commands want to run",
                "准备命令请求运行",
                "Los comandos de preparación quieren ejecutarse",
                "Os comandos de preparação querem ser executados",
                "Des commandes de préparation demandent à s'exécuter",
                "준비 명령 실행 요청",
                "Команды подготовки просят запуска"
            ),
            Some(&setup::question_id(commands)),
            true,
        ),
        E::FormRequested { session_id, form_id, .. } if on.permission => tell(
            session_id,
            plyfold_i18n::tr!(
                "エージェントからの質問",
                "Question from the agent",
                "智能体发来的问题",
                "Pregunta del agente",
                "Pergunta do agente",
                "Question de l'agent",
                "에이전트의 질문",
                "Вопрос агента"
            ),
            Some(form_id),
            true,
        ),
        E::Status { session_id, status } => {
            if *status != SessionStatus::Stalled {
                known.stalled.remove(session_id);
                return None;
            }
            let new = known.stalled.insert(session_id.clone());
            if new && on.stalled {
                tell(
                    session_id,
                    plyfold_i18n::tr!("エージェントから応答がありません", "Stalled", "已停滞", "Estancada", "Parada", "Bloquée", "정체됨", "Зависла"),
                    None,
                    true,
                )
            } else {
                None
            }
        }
        E::TurnEnded { session_id, error, limited, .. } => {
            if *limited {
                return if on.limit {
                    tell(
                        session_id,
                        plyfold_i18n::tr!(
                            "利用上限に達したため停止しました",
                            "Stopped at a usage limit",
                            "因用量上限停止",
                            "Detenida por un límite de uso",
                            "Parou num limite de uso",
                            "Arrêtée à une limite d’utilisation",
                            "사용량 한도로 멈췄습니다",
                            "Остановлено на лимите использования"
                        ),
                        None,
                        true,
                    )
                } else {
                    None
                };
            }
            if in_workflow(session_id) || !(if is_delegate(session_id) { on.delegate } else { on.turn_end }) {
                return None;
            }
            if error.is_some() {
                tell(
                    session_id,
                    plyfold_i18n::tr!(
                        "エラーで停止しました",
                        "Stopped with an error",
                        "因错误停止",
                        "Detenida por un error",
                        "Parou com um erro",
                        "Arrêtée par une erreur",
                        "오류로 중지되었습니다",
                        "Остановлено из-за ошибки"
                    ),
                    None,
                    true,
                )
            } else {
                tell(
                    session_id,
                    plyfold_i18n::tr!(
                        "ターンが完了しました",
                        "Turn ended",
                        "轮次已结束",
                        "Turno finalizado",
                        "Turno encerrado",
                        "Tour terminé",
                        "턴 종료",
                        "Ход завершён"
                    ),
                    None,
                    false,
                )
            }
        }
        E::Workflow { workflow: w } => {
            let (before, asked) = known.workflows.insert(w.id.clone(), (w.status, w.question.is_some())).map_or((None, false), |(s, q)| (Some(s), q));
            let was_running = before == Some(WorkflowStatus::Running);
            match w.status {
                WorkflowStatus::Pending if before != Some(WorkflowStatus::Pending) && on.permission => tell(
                    &w.session_id,
                    plyfold_i18n::tr!(
                        "ワークフローの実行許可",
                        "A workflow wants to run",
                        "工作流请求运行",
                        "Un flujo de trabajo quiere ejecutarse",
                        "Um fluxo de trabalho quer ser executado",
                        "Un workflow demande à s'exécuter",
                        "워크플로 실행 요청",
                        "Рабочий процесс просит запуска"
                    ),
                    None,
                    true,
                ),
                _ if w.question.is_some() && !asked && on.permission => tell(
                    &w.session_id,
                    plyfold_i18n::tr!(
                        "ワークフローが回答を待っています",
                        "A workflow is waiting for your answer",
                        "工作流正在等待你的回答",
                        "Un flujo de trabajo espera tu respuesta",
                        "Um fluxo de trabalho aguarda sua resposta",
                        "Un workflow attend votre réponse",
                        "워크플로가 답변을 기다립니다",
                        "Рабочий процесс ждёт ответа"
                    ),
                    None,
                    true,
                ),
                WorkflowStatus::Done if was_running && on.workflow => tell(
                    &w.session_id,
                    plyfold_i18n::tr!(
                        "ワークフローが完了しました",
                        "A workflow finished",
                        "工作流已完成",
                        "Un flujo de trabajo terminó",
                        "Um fluxo de trabalho foi concluído",
                        "Un workflow est terminé",
                        "워크플로가 완료되었습니다",
                        "Рабочий процесс завершён"
                    ),
                    None,
                    false,
                ),
                WorkflowStatus::Failed if was_running && on.workflow => tell(
                    &w.session_id,
                    plyfold_i18n::tr!(
                        "ワークフローが失敗しました",
                        "A workflow failed",
                        "工作流失败",
                        "Un flujo de trabajo falló",
                        "Um fluxo de trabalho falhou",
                        "Un workflow a échoué",
                        "워크플로가 실패했습니다",
                        "Сбой рабочего процесса"
                    ),
                    None,
                    true,
                ),
                _ => None,
            }
        }
        _ => None,
    }
}

impl Remote {
    fn sender(&self) -> std::io::Result<Arc<Sender>> {
        let mut key = self.push_key.lock().unwrap();
        if let Some(k) = &*key {
            return Ok(k.clone());
        }
        let loaded = Arc::new(Sender::load(&self.devices.path.with_file_name("remote-push.key"))?);
        *key = Some(loaded.clone());
        Ok(loaded)
    }

    fn is_on_screen(&self, device: &str) -> bool {
        self.on_screen.lock().unwrap().get(device).is_some_and(|at| at.elapsed() < ON_SCREEN)
    }

    /// Tell the phones what happens, for as long as the app runs
    async fn announce(self: Arc<Self>) {
        let mut events = self.engine.subscribe();
        let mut known = Known::default();
        loop {
            let event = match events.recv().await {
                Ok(event) => event,
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            };
            if matches!(event, EngineEvent::Update { .. }) {
                continue;
            }
            let on = self.host().map(|state| {
                let s = state.settings.read().unwrap();
                Kinds {
                    permission: s.notify_permission,
                    turn_end: s.notify_turn_end,
                    delegate: s.notify_delegate,
                    limit: s.notify_limit,
                    stalled: s.notify_stalled,
                    workflow: s.notify_workflow,
                }
            });
            let Some(on) = on else { continue };
            let is_delegate = |id: &str| self.engine.store().get_session(id).is_ok_and(|s| s.delegate_of.is_some());
            let Some(news) = news(&event, &mut known, &on, is_delegate, |id| self.engine.in_workflow(id)) else { continue };
            if !*self.wanted.borrow() {
                continue;
            }
            let Some(title) = self.engine.store().get_session(&news.session).ok().filter(visible).map(|s| s.title) else { continue };
            let devices: Vec<String> = self.devices.list.lock().unwrap().iter().filter(|d| d.approved && d.push.is_some()).map(|d| d.id.clone()).collect();
            for device in devices {
                tokio::spawn(self.clone().tell(device, title.clone(), news.clone()));
            }
        }
    }

    /// Send news to a phone once the person is neither at this computer nor looking at the page there
    async fn tell(self: Arc<Self>, device: String, title: String, news: News) {
        let since = Instant::now();
        loop {
            if !*self.wanted.borrow() || news.ask.as_ref().is_some_and(|ask| !self.engine.waiting().iter().any(|w| w.id == *ask)) {
                return;
            }
            let here = self.is_on_screen(&device) || remote_push::untouched_for().is_some_and(|t| t < AT_COMPUTER);
            if !here {
                break;
            }
            if news.ask.is_none() && since.elapsed() > NEWS_LIFE {
                return;
            }
            tokio::time::sleep(NOTIFY_CHECK).await;
        }
        let waiting = self.engine.waiting().iter().map(|w| w.session_id.clone()).collect::<HashSet<_>>().len();
        let text = json!({ "title": cut(&title, 100), "body": news.body, "session": news.session, "waiting": waiting }).to_string();
        self.push(&device, &news.session, news.urgent, &text).await;
    }

    async fn push(&self, device: &str, topic: &str, urgent: bool, text: &str) {
        let Ok(sender) = self.sender() else { return };
        for wait in [5, 30, 120, 0] {
            // Read each time: notifications may have been turned off, or the device removed
            let Some(to) = self.devices.list.lock().unwrap().iter().find(|d| d.id == device && d.approved).and_then(|d| d.push.clone()) else { return };
            match remote_push::send(&sender, &to, topic, urgent, text).await {
                remote_push::Sent::Yes => return,
                remote_push::Sent::Gone => {
                    let _ = self.devices.change(device, |d| {
                        if d.push.as_ref() == Some(&to) {
                            d.push = None;
                        }
                    });
                    return;
                }
                remote_push::Sent::Refused(why) => {
                    eprintln!("the push service refused a notification: {why}");
                    return;
                }
                remote_push::Sent::Later => tokio::time::sleep(Duration::from_secs(wait)).await,
            }
        }
    }

    /// Take a device off the list, and end what it has open
    pub(crate) fn forget(&self, id: &str) -> std::io::Result<()> {
        self.devices.forget(id)?;
        self.epoch.send_modify(|e| *e += 1);
        self.devices_changed();
        Ok(())
    }

    /// Tell the page that another device waits for approval, or one no longer does
    fn devices_changed(&self) {
        self.window.emit("devices", Value::Null);
    }
}

/// The key a phone subscribes with, and whether this computer has its subscription
async fn push_state(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap) -> Response {
    let Some(device) = remote.device(&headers).filter(|d| d.approved) else { return StatusCode::UNAUTHORIZED.into_response() };
    match remote.sender() {
        Ok(sender) => Json(json!({ "key": sender.public(), "endpoint": device.push.map(|p| p.endpoint) })).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(Deserialize)]
struct PushBody {
    /// None turns notifications off
    subscription: Option<Subscription>,
    /// The person just turned them on: send one at once, to show that they arrive
    #[serde(default)]
    hello: bool,
}

async fn set_push(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<PushBody>) -> StatusCode {
    let Some(device) = remote.device(&headers).filter(|d| d.approved) else { return StatusCode::UNAUTHORIZED };
    if body.subscription.as_ref().is_some_and(|s| !s.valid()) {
        return StatusCode::BAD_REQUEST;
    }
    let hello = body.hello && body.subscription.is_some();
    if remote.devices.change(&device.id, |d| d.push = body.subscription).is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR;
    }
    if hello {
        let text = json!({ "title": "Plyfold", "body": plyfold_i18n::tr!("通知を有効にしました", "Notifications are on", "通知已开启", "Notificaciones activadas", "Notificações ativadas", "Notifications activées", "알림을 켰습니다", "Уведомления включены"), "session": null }).to_string();
        tokio::spawn(async move { remote.push(&device.id, "plyfold", true, &text).await });
    }
    StatusCode::NO_CONTENT
}

#[derive(Deserialize)]
struct ScreenBody {
    on: bool,
}

/// The page came on screen, still is, or left it
async fn screen(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<ScreenBody>) -> StatusCode {
    let Some(device) = remote.device(&headers).filter(|d| d.approved) else { return StatusCode::UNAUTHORIZED };
    let mut on_screen = remote.on_screen.lock().unwrap();
    if body.on {
        on_screen.insert(device.id, Instant::now());
    } else {
        on_screen.remove(&device.id);
    }
    StatusCode::NO_CONTENT
}

#[derive(Deserialize)]
struct OptionBody {
    session: String,
    /// The option's id, or empty for the mode of an agent that has modes instead of options
    option: String,
    value: String,
}

/// Change the model, effort or mode of a running session, to one its agent offers
async fn option(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<OptionBody>) -> Response {
    if let Err(status) = remote.operator(&headers, &body.session) {
        return status.into_response();
    }
    let engine = remote.engine.clone();
    act(async move {
        let info = engine.session_info(&body.session).ok_or_else(|| CoreError::NotRunning(body.session.clone()))?;
        let offered = options_of(&info).into_iter().find(|o| o.id == body.option).is_some_and(|o| o.choices.iter().any(|c| c.value == body.value));
        if !offered {
            return Err(CoreError::Io(std::io::ErrorKind::InvalidInput.into()));
        }
        if body.option.is_empty() {
            engine.set_mode(&body.session, &body.value).await
        } else {
            engine.set_config_option(&body.session, &body.option, &body.value).await
        }
    })
    .await
}

/// What can be chosen in a session, with the modes of an agent that has no option for them
fn options_of(info: &SessionInfo) -> Vec<ConfigOption> {
    let mut options: Vec<_> = info.config.iter().filter(|o| o.category != Category::Other).cloned().collect();
    if info.option(Category::Mode).is_none() && !info.modes.is_empty() {
        options.push(ConfigOption {
            id: String::new(),
            name: String::new(),
            category: Category::Mode,
            current: info.current_mode.clone(),
            choices: info.modes.clone(),
        });
    }
    options
}

/// How the open session is set, how full its context is and since when it works; empty while its agent is not running
fn info_data(engine: &Engine, session: &str) -> Option<Value> {
    if !engine.store().get_session(session).is_ok_and(|s| visible(&s)) {
        return None;
    }
    let info = engine.session_info(session).unwrap_or_default();
    let commands: Vec<_> =
        info.commands.iter().take(MAX_COMMANDS).map(|c| json!({ "name": c.name, "description": cut(&c.description, 160), "hint": c.hint })).collect();
    Some(json!({
        "session": session, "options": options_of(&info), "locked": info.mode_locked, "commands": commands,
        "used": info.context_used, "size": info.context_size, "started": info.live.map(|l| l.started_at_ms),
    }))
}

#[derive(Deserialize)]
struct ChangesQuery {
    session: String,
}

/// What the session changed in its folder
async fn changes(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Query(query): Query<ChangesQuery>) -> Response {
    if let Err(status) = remote.reads(&headers, &query.session) {
        return status.into_response();
    }
    let engine = remote.engine.clone();
    match tokio::task::spawn_blocking(move || engine.diff(&query.session)).await {
        Ok(Ok(diff)) => Json(json!({ "files": diff.files, "patch": small_patches(&diff.patch) })).into_response(),
        Ok(Err(error)) => refused(&error),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// A patch without the files too large to read on a phone, which are then only listed
fn small_patches(patch: &str) -> String {
    let mut left = MAX_PATCHES;
    // Every line of a file's content starts with a space, a sign or a backslash
    let mut starts: Vec<_> = patch.match_indices("diff --git ").map(|(at, _)| at).filter(|&at| at == 0 || patch.as_bytes()[at - 1] == b'\n').collect();
    starts.push(patch.len());
    let mut out = String::new();
    for file in starts.windows(2).map(|w| &patch[w[0]..w[1]]) {
        if file.len() <= MAX_PATCH && file.len() <= left {
            left -= file.len();
            out.push_str(file);
        }
    }
    out
}

#[derive(Deserialize)]
struct ImageQuery {
    session: String,
    /// The prompt's event in the log, and the image's place in the prompt
    event: i64,
    index: usize,
}

/// An image a person sent in this session. The log the phone gets leaves them out
async fn image(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Query(query): Query<ImageQuery>) -> Response {
    if let Err(status) = remote.reads(&headers, &query.session) {
        return status.into_response();
    }
    let engine = remote.engine.clone();
    let read = move || {
        let event = engine.store().event(query.event).ok()??;
        if event.session_id != query.session || !matches!(event.kind, EventKind::FrameOut | EventKind::ForkOut) {
            return None;
        }
        let message: Value = serde_json::from_str(&event.payload).ok()?;
        let bytes = base64::engine::general_purpose::STANDARD.decode(message["params"]["prompt"][query.index]["data"].as_str()?).ok()?;
        // By what it is, not by what the log says: this answer must never be a page
        let kind = plyfold_core::attach::sniff_image(&bytes)?;
        Some((kind, bytes))
    };
    match tokio::task::spawn_blocking(read).await {
        Ok(Some((kind, bytes))) => ([(header::CONTENT_TYPE, kind), (header::CACHE_CONTROL, "private, max-age=86400, immutable")], bytes).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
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
    tokio::spawn(feed(remote, device.id, query, tx));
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
        | E::Setup { session_id, .. }
        | E::TurnEnded { session_id, .. } => (true, is_open(session_id)),
        E::SessionCreated { .. } | E::Renamed { .. } | E::WorkspaceChanged { .. } | E::Workflow { .. } => (true, false),
        _ => (false, false),
    }
}

async fn feed(remote: Arc<Remote>, device: String, query: EventsQuery, tx: mpsc::Sender<Event>) {
    let mut engine_events = remote.engine.subscribe();
    let mut epoch = remote.epoch.subscribe();
    let (mut list, mut log) = (true, query.session.is_some());
    let (mut info, mut last_info) = (query.session.is_some(), None);
    let (mut flows, mut last_flows) = (query.session.is_some(), None);
    let mut last_state: Option<Arc<String>> = None;
    let mut list_dirty_at = Instant::now();
    let mut after = query.after;
    let mut due = tokio::time::Instant::now();
    // The first of everything goes at once
    let mut gathering = true;
    loop {
        tokio::select! {
            () = tx.closed() => return,
            _ = epoch.changed() => {
                if !*remote.wanted.borrow() || remote.access(&device).is_none() {
                    return;
                }
                // What the device may do can have changed
                list = true;
                list_dirty_at = Instant::now();
            }
            event = engine_events.recv() => {
                if let Ok(EngineEvent::Info { session_id, .. } | EngineEvent::Status { session_id, .. }) = &event {
                    info |= query.session.as_ref() == Some(session_id);
                }
                if let Ok(EngineEvent::Workflow { workflow }) = &event {
                    flows |= query.session.as_ref() == Some(&workflow.session_id);
                }
                let (l, g) = match event {
                    Ok(event) => touches(&event, query.session.as_deref()),
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        info = query.session.is_some();
                        flows = info;
                        (true, info)
                    }
                    Err(broadcast::error::RecvError::Closed) => return,
                };
                if (l || g || info || flows) && !gathering {
                    due = tokio::time::Instant::now() + GATHER;
                }
                if l {
                    list_dirty_at = Instant::now();
                }
                list |= l;
                log |= g;
                gathering = list || log || info || flows;
            }
            () = tokio::time::sleep_until(due), if list || log || info || flows => {
                gathering = false;
                if std::mem::take(&mut list) {
                    let dirty_at = list_dirty_at;
                    let source = remote.clone();
                    let Some(access) = remote.access(&device) else { return };
                    let Ok(Some(data)) = tokio::task::spawn_blocking(move || state_json(&source, access, dirty_at)).await else { return };
                    // A workflow tells every step it takes, and few of them change the list
                    if !last_state.as_ref().is_some_and(|prev| Arc::ptr_eq(prev, &data) || *prev == data) {
                        let event = Event::default().event("state").data(data.as_str());
                        if tx.send(event).await.is_err() {
                            return;
                        }
                        last_state = Some(data);
                    }
                }
                if std::mem::take(&mut flows) && let Some(session) = query.session.clone() {
                    let engine = remote.engine.clone();
                    let Ok(data) = tokio::task::spawn_blocking(move || workflows_data(&engine, &session)).await else { return };
                    if data.is_some() && data != last_flows {
                        let Ok(event) = Event::default().event("workflows").json_data(&data) else { return };
                        if tx.send(event).await.is_err() {
                            return;
                        }
                        last_flows = data;
                    }
                }
                if std::mem::take(&mut info) && let Some(session) = query.session.clone() {
                    let engine = remote.engine.clone();
                    let Ok(data) = tokio::task::spawn_blocking(move || info_data(&engine, &session)).await else { return };
                    // Most changes to it are ones the phone does not show
                    if data.is_some() && data != last_info {
                        let Ok(event) = Event::default().event("info").json_data(&data) else { return };
                        if tx.send(event).await.is_err() {
                            return;
                        }
                        last_info = data;
                    }
                }
                if std::mem::take(&mut log) && let Some(session) = query.session.clone() {
                    let engine = remote.engine.clone();
                    let Ok(sent) = tokio::task::spawn_blocking(move || log_event(&engine, &session, after)).await else { return };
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

/// The session list as the window's sidebar has it, shared across connected phones while fresh
fn state_json(remote: &Remote, access: Access, dirty_at: Instant) -> Option<Arc<String>> {
    let state = remote.host()?;
    let mut labels: Vec<(String, String)> =
        state.config.read().unwrap().profiles.iter().filter_map(|(name, p)| Some((name.clone(), p.label.clone()?))).collect();
    labels.sort();
    let (sort, chat_name, order) = {
        let settings = state.settings.read().unwrap();
        (settings.sidebar_sort.clone(), settings.chat_group_name.clone(), settings.sidebar_group_order.clone())
    };
    let meta = StateMeta { computer: remote.name.get().cloned(), labels, sort, chat_name, order };
    let mut cache = remote.state_cache.lock().unwrap();
    if let Some(cached) = cache.as_mut()
        && cached.built_at >= dirty_at
        && cached.built_at.elapsed() < STATE_CACHE_TTL
        && cached.meta == meta
    {
        return Some(cached.render(access));
    }
    let started = Instant::now();
    let base = build_state_base(&remote.engine, &meta)?;
    let cached = cache.insert(CachedState { built_at: started, meta, base, rendered: [None, None, None] });
    Some(cached.render(access))
}

fn build_state_base(engine: &Engine, meta: &StateMeta) -> Option<Value> {
    let labels: HashMap<&str, &str> = meta.labels.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let mut names: HashMap<String, String> = HashMap::new();
    // Sessions that are there for an Ultra Workflow, which the window lists in their place
    let runs = engine.store().ultra_own_sessions().unwrap_or_default();
    let sessions: Vec<Value> = engine
        .store()
        .list_sessions()
        .ok()?
        .into_iter()
        .filter(visible)
        .map(|s| {
            let repo = s.repo_path.as_deref().filter(|_| !s.chat);
            let folder = repo.map(|path| {
                let last = || path.rsplit(['/', '\\']).find(|p| !p.is_empty()).unwrap_or_default().to_string();
                names.entry(path.into()).or_insert_with(|| Some(engine.repo_settings(path).name).filter(|n| !n.is_empty()).unwrap_or_else(last)).clone()
            });
            json!({
                "id": s.id, "title": s.title, "agent": s.agent, "profile": s.profile, "label": labels.get(s.profile.as_str()), "status": s.status, "chat": s.chat,
                "branch": s.branch, "folder": folder, "repo_path": repo.map(folder_id), "updated_at": s.updated_at,
                "pinned_at": s.pinned_at, "sort_rank": s.sort_rank, "delegate_of": s.delegate_of, "ultra": runs.contains(&s.id),
            })
        })
        .collect();
    let shown: HashSet<&str> = sessions.iter().filter_map(|s| s["id"].as_str()).collect();
    let waiting: Vec<_> = engine.waiting().iter().filter(|w| shown.contains(w.session_id.as_str())).map(Asked::new).collect();
    let workflows: Vec<_> =
        engine.store().asking_workflows().unwrap_or_default().iter().filter(|w| shown.contains(w.session_id.as_str())).map(workflow_view).collect();
    let list = json!({
        "sort": meta.sort, "chat_name": meta.chat_name,
        "order": meta.order.iter().map(|g| if g.starts_with('\0') { g.clone() } else { folder_id(g) }).collect::<Vec<_>>(),
    });
    Some(json!({
        "protocol": PROTOCOL, "version": env!("CARGO_PKG_VERSION"), "computer": meta.computer,
        "access": Value::Null, "full": false, "sessions": sessions, "waiting": waiting, "workflows": workflows, "list": list,
    }))
}

/// The workflows the open session asked for, oldest first
fn workflows_data(engine: &Engine, session: &str) -> Option<Value> {
    if !engine.store().get_session(session).is_ok_and(|s| visible(&s)) {
        return None;
    }
    let latest = engine.store().recent_workflows_of(session, MAX_WORKFLOWS).ok()?;
    Some(json!({ "session": session, "workflows": latest.iter().map(workflow_view).collect::<Vec<_>>() }))
}

/// Sessions a person would look for: not in the trash, and not a side chat or a reviewer
pub(crate) fn visible(s: &plyfold_store::SessionRecord) -> bool {
    s.trashed_at.is_none() && s.side_of.is_none() && !s.review
}

/// What the conversation gained since `after`, or its latest part when the phone has nothing or is far behind
fn log_event(engine: &Engine, session: &str, after: i64) -> Option<(Event, i64)> {
    let store = engine.store();
    if !store.get_session(session).is_ok_and(|s| visible(&s)) {
        return None;
    }
    if after > 0
        && let Some(history) = store.history_since_within(session, after, 5000, LOG_BUDGET, shrink).ok()?
    {
        if history.upto == after {
            return None;
        }
        let data = json!({ "session": session, "reset": false, "events": history.events, "upto": history.upto });
        return Some((Event::default().event("log").json_data(data).ok()?, history.upto));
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

#[derive(Serialize, Deserialize)]
pub struct RemoteDevice {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub last_seen: i64,
    pub approved: bool,
    pub access: Access,
    pub computer: bool,
    /// It gets notifications
    pub notifies: bool,
}

#[derive(Serialize, Deserialize)]
pub struct RemoteStatus {
    pub listening: bool,
    /// Why the server could not start
    pub error: Option<String>,
    /// "missing" / "stopped" / "ready"
    pub tailscale: String,
    /// What to open on the phone, once Tailscale passes it on to this server
    pub address: Option<String>,
    /// The address as a QR code (SVG)
    pub qr: Option<String>,
    /// Its certificate is being made
    pub warming: bool,
    /// Where the person allows it for their network, which Tailscale asks for once
    pub consent: Option<String>,
    /// What Tailscale said when it refused
    pub refused: Option<String>,
    pub devices: Vec<RemoteDevice>,
}

/// The devices on the list, those that wait to be let in included
pub(crate) fn remote_devices(state: &Host) -> Vec<RemoteDevice> {
    let shown = state.remote.devices.shown().into_iter().map(|d| RemoteDevice {
        id: d.id,
        name: d.name,
        created_at: d.created_at,
        last_seen: d.last_seen,
        approved: d.approved,
        access: d.access,
        computer: d.computer,
        notifies: d.push.is_some(),
    });
    shown.collect()
}

/// For the Plyfold Remote screen
pub(crate) async fn remote_status(state: &Host) -> CmdResult<RemoteStatus> {
    let remote = state.remote.clone();
    let network = remote_serve::look(*PORT).await;
    let (tailscale, address) = match &network {
        Network::Missing => ("missing", None),
        Network::Stopped => ("stopped", None),
        Network::Ready { address, .. } => ("ready", address.as_ref().map(|a| format!("https://{a}/"))),
    };
    if address.is_none() && tailscale == "ready" {
        remote.look_again.notify_one();
    }
    let (consent, refused) = match remote.reach.borrow().clone() {
        _ if address.is_some() => (None, None),
        Reach::Consent(url) => (Some(url), None),
        Reach::Refused(why) => (None, Some(why)),
        Reach::Trying | Reach::Ready => (None, None),
    };
    // A second development build is reached directly, without Tailscale
    let (tailscale, address) = if cfg!(debug_assertions) && std::env::var_os("PLYFOLD_REMOTE_PORT").is_some() {
        ("ready", Some(format!("http://127.0.0.1:{}/", *PORT)))
    } else {
        (tailscale, address)
    };
    let qr = address.as_ref().and_then(|a| {
        let code = qrcode::QrCode::new(a).ok()?;
        Some(code.render::<qrcode::render::svg::Color>().min_dimensions(160, 160).build())
    });
    let (listening, error) = match remote.listening.lock().unwrap().clone() {
        Ok(on) => (on, None),
        Err(e) => (false, Some(e)),
    };
    let devices = remote_devices(state);
    let warming = remote.warming.load(Ordering::Relaxed);
    Ok(RemoteStatus { listening, error, tailscale: tailscale.into(), address, qr, warming, consent, refused, devices })
}

#[derive(Serialize, Deserialize)]
pub struct PairingCode {
    pub code: String,
    pub expires_at: i64,
}

/// A new code for one phone. An earlier code stops working
pub(crate) fn remote_pair(state: &Host) -> CmdResult<PairingCode> {
    let mut bytes = [0; 8];
    getrandom::fill(&mut bytes).map_err(err)?;
    let code = format!("{:06}", u64::from_le_bytes(bytes) % 1_000_000);
    *state.remote.pairing.lock().unwrap() = Some(Pairing { code: code.clone(), until: Instant::now() + CODE_LIFE, tries: 0, asked: None });
    Ok(PairingCode { code, expires_at: now_ms() + CODE_LIFE.as_millis() as i64 })
}

/// Remove a device; a connection it has open ends at once
pub(crate) async fn remote_unpair(state: &Host, id: String) -> CmdResult<()> {
    match state.links.of_device(&id) {
        Some(linked) => link::link_remove(state, linked).await,
        None => state.remote.forget(&id).map_err(err),
    }
}

#[derive(Serialize)]
pub(crate) struct WaitingDevice {
    id: String,
    name: String,
    computer: bool,
    created_at: i64,
}

/// The devices that wait for someone here to approve them
pub(crate) fn remote_waiting(state: &Host) -> CmdResult<Vec<WaitingDevice>> {
    let waiting = state.remote.devices.shown().into_iter().filter(|d| !d.approved);
    Ok(waiting.map(|d| WaitingDevice { id: d.id, name: d.name, computer: d.computer, created_at: d.created_at }).collect())
}

const MAX_NAME: usize = 40;

/// Call a device something else on this computer. It is not told
pub(crate) fn remote_rename(state: &Host, id: String, name: String) -> CmdResult<()> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > MAX_NAME || name.chars().any(char::is_control) {
        return Err(plyfold_i18n::tr!(
            "名前は 1〜40 文字で入力してください",
            "Enter a name of 1 to 40 characters",
            "请输入 1 到 40 个字符的名称",
            "Introduce un nombre de 1 a 40 caracteres",
            "Digite um nome de 1 a 40 caracteres",
            "Saisissez un nom de 1 à 40 caractères",
            "이름을 1~40자로 입력하세요",
            "Введите имя длиной от 1 до 40 символов"
        ));
    }
    state.links.rename(&id, &name)?;
    state.remote.devices.change(&id, |d| d.name = name).map_err(err)
}

/// A linked computer has no use for less than all of it, and one still being linked with gets in by that alone
fn may_be_given(computer: bool, linking: bool, access: Access) -> bool {
    !linking && (!computer || access == Access::Full)
}

/// Let a device in, or change what it may do. A connection it has open follows at once
pub(crate) fn remote_set_access(state: &Arc<Host>, id: String, access: Access) -> CmdResult<()> {
    let remote = &state.remote;
    let (computer, linking) = remote.devices.list.lock().unwrap().iter().find(|d| d.id == id).map_or((false, false), |d| (d.computer, d.linking));
    if !may_be_given(computer, linking, access) {
        return Err("This device cannot be given that access".into());
    }
    remote.devices.change(&id, |d| (d.approved, d.access) = (true, access)).map_err(err)?;
    remote.epoch.send_modify(|e| *e += 1);
    remote.devices_changed();
    if computer {
        link::approved(state, &id)?;
    }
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
        assert_eq!(page_file("/sw.js"), Some("remote/sw.js"));
        assert_eq!(page_file("/assets/remote-a1.js"), Some("assets/remote-a1.js"));
        for other in ["/index.html", "/assets/../index.html", "/assets/%2e%2e/x", "/theme.js", "//etc/passwd", "/remote.html/.."] {
            assert_eq!(page_file(other), None, "{other}");
        }
    }

    #[test]
    fn a_phone_is_told_to_trust_a_repository_on_the_computer() {
        assert_eq!(refusal(&CoreError::UntrustedRepo("/code/app".into())), (StatusCode::CONFLICT, "untrusted"));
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
    fn knows_the_page_of_another_computer_in_the_same_network() {
        let check = |host: &str, origin: &str| {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, host.parse().unwrap());
            h.insert(header::ORIGIN, origin.parse().unwrap());
            other_page(&h, |h| h == "pc.example.ts.net" || h == "localhost:47820")
        };
        assert_eq!(check("pc.example.ts.net", "https://mac.example.ts.net").as_deref(), Some("https://mac.example.ts.net"));
        for (host, origin) in [
            ("pc.example.ts.net", "https://pc.example.ts.net"),
            ("pc.example.ts.net", "http://mac.example.ts.net"),
            ("pc.example.ts.net", "https://mac.other.ts.net"),
            ("pc.example.ts.net", "https://example.ts.net"),
            ("pc.example.ts.net", "https://a.mac.example.ts.net"),
            ("pc.example.ts.net", "https://mac.example.ts.net.evil.example"),
            ("pc.example.ts.net", "null"),
            ("localhost:47820", "https://mac.example.ts.net"),
            ("evil.example", "https://mac.example.ts.net"),
        ] {
            assert_eq!(check(host, origin), None, "{host} {origin}");
        }
        assert_eq!(csp(" https://*.example.ts.net").matches("https://*.example.ts.net").count(), 2);
    }

    #[test]
    fn a_request_another_page_hides_is_seen() {
        let mut h = HeaderMap::new();
        assert!(!unnamed_page(&h));
        h.insert("sec-fetch-site", "same-origin".parse().unwrap());
        assert!(!unnamed_page(&h));
        h.insert("sec-fetch-site", "same-site".parse().unwrap());
        assert!(unnamed_page(&h));
        h.insert(header::ORIGIN, "https://mac.example.ts.net".parse().unwrap());
        assert!(!unnamed_page(&h));
    }

    #[test]
    fn offers_the_computers_that_are_on() {
        let status = json!({
            "Self": { "DNSName": "pc.example.ts.net." },
            "Peer": {
                "1": { "DNSName": "mac.example.ts.net.", "HostName": "Mac", "OS": "macOS", "Online": true },
                "2": { "DNSName": "phone.example.ts.net.", "HostName": "Phone", "OS": "iOS", "Online": true },
                "3": { "DNSName": "off.example.ts.net.", "HostName": "Off", "OS": "linux", "Online": false },
                "4": { "DNSName": "theirs.other.ts.net.", "HostName": "Theirs", "OS": "windows", "Online": true },
            }
        });
        assert_eq!(peers(&status), [json!({ "host": "mac.example.ts.net", "name": "Mac" })]);
        assert!(peers(&Value::Null).is_empty());
    }

    #[test]
    fn a_message_needs_something_to_say_and_real_images() {
        let png = base64::engine::general_purpose::STANDARD.encode([0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0]);
        assert!(message("1", "hello", &[]).is_some_and(|a| a.is_empty()));
        assert!(matches!(message("1", "", std::slice::from_ref(&png)).as_deref(), Some([Attachment::Image { mime, .. }]) if mime == "image/png"));
        assert!(message("1", "  ", &[]).is_none());
        assert!(message("", "hello", &[]).is_none());
        assert!(message("1", "hello", &["aGVsbG8=".into()]).is_none(), "not an image");
        assert!(message("1", "hello", &vec![png; MAX_IMAGES + 1]).is_none());
    }

    #[test]
    fn a_named_file_must_be_in_the_folder() {
        let dir = std::env::temp_dir().join(format!("plyfold-inside-{}", std::process::id()));
        let root = dir.join("repo");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/a.rs"), "").unwrap();
        std::fs::write(dir.join("secret"), "").unwrap();
        assert_eq!(inside(&root, "src/a.rs"), Some(root.join("src/a.rs").to_string_lossy().into_owned()));
        let absolute = dir.join("secret").to_string_lossy().into_owned();
        for other in ["../secret", "src", "missing", absolute.as_str()] {
            assert_eq!(inside(&root, other), None, "{other}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_phone_does_not_raise_a_workflow_to_unrestricted() {
        use plyfold_store::Access;
        for access in [None, Some(Access::ReadOnly), Some(Access::FullAccess)] {
            assert!(!raises_to_unrestricted(access, Access::FullAccess), "{access:?}");
        }
        assert!(raises_to_unrestricted(Some(Access::Unrestricted), Access::FullAccess));
        assert!(!raises_to_unrestricted(Some(Access::Unrestricted), Access::Unrestricted), "chosen on the computer");
    }

    #[test]
    fn what_a_phone_sends_is_understood() {
        let act = |v: Value| serde_json::from_value::<WorkflowBody>(v).map(|b| b.act);
        assert!(matches!(act(json!({"id": "w", "act": "allow", "access": "read_only"})), Ok(WorkflowAct::Allow { access: Some(_) })));
        assert!(matches!(act(json!({"id": "w", "act": "answer", "answer": ["a"]})), Ok(WorkflowAct::Answer { .. })));
        assert!(act(json!({"id": "w", "act": "start"})).is_err());
        let to = |v: Value| serde_json::from_value::<Recipients>(v);
        assert!(matches!(to(json!({"kind": "session", "session": "s"})), Ok(Recipients::Session { .. })));
        assert!(
            matches!(to(json!({"kind": "profiles", "profiles": [{"name": "work", "address": "Codex"}]})), Ok(Recipients::Profiles { profiles }) if profiles.len() == 1)
        );
    }

    #[test]
    fn a_huge_file_is_left_out_of_the_changes() {
        let file = |name: &str, line: &str| format!("diff --git a/{name} b/{name}\n--- a/{name}\n+++ b/{name}\n@@ -0,0 +1 @@\n+{line}\n");
        let (small, huge) = (file("a", "diff --git a/x b/x"), file("b", &"x".repeat(MAX_PATCH)));
        assert_eq!(small_patches(&format!("{small}{huge}{small}")), format!("{small}{small}"));
        assert_eq!(small_patches(""), "");
    }

    #[test]
    fn modes_without_an_option_are_offered_as_one() {
        let mode = |v: &str| plyfold_core::info::Choice { value: v.into(), name: v.into(), description: None };
        let info = SessionInfo { modes: vec![mode("plan"), mode("default")], current_mode: Some("plan".into()), ..Default::default() };
        let [only] = options_of(&info).try_into().unwrap();
        assert_eq!((only.id.as_str(), only.current.as_deref(), only.choices.len()), ("", Some("plan"), 2));
        assert!(options_of(&SessionInfo::default()).is_empty());
    }

    #[test]
    fn folders_with_the_same_name_are_told_apart() {
        let names = folder_names(&["/a/work/app".into(), "/b/home/app".into(), "C:\\code\\site".into()]);
        assert_eq!(names, ["work/app", "home/app", "site"]);
    }

    #[test]
    fn a_code_works_once_and_not_after_wrong_tries_or_time() {
        let now = Instant::now();
        let fresh = || Some(Pairing { code: "123456".into(), until: now + CODE_LIFE, tries: 0, asked: None });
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
    fn a_computer_that_wants_to_link_proves_the_code_once() {
        const HOST: &str = "mac.tail1.ts.net";
        let now = Instant::now();
        let fresh = || Some(Pairing { code: "123456".into(), until: now + CODE_LIFE, tries: 0, asked: None });
        let back = link::Back { address: "https://pc.tail1.ts.net".into(), cookie: "c".into() };
        let begin = |p: &mut Option<Pairing>, code: &str| {
            let (asking, first) = pairing::Asking::new(code, HOST);
            let (message, proof) = begin_link(p, HOST, &first, now)?;
            asking.finish(&message, &proof).map(|key| key.vouch(&back.address, &back.cookie))
        };
        let mut p = fresh();
        assert!(!end_link(&mut p, &back, "", now), "nothing was begun");
        assert!(begin(&mut p, "000000").is_none());
        assert!(!end_link(&mut p, &back, &"0".repeat(64), now));
        let proof = begin(&mut p, "123456").unwrap();
        assert!(end_link(&mut p, &back, &proof, now));
        assert!(p.is_none() && begin(&mut p, "123456").is_none(), "the code is used up");

        // A proof is good for the attempt it was made in
        let mut p = fresh();
        let old = begin(&mut p, "123456").unwrap();
        begin(&mut p, "123456").unwrap();
        assert!(!end_link(&mut p, &back, &old, now));

        // Guesses are as few as a phone's, and time ends it
        let mut p = fresh();
        for _ in 0..CODE_TRIES {
            assert!(begin(&mut p, "000000").is_none());
        }
        assert!(begin(&mut p, "123456").is_none() && p.is_none());
        let mut p = fresh();
        let proof = begin(&mut p, "123456").unwrap();
        assert!(!end_link(&mut p, &back, &proof, now + CODE_LIFE));
    }

    #[test]
    fn a_device_from_before_approval_existed_opens_nothing() {
        let d: Device = serde_json::from_value(json!({ "id": "a", "name": "iPhone", "token_hash": "x", "created_at": 1, "last_seen": 1 })).unwrap();
        assert!(!d.approved);
        assert_eq!(d.access, Access::View);
    }

    #[test]
    fn a_phone_can_be_given_every_level_and_a_computer_only_the_last() {
        for access in [Access::View, Access::Operate, Access::Full] {
            assert!(may_be_given(false, false, access), "{access:?}");
            assert_eq!(may_be_given(true, false, access), access == Access::Full, "{access:?}");
            assert!(!may_be_given(true, true, access), "{access:?}");
        }
    }

    #[test]
    fn full_access_lets_a_phone_use_git_and_no_more() {
        let device = |id: &str, computer: bool, approved: bool, access: Access| -> Device {
            let seen = json!({ "id": id, "name": id, "token_hash": hash(id), "created_at": 1, "last_seen": 1, "approved": approved, "access": access, "computer": computer });
            serde_json::from_value(seen).unwrap()
        };
        let list = vec![
            device("viewer", false, true, Access::View),
            device("operator", false, true, Access::Operate),
            device("full", false, true, Access::Full),
            device("waiting", false, false, Access::Full),
            device("computer", true, true, Access::Full),
        ];
        let devices = Devices { path: PathBuf::new(), list: Mutex::new(list) };
        let from = |token: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::COOKIE, format!("{}={token}", *OWN_COOKIE).parse().unwrap());
            headers
        };
        let may = |token: &str| {
            let headers = from(token);
            (devices.operates(&headers).is_ok(), devices.full(&headers).is_ok(), devices.controls(&headers).is_ok(), devices.in_control(token))
        };
        assert_eq!(may("viewer"), (false, false, false, false));
        assert_eq!(may("operator"), (true, false, false, false));
        assert_eq!(may("full"), (true, true, false, false), "no terminal and no commands of the window");
        assert_eq!(may("waiting"), (false, false, false, false));
        assert_eq!(may("computer"), (true, true, true, true));
        assert_eq!(devices.full(&from("nobody")).err(), Some(StatusCode::UNAUTHORIZED));
    }

    #[tokio::test]
    async fn a_message_sent_again_runs_once_unless_it_failed() {
        let mut sent = Sent::default();
        let runs = std::cell::Cell::new(0);
        let run = |ok: bool| {
            runs.set(runs.get() + 1);
            async move { if ok { Ok(String::new()) } else { Err(()) } }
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
        let waiting = |input: Value| Waiting {
            session_id: "s".into(),
            id: "p".into(),
            kind: "permission",
            title: "Run".into(),
            tool_call: Some(json!({ "rawInput": input })),
            options: vec![option("always", "allow_always"), option("once", "allow_once"), option("no", "reject_once")],
            schema: None,
        };
        let asked = |input: Value| Asked::new(&waiting(input));
        let ids = |a: &Asked| a.answers.iter().map(|a| a.id.clone()).collect::<Vec<_>>();
        let long = format!("echo {}; rm -rf build", "a".repeat(MAX_TEXT * 2));
        let a = asked(json!({ "command": long }));
        assert_eq!(a.command.as_deref(), Some(long.as_str()));
        assert_eq!(ids(&a), ["once", "no"]);
        assert_eq!(asked(json!({ "cmd": ["rm", "-rf", "a b"] })).command.as_deref(), Some(r#"["rm","-rf","a b"]"#));

        // Of a tool that runs no command, its description is part of what it does
        let mut call = json!({ "kind": "other", "rawInput": { "command": "post", "description": "the text" } });
        let show = |call: &Value| Asked::new(&Waiting { tool_call: Some(call.clone()), ..waiting(json!({})) }).detail.unwrap_or_default();
        assert!(show(&call).contains("the text"));
        // A change to a file is shown when the input only names the file, and not twice
        call = json!({ "kind": "edit", "rawInput": { "path": "a.sh" }, "content": [{ "type": "diff", "path": "a.sh", "oldText": "a\n", "newText": "a\nrm -rf b\n" }] });
        assert!(show(&call).contains("a.sh") && show(&call).contains("rm -rf b"));
        for input in
            [json!({ "path": "a.sh", "new_string": "a\nrm -rf b" }), json!({ "changes": { "a.sh": { "unified_diff": "@@ -1 +1,2 @@\n a\n+rm -rf b\n" } } })]
        {
            call["rawInput"] = input;
            assert_eq!(show(&call).matches("rm -rf b").count(), 1);
        }

        // A command says what it is for, which is not something to allow; anything else that goes with it is shown
        let a = asked(json!({ "command": "ls", "description": "List files", "timeout": 1000, "cwd": null }));
        assert!(a.detail.is_none() && ids(&a) == ["once", "no"]);
        let a = asked(json!({ "command": "create", "path": "/home/me/.profile", "file_text": "x" }));
        assert_eq!(a.command.as_deref(), Some("create"));
        assert!(a.detail.as_deref().is_some_and(|d| d.contains("/home/me/.profile") && d.contains("file_text")));
        let a = asked(json!({ "command": "create", "file_text": "a".repeat(MAX_DETAIL + 1) }));
        assert!(a.cut && ids(&a) == ["no"]);

        let edit = asked(json!({ "file_path": "/a", "new_string": "b" }));
        assert!(edit.command.is_none() && edit.detail.unwrap().contains("new_string"));

        // Too long to be read whole: it cannot be allowed
        let a = asked(json!({ "command": "a".repeat(MAX_DETAIL + 1) }));
        assert!(a.cut);
        assert_eq!(ids(&a), ["no"]);
    }

    #[test]
    fn tells_what_needs_the_person_once() {
        let mut known = Known::default();
        let mut on = Kinds { permission: true, turn_end: true, delegate: false, limit: true, stalled: true, workflow: true };
        let mut told = |e: &EngineEvent, on: &Kinds| news(e, &mut known, on, |id| id == "child", |id| id == "step");
        let ended = |id: &str, error: Option<&str>, limited: bool| EngineEvent::TurnEnded {
            session_id: id.into(),
            stop_reason: None,
            error: error.map(str::to_string),
            limited,
        };
        let status = |status| EngineEvent::Status { session_id: "s".into(), status };

        let ask = EngineEvent::PermissionRequested {
            session_id: "s".into(),
            permission_id: "p".into(),
            subagent_id: None,
            title: "rm -rf secret".into(),
            tool_call: json!({}),
            options: vec![],
        };
        let n = told(&ask, &on).unwrap();
        assert!(n.urgent && n.ask.as_deref() == Some("p") && !n.body.contains("secret"));

        // The start waits for it, and nobody may be at the computer
        let commands = vec!["make secret".to_string()];
        let setup = EngineEvent::Setup { session_id: "s".into(), progress: Some(SetupProgress::Asking { commands: commands.clone(), pull: None }) };
        let n = told(&setup, &on).unwrap();
        assert!(n.urgent && n.ask == Some(setup::question_id(&commands)) && !n.body.contains("secret"));
        assert!(touches(&setup, None).0);

        assert!(!told(&ended("s", None, false), &on).unwrap().urgent);
        let failed = told(&ended("s", Some("secret"), false), &on).unwrap();
        assert!(failed.urgent && !failed.body.contains("secret"));
        assert!(told(&ended("child", None, false), &on).is_none());
        assert!(told(&ended("step", None, false), &on).is_none());

        assert!(told(&status(SessionStatus::Stalled), &on).is_some());
        assert!(told(&status(SessionStatus::Stalled), &on).is_none());
        assert!(told(&status(SessionStatus::Working), &on).is_none());
        assert!(told(&status(SessionStatus::Stalled), &on).is_some());

        (on.permission, on.turn_end) = (false, false);
        assert!(told(&ask, &on).is_none());
        assert!(told(&ended("s", None, false), &on).is_none());
        assert!(told(&ended("s", None, true), &on).is_some());
    }

    #[test]
    fn reads_its_cookie_among_others() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, format!("a=1; {}=abc; plyfold_remote_x=2", *OWN_COOKIE).parse().unwrap());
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

    #[test]
    fn workflow_view_omits_audit_state_and_cuts_long_result() {
        let mut w: WorkflowRecord = serde_json::from_value(json!({
            "id": "w1",
            "session_id": "s1",
            "title": "Build",
            "script": "run()",
            "inputs": { "a": 1 },
            "concurrency": 2,
            "status": "done",
            "log": (0..60).map(|i| format!("line {i}")).collect::<Vec<_>>(),
            "agents": [{ "session": "c1", "prompt": "p".repeat(1000) }],
            "result": { "text": "あ".repeat(MAX_DETAIL + 100) },
            "created_at": 1,
            "audit": [{ "at": 1, "kind": "step", "session": null, "text": "a" }],
            "state": { "big": "x".repeat(500) }
        }))
        .unwrap();
        let v = workflow_view(&w);
        assert_eq!(v["audit"], json!([]));
        assert_eq!(v["state"], json!({}));
        assert_eq!(v["script"], json!(""));
        assert_eq!(v["inputs"], Value::Null);
        assert_eq!(v["log"].as_array().unwrap().len(), 40);
        assert_eq!(v["log"][0], json!("line 20"));
        assert_eq!(v["cut"], json!(false));
        assert_eq!(v["agents"][0]["prompt"].as_str().unwrap().chars().count(), 601);
        let expected_result = cut(&serde_json::to_string_pretty(w.result.as_ref().unwrap()).unwrap(), MAX_DETAIL);
        assert_eq!(v["result"].as_str().unwrap(), expected_result);

        // Whether it may be allowed from a phone does not hang on the status that was read
        let script = std::mem::replace(&mut w.script, "a".repeat(MAX_DETAIL + 1));
        assert!(too_long(&w));
        assert_eq!(workflow_view(&w)["cut"], json!(false));
        w.status = WorkflowStatus::Pending;
        assert_eq!(workflow_view(&w)["cut"], json!(true));
        w.script = script;
        let pending = workflow_view(&w);
        assert_eq!(pending["script"], json!("run()"));
        assert_eq!(pending["inputs"], json!({ "a": 1 }));
    }

    #[test]
    fn cached_state_reuses_rendered_json_per_access() {
        let meta = StateMeta { computer: Some("Mac".into()), labels: vec![], sort: "recent".into(), chat_name: String::new(), order: vec![] };
        let mut cached = CachedState {
            built_at: Instant::now(),
            meta,
            base: json!({ "protocol": PROTOCOL, "access": Value::Null, "full": false, "sessions": [] }),
            rendered: [None, None, None],
        };
        let a = cached.render(Access::Operate);
        let b = cached.render(Access::Operate);
        let full = cached.render(Access::Full);
        assert!(Arc::ptr_eq(&a, &b));
        let full_v: Value = serde_json::from_str(&full).unwrap();
        assert_eq!(full_v["access"], json!("operate"));
        assert_eq!(full_v["full"], json!(true));
    }
}
