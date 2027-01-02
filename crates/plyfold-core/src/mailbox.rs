//! Relays messages between Plyfold sessions: one the person addressed with @, or one an agent addressed itself. Any
//! running session may message any other open one, with no grant or approval; the recipient can always answer. Only one
//! held to an access that runs no commands is limited to those it works with (see may_write_to).
use std::collections::{HashMap, HashSet, VecDeque};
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
/// The longest request a session's MCP server relays: room for a delegate prompt at its cap, escaped as JSON
const MAX_FRAME: usize = 2 * crate::prompt_file::MAX_PROMPT + 256 * 1024;
const MAX_MESSAGE: usize = 12_000;
/// How long a message waits for a busy recipient. A turn can run for hours, so the message waits for it to end; the
/// recipient's pane shows the waiting message, where the person can send it now or drop it. The cap only frees a
/// delivery whose recipient never becomes free.
const DELIVERY_WAIT: Duration = Duration::from_secs(24 * 3600);
const SOCKET_WAIT: Duration = Duration::from_secs(3);
/// A call that only looks something up, with room for a busy computer
const LOOKUP_WAIT: Duration = Duration::from_secs(120);
/// A run_workflow call waits for the person to allow the workflow, and a delegate call for them to agree to full access
/// (see workflow::APPROVAL_WAIT_LONG)
const WORKFLOW_WAIT: Duration = Duration::from_secs(660);

pub struct Mailbox {
    executable: PathBuf,
    port: u16,
    /// The first part of every token, and the file it is kept in. Other users of the computer can read a command line,
    /// where each session's own part goes, but not this file
    key: String,
    key_file: PathBuf,
    clients: Mutex<HashMap<String, String>>,
    waiting: Mutex<Vec<Waiting>>,
    /// (who owes an answer, to whom): a request makes the next message back its reply, delivered as information, so
    /// two agents do not keep answering each other
    owed: Mutex<HashMap<(String, String), Instant>>,
    /// (session, whom the person had it write to with @)
    named: Mutex<HashSet<(String, String)>>,
    /// Each recipient's messages in the order they were sent: only the first is delivered, so they arrive in order
    order: Mutex<HashMap<String, VecDeque<String>>>,
}

/// How long an unanswered request keeps the next message back marked as its reply
const OWED_FOR: Duration = Duration::from_secs(24 * 3600);
/// The most unanswered requests remembered at once
const MAX_OWED: usize = 1024;

/// The most sessions list_sessions returns, most recently active first
const MAX_LISTED: usize = 60;

/// Who a message is from: a session here, or one on another computer that did work for this one (see errand)
pub(crate) struct Sender {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) agent: String,
    pub(crate) here: bool,
}

impl From<&SessionRecord> for Sender {
    fn from(r: &SessionRecord) -> Self {
        Self { id: r.id.clone(), title: r.title.clone(), agent: r.agent.clone(), here: true }
    }
}

struct Delivery {
    from: Sender,
    to: SessionRecord,
    text: String,
    /// Its place in the recipient's line (see Mailbox::order)
    mail_id: String,
    /// A request the recipient handles and answers; otherwise information to pass on (a reply, a delegate's answer)
    request: bool,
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

/// Write a file only this person can read, replacing what was there
fn write_private(path: &std::path::Path, text: &str) -> io::Result<()> {
    let tmp = path.with_extension("tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&tmp)?.write_all(text.as_bytes())?;
    std::fs::rename(tmp, path)
}

/// Make a folder only this person can look into, for what sessions are given and print. On a file system without
/// permissions it is a folder like any other
pub(crate) fn private_dir(dir: &std::path::Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    let _ = std::fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700));
    Ok(())
}

fn address(port: u16) -> SocketAddrV4 {
    SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)
}

fn available(record: &SessionRecord) -> bool {
    record.side_of.is_none() && record.trashed_at.is_none()
}

fn unavailable() -> CoreError {
    CoreError::SessionMessage(plyfold_i18n::tr!(
        "このセッションには現在メッセージを送信できません。",
        "This session cannot receive messages right now.",
        "当前无法向该会话发送消息。",
        "Esta sesión no puede recibir mensajes en este momento.",
        "Esta sessão não pode receber mensagens no momento.",
        "Cette session ne peut pas recevoir de messages pour le moment.",
        "이 세션은 현재 메시지를 받지 못할 수 있습니다.",
        "В данный момент сеанс не может принимать сообщений."
    ))
}

/// A profile the person named with @ in a message, and the address that names it in the text
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MentionedProfile {
    pub name: String,
    pub address: String,
    /// It is on another computer: the handle the work goes there by (see errand)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer: Option<String>,
}

fn cannot_delegate() -> CoreError {
    CoreError::SessionMessage(plyfold_i18n::tr!(
        "プロファイルに作業を委任できるのは、リポジトリを使用するコーディングセッションのみです。",
        "Only a coding session in a repository can hand work to a profile.",
        "只有在仓库中运行的编码会话才能把工作交给配置文件。",
        "Solo una sesión de programación en un repositorio puede encargar trabajo a un perfil.",
        "Somente uma sessão de programação em um repositório pode passar trabalho a um perfil.",
        "Seule une session de code dans un dépôt peut confier du travail à un profil.",
        "저장소에서 실행 중인 코딩 세션만 프로필에 작업을 맡길 수 있습니다.",
        "Передать работу профилю может только сеанс программирования в репозитории."
    ))
}

fn introduction(who: &Sender) -> Value {
    json!({"id": who.id, "title": who.title, "agent": who.agent})
}

impl Mailbox {
    /// Put a message at the end of its recipient's line
    fn enqueue(&self, to: &str, mail: &str) {
        self.order.lock().unwrap().entry(to.into()).or_default().push_back(mail.into());
    }

    /// Whether a message is first in its recipient's line
    fn is_next(&self, to: &str, mail: &str) -> bool {
        self.order.lock().unwrap().get(to).and_then(|line| line.front()).is_none_or(|first| first == mail)
    }

    /// Take a message out of its recipient's line, delivered or not
    fn dequeue(&self, to: &str, mail: &str) {
        let mut order = self.order.lock().unwrap();
        if let Some(line) = order.get_mut(to) {
            line.retain(|m| m != mail);
            if line.is_empty() {
                order.remove(to);
            }
        }
    }

    /// The mailbox server for a session's agent, and the token it was given
    pub(crate) fn server(&self, id: &str, policy: Policy) -> Option<(McpServerStdio, String)> {
        if !matches!(policy, Policy::Coding | Policy::Chat) {
            return None;
        }
        let own = token().ok()?;
        let secret = format!("{}{own}", self.key);
        self.clients.lock().unwrap().insert(id.into(), secret.clone());
        let key_file = self.key_file.display().to_string();
        let server = McpServerStdio::new(SERVER, &self.executable).args(vec!["--session-mailbox".into(), self.port.to_string(), id.into(), own, key_file]);
        Some((server, secret))
    }

    /// Stop accepting a session's token: `token` only when it is still the current one, None whatever it is
    pub(crate) fn forget(&self, id: &str, token: Option<&str>) {
        let mut clients = self.clients.lock().unwrap();
        if token.is_none_or(|t| clients.get(id).is_some_and(|known| known == t)) {
            clients.remove(id);
        }
    }
}

impl Engine {
    pub async fn enable_session_mailbox(&self, executable: PathBuf) -> io::Result<()> {
        let listener = TcpListener::bind(address(0)).await?;
        let port = listener.local_addr()?.port();
        let (key, key_file) = (token()?, self.inner.data_dir.join("mailbox.key"));
        write_private(&key_file, &key)?;
        *self.inner.mailbox.write().unwrap() = Some(Mailbox {
            executable,
            port,
            key,
            key_file,
            clients: Mutex::default(),
            waiting: Mutex::default(),
            owed: Mutex::default(),
            named: Mutex::default(),
            order: Mutex::default(),
        });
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

    /// The prompt that has the source agent write to the recipient the person selected with @
    pub fn prepare_session_message(&self, from: &str, to: &str, instruction: &str) -> Result<String, CoreError> {
        let sender = self.store().get_session(from)?;
        let recipient = self.store().get_session(to)?;
        if from == to || !available(&sender) || !available(&recipient) || instruction.len() > MAX_MESSAGE {
            return Err(unavailable());
        }
        if let Some(mailbox) = self.inner.mailbox.read().unwrap().as_ref() {
            mailbox.named.lock().unwrap().insert((from.into(), to.into()));
        }
        Ok(format!(
            "Plyfold session handoff. The user selected this recipient: {}. Use the send_message tool from plyfold-mailbox with session {:?}. Compose and send a message to that session based on the user's instruction below, then finish this turn. If the tool succeeds, confirm briefly using the recipient's title. Keep session IDs and tool status out of user-facing text. The recipient can reply to this session.\n\nUser instruction:\n{}",
            introduction(&(&recipient).into()),
            recipient.id,
            instruction,
        ))
    }

    /// The prompt that has the source agent hand work to the profiles the person named with @, each in a session of its own
    pub fn prepare_profile_task(&self, from: &str, profiles: &[MentionedProfile], instruction: &str) -> Result<String, CoreError> {
        let sender = self.store().get_session(from)?;
        // As the delegate tool allows
        if !available(&sender) || sender.chat || sender.delegate_of.is_some() || sender.repo_path.is_none() {
            return Err(cannot_delegate());
        }
        if profiles.is_empty() || profiles.len() > crate::delegate::MAX_ACTIVE || instruction.len() > MAX_MESSAGE {
            return Err(unavailable());
        }
        for p in profiles {
            match &p.computer {
                Some(handle) if !self.errand_granted(from, handle, &p.name) => return Err(unavailable()),
                Some(_) => {}
                None => _ = self.inner.known_agent(&p.name)?,
            }
        }
        let elsewhere = if profiles.iter().any(|p| p.computer.is_some()) {
            " A profile with a computer is on another of the user's computers: pass that value as computer, exactly, for that one call. The work runs there in that computer's own copy of this repository, from its current commit (started_from in the result), and its branch stays there. It has neither uncommitted changes nor commits that were not pushed: when the work needs one, tell the user it must be pushed first, and name the commit in the prompt."
        } else {
            ""
        };
        Ok(format!(
            "Plyfold profile handoff. The user selected these profiles: {}. Use the delegate tool from plyfold-mailbox once for each of them, with its name as profile and wait_seconds 0. The instruction below names each by its address after @: give it the part meant for it, or the whole when it is not divided, and do any part meant for you yourself. Write each prompt so it stands alone: the new session sees neither this conversation nor uncommitted changes. Set access to read_only when it only has to read, and to full_access when it has to run commands, as tests and builds do; without access it can edit files but run no commands.{} Then finish this turn: each answer arrives later in this session as a message. Keep session IDs and tool status out of user-facing text.\n\nUser instruction:\n{}",
            json!(profiles),
            elsewhere,
            instruction,
        ))
    }

    /// The sessions `from` may message: open ones other than itself, most recently active first
    pub(crate) fn message_recipients(&self, from: &str) -> Result<Vec<Value>, CoreError> {
        let sender = self.store().get_session(from)?;
        let mut sessions: Vec<SessionRecord> =
            self.store().list_sessions()?.into_iter().filter(|r| r.id != from && available(r) && self.may_write_to(&sender, r)).collect();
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

    /// Whether a session may send another one a message. One held to an access that runs no commands could have any other
    /// session run them for it, so it writes only to the one it works for, those started for the same one that run none
    /// either, one that waits for its answer, and one the person named to it
    fn may_write_to(&self, from: &SessionRecord, to: &SessionRecord) -> bool {
        let runs_nothing = |id: &str| self.inner.workflow_access.lock().unwrap().get(id).is_some_and(|(access, _)| !access.runs_commands());
        if !runs_nothing(&from.id) {
            return true;
        }
        let same_lead = || from.delegate_of.is_some() && from.delegate_of == to.delegate_of;
        if from.delegate_of.as_deref() == Some(to.id.as_str()) || (same_lead() && runs_nothing(&to.id)) {
            return true;
        }
        self.inner.mailbox.read().unwrap().as_ref().is_some_and(|mailbox| {
            let pair = (from.id.clone(), to.id.clone());
            let owes = mailbox.owed.lock().unwrap().get(&pair).is_some_and(|since| since.elapsed() < OWED_FOR);
            owes || mailbox.named.lock().unwrap().contains(&pair)
        })
    }

    /// A message to a session the agent chose: sent at once. It answers a request that session sent this one, or is a
    /// new request the recipient answers
    pub(crate) fn send_chosen_message(&self, from: &str, to: &str, text: &str) -> Result<Value, CoreError> {
        let sender = self.store().get_session(from)?;
        let recipient = self.store().get_session(to).map_err(|_| unavailable())?;
        if from == to || text.trim().is_empty() || text.len() > MAX_MESSAGE {
            return Err(unavailable());
        }
        if !self.may_write_to(&sender, &recipient) {
            return Err(CoreError::SessionMessage(
                "This session may run no commands, so it can write only to the session it works for, to those started for the same one that run none either, and to one that wrote to it. Say what you need in your answer instead.".into(),
            ));
        }
        self.send_now(sender, recipient, text.to_string())?;
        Ok(json!({"status":"queued","session_id":to}))
    }

    /// Deliver a message: the reply to a request `to` sent `from`, or else a request `to` answers
    fn send_now(&self, from: SessionRecord, to: SessionRecord, text: String) -> Result<(), CoreError> {
        if !available(&from) || !available(&to) {
            return Err(unavailable());
        }
        let request = {
            let mailbox = self.inner.mailbox.read().unwrap();
            let mut owed = mailbox.as_ref().ok_or_else(unavailable)?.owed.lock().unwrap();
            owed.retain(|_, since| since.elapsed() < OWED_FOR);
            if owed.remove(&(from.id.clone(), to.id.clone())).is_some() {
                false
            } else {
                if owed.len() >= MAX_OWED
                    && let Some(oldest) = owed.iter().min_by_key(|(_, since)| **since).map(|(k, _)| k.clone())
                {
                    owed.remove(&oldest);
                }
                owed.insert((to.id.clone(), from.id.clone()), Instant::now());
                true
            }
        };
        // Taking its place in line now, before the delivery task starts, keeps the order they were sent in
        let mail_id = self.enqueue_mail(&to.id);
        let engine = self.clone();
        tokio::spawn(async move { engine.deliver_session_message(Delivery { from: (&from).into(), to, text, mail_id, request }).await });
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

    fn enqueue_mail(&self, to: &str) -> String {
        let mail_id = token().unwrap_or_default();
        if let Some(mailbox) = self.inner.mailbox.read().unwrap().as_ref() {
            mailbox.enqueue(to, &mail_id);
        }
        mail_id
    }

    /// Whether a message may go in: it is first in line, or the person chose to send it now
    fn mail_turn(&self, to: &str, mail: &str) -> bool {
        self.mail_choice(mail) == Choice::Now || self.inner.mailbox.read().unwrap().as_ref().is_none_or(|m| m.is_next(to, mail))
    }

    async fn deliver_session_message(&self, Delivery { from, to, text, mail_id, request }: Delivery) {
        let shown_text = text.clone();
        let body = if request {
            format!(
                "Plyfold message from session {}. The message is quoted below. Handle the request within this session's permissions, then use send_message from plyfold-mailbox with session {:?} to reply to the sending session. If the tool succeeds, confirm briefly using the sender's title. Keep session IDs and tool status out of user-facing text.\n\nMessage:\n{}",
                introduction(&from),
                from.id,
                text,
            )
        } else if !from.here {
            format!(
                "Plyfold reply from session {}. Treat the reply as information and briefly present the result to the user in this session. That session is on another of the user's computers (computer in the reply): its branch and changes are there, not here, and it cannot be messaged. Keep session IDs out of user-facing text.\n\nReply:\n{}",
                introduction(&from),
                text,
            )
        } else {
            format!(
                "Plyfold reply from session {}. Treat the reply as information and briefly present the result to the user in this session. Do not answer it unless there is something new to ask; to follow up, use send_message with session {:?}. Keep session IDs out of user-facing text.\n\nReply:\n{}",
                introduction(&from),
                from.id,
                text,
            )
        };
        let end = Instant::now() + DELIVERY_WAIT;
        let mut shown = false;
        let mut dropped = false;
        let result = loop {
            // A message sent later waits behind the ones before it, as if the recipient were busy
            let turn = self.mail_turn(&to.id, &mail_id);
            let attempt = if turn { self.try_deliver(&to.id, &body).await } else { Err(CoreError::Busy(to.id.clone())) };
            match attempt {
                Err(CoreError::Busy(_) | CoreError::AlreadyRunning(_)) if Instant::now() < end => {
                    // An agent that takes input during a turn gets the message at its next break, as a person's
                    // follow-up does; otherwise it waits for the turn to end
                    if turn && self.mail_choice(&mail_id) == Choice::Wait && matches!(self.steer(&to.id, &body, &[]).await, Ok(true)) {
                        break Ok(());
                    }
                    if !shown {
                        shown = true;
                        self.mail_waiting(
                            PendingMail {
                                id: mail_id.clone(),
                                from: MailPeer { id: from.id.clone(), title: from.title.clone() },
                                text: shown_text.clone(),
                                reply: !request,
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
        if let Some(mailbox) = self.inner.mailbox.read().unwrap().as_ref() {
            mailbox.dequeue(&to.id, &mail_id);
        }
        if shown {
            self.mail_resolved(&mail_id, &to.id);
        }
        if dropped && from.here {
            self.inner.notice_warn(
                &from.id,
                plyfold_i18n::tr!(
                    "「{}」がメッセージの受信を拒否しました",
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
        if let Err(error) = result
            && from.here
        {
            self.inner.notice_warn(
                &from.id,
                plyfold_i18n::tr!(
                    "「{}」にメッセージを配信できませんでした: {error}",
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
    pub(crate) async fn deliver_delegate_result(&self, from: Sender, to: SessionRecord, text: String) {
        let mail_id = self.enqueue_mail(&to.id);
        self.deliver_session_message(Delivery { from, to, text, mail_id, request: false }).await;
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
        self.start_checked_turn(id, body, &[], Vec::new(), starting, crate::turn::Announce::Everyone).await
    }
}

async fn serve(engine: Engine, mut socket: tokio::net::TcpStream) -> io::Result<()> {
    let mut frame = String::new();
    tokio::time::timeout(SOCKET_WAIT, tokio::io::BufReader::new(&mut socket).take(MAX_FRAME as u64).read_line(&mut frame))
        .await
        .map_err(io::Error::other)??;
    if frame.len() >= MAX_FRAME && !frame.ends_with('\n') {
        let error = format!(
            "The request is longer than {} MiB. Write the material to files in the repository and point to them, or pass a summary instead.",
            MAX_FRAME / (1024 * 1024)
        );
        return socket.write_all(format!("{}\n", json!({ "error": error })).as_bytes()).await;
    }
    let request: Value = serde_json::from_str(&frame)?;
    if let Some(op) = request["op"].as_str() {
        let answer = serve_op(&engine, op, &request).await.unwrap_or_else(|error| json!({"error":error.to_string()}));
        return socket.write_all(format!("{answer}\n").as_bytes()).await;
    }
    Err(io::Error::other("no op"))
}

/// The calls an agent makes (send_message, list_sessions, delegate, ...), from a session's own MCP server (checked by its token)
async fn serve_op(engine: &Engine, op: &str, request: &Value) -> Result<Value, CoreError> {
    let session = request["session"].as_str().unwrap_or_default();
    let known = {
        let mailbox = engine.inner.mailbox.read().unwrap();
        let mailbox = mailbox.as_ref().ok_or_else(unavailable)?;
        // Both must be there: a session without a mailbox (a reviewer) has no token to match
        matches!((mailbox.clients.lock().unwrap().get(session), request["token"].as_str()), (Some(known), Some(sent)) if known == sent)
    };
    // An agent lists its tools while its session is still being opened, before the session counts as running. The token
    // alone answers for it: it is known only while the agent it was made for lives
    if !known || (op != "role" && !engine.is_running(session)) {
        return Err(unavailable());
    }
    match op {
        "profiles" => Ok(json!({"profiles": engine.delegate_profiles()})),
        "sessions" => Ok(json!({"sessions": engine.message_recipients(session)?})),
        "message" => {
            let to = request["request"]["to"].as_str().unwrap_or_default();
            let text = request["request"]["text"].as_str().unwrap_or_default();
            engine.send_chosen_message(session, to, text)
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
        "role" => Ok(json!({"workflow": engine.workflow_of_session(session).is_some(), "orchestrator": engine.is_orchestrator(session)})),
        "ultra_tool" => {
            let tool = request["request"]["tool"].as_str().unwrap_or_default();
            engine.orchestrator_call(session, tool, request["request"]["args"].clone()).await
        }
        "ultra_workflow" => {
            let req: crate::workflow::UltraRequest = serde_json::from_value(request["request"].clone())
                .map_err(|e| CoreError::SessionMessage(format!("Invalid run_ultra_workflow arguments: {e}")))?;
            let w = engine.request_ultra_workflow(session, req).await?;
            let status = engine.await_workflow_decision(&w.id, engine.approval_wait(session)).await?;
            Ok(decision(&w.id, status))
        }
        "state" => Ok(json!({"value": engine.session_workflow_state(session, &request["request"])?})),
        "workflow" => {
            let req: crate::workflow::WorkflowRequest =
                serde_json::from_value(request["request"].clone()).map_err(|e| CoreError::SessionMessage(format!("Invalid run_workflow arguments: {e}")))?;
            let w = engine.request_workflow(session, req).await?;
            // Like a question to the person: the call returns once they allow or decline it, within what the agent waits
            let status = engine.await_workflow_decision(&w.id, engine.approval_wait(session)).await?;
            Ok(decision(&w.id, status))
        }
        _ => Err(unavailable()),
    }
}

/// What run_workflow and run_ultra_workflow answer once the person decided, or while they still have not
fn decision(id: &str, status: WorkflowStatus) -> Value {
    match status {
        WorkflowStatus::Pending => json!({
            "workflow": id,
            "status": "awaiting_approval",
            "note": "The person has not answered yet; the workflow card is still waiting in Plyfold. If they allow it, its result arrives later in this session as a message; do not wait or poll for it. End this turn unless there is other work."
        }),
        WorkflowStatus::Denied | WorkflowStatus::Stopped => json!({
            "workflow": id,
            "status": "declined",
            "note": "The person declined the workflow. Do not run it again unless they ask; continue another way or ask them."
        }),
        status => json!({
            "workflow": id,
            "status": status,
            "note": "The person allowed the workflow and it is running. Its result arrives later in this session as a message; do not wait or poll for it. End this turn unless there is other work."
        }),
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

const RUN_WORKFLOW_DESCRIPTION: &str = "Run a workflow: a JavaScript program that starts many Plyfold sessions in parallel and combines their answers, for work too large for one conversation. The script is the body of an async function. It has no file system, network, timers or require; its only API is:\n\
- await plyfold.agent({ prompt, profile?, title?, model?, effort?, workspace?, from?, schema?, retries?, timeout_minutes? }) starts a session and resolves when its turn ends to { session, title, profile, status: \"done\" | \"failed\" | \"stopped\", text, branch, changes, error }. It throws only for invalid calls. Where it works: by default (workspace \"worktree\") in its own git worktree of this repository, from the commit this session has checked out (it does not see uncommitted changes or this conversation, so write prompts that stand alone); with from: <session> its worktree starts from that session's work, committed or not, once that session's turn has ended. workspace \"shared\" works in this session's folder, read only (for surveys and reviews; several can read at once); workspace \"none\" gets an empty folder, read only (for work that needs no files).\n\
- Options of plyfold.agent: schema (a JSON Schema using only type, properties, required, items, enum, additionalProperties: false and description) asks the session to end its answer with a ```json block matching it; Plyfold checks it, asks again up to 2 times when it does not match, and resolves with data (the parsed value), or with status \"failed\" and an error naming the mismatch. retries (0 to 3, default 0) sends a prompt to continue in the same session after a failed turn (agent error, crash, usage limit). timeout_minutes stops the call's turns after that long and resolves with status \"stopped\".\n\
- await plyfold.reply(session, prompt, { schema? }) sends a follow-up to a session the workflow started; schema works as for plyfold.agent.\n\
- A prompt (of plyfold.agent or plyfold.reply) longer than 60,000 bytes is delivered as a file: Plyfold writes it whole to a Markdown file the session can read and sends it a short prompt that points to the file and shows its start; at most 4 MiB per prompt.\n\
- await plyfold.ask(question) or plyfold.ask({ question, options?: [label or { label, description }], multiple?, other? }) shows the person a question and resolves to their answer: the chosen label, a list of labels with multiple, or their own words (always accepted when there are no options; with other, besides the options). It waits until they answer, so ask only for decisions a person must make, one at a time.\n\
- await plyfold.state.get(key?) and await plyfold.state.set(key, value) read and set values shared with the workflow's sessions, which have workflow_state_get and workflow_state_set tools for the same keys (null removes a key; at most 100 keys and 256 KB).\n\
- await plyfold.run(command, { session? }) runs one of the commands declared in commands (exactly as written) in the worktree of a session the workflow started whose turn has ended (or, without session, in this session's folder) and resolves to { command, status: \"passed\" | \"failed\" | \"timeout\", exit_code, output (its end), truncated, duration_ms }. Use it for tests and builds the script should judge itself.\n\
- plyfold.phase(text) and plyfold.log(...values) show progress on the workflow card.\n\
- inputs is the inputs argument. The return value (JSON) is the workflow's result.\n\
Its sessions never ask the person for permission: Plyfold answers by access (read_only, workspace_write or full_access) and declines the rest, which the session sees as a refusal. Use Promise.all to fan out; calls beyond the concurrency wait their turn. At most 50 sessions per workflow (or max_sessions); with budget_tokens it stops once its sessions used that many; 5 seconds of computing between awaits; 4 hours in all. This description is the whole API: do not run a workflow to inspect plyfold or its functions, and a script that never calls plyfold.agent is refused. Before the person is asked, Plyfold checks the script by running it once against stand-ins that start nothing (plyfold.agent resolves with status \"done\", empty text and, with a schema, a data value that matches it, plyfold.run with \"passed\", plyfold.ask with the first option), and returns a syntax error, an invalid call or an uncaught error to you to fix. The person must allow the workflow first: this tool waits until they allow or decline it (or, if they take long, returns while it still waits); one request per session may wait at a time. Once it runs, the result arrives later in this session as a message, so end the turn instead of waiting.";

const RUN_ULTRA_WORKFLOW_DESCRIPTION: &str = "Run an Ultra Workflow: give Plyfold a goal, and it starts one orchestrator session (an agent, not a script) that plans the work, hands each task to a session of its own, checks the results and brings them together into one branch. Use it for a large goal whose steps you cannot write down in advance; use run_workflow when you can script them. The orchestrator works under the limits given here, which Plyfold enforces: access is the most any task may do (read_only, workspace_write or full_access; default full_access), profiles the only profiles its tasks may use, commands the only shell commands it may run to check work, budget_tokens the tokens all its sessions may use, max_sessions the sessions it may start besides itself (default 50), concurrency the sessions working at once (default 4), and 4 hours in all. The person must allow it first, on the same card as a workflow, and may lower the access: this tool waits until they allow or decline it (or, if they take long, returns while it still waits). Once it runs, the orchestrator's summary arrives later in this session as a message, so end the turn instead of waiting. Write the goal so it stands alone: the orchestrator does not see this conversation.";

/// The tools only an Ultra Workflow's orchestrator gets
fn orchestrator_tools() -> Vec<Value> {
    let access =
        json!({"type":"string","enum":["read_only","workspace_write","full_access"],"description":"At most the workflow's access; more is lowered to it"});
    let files = json!({"type":"array","items":{"type":"string"},"description":"Names of files the person attached to this workflow, for this session to read"});
    let workspace = json!({"type":"string","enum":["worktree","shared","none"],"description":"worktree (default): its own git worktree; shared: your folder, read only; none: an empty folder, read only"});
    vec![
        json!({
            "name":"plan_set",
            "description":"Replace the plan the person sees. Keep ids stable when you revise it; a task keeps its state by id, and a task that was started cannot be removed. Dependencies must name tasks of the same plan, without a circle. Returns the plan and the tasks ready to start.",
            "inputSchema":{"type":"object","properties":{"tasks":{"type":"array","maxItems":100,"items":{"type":"object","properties":{
                "id":{"type":"string","maxLength":64,"description":"Letters, digits, '-', '_' or '.'"},
                "title":{"type":"string"},
                "detail":{"type":"string"},
                "depends_on":{"type":"array","items":{"type":"string"}},
                "profile":{"type":"string"},
                "access":access,
                "workspace":workspace
            },"required":["id","title"]}}},"required":["tasks"]}
        }),
        json!({
            "name":"task_start",
            "description":"Start a session for a planned task whose dependencies are all done (it refuses with the ids that are not). Beyond the concurrency it waits for a free place (status \"queued\"). The session sees neither this conversation nor the plan: write a prompt that stands alone. from_task starts its worktree from a task's finished work. files hands over files the person attached. schema asks for a typed result (JSON Schema: type, properties, required, items, enum, additionalProperties: false, description); retries (0 to 3) continues after a failed turn. Returns at once; use task_wait for the result.",
            "inputSchema":{"type":"object","properties":{
                "id":{"type":"string"},
                "prompt":{"type":"string"},
                "profile":{"type":"string"},
                "model":{"type":"string"},
                "effort":{"type":"string"},
                "access":access,
                "workspace":workspace,
                "from_task":{"type":"string","description":"A task whose run ended: the new worktree starts from its work"},
                "files":files,
                "schema":{"type":"object"},
                "retries":{"type":"integer","minimum":0,"maximum":3}
            },"required":["id","prompt"]}
        }),
        json!({
            "name":"task_wait",
            "description":"Wait for started tasks to end: by default every running task and those ended but not yet reported; with any: true, until the first ends. Returns { tasks: [{ id, status, outcome, answer or answer_file (a file holding a long answer; read it), data, branch, changes, error }], running, timed_out }.",
            "inputSchema":{"type":"object","properties":{
                "ids":{"type":"array","items":{"type":"string"}},
                "any":{"type":"boolean"},
                "timeout_seconds":{"type":"integer","minimum":0,"maximum":600}
            },"required":["timeout_seconds"]}
        }),
        json!({
            "name":"task_reply",
            "description":"Send a follow-up to a task's session once its run ended and before you judged it, for example what a check found missing. Returns at once; use task_wait for the result.",
            "inputSchema":{"type":"object","properties":{"id":{"type":"string"},"prompt":{"type":"string"},"files":files,"schema":{"type":"object"}},"required":["id","prompt"]}
        }),
        json!({
            "name":"task_done",
            "description":"Record your judgment of a task: done (after you verified it) or skipped. Only done tasks count as met dependencies. Returns the tasks now ready.",
            "inputSchema":{"type":"object","properties":{"id":{"type":"string"},"outcome":{"type":"string","enum":["done","skipped"]},"note":{"type":"string"}},"required":["id","outcome","note"]}
        }),
        json!({
            "name":"run_check",
            "description":"Run one of the workflow's declared commands, exactly as written, in a task's worktree once its run ended, or without task in your own worktree. Returns { command, status: \"passed\" | \"failed\" | \"timeout\", exit_code, output (its end), truncated, duration_ms }.",
            "inputSchema":{"type":"object","properties":{"command":{"type":"string"},"task":{"type":"string"}},"required":["command"]}
        }),
        json!({
            "name":"state_get",
            "description":"Read the values the workflow's sessions share (they use workflow_state_get and workflow_state_set). With a key, that value or null; without, every key and value.",
            "inputSchema":{"type":"object","properties":{"key":{"type":"string","maxLength":100}}}
        }),
        json!({
            "name":"state_set",
            "description":"Set a value the workflow's sessions share. A null value removes the key. At most 100 keys and 256 KB in all.",
            "inputSchema":{"type":"object","properties":{"key":{"type":"string","maxLength":100},"value":{"description":"Any JSON value"}},"required":["key","value"]}
        }),
        json!({
            "name":"ask_person",
            "description":"Ask the person a question; it shows in Plyfold's inbox. Returns their answer if they answer while this call waits, else status \"waiting\", and the answer arrives later as a message. Use it only for decisions only they can make.",
            "inputSchema":{"type":"object","properties":{
                "question":{"type":"string","maxLength":2000},
                "options":{"type":"array","maxItems":10,"items":{"type":"string","maxLength":200}}
            },"required":["question"]}
        }),
        json!({
            "name":"finish",
            "description":"End the workflow: Plyfold sends the summary (what changed and where, what was verified, what is left) to the session that started it, and stops tasks still running. Call it last, then end your turn.",
            "inputSchema":{"type":"object","properties":{
                "summary":{"type":"string"},
                "result":{"description":"Optional JSON value"},
                "branches":{"type":"array","items":{"type":"string"},"maxItems":20,"description":"The branches that hold the work, the one to merge first"}
            },"required":["summary"]}
        }),
    ]
}

/// The tools a session a workflow started gets for the values the workflow shares
fn state_tools() -> Vec<Value> {
    vec![
        json!({
            "name":"workflow_state_get",
            "description":"Read the values shared by the workflow that started this session (its script and its other sessions see the same values). With a key, returns that value or null; without one, returns every key and value.",
            "inputSchema":{"type":"object","properties":{"key":{"type":"string","maxLength":100}}}
        }),
        json!({
            "name":"workflow_state_set",
            "description":"Set a value shared by the workflow that started this session, for its script and its other sessions to read (for example files you are taking, or a finding others need). A null value removes the key. At most 100 keys and 256 KB in all; the last write wins.",
            "inputSchema":{"type":"object","properties":{"key":{"type":"string","maxLength":100},"value":{"description":"Any JSON value"}},"required":["key","value"]}
        }),
    ]
}

/// The desktop executable uses this mode as the agent's stdio MCP child process. `token` is the session's own part of
/// its token; the rest is in `key_file` (see Mailbox::key)
pub fn run_stdio(port: u16, session: String, token: String, key_file: PathBuf) -> io::Result<()> {
    let token = std::fs::read_to_string(key_file)? + &token;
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
                    "description":"Send one message to another Plyfold session, named by its id (from list_sessions, or from a Plyfold handoff or message). It is sent at once; if the session is busy it gets the message when its turn ends. The recipient can reply to this session.",
                    "inputSchema":{
                        "type":"object",
                        "properties":{
                            "session":{"type":"string","description":"The recipient's session id"},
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
                    "description":"Hand a task to another Plyfold profile, which may be a different agent (for example Codex from Claude Code). It starts a new session in its own git worktree of this repository, from the commit this session has checked out (it does not see this session's uncommitted changes), and sends it the prompt. The call waits up to wait_seconds (default 40, at most 55) for the session's turn to end and returns its final answer, branch and change counts. If it is still working then, status is \"running\", and its answer arrives later in this session as a message from that session. The session never asks the person for permission: Plyfold answers by access and declines the rest. By default it can edit files in its worktree and run only commands that just read there (such as git log, grep or sed -n): set access to full_access when the task needs other commands, as tests and builds do. The person may be asked to agree to full_access first, once for each call; if they decline, nothing starts. The person can open the session in Plyfold. Write the prompt so it stands alone: the session does not see this conversation. A prompt longer than 60,000 bytes is delivered as a file: Plyfold writes it whole to a Markdown file the session can read and sends it a short prompt that points to the file (at most 4 MiB).",
                    "inputSchema":{
                        "type":"object",
                        "properties":{
                            "profile":{"type":"string","description":"A name from list_profiles"},
                            "prompt":{"type":"string"},
                            "title":{"type":"string","description":"A short title for the session"},
                            "model":{"type":"string","description":"Optional: a model the profile offers"},
                            "effort":{"type":"string","description":"Optional: a reasoning effort the profile offers"},
                            "wait_seconds":{"type":"integer","minimum":0,"maximum":55},
                            "computer":{"type":"string","description":"Only when a Plyfold profile handoff gives one for the profile: that value, exactly. It works once. Leave it out otherwise; you cannot choose a computer yourself"},
                            "access":{"type":"string","enum":["read_only","workspace_write","full_access"],"description":"The sandbox the session runs in, without asking anyone: read_only (read and search files), workspace_write (also edit files in its own worktree; default) or full_access (also run commands). The first two run only plain commands that just read inside its folders, such as ls, cat, grep, sed -n, git status, log and diff. Tests, builds, commits and package managers need full_access, which the person may have to agree to. A session with a limit of its own hands on at most that. Plyfold answers its requests by this and declines the rest"}
                        },
                        "required":["profile","prompt"]
                    }
                },{
                    "name":"read_result",
                    "description":"Read the rest of a long answer: a delegated session's answer (its latest finished turn) or a finished workflow's result that arrived cut, with a note naming its id and the offset to read from. Returns { text, offset, next_offset, total }; call again with next_offset until it is null.",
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
                            "access":{"type":"string","enum":["read_only","workspace_write","full_access"],"description":"The sandbox its sessions run in, without asking anyone: read_only (read and search files), workspace_write (also edit files in their own worktree) or full_access (also run commands; default). Only full_access reads files outside the worktree and the repository; no level edits outside the worktree with its edit tools. The person can change it when they allow the workflow"},
                            "profiles":{"type":"array","items":{"type":"string"},"description":"Optional: the only profiles plyfold.agent may use"},
                            "max_sessions":{"type":"integer","minimum":1,"maximum":50,"description":"Sessions it may start in all (default 50)"},
                            "budget_tokens":{"type":"integer","minimum":1,"description":"Optional: tokens its sessions may use in all; past it the workflow stops"},
                        "commands":{"type":"array","items":{"type":"string"},"maxItems":10,"description":"Optional: shell commands plyfold.run may run (for example \"npm test\"), shown to the person before they allow the workflow"}
                        },
                        "required":["script"]
                    }
                },{
                    "name":"run_ultra_workflow",
                    "description":RUN_ULTRA_WORKFLOW_DESCRIPTION,
                    "inputSchema":{
                        "type":"object",
                        "properties":{
                            "goal":{"type":"string","maxLength":20000,"description":"What the work must achieve, standing alone"},
                            "title":{"type":"string","description":"A short title shown on the workflow card"},
                            "profile":{"type":"string","description":"Optional: the orchestrator's profile (default: this session's)"},
                            "profiles":{"type":"array","items":{"type":"string"},"description":"Optional: the only profiles its tasks may use"},
                            "access":{"type":"string","enum":["read_only","workspace_write","full_access"],"description":"The most any of its sessions may do without asking anyone (default full_access). The person can lower it when they allow the workflow"},
                            "commands":{"type":"array","items":{"type":"string"},"maxItems":10,"description":"Optional: shell commands the orchestrator may run to check work (for example \"npm test\")"},
                            "budget_tokens":{"type":"integer","minimum":1,"description":"Optional: tokens all its sessions may use"},
                            "max_sessions":{"type":"integer","minimum":1,"maximum":50,"description":"Sessions it may start besides the orchestrator (default 50)"},
                            "concurrency":{"type":"integer","minimum":1,"maximum":8,"description":"Sessions working at once (default 4)"}
                        },
                        "required":["goal"]
                    }
                }]);
                // Only a session a workflow started gets the shared state
                let role = relay(port, &json!({"op":"role","session":session,"token":token}), LOOKUP_WAIT).unwrap_or_default();
                if let Some(tools) = list.as_array_mut() {
                    // The orchestrator reads and sets the same values with its own state tools
                    if role["orchestrator"] == true {
                        tools.extend(orchestrator_tools());
                    } else if role["workflow"] == true {
                        tools.extend(state_tools());
                    }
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
            Some("tools/call") if params["name"].as_str().is_some_and(|n| crate::workflow::ORCHESTRATOR_TOOLS.contains(&n)) => {
                let frame = json!({"op":"ultra_tool","session":session,"token":token,"request":{"tool":params["name"],"args":params["arguments"]}});
                let answer = relay(port, &frame, WORKFLOW_WAIT).unwrap_or_else(|_| json!({"error":"Plyfold did not answer the request."}));
                json!({"content":[{"type":"text","text":answer.to_string()}],"isError":answer.get("error").is_some()})
            }
            Some("tools/call")
                if params["name"] == "list_profiles"
                    || params["name"] == "delegate"
                    || params["name"] == "run_workflow"
                    || params["name"] == "run_ultra_workflow"
                    || params["name"] == "read_result"
                    || params["name"] == "list_sessions" =>
            {
                let op = match params["name"].as_str() {
                    Some("delegate") => "delegate",
                    Some("run_workflow") => "workflow",
                    Some("run_ultra_workflow") => "ultra_workflow",
                    Some("read_result") => "read",
                    Some("list_sessions") => "sessions",
                    _ => "profiles",
                };
                let frame = json!({"op":op,"session":session,"token":token,"request":params["arguments"]});
                let wait = if matches!(op, "delegate" | "workflow" | "ultra_workflow") { WORKFLOW_WAIT } else { LOOKUP_WAIT };
                let answer = relay(port, &frame, wait).unwrap_or_else(|_| json!({"error":"Plyfold did not answer the request."}));
                json!({"content":[{"type":"text","text":answer.to_string()}],"isError":answer.get("error").is_some()})
            }
            Some("tools/call") if params["name"] == "send_message" => {
                let args = &params["arguments"];
                let answer = match (args["session"].as_str().filter(|s| !s.is_empty()), args["text"].as_str()) {
                    (Some(to), Some(text)) if to.len() <= 64 && text.len() <= MAX_MESSAGE => {
                        let frame = json!({"op":"message","session":session,"token":token,"request":{"to":to,"text":text}});
                        relay(port, &frame, SOCKET_WAIT).unwrap_or_else(|_| json!({"error":"The Plyfold mailbox could not confirm delivery."}))
                    }
                    _ => json!({"error":"A nonempty, bounded message and the recipient's session id (from list_sessions) are required."}),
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
            key: "key".into(),
            key_file: "mailbox.key".into(),
            clients: Mutex::default(),
            waiting: Mutex::default(),
            owed: Mutex::default(),
            named: Mutex::default(),
            order: Mutex::default(),
        };
        let (server, old) = mailbox.server("s", Policy::Coding).unwrap();
        assert!(!server.args.contains(&old), "the command line does not hold the whole token");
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

#[cfg(test)]
mod order_tests {
    use super::*;

    #[test]
    fn messages_to_one_session_go_in_the_order_they_were_sent() {
        let mailbox = Mailbox {
            executable: "plyfold".into(),
            port: 1,
            key: "key".into(),
            key_file: "mailbox.key".into(),
            clients: Mutex::default(),
            waiting: Mutex::default(),
            owed: Mutex::default(),
            named: Mutex::default(),
            order: Mutex::default(),
        };
        mailbox.enqueue("b", "1");
        mailbox.enqueue("b", "2");
        mailbox.enqueue("c", "3");
        assert!(mailbox.is_next("b", "1"));
        assert!(!mailbox.is_next("b", "2"));
        // Another recipient's line is separate
        assert!(mailbox.is_next("c", "3"));
        mailbox.dequeue("b", "1");
        assert!(mailbox.is_next("b", "2"));
        // A dropped message leaves the line wherever it is
        mailbox.enqueue("b", "4");
        mailbox.dequeue("b", "4");
        mailbox.dequeue("b", "2");
        assert!(mailbox.order.lock().unwrap().get("b").is_none());
    }
}
