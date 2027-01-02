//! Work a person sends to another of their computers by naming one of its profiles with @.
//!
//! Naming it makes a permission for that one piece of work (`grant_errand`): which computer, profile and repository. The
//! agent gets a handle for it in its prompt and gives it to the `delegate` tool, which starts nothing on another computer
//! without one. So an agent never picks a computer itself, and a handle works once.
//!
//! The app around the engine reaches the other computer (`Elsewhere`). There the work is a delegated session like any
//! other (`start_errand`), and this side asks for its answer until it is there, however often the connection goes.
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use plyfold_store::SessionStatus;
use serde::{Deserialize, Serialize};

use crate::delegate::{DelegateRequest, DelegateResult, DelegateStatus, TurnEnd, cut_for_context, full_answer, turn_end};
use crate::mailbox::Sender;
use crate::{CoreError, Engine};

/// `delegate_of` of a session another computer's session asked for: this, then that session's id
pub const ASKED_FROM: &str = "elsewhere:";
const MAX_GRANTS: usize = 256;
/// Whole answers kept for read_result
const MAX_ANSWERS: usize = 16;
const MAX_ENDS: usize = 64;
const ASK_AGAIN: Duration = Duration::from_secs(3);
const GIVE_UP: Duration = Duration::from_secs(24 * 3600);

/// Where the work goes
#[derive(Debug, Clone)]
pub struct Place {
    /// The app's id of the computer
    pub computer: String,
    pub computer_name: String,
    /// The profile there, and its agent
    pub profile: String,
    pub agent: String,
    /// The repository there
    pub repo: String,
}

pub(crate) struct Grant {
    from: String,
    place: Place,
}

/// What another computer is asked to start
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Errand {
    /// The session that asks, on the computer it is on
    pub asker: String,
    pub repo: String,
    pub request: DelegateRequest,
}

/// How the work ended. The answer is whole: the asking side cuts it for its agent
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrandEnd {
    pub answer: Option<String>,
    pub result: DelegateResult,
}

pub enum ElsewhereError {
    /// It did not answer; it may later
    Unreachable(String),
    /// It said no
    Refused(String),
}

impl ElsewhereError {
    fn text(self) -> String {
        match self {
            Self::Unreachable(text) | Self::Refused(text) => text,
        }
    }
}

pub type Reply<T> = Pin<Box<dyn Future<Output = Result<T, ElsewhereError>> + Send>>;

/// The way to the person's other computers
pub trait Elsewhere: Send + Sync {
    fn start(&self, computer: &str, errand: Errand) -> Reply<DelegateResult>;
    /// None while it still works
    fn ended(&self, computer: &str, session: &str) -> Reply<Option<ErrandEnd>>;
    /// The id this computer's window knows another one's session by
    fn known_as(&self, computer: &str, session: &str) -> String;
}

#[derive(Default)]
pub(crate) struct Errands {
    way: Option<Arc<dyn Elsewhere>>,
    grants: HashMap<String, Grant>,
    /// (session as this window knows it, who asked, the whole answer), the oldest first
    answers: Vec<(String, String, String)>,
    /// Here for another computer: how each ended, None while it works; the oldest first
    ends: Vec<(String, Option<ErrandEnd>)>,
}

fn refused(text: impl Into<String>) -> CoreError {
    CoreError::SessionMessage(text.into())
}

impl Engine {
    pub fn set_elsewhere(&self, way: Arc<dyn Elsewhere>) {
        self.inner.errands.lock().unwrap().way = Some(way);
    }

    /// The person named another computer's profile in a message of session `from`: the handle that lets its agent hand it
    /// one piece of work
    pub fn grant_errand(&self, from: &str, place: Place) -> Result<String, CoreError> {
        // The window reads the computer from it, to show the mention as it was written
        let handle = format!("{}.{}", place.computer, crate::mailbox::token().map_err(|e| refused(e.to_string()))?);
        let mut errands = self.inner.errands.lock().unwrap();
        if errands.grants.len() >= MAX_GRANTS {
            return Err(refused("Too much work for other computers is waiting."));
        }
        errands.grants.insert(handle.clone(), Grant { from: from.into(), place });
        Ok(handle)
    }

    /// Whether the person gave session `from` this handle, for this profile
    pub(crate) fn errand_granted(&self, from: &str, handle: &str, profile: &str) -> bool {
        self.inner.errands.lock().unwrap().grants.get(handle).is_some_and(|g| g.from == from && g.place.profile == profile)
    }

    /// The profile and computer session `from` may hand one piece of work to with this handle
    pub(crate) fn errand_target(&self, from: &str, handle: &str) -> Option<(String, String)> {
        let errands = self.inner.errands.lock().unwrap();
        errands.grants.get(handle).filter(|g| g.from == from).map(|g| (g.place.profile.clone(), g.place.computer_name.clone()))
    }

    /// Start `req` on the computer its handle stands for. Its answer comes later, as a message to `parent`
    pub(crate) async fn delegate_elsewhere(&self, parent: &str, handle: &str, mut req: DelegateRequest) -> Result<DelegateResult, CoreError> {
        let (way, grant) = {
            let mut errands = self.inner.errands.lock().unwrap();
            let way = errands.way.clone();
            // Taken out before anything starts: two calls cannot both use it
            let grant = match errands.grants.get(handle) {
                Some(g) if g.from == parent => errands.grants.remove(handle),
                _ => None,
            };
            (way, grant)
        };
        let (Some(way), Some(grant)) = (way, grant) else {
            return Err(refused(
                "This does not name a computer the person chose. Work goes to another computer only when the person names one of its profiles with @ in a message, once for each time they do. Leave computer out, or ask them to name it.",
            ));
        };
        let place = grant.place.clone();
        req.profile = place.profile.clone();
        req.computer = None;
        let started = match way.start(&place.computer, Errand { asker: parent.into(), repo: place.repo.clone(), request: req }).await {
            Ok(started) => started,
            Err(e) => {
                // Nothing runs there, so it may be tried again. When no answer came, something may
                if matches!(e, ElsewhereError::Refused(_)) {
                    self.inner.errands.lock().unwrap().grants.insert(handle.into(), grant);
                }
                return Err(refused(e.text()));
            }
        };
        let session = started.session.clone();
        let here = way.known_as(&place.computer, &session);
        let (engine, parent, title, started_from) = (self.clone(), parent.to_string(), started.title.clone(), started.started_from.clone());
        tokio::spawn({
            let (here, place) = (here.clone(), place.clone());
            async move {
                let mut result = wait_for_end(way.as_ref(), &place, &session, &title).await;
                if let Some(answer) = result.answer.take() {
                    result.result.answer = Some(cut_for_context(&answer, &here, crate::delegate::MAX_ANSWER));
                    engine.keep_answer(&here, &parent, answer);
                }
                let result = DelegateResult { session: here.clone(), computer: Some(place.computer_name), started_from, ..result.result };
                let Ok(to) = engine.store().get_session(&parent) else { return };
                let from = Sender { id: here, title: result.title.clone(), agent: place.agent, here: false };
                engine.deliver_delegate_result(from, to, serde_json::to_string_pretty(&result).unwrap_or_default()).await;
            }
        });
        Ok(DelegateResult { session: here, computer: Some(place.computer_name), status: DelegateStatus::Running, answer: None, ..started })
    }

    fn keep_answer(&self, session: &str, asker: &str, answer: String) {
        let answers = &mut self.inner.errands.lock().unwrap().answers;
        answers.push((session.into(), asker.into(), answer));
        if answers.len() > MAX_ANSWERS {
            answers.remove(0);
        }
    }

    /// The whole answer another computer sent `asker`, for read_result
    pub(crate) fn errand_answer(&self, asker: &str, session: &str) -> Option<String> {
        self.inner.errands.lock().unwrap().answers.iter().rev().find(|(id, from, _)| id == session && from == asker).map(|(.., answer)| answer.clone())
    }

    /// The agent and the repository here for work another computer sends: a profile by its name, and the repository with
    /// the same origin, or, when one of the two has none, with the same folder name. The one last worked in comes first
    pub fn errand_place(&self, profile: &str, origin: Option<&str>, folder: &str) -> Result<(String, String), CoreError> {
        let agent = self.inner.known_agent(profile)?;
        let mut sessions = self.store().list_sessions()?;
        sessions.sort_by_key(|r| std::cmp::Reverse(r.updated_at));
        let mut seen = std::collections::HashSet::new();
        let repos: Vec<PathBuf> = sessions
            .into_iter()
            .filter_map(|r| r.repo_path)
            .chain(self.known_repos()?)
            .filter(|p| seen.insert(p.clone()))
            .map(PathBuf::from)
            .filter(|p| plyfold_worktree::head(p).is_some())
            .collect();
        let origins: Vec<Option<String>> = repos.iter().map(|p| plyfold_worktree::origin_key(p)).collect();
        let same_folder = |p: &Path| p.file_name().is_some_and(|n| n.to_string_lossy() == folder);
        let found = origin
            .and_then(|o| origins.iter().position(|at| at.as_deref() == Some(o)))
            .or_else(|| repos.iter().zip(&origins).position(|(p, at)| (origin.is_none() || at.is_none()) && same_folder(p)));
        let repo = found.map(|i| repos[i].display().to_string()).ok_or_else(|| {
            refused(plyfold_i18n::tr!(
                "接続先のコンピューターの Plyfold に、このリポジトリが見つかりません。接続先のコンピューターで、このリポジトリのセッションを一度開始してください",
                "Plyfold on the other computer does not know this repository. Start a session in it there once",
                "另一台电脑上的 Plyfold 找不到此仓库。请先在那台电脑上用此仓库启动一次会话",
                "Plyfold no conoce este repositorio en el otro equipo. Inicia allí una sesión en él una vez",
                "O Plyfold no outro computador não conhece este repositório. Inicie uma sessão nele lá uma vez",
                "Plyfold ne connaît pas ce dépôt sur l'autre ordinateur. Démarrez-y une fois une session dans ce dépôt",
                "다른 컴퓨터의 Plyfold에서 이 저장소를 찾을 수 없습니다. 그 컴퓨터에서 이 저장소로 세션을 한 번 시작하세요",
                "Plyfold на другом компьютере не знает этот репозиторий. Запустите там сеанс в нём хотя бы раз"
            ))
        })?;
        Ok((agent, repo))
    }

    /// Start work another computer's session asked for
    pub async fn start_errand(&self, errand: Errand) -> Result<DelegateResult, CoreError> {
        let Errand { asker, repo, request } = errand;
        if !request.access.agents_may_ask() {
            return Err(refused(crate::workflow::PERSON_ONLY));
        }
        let (child, mut events, notes) = self.start_delegated(&format!("{ASKED_FROM}{asker}"), &repo, &request).await?;
        let id = child.id.clone();
        {
            let ends = &mut self.inner.errands.lock().unwrap().ends;
            ends.push((id.clone(), None));
            // One forgotten is read from its session again
            if ends.len() > MAX_ENDS
                && let Some(oldest) = ends.iter().position(|(_, end)| end.is_some())
            {
                ends.remove(oldest);
            }
        }
        let engine = self.clone();
        tokio::spawn(async move {
            let end = turn_end(&engine, &mut events, &id).await;
            let end = engine.errand_end(&id, end);
            if let Some(entry) = engine.inner.errands.lock().unwrap().ends.iter_mut().find(|(e, _)| *e == id) {
                entry.1 = Some(end);
            }
        });
        let rec = self.store().get_session(&child.id)?;
        // Its worktree has just been made and nothing is committed in it yet
        let started_from = rec.worktree_path.as_deref().and_then(|p| plyfold_worktree::head(Path::new(p)));
        Ok(DelegateResult { started_from, ..DelegateResult::running(rec, notes) })
    }

    fn errand_end(&self, id: &str, end: TurnEnd) -> ErrandEnd {
        ErrandEnd { answer: full_answer(self, id), result: self.delegate_result_with(id, end, Vec::new(), None) }
    }

    /// How work another computer asked for ended; None while it goes on
    pub fn errand_ended(&self, id: &str) -> Result<Option<ErrandEnd>, CoreError> {
        let rec = self.store().get_session(id)?;
        if !rec.delegate_of.is_some_and(|of| of.starts_with(ASKED_FROM)) {
            return Err(refused("This session was not started from another computer."));
        }
        if let Some((_, end)) = self.inner.errands.lock().unwrap().ends.iter().find(|(e, _)| e == id) {
            return Ok(end.clone());
        }
        // This app was started anew since
        let end = match rec.status {
            // The person went on in it
            SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission | SessionStatus::Stalled => return Ok(None),
            SessionStatus::Idle => TurnEnd::Ended { stop_reason: None, error: None },
            _ => TurnEnd::Gone,
        };
        Ok(Some(self.errand_end(id, end)))
    }
}

async fn wait_for_end(way: &dyn Elsewhere, place: &Place, session: &str, title: &str) -> ErrandEnd {
    let end = Instant::now() + GIVE_UP;
    let error = loop {
        tokio::time::sleep(ASK_AGAIN).await;
        match way.ended(&place.computer, session).await {
            Ok(Some(done)) => return done,
            Ok(None) => {}
            Err(ElsewhereError::Unreachable(_)) if Instant::now() < end => {}
            Err(e) => break e.text(),
        }
        if Instant::now() >= end {
            break "It did not finish within a day.".to_string();
        }
    };
    ErrandEnd {
        answer: None,
        result: DelegateResult {
            session: session.into(),
            title: title.into(),
            profile: place.profile.clone(),
            status: DelegateStatus::Failed,
            answer: None,
            started_from: None,
            branch: None,
            changes: None,
            error: Some(error),
            computer: None,
            notes: Vec::new(),
        },
    }
}
