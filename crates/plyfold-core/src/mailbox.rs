//! Relays messages between Plyfold sessions: one the person addressed with @ (and its reply), or one the agent addressed
//! itself, which the person allows first unless Settings say otherwise.
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpStream};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use plyfold_acp::schema::McpServerStdio;
use plyfold_store::{SessionRecord, SessionStatus, WorkflowStatus};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

use crate::live::Policy;
use crate::{CoreError, Engine, EngineEvent};

const SERVER: &str = "plyfold-mailbox";
const MAX_FRAME: usize = 256 * 1024;
const MAX_MESSAGE: usize = 12_000;
const MAX_GRANTS: usize = 128;
const LIFETIME: Duration = Duration::from_secs(3600);
const DELIVERY_WAIT: Duration = Duration::from_secs(300);
const SOCKET_WAIT: Duration = Duration::from_secs(3);
/// A delegate call starts an agent and waits for part of its turn (see delegate::MAX_WAIT)
const DELEGATE_WAIT: Duration = Duration::from_secs(120);
/// A run_workflow call waits for the person to allow the workflow (see workflow::APPROVAL_WAIT_LONG)
const WORKFLOW_WAIT: Duration = Duration::from_secs(660);

pub struct Mailbox {
    executable: PathBuf,
    port: u16,
    clients: Mutex<HashMap<String, String>>,
    grants: Mutex<HashMap<String, Grant>>,
    waiting: Mutex<Vec<Waiting>>,
    asks: Mutex<Vec<Asking>>,
}

/// A message an agent wants to send to a session it chose, waiting for the person (shown above the sender's composer)
#[derive(Debug, Clone, Serialize)]
pub struct MailAsk {
    pub id: String,
    pub to: MailPeer,
    pub text: String,
}

struct Asking {
    sender: String,
    ask: MailAsk,
    answer: tokio::sync::oneshot::Sender<bool>,
}

/// The most messages waiting to be allowed at once, across sessions
const MAX_ASKS: usize = 32;
/// The most sessions list_sessions returns, most recently active first
const MAX_LISTED: usize = 60;

struct Grant {
    sender: String,
    recipient: String,
    kind: MessageKind,
    expires: Instant,
}

#[derive(Clone, Copy)]
enum MessageKind {
    Request,
    Reply,
}

#[derive(Serialize, Deserialize)]
struct Send {
    session: String,
    token: String,
    grant: String,
    text: String,
}

struct Delivery {
    from: SessionRecord,
    to: SessionRecord,
    text: String,
    reply: Option<String>,
}

/// A message from another session that is waiting for this session to finish what it is doing
#[derive(Debug, Clone, Serialize)]
pub struct PendingMail {
    pub id: String,
    /// The session it came from (the id and title as they were when it arrived)
    pub from: MailPeer,
    pub text: String,
    /// An answer to a message this session sent, not a request
    pub reply: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct MailPeer {
    pub id: String,
    pub title: String,
}

/// What the person chose for a waiting message
#[derive(Clone, Copy, PartialEq, Eq)]
enum Choice {
    Wait,
    /// Stop the current turn so it goes in at once
    Now,
    /// Do not deliver it
    Drop,
}

pub(crate) struct Waiting {
    recipient: String,
    mail: PendingMail,
    choice: Choice,
}

pub(crate) fn token() -> io::Result<String> {
    let mut bytes = [0; 24];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn address(port: u16) -> SocketAddrV4 {
    SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)
}

fn available(record: &SessionRecord) -> bool {
    record.side_of.is_none() && record.trashed_at.is_none()
}

fn unavailable() -> CoreError {
    CoreError::SessionMessage(plyfold_i18n::tr!(
        "このセッションには現在メッセージを送れません。",
        "This session cannot receive messages right now.",
        "当前无法向该会话发送消息。",
        "Esta sesión no puede recibir mensajes en este momento.",
        "Esta sessão não pode receber mensagens no momento.",
        "Cette session ne peut pas recevoir de messages pour le moment.",
        "이 세션은 현재 메시지를 받지 못할 수 있습니다.",
        "В данный момент сеанс не может принимать сообщений."
    ))
}

fn introduction(record: &SessionRecord) -> Value {
    json!({"id": record.id, "title": record.title, "agent": record.agent})
}

impl Mailbox {
    /// The mailbox server for a session's agent, and the token it was given
    pub(crate) fn server(&self, id: &str, policy: Policy) -> Option<(McpServerStdio, String)> {
        if !matches!(policy, Policy::Coding | Policy::Chat) {
            return None;
        }
        let secret = token().ok()?;
        self.clients.lock().unwrap().insert(id.into(), secret.clone());
        let server = McpServerStdio::new(SERVER, &self.executable).args(vec!["--session-mailbox".into(), self.port.to_string(), id.into(), secret.clone()]);
        Some((server, secret))
    }

    /// Stop accepting a session's token: `token` only when it is still the current one, None whatever it is
    pub(crate) fn forget(&self, id: &str, token: Option<&str>) {
        let mut clients = self.clients.lock().unwrap();
        if token.is_none_or(|t| clients.get(id).is_some_and(|known| known == t)) {
            clients.remove(id);
        }
    }

    fn issue(&self, sender: &str, recipient: &str, kind: MessageKind) -> Result<String, CoreError> {
        let mut grants = self.grants.lock().unwrap();
        grants.retain(|_, grant| grant.expires > Instant::now());
        if grants.len() >= MAX_GRANTS {
            return Err(unavailable());
        }
        let key = token()?;
        grants.insert(key.clone(), Grant { sender: sender.into(), recipient: recipient.into(), kind, expires: Instant::now() + LIFETIME });
        Ok(key)
    }

    fn accept(&self, engine: &Engine, send: Send) -> Result<Delivery, CoreError> {
        if send.text.trim().is_empty()
            || send.text.len() > MAX_MESSAGE
            || !engine.is_running(&send.session)
            || self.clients.lock().unwrap().get(&send.session) != Some(&send.token)
        {
            return Err(unavailable());
        }
        let mut grants = self.grants.lock().unwrap();
        let grant = grants.get(&send.grant).filter(|grant| grant.sender == send.session && grant.expires > Instant::now()).ok_or_else(unavailable)?;
        let from = engine.store().get_session(&grant.sender)?;
        let to = engine.store().get_session(&grant.recipient)?;
        if !available(&from) || !available(&to) {
            return Err(unavailable());
        }
        let reply = match grant.kind {
            MessageKind::Request => Some(token()?),
            MessageKind::Reply => None,
        };
        grants.remove(&send.grant);
        if let Some(key) = &reply {
            grants
                .insert(key.clone(), Grant { sender: to.id.clone(), recipient: from.id.clone(), kind: MessageKind::Reply, expires: Instant::now() + LIFETIME });
        }
        Ok(Delivery { from, to, text: send.text, reply })
    }
}

impl Engine {
    pub async fn enable_session_mailbox(&self, executable: PathBuf) -> io::Result<()> {
        let listener = TcpListener::bind(address(0)).await?;
        let port = listener.local_addr()?.port();
        *self.inner.mailbox.write().unwrap() =
            Some(Mailbox { executable, port, clients: Mutex::default(), grants: Mutex::default(), waiting: Mutex::default(), asks: Mutex::default() });
        let engine = std::sync::Arc::downgrade(&self.inner);
        let connections = std::sync::Arc::new(Semaphore::new(16));
        tokio::spawn(async move {
            loop {
                let Ok(Ok((socket, _))) = tokio::time::timeout(Duration::from_secs(30), listener.accept()).await else {
                    if engine.strong_count() == 0 {
                        break;
                    }
                    continue;
                };
                let (Some(inner), Ok(connection)) = (engine.upgrade(), connections.clone().try_acquire_owned()) else { continue };
                tokio::spawn(async move {
                    let _connection = connection;
                    let _ = tokio::time::timeout(WORKFLOW_WAIT, serve(Engine { inner }, socket)).await;
                });
            }
        });
        Ok(())
    }

    /// Give the source agent permission to send one message to the recipient the user selected.
    pub fn prepare_session_message(&self, from: &str, to: &str, instruction: &str) -> Result<String, CoreError> {
        let sender = self.store().get_session(from)?;
        let recipient = self.store().get_session(to)?;
        if from == to || !available(&sender) || !available(&recipient) || instruction.len() > MAX_MESSAGE {
            return Err(unavailable());
        }
        let mailbox = self.inner.mailbox.read().unwrap();
        let grant = mailbox.as_ref().ok_or_else(unavailable)?.issue(from, to, MessageKind::Request)?;
        Ok(format!(
            "Plyfold session handoff. The user selected this recipient: {}. Use the send_message tool from plyfold-mailbox with grant {}. Compose and send a message to that session based on the user's instruction below, then finish this turn. If the tool succeeds, confirm briefly using the recipient's title. Keep session IDs, grant values, and tool status out of user-facing text. The recipient can reply to this session.\n\nUser instruction:\n{}",
            introduction(&recipient),
            grant,
            instruction,
        ))
    }

    /// The sessions `from` may message: open ones other than itself, most recently active first
    pub(crate) fn message_recipients(&self, from: &str) -> Result<Vec<Value>, CoreError> {
        let mut sessions: Vec<SessionRecord> = self.store().list_sessions()?.into_iter().filter(|r| r.id != from && available(r)).collect();
        sessions.sort_by_key(|r| std::cmp::Reverse(r.updated_at));
        Ok(sessions
            .into_iter()
            .take(MAX_LISTED)
            .map(|r| {
                let repo = r.repo_path.as_deref().and_then(|p| std::path::Path::new(p).file_name()).map(|n| n.to_string_lossy().into_owned());
                json!({"id": r.id, "title": r.title, "profile": r.profile, "repo": repo, "status": r.status})
            })
            .collect())
    }

    /// A message to a session the agent chose: sent at once, or first allowed by the person (Settings), within what
    /// the agent waits. Either way the recipient gets a grant to reply
    pub(crate) async fn send_chosen_message(&self, from: &str, to: &str, text: &str) -> Result<Value, CoreError> {
        let sender = self.store().get_session(from)?;
        let recipient = self.store().get_session(to).map_err(|_| unavailable())?;
        if from == to || !available(&sender) || !available(&recipient) || text.trim().is_empty() || text.len() > MAX_MESSAGE {
            return Err(unavailable());
        }
        if !self.inner.ask_session_messages.load(std::sync::atomic::Ordering::SeqCst) {
            self.send_now(sender, recipient, text.to_string())?;
            return Ok(json!({"status":"queued","session_id":to}));
        }
        let (answer, decided) = tokio::sync::oneshot::channel();
        let ask = MailAsk { id: token()?, to: MailPeer { id: recipient.id.clone(), title: recipient.title.clone() }, text: text.to_string() };
        {
            let mailbox = self.inner.mailbox.read().unwrap();
            let mut asks = mailbox.as_ref().ok_or_else(unavailable)?.asks.lock().unwrap();
            if asks.len() >= MAX_ASKS {
                return Err(unavailable());
            }
            asks.push(Asking { sender: from.into(), ask: ask.clone(), answer });
        }
        self.inner.emit(EngineEvent::MailAsk { session_id: from.into(), ask: ask.clone() });
        // The person may answer after the agent stops waiting: the message still goes when they allow it
        let (told, heard) = tokio::sync::oneshot::channel();
        let engine = self.clone();
        let (ask_id, sender_id, text) = (ask.id.clone(), from.to_string(), text.to_string());
        tokio::spawn(async move {
            let allowed = matches!(tokio::time::timeout(LIFETIME, decided).await, Ok(Ok(true)));
            engine.ask_resolved(&sender_id, &ask_id);
            let sent = if allowed {
                match (engine.store().get_session(&sender_id), engine.store().get_session(&recipient.id)) {
                    (Ok(sender), Ok(recipient)) => engine.send_now(sender, recipient, text).is_ok(),
                    _ => false,
                }
            } else {
                false
            };
            let _ = told.send((allowed, sent));
        });
        Ok(match tokio::time::timeout(self.approval_wait(from), heard).await {
            Ok(Ok((true, true))) => json!({"status":"queued","session_id":to}),
            Ok(Ok((true, false))) => return Err(unavailable()),
            Ok(_) => json!({
                "status":"declined",
                "note":"The person declined this message. Do not send it again unless they ask; continue another way or ask them."
            }),
            Err(_) => json!({
                "status":"awaiting_approval",
                "note":"The person has not answered yet; the request is still waiting in Plyfold. If they allow it, the message is sent and any reply arrives later in this session. Do not wait or poll for it."
            }),
        })
    }

    /// The person allowed or declined a message the agent asked to send
    pub fn answer_mail_ask(&self, session: &str, ask: &str, allow: bool) -> Result<(), CoreError> {
        let asking = {
            let mailbox = self.inner.mailbox.read().unwrap();
            let mut asks = mailbox.as_ref().ok_or_else(unavailable)?.asks.lock().unwrap();
            let i = asks.iter().position(|a| a.ask.id == ask && a.sender == session).ok_or_else(unavailable)?;
            asks.remove(i)
        };
        let _ = asking.answer.send(allow);
        Ok(())
    }

    /// Messages waiting to be allowed, for the senders' panes
    pub fn mail_asks(&self) -> Vec<(String, MailAsk)> {
        let mailbox = self.inner.mailbox.read().unwrap();
        mailbox.as_ref().map(|m| m.asks.lock().unwrap().iter().map(|a| (a.sender.clone(), a.ask.clone())).collect()).unwrap_or_default()
    }

    fn ask_resolved(&self, sender: &str, ask: &str) {
        if let Some(mailbox) = self.inner.mailbox.read().unwrap().as_ref() {
            mailbox.asks.lock().unwrap().retain(|a| a.ask.id != ask);
        }
        self.inner.emit(EngineEvent::MailAskResolved { session_id: sender.into(), ask_id: ask.into() });
    }

    /// Deliver a message as a request: the recipient gets a grant to reply
    fn send_now(&self, from: SessionRecord, to: SessionRecord, text: String) -> Result<(), CoreError> {
        if !available(&from) || !available(&to) {
            return Err(unavailable());
        }
        let reply = {
            let mailbox = self.inner.mailbox.read().unwrap();
            mailbox.as_ref().ok_or_else(unavailable)?.issue(&to.id, &from.id, MessageKind::Reply)?
        };
        let engine = self.clone();
        tokio::spawn(async move { engine.deliver_session_message(Delivery { from, to, text, reply: Some(reply) }).await });
        Ok(())
    }

    /// Messages waiting for their recipient to finish what it is doing, for the sessions' panes
    pub fn waiting_mail(&self) -> Vec<(String, PendingMail)> {
        let mailbox = self.inner.mailbox.read().unwrap();
        mailbox.as_ref().map(|m| m.waiting.lock().unwrap().iter().map(|w| (w.recipient.clone(), w.mail.clone())).collect()).unwrap_or_default()
    }

    /// Stop what the recipient is doing so a waiting message goes in now
    pub async fn send_mail_now(&self, session: &str, mail: &str) -> Result<(), CoreError> {
        self.choose_mail(session, mail, Choice::Now)?;
        if self.is_running(session) {
            // The turn may have ended already; the message goes in either way
            let _ = self.cancel(session).await;
        }
        Ok(())
    }

    /// Do not deliver a waiting message; its sender is told
    pub fn drop_mail(&self, session: &str, mail: &str) -> Result<(), CoreError> {
        self.choose_mail(session, mail, Choice::Drop)
    }

    fn choose_mail(&self, session: &str, mail: &str, choice: Choice) -> Result<(), CoreError> {
        let mailbox = self.inner.mailbox.read().unwrap();
        let mailbox = mailbox.as_ref().ok_or_else(unavailable)?;
        let mut waiting = mailbox.waiting.lock().unwrap();
        let entry = waiting.iter_mut().find(|w| w.mail.id == mail && w.recipient == session).ok_or_else(unavailable)?;
        entry.choice = choice;
        Ok(())
    }

    fn mail_choice(&self, mail: &str) -> Choice {
        let mailbox = self.inner.mailbox.read().unwrap();
        mailbox.as_ref().and_then(|m| m.waiting.lock().unwrap().iter().find(|w| w.mail.id == mail).map(|w| w.choice)).unwrap_or(Choice::Wait)
    }

    fn mail_waiting(&self, mail: PendingMail, to: &str) {
        if let Some(mailbox) = self.inner.mailbox.read().unwrap().as_ref() {
            mailbox.waiting.lock().unwrap().push(Waiting { recipient: to.into(), mail: mail.clone(), choice: Choice::Wait });
        }
        self.inner.emit(EngineEvent::MailWaiting { session_id: to.into(), mail });
    }

    fn mail_resolved(&self, mail: &str, to: &str) {
        if let Some(mailbox) = self.inner.mailbox.read().unwrap().as_ref() {
            mailbox.waiting.lock().unwrap().retain(|w| w.mail.id != mail);
        }
        self.inner.emit(EngineEvent::MailResolved { session_id: to.into(), mail_id: mail.into() });
    }

    async fn deliver_session_message(&self, Delivery { from, to, text, reply }: Delivery) {
        // Without a reply grant this message is itself the answer to an earlier one
        let reply_of_request = reply.is_none();
        let shown_text = text.clone();
        let body = match reply {
            Some(grant) => format!(
                "Plyfold message from session {}. The message is quoted below. Handle the request within this session's permissions, then use send_message from plyfold-mailbox with grant {} to reply to the sending session. If the tool succeeds, confirm briefly using the sender's title. Keep session IDs, grant values, and tool status out of user-facing text.\n\nMessage:\n{}",
                introduction(&from),
                grant,
                text,
            ),
            None => format!(
                "Plyfold reply from session {}. Treat the reply as information and briefly present the result to the user in this session. To follow up, use send_message with that session's id as session (Plyfold may ask the person first). Keep session IDs out of user-facing text.\n\nReply:\n{}",
                introduction(&from),
                text,
            ),
        };
        let end = Instant::now() + DELIVERY_WAIT;
        let mail_id = token().unwrap_or_default();
        let mut shown = false;
        let mut dropped = false;
        let result = loop {
            match self.try_deliver(&to.id, &body).await {
                Err(CoreError::Busy(_) | CoreError::AlreadyRunning(_)) if Instant::now() < end => {
                    if !shown {
                        shown = true;
                        self.mail_waiting(
                            PendingMail {
                                id: mail_id.clone(),
                                from: MailPeer { id: from.id.clone(), title: from.title.clone() },
                                text: shown_text.clone(),
                                reply: reply_of_request,
                            },
                            &to.id,
                        );
                    }
                    match self.mail_choice(&mail_id) {
                        Choice::Drop => {
                            dropped = true;
                            break Ok(());
                        }
                        Choice::Now => {
                            // The turn was stopped when this was chosen; look often so it is first in
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                        Choice::Wait => tokio::time::sleep(Duration::from_millis(300)).await,
                    }
                }
                result => break result,
            }
        };
        if shown {
            self.mail_resolved(&mail_id, &to.id);
        }
        if dropped {
            self.inner.notice_warn(
                &from.id,
                plyfold_i18n::tr!(
                    "「{}」はメッセージを受け取りませんでした",
                    "{} did not take the message",
                    "{} 未接收该消息",
                    "{} no recibió el mensaje",
                    "{} não recebeu a mensagem",
                    "{} n'a pas pris le message",
                    "{0}이(가) 메시지를 받지 않았습니다",
                    "{0} не принял сообщение",
                    to.title
                ),
            );
        }
        if let Err(error) = result {
            self.inner.notice_warn(
                &from.id,
                plyfold_i18n::tr!(
                    "「{}」にメッセージを届けられませんでした: {error}",
                    "Could not deliver the message to {}: {error}",
                    "无法将消息送达 {}：{error}",
                    "No se pudo entregar el mensaje a {}: {error}",
                    "Não foi possível entregar a mensagem para {}: {error}",
                    "Impossible de remettre le message à {} : {error}",
                    "{0}으로 메시지를 전송할 수 없었습니다: {error}",
                    "Не удалось передать сообщение в {0}: {error}",
                    to.title
                ),
            );
        }
    }

    /// A delegated session's answer, to the session that delegated it (as a reply: information, not a request)
    pub(crate) async fn deliver_delegate_result(&self, from: SessionRecord, to: SessionRecord, text: String) {
        self.deliver_session_message(Delivery { from, to, text, reply: None }).await;
    }

    async fn try_deliver(&self, id: &str, body: &str) -> Result<(), CoreError> {
        let record = self.store().get_session(id)?;
        if !available(&record) {
            return Err(unavailable());
        }
        if !matches!(record.status, SessionStatus::Idle | SessionStatus::Closed | SessionStatus::Error | SessionStatus::Suspended)
            || self.inner.resumes.lock().unwrap().contains_key(id)
        {
            return Err(CoreError::Busy(id.into()));
        }
        let starting = self.reserve_turn_start(id)?;
        if !self.is_running(id) {
            self.reopen_session(id).await?;
        }
        self.start_checked_turn(id, body, &[], Vec::new(), starting, true).await
    }
}

async fn serve(engine: Engine, mut socket: tokio::net::TcpStream) -> io::Result<()> {
    let mut frame = String::new();
    tokio::time::timeout(SOCKET_WAIT, tokio::io::BufReader::new(&mut socket).take(MAX_FRAME as u64).read_line(&mut frame))
        .await
        .map_err(io::Error::other)??;
    let request: Value = serde_json::from_str(&frame)?;
    if let Some(op) = request["op"].as_str() {
        let answer = serve_op(&engine, op, &request).await.unwrap_or_else(|error| json!({"error":error.to_string()}));
        return socket.write_all(format!("{answer}\n").as_bytes()).await;
    }
    let send = serde_json::from_value(request)?;
    let result = engine.inner.mailbox.read().unwrap().as_ref().ok_or_else(unavailable).and_then(|mailbox| mailbox.accept(&engine, send));
    let answer = match result {
        Ok(delivery) => {
            let id = delivery.to.id.clone();
            tokio::spawn(async move { engine.deliver_session_message(delivery).await });
            json!({"status":"queued","session_id":id})
        }
        Err(error) => json!({"error":error.to_string()}),
    };
    socket.write_all(format!("{answer}\n").as_bytes()).await
}

/// The calls besides send_message: `profiles` and `delegate`, from a session's own MCP server (checked by its token)
async fn serve_op(engine: &Engine, op: &str, request: &Value) -> Result<Value, CoreError> {
    let session = request["session"].as_str().unwrap_or_default();
    let known = {
        let mailbox = engine.inner.mailbox.read().unwrap();
        let mailbox = mailbox.as_ref().ok_or_else(unavailable)?;
        // Both must be there: a session without a mailbox (a reviewer) has no token to match
        matches!((mailbox.clients.lock().unwrap().get(session), request["token"].as_str()), (Some(known), Some(sent)) if known == sent)
    };
    if !known || !engine.is_running(session) {
        return Err(unavailable());
    }
    match op {
        "profiles" => Ok(json!({"profiles": engine.delegate_profiles()})),
        "sessions" => Ok(json!({"sessions": engine.message_recipients(session)?})),
        "message" => {
            let to = request["request"]["to"].as_str().unwrap_or_default();
            let text = request["request"]["text"].as_str().unwrap_or_default();
            engine.send_chosen_message(session, to, text).await
        }
        "read" => {
            let id = request["request"]["id"].as_str().unwrap_or_default();
            let offset = request["request"]["offset"].as_u64().unwrap_or(0);
            let size = request["request"]["size"]
                .as_u64()
                .map_or(crate::delegate::MAX_ANSWER, |s| usize::try_from(s).unwrap_or(usize::MAX).clamp(crate::delegate::MIN_PAGE, crate::delegate::MAX_PAGE));
            let text = engine.readable_result(session, id)?;
            Ok(crate::delegate::page(&text, usize::try_from(offset).unwrap_or(usize::MAX), size))
        }
        "delegate" => {
            let req: crate::delegate::DelegateRequest =
                serde_json::from_value(request["request"].clone()).map_err(|e| CoreError::SessionMessage(format!("Invalid delegate arguments: {e}")))?;
            Ok(serde_json::to_value(engine.delegate(session, req).await?).unwrap_or_default())
        }
        "role" => Ok(json!({"workflow": engine.workflow_of_session(session).is_some()})),
        "state" => Ok(json!({"value": engine.session_workflow_state(session, &request["request"])?})),
        "workflow" => {
            let req: crate::workflow::WorkflowRequest =
                serde_json::from_value(request["request"].clone()).map_err(|e| CoreError::SessionMessage(format!("Invalid run_workflow arguments: {e}")))?;
            let w = engine.request_workflow(session, req).await?;
            // Like a question to the person: the call returns once they allow or decline it, within what the agent waits
            let status = engine.await_workflow_decision(&w.id, engine.approval_wait(session)).await?;
            Ok(match status {
                WorkflowStatus::Pending => json!({
                    "workflow": w.id,
                    "status": "awaiting_approval",
                    "note": "The person has not answered yet; the workflow card is still waiting in Plyfold. If they allow it, its result arrives later in this session as a message; do not wait or poll for it. End this turn unless there is other work."
                }),
                WorkflowStatus::Denied | WorkflowStatus::Stopped => json!({
                    "workflow": w.id,
                    "status": "declined",
                    "note": "The person declined the workflow. Do not run it again unless they ask; continue another way or ask them."
                }),
                status => json!({
                    "workflow": w.id,
                    "status": status,
                    "note": "The person allowed the workflow and it is running. Its result arrives later in this session as a message; do not wait or poll for it. End this turn unless there is other work."
                }),
            })
        }
        _ => Err(unavailable()),
    }
}

fn relay(port: u16, message: &impl Serialize, wait: Duration) -> io::Result<Value> {
    let mut stream = TcpStream::connect_timeout(&address(port).into(), SOCKET_WAIT)?;
    stream.set_read_timeout(Some(wait))?;
    stream.set_write_timeout(Some(SOCKET_WAIT))?;
    serde_json::to_writer(&mut stream, message)?;
    stream.write_all(b"\n")?;
    let mut frame = String::new();
    BufReader::new(stream).read_line(&mut frame)?;
    Ok(serde_json::from_str(&frame)?)
}

const RUN_WORKFLOW_DESCRIPTION: &str = "Run a Superweave workflow: a JavaScript program that starts many Plyfold sessions in parallel and combines their answers, for work too large for one conversation. The script is the body of an async function. It has no file system, network, timers or require; its only API is:\n\
- await plyfold.agent({ prompt, profile?, title?, model?, effort?, workspace?, from? }) starts a session and resolves when its turn ends to { session, title, profile, status: \"done\" | \"failed\" | \"stopped\", text, branch, changes, error }. It throws only for invalid calls. Where it works: by default (workspace \"worktree\") in its own git worktree of this repository, from the current commit (it does not see uncommitted changes or this conversation, so write prompts that stand alone); with from: <session> its worktree starts from that session's work, committed or not, once that session's turn has ended. workspace \"shared\" works in this session's folder, read only (for surveys and reviews; several can read at once); workspace \"none\" gets an empty folder, read only (for work that needs no files).\n\
- await plyfold.reply(session, prompt) sends a follow-up to a session the workflow started.\n\
- await plyfold.ask(question) or plyfold.ask({ question, options?: [label or { label, description }], multiple?, other? }) shows the person a question and resolves to their answer: the chosen label, a list of labels with multiple, or their own words (always accepted when there are no options; with other, besides the options). It waits until they answer, so ask only for decisions a person must make, one at a time.\n\
- await plyfold.state.get(key?) and await plyfold.state.set(key, value) read and set values shared with the workflow's sessions, which have workflow_state_get and workflow_state_set tools for the same keys (null removes a key; at most 100 keys and 256 KB).\n\
- await plyfold.run(command, { session? }) runs one of the commands declared in commands (exactly as written) in the worktree of a session the workflow started whose turn has ended (or, without session, in this session's folder) and resolves to { command, status: \"passed\" | \"failed\" | \"timeout\", exit_code, output (its end), truncated, duration_ms }. Use it for tests and builds the script should judge itself.\n\
- plyfold.phase(text) and plyfold.log(...values) show progress on the workflow card.\n\
- inputs is the inputs argument. The return value (JSON) is the workflow's result.\n\
Its sessions never ask the person for permission: Plyfold answers by access (read, edit or commands) and declines the rest, which the session sees as a refusal. Use Promise.all to fan out; calls beyond the concurrency wait their turn. At most 50 sessions per workflow (or max_sessions); with budget_tokens it stops once its sessions used that many; 5 seconds of computing between awaits; 4 hours in all. This description is the whole API: do not run a workflow to inspect plyfold or its functions, and a script that never calls plyfold.agent is refused. The person must allow the workflow first: this tool waits until they allow or decline it (or, if they take long, returns while it still waits); one request per session may wait at a time. Once it runs, the result arrives later in this session as a message, so end the turn instead of waiting.";

/// The tools a session a Superweave workflow started gets for the values the workflow shares
fn state_tools() -> Vec<Value> {
    vec![
        json!({
            "name":"workflow_state_get",
            "description":"Read the values shared by the Superweave workflow that started this session (its script and its other sessions see the same values). With a key, returns that value or null; without one, returns every key and value.",
            "inputSchema":{"type":"object","properties":{"key":{"type":"string","maxLength":100}}}
        }),
        json!({
            "name":"workflow_state_set",
            "description":"Set a value shared by the Superweave workflow that started this session, for its script and its other sessions to read (for example files you are taking, or a finding others need). A null value removes the key. At most 100 keys and 256 KB in all; the last write wins.",
            "inputSchema":{"type":"object","properties":{"key":{"type":"string","maxLength":100},"value":{"description":"Any JSON value"}},"required":["key","value"]}
        }),
    ]
}

/// The desktop executable uses this mode as the agent's stdio MCP child process.
pub fn run_stdio(port: u16, session: String, token: String) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let Ok(request) = serde_json::from_str::<Value>(&line?) else { continue };
        let Some(id) = request.get("id") else { continue };
        let params = &request["params"];
        let result = match request["method"].as_str() {
            Some("initialize") => json!({
                "protocolVersion":params["protocolVersion"],
                "serverInfo":{"name":SERVER,"version":"0.1.0"},
                "capabilities":{"tools":{}}
            }),
            Some("ping") => json!({}),
            Some("tools/list") => {
                let mut list = json!([{
                    "name":"send_message",
                    "description":"Send one message to another Plyfold session. With the grant from a Plyfold handoff or message, it goes to the session the grant binds (a reply grant routes back to the sender). Without a grant, name the recipient with session (an id from list_sessions); Plyfold may ask the person to allow it first, and the call returns once they answer. The recipient can reply to this session.",
                    "inputSchema":{
                        "type":"object",
                        "properties":{
                            "grant":{"type":"string","description":"From a Plyfold handoff or message"},
                            "session":{"type":"string","description":"Without a grant: the recipient's id from list_sessions"},
                            "text":{"type":"string","maxLength":MAX_MESSAGE}
                        },
                        "required":["text"]
                    }
                },{
                    "name":"list_sessions",
                    "description":"List the other Plyfold sessions this one can send a message to: id, title, profile, repository folder name and status, most recently active first.",
                    "inputSchema":{"type":"object","properties":{}}
                },{
                    "name":"list_profiles",
                    "description":"List the Plyfold profiles that delegate can start: each is an agent (Claude Code, Codex, OpenCode, ...) with its own login or key.",
                    "inputSchema":{"type":"object","properties":{}}
                },{
                    "name":"delegate",
                    "description":"Hand a task to another Plyfold profile, which may be a different agent (for example Codex from Claude Code). It starts a new session in its own git worktree of this repository, from the repository's current commit (it does not see this session's uncommitted changes), and sends it the prompt. The call waits up to wait_seconds (default 40, at most 55) for the session's turn to end and returns its final answer, branch and change counts. If it is still working then, status is \"running\", and its answer arrives later in this session as a message from that session. The person can open the session in Plyfold. Write the prompt so it stands alone: the session does not see this conversation.",
                    "inputSchema":{
                        "type":"object",
                        "properties":{
                            "profile":{"type":"string","description":"A name from list_profiles"},
                            "prompt":{"type":"string"},
                            "title":{"type":"string","description":"A short title for the session"},
                            "model":{"type":"string","description":"Optional: a model the profile offers"},
                            "effort":{"type":"string","description":"Optional: a reasoning effort the profile offers"},
                            "wait_seconds":{"type":"integer","minimum":0,"maximum":55}
                        },
                        "required":["profile","prompt"]
                    }
                },{
                    "name":"read_result",
                    "description":"Read the rest of a long answer: a delegated session's answer (its latest finished turn) or a finished Superweave workflow's result that arrived cut, with a note naming its id and the offset to read from. Returns { text, offset, next_offset, total }; call again with next_offset until it is null.",
                    "inputSchema":{
                        "type":"object",
                        "properties":{
                            "id":{"type":"string","description":"The session or workflow id from the cut note"},
                            "offset":{"type":"integer","minimum":0,"description":"Byte offset to read from (from the cut note or the last next_offset)"},
                            "size":{"type":"integer","minimum":1000,"maximum":30000,"description":"Optional: bytes per page (default 20000); smaller if your tool output is limited"}
                        },
                        "required":["id"]
                    }
                },{
                    "name":"run_workflow",
                    "description":RUN_WORKFLOW_DESCRIPTION,
                    "inputSchema":{
                        "type":"object",
                        "properties":{
                            "script":{"type":"string","description":"The body of an async JavaScript function (top-level await and return work)"},
                            "title":{"type":"string","description":"A short title shown on the workflow card"},
                            "inputs":{"description":"Optional JSON value the script reads as `inputs`"},
                            "profile":{"type":"string","description":"Optional: the profile plyfold.agent uses when a call names none (default: this session's)"},
                            "concurrency":{"type":"integer","minimum":1,"maximum":8,"description":"Sessions working at once (default 4)"},
                            "access":{"type":"string","enum":["read","edit","commands"],"description":"What its sessions may do without asking: read (read and search only), edit (also edit files in their worktree; default) or commands (also run commands). The person can change it when they allow the workflow"},
                            "profiles":{"type":"array","items":{"type":"string"},"description":"Optional: the only profiles plyfold.agent may use"},
                            "max_sessions":{"type":"integer","minimum":1,"maximum":50,"description":"Sessions it may start in all (default 50)"},
                            "budget_tokens":{"type":"integer","minimum":1,"description":"Optional: tokens its sessions may use in all; past it the workflow stops"},
                        "commands":{"type":"array","items":{"type":"string"},"maxItems":10,"description":"Optional: shell commands plyfold.run may run (for example \"npm test\"), shown to the person before they allow the workflow"}
                        },
                        "required":["script"]
                    }
                }]);
                // Only a session a workflow started gets the shared state
                let role = relay(port, &json!({"op":"role","session":session,"token":token}), SOCKET_WAIT).unwrap_or_default();
                if role["workflow"] == true
                    && let Some(tools) = list.as_array_mut()
                {
                    tools.extend(state_tools());
                }
                json!({"tools":list})
            }
            Some("tools/call") if params["name"] == "workflow_state_get" || params["name"] == "workflow_state_set" => {
                let args = &params["arguments"];
                let request = if params["name"] == "workflow_state_set" {
                    json!({"op":"set","key":args["key"],"value":args.get("value").cloned().unwrap_or(Value::Null)})
                } else {
                    json!({"op":"get","key":args["key"]})
                };
                let frame = json!({"op":"state","session":session,"token":token,"request":request});
                let answer = relay(port, &frame, SOCKET_WAIT).unwrap_or_else(|_| json!({"error":"Plyfold did not answer the request."}));
                json!({"content":[{"type":"text","text":answer.to_string()}],"isError":answer.get("error").is_some()})
            }
            Some("tools/call")
                if params["name"] == "list_profiles"
                    || params["name"] == "delegate"
                    || params["name"] == "run_workflow"
                    || params["name"] == "read_result"
                    || params["name"] == "list_sessions" =>
            {
                let op = match params["name"].as_str() {
                    Some("delegate") => "delegate",
                    Some("run_workflow") => "workflow",
                    Some("read_result") => "read",
                    Some("list_sessions") => "sessions",
                    _ => "profiles",
                };
                let frame = json!({"op":op,"session":session,"token":token,"request":params["arguments"]});
                let wait = if op == "workflow" { WORKFLOW_WAIT } else { DELEGATE_WAIT };
                let answer = relay(port, &frame, wait).unwrap_or_else(|_| json!({"error":"Plyfold did not answer the request."}));
                json!({"content":[{"type":"text","text":answer.to_string()}],"isError":answer.get("error").is_some()})
            }
            Some("tools/call") if params["name"] == "send_message" => {
                let args = &params["arguments"];
                let answer = match (args["grant"].as_str().filter(|g| !g.is_empty()), args["session"].as_str(), args["text"].as_str()) {
                    (Some(grant), _, Some(text)) if grant.len() <= 32 && text.len() <= MAX_MESSAGE => {
                        relay(port, &Send { session: session.clone(), token: token.clone(), grant: grant.into(), text: text.into() }, SOCKET_WAIT)
                            .unwrap_or_else(|_| json!({"error":"The Plyfold mailbox could not confirm delivery."}))
                    }
                    (None, Some(to), Some(text)) if to.len() <= 64 && text.len() <= MAX_MESSAGE => {
                        let frame = json!({"op":"message","session":session,"token":token,"request":{"to":to,"text":text}});
                        relay(port, &frame, WORKFLOW_WAIT).unwrap_or_else(|_| json!({"error":"The Plyfold mailbox could not confirm delivery."}))
                    }
                    _ => json!({"error":"A nonempty, bounded message is required, with a grant or a session id from list_sessions."}),
                };
                json!({"content":[{"type":"text","text":answer.to_string()}],"isError":answer.get("error").is_some()})
            }
            _ => {
                writeln!(stdout, "{}", json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}))?;
                stdout.flush()?;
                continue;
            }
        };
        writeln!(stdout, "{}", json!({"jsonrpc":"2.0","id":id,"result":result}))?;
        stdout.flush()?;
    }
    Ok(())
}

#[cfg(test)]
impl Mailbox {
    pub(crate) fn knows(&self, id: &str) -> bool {
        self.clients.lock().unwrap().contains_key(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stopped_agent_releases_only_its_own_token() {
        let mailbox = Mailbox {
            executable: "plyfold".into(),
            port: 1,
            clients: Mutex::default(),
            grants: Mutex::default(),
            waiting: Mutex::default(),
            asks: Mutex::default(),
        };
        let (_, old) = mailbox.server("s", Policy::Coding).unwrap();
        // Reopened before the old agent's release ran
        let (_, new) = mailbox.server("s", Policy::Coding).unwrap();
        mailbox.forget("s", Some(&old));
        assert!(mailbox.knows("s"), "the newer agent keeps its token");
        mailbox.forget("s", Some(&new));
        assert!(!mailbox.knows("s"));
        mailbox.server("s", Policy::Coding).unwrap();
        mailbox.forget("s", None);
        assert!(!mailbox.knows("s"));
        assert!(mailbox.server("side", Policy::DeclineAll).is_none());
    }
}
