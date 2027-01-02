//! A turn that hit a rate or usage limit: it moves to a fallback profile, or its prompt is sent again when the limit
//! lifts

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::Duration;

use plyfold_store::SessionRecord;

use crate::{Attachment, CoreError, Engine, EngineEvent, limits};

impl Engine {
    /// After a turn hit a rate or usage limit: when the session's profile names a fallback (another key of the same
    /// agent) not tried for this prompt yet, reopen the session with it and send the prompt again.
    /// An isolated profile keeps conversations in its own directory, so the conversation's files are copied over first
    /// True when the session moved to the fallback and the prompt went out again
    pub(crate) async fn continue_with_fallback(&self, id: &str, text: &str, attachments: &[Attachment], mut tried: Vec<String>) -> bool {
        let inner = &self.inner;
        let Ok(starting) = self.reserve_turn_start(id) else { return true };
        if inner.live(id).is_ok_and(|live| live.in_turn.load(Ordering::SeqCst)) {
            return true;
        }
        let Ok(rec) = inner.store.get_session(id) else { return false };
        tried.push(rec.profile.clone());
        let Some(candidate) = inner.config.read().unwrap().fallback_for(&rec.profile).filter(|p| !tried.contains(p)) else { return false };
        let to = match self.profile_within_budget(&candidate, &mut tried).await {
            Ok(to) => to,
            Err(error) => {
                inner.notice(id, error.to_string());
                return false;
            }
        };
        // Read off the runtime: if the session was closed or moved meanwhile, this fallback no longer applies
        if inner.store.get_session(id).map_or(true, |now| now.profile != rec.profile) || inner.live(id).is_err() {
            return true;
        }
        inner.notice(
            id,
            plyfold_i18n::tr!(
                "{} の API キーが利用上限に達したため、{to} に切り替えて同じプロンプトを再送信します",
                "{}'s key hit its limit, so the session continues with {to} and sends the prompt again",
                "{} 的密钥已达到上限，因此切换到 {to} 并重新发送同一指令",
                "La clave de {} alcanzó su límite, por lo que la sesión continúa con {to} y vuelve a enviar la instrucción",
                "A chave de {} atingiu o limite, portanto a sessão continua com {to} e envia a instrução novamente",
                "La clé de {} a atteint sa limite ; la session continue donc avec {to} et renvoie l'instruction",
                "{0}의 키 사용 제한이 도달했으므로, 세션은 {to}로 계속 진행되며 다시 프롬프트가 표시됩니다.",
                "Ключ {0} достиг своего лимита, поэтому сессия продолжается с {to} и снова отправляется с просьбой о вводе команды.",
                rec.profile
            ),
        );
        let result = async {
            self.switch_to_fallback(&rec, &to).await?;
            self.start_checked_turn(id, text, attachments, tried, starting, crate::turn::Announce::No).await
        }
        .await;
        match result {
            Ok(()) => true,
            Err(e) => {
                inner.notice(
                    id,
                    plyfold_i18n::tr!(
                        "{to} に切り替えられませんでした: {e}",
                        "Could not continue with {to}: {e}",
                        "无法切换到 {to}：{e}",
                        "No se pudo continuar con {to}: {e}",
                        "Não foi possível continuar com {to}: {e}",
                        "Impossible de continuer avec {to} : {e}",
                        "{to}(으)로 계속 진행할 수 없습니다: {e}",
                        "Не удалось продолжить с профилем {to}: {e}"
                    ),
                );
                false
            }
        }
    }

    pub(crate) async fn switch_to_fallback(&self, rec: &SessionRecord, to: &str) -> Result<(), CoreError> {
        let id = &rec.id;
        let inner = &self.inner;
        let (from_dir, to_dir) = {
            let config = inner.config.read().unwrap();
            (config.data_dir_of(&rec.profile, &inner.state_dir), config.data_dir_of(to, &inner.state_dir))
        };
        self.close_session(id).await?;
        if let Some(acp) = &rec.acp_session_id {
            match (&from_dir, &to_dir) {
                (Some(from), Some(to_dir)) => {
                    copy_conversation(from, to_dir, acp)?;
                }
                (None, None) => {}
                // One side uses the usual config, which Plyfold does not write to
                _ => inner.notice_warn(
                    id,
                    plyfold_i18n::tr!(
                        "一方のプロファイルが既定の設定を使用しているため、会話のファイルをコピーできません。エージェントが会話を開けない場合は、新しい会話で続行します",
                        "One of the profiles uses the usual config, so the conversation's files cannot be copied; if the agent cannot open the conversation, it continues in a new one",
                        "其中一个配置文件使用常规设置，因此无法复制对话文件；如果智能体无法打开该对话，将在新对话中继续",
                        "Uno de los perfiles usa la configuración habitual, por lo que no se pueden copiar los archivos de la conversación; si el agente no puede abrir la conversación, continuará en una nueva",
                        "Um dos perfis usa a configuração habitual, portanto os arquivos da conversa não podem ser copiados; se o agente não conseguir abrir a conversa, ele continuará em uma nova",
                        "L'un des profils utilise la configuration habituelle, les fichiers de la conversation ne peuvent donc pas être copiés ; si l'agent ne peut pas ouvrir la conversation, il poursuit dans une nouvelle", "프로필 중 하나는 일반적인 설정을 사용하기 때문에, 대화 파일을 복사할 수 없습니다. 에이전트가 대화 파일을 열 수 없다면, 새로운 대화로 이동합니다.", "Один из профилей использует обычную конфигурацию, поэтому файлы, связанные с разговором, не могут быть скопированы. Если агент не может открыть файлы, связанные с разговором, процесс продолжается в новом профиле."
                    ),
                ),
            }
        }
        inner.store.set_profile(id, to)?;
        inner.emit(EngineEvent::WorkspaceChanged { session: inner.store.get_session(id)? });
        if let Err(error) = self.reopen_session(id).await {
            inner.store.set_profile(id, &rec.profile)?;
            inner.emit(EngineEvent::WorkspaceChanged { session: inner.store.get_session(id)? });
            return Err(error);
        }
        Ok(())
    }

    /// After a limit with no fallback: send the prompt again with the same key when the limit lifts (the time the
    /// message gives, else a guess), unless that is turned off. Side sessions are not resumed
    pub(crate) fn schedule_resume(&self, id: &str, text: &str, attachments: &[Attachment], limit_text: &str) {
        let inner = &self.inner;
        if !inner.resume_after_limit.load(Ordering::SeqCst) || inner.store.get_session(id).map_or(true, |r| r.side_of.is_some()) {
            return;
        }
        let now = jiff::Zoned::now();
        let now_ms = now.timestamp().as_millisecond();
        let found = limits::reset_at(limit_text, &now);
        let at = match found {
            Some(ts) => ts.as_millisecond().max(now_ms) + RESUME_SLACK_MS,
            None if limit_text.to_lowercase().contains("minute") => now_ms + RESUME_SHORT_MS,
            None => now_ms + RESUME_GUESS_MS,
        };
        let token = inner.resume_seq.fetch_add(1, Ordering::SeqCst) + 1;
        {
            let mut map = inner.resumes.lock().unwrap();
            let entry = map.entry(id.to_string()).or_insert_with(|| PendingResume {
                text: text.to_string(),
                attachments: attachments.to_vec(),
                attempts: 0,
                at: None,
                token: 0,
            });
            entry.attempts += 1;
            if entry.attempts > MAX_RESUMES {
                map.remove(id);
                drop(map);
                inner.notice(
                    id,
                    plyfold_i18n::tr!(
                        "同じプロンプトが {MAX_RESUMES} 回連続で利用上限に達したため、自動再開を停止しました",
                        "The same prompt hit a limit {MAX_RESUMES} times in a row, so it is no longer resumed by itself",
                        "同一指令连续 {MAX_RESUMES} 次遇到用量上限，已停止自动继续",
                        "La misma instrucción alcanzó un límite {MAX_RESUMES} veces seguidas, por lo que ya no se reanudará automáticamente",
                        "A mesma instrução atingiu um limite {MAX_RESUMES} vezes seguidas, portanto não será mais retomada automaticamente",
                        "La même instruction a atteint une limite {MAX_RESUMES} fois de suite ; elle ne sera donc plus reprise automatiquement", "동일한 프롬프트가 {MAX_RESUMES}번 연속으로 발생하므로, 이제 더 이상 자동으로 재시도되지 않습니다.", "Тот же запрос был использован в течение максимального количества раз: {MAX_RESUMES}. Поэтому его больше не нужно использовать в одном цикле."
                    ),
                );
                return;
            }
            entry.at = Some(at);
            entry.token = token;
        }
        let when = local_time(at);
        inner.notice_ok(
            id,
            if found.is_some() {
                plyfold_i18n::tr!(
                    "利用上限に達しました。上限が解除される {when} に、同じ API キーで自動的に再開します",
                    "Hit a usage limit. It lifts at {when}, when the session resumes with the same key",
                    "已达到用量上限。上限将于 {when} 解除，届时会用同一密钥自动继续",
                    "Se alcanzó un límite de uso. Se levantará a las {when}, momento en que la sesión se reanudará con la misma clave",
                    "Limite de uso atingido. Ele será liberado em {when}, quando a sessão será retomada com a mesma chave",
                    "Limite d'utilisation atteinte. Elle sera levée à {when}, moment auquel la session reprendra avec la même clé",
                    "사용 한도에 도달했습니다. {when}에 한도가 해제되면 같은 키로 세션을 재개합니다",
                    "Достигнут лимит использования. Он снимется в {when}, и сеанс продолжится с тем же ключом"
                )
            } else {
                plyfold_i18n::tr!(
                    "利用上限に達しました。解除時刻を取得できないため、{when} に同じ API キーで再試行します",
                    "Hit a usage limit. When it lifts is not known, so the session tries again with the same key at {when}",
                    "已达到用量上限。不知道何时解除，将于 {when} 用同一密钥重试",
                    "Se alcanzó un límite de uso. No se sabe cuándo se levantará, por lo que la sesión volverá a intentarlo con la misma clave a las {when}",
                    "Limite de uso atingido. Não se sabe quando será liberado, portanto a sessão tentará novamente com a mesma chave em {when}",
                    "Limite d'utilisation atteinte. L'heure de levée est inconnue ; la session réessaiera donc avec la même clé à {when}",
                    "사용 한도에 도달했습니다. 해제 시점을 알 수 없어 {when}에 같은 키로 다시 시도합니다",
                    "Достигнут лимит использования. Время сброса неизвестно. Сеанс повторит попытку с тем же ключом в {when}"
                )
            },
        );
        inner.emit(EngineEvent::ResumeScheduled { session_id: id.into(), at: Some(at) });
        let engine = self.clone();
        let id = id.to_string();
        tokio::spawn(async move {
            loop {
                let left = at - plyfold_store::now_ms();
                if left <= 0 {
                    break;
                }
                // Wake at least once a minute: a timer stands still while the machine sleeps, the clock does not
                tokio::time::sleep(Duration::from_millis(left.min(60_000) as u64)).await;
                if !engine.resume_waits(&id, token) {
                    return;
                }
            }
            engine.fire_resume(&id, token).await;
        });
    }

    fn resume_waits(&self, id: &str, token: u64) -> bool {
        self.inner.resumes.lock().unwrap().get(id).is_some_and(|e| e.token == token && e.at.is_some())
    }

    /// Send the waiting prompt again (reopening the session if it was stopped)
    async fn fire_resume(&self, id: &str, token: u64) {
        let inner = &self.inner;
        let (text, attachments) = {
            let mut map = inner.resumes.lock().unwrap();
            let Some(e) = map.get_mut(id).filter(|e| e.token == token && e.at.is_some()) else { return };
            e.at = None;
            (e.text.clone(), e.attachments.clone())
        };
        inner.emit(EngineEvent::ResumeScheduled { session_id: id.into(), at: None });
        let result: Result<(), CoreError> = async {
            let starting = self.reserve_turn_start(id)?;
            if !self.is_running(id) {
                self.reopen_session(id).await?;
            }
            if inner.live(id)?.in_turn.load(Ordering::SeqCst) {
                return Err(CoreError::Busy(id.into()));
            }
            inner.notice_ok(
                id,
                plyfold_i18n::tr!(
                    "利用上限が解除されたため、再開します",
                    "The limit has lifted; resuming",
                    "上限已解除，正在继续",
                    "El límite se ha levantado; reanudando",
                    "O limite foi liberado; retomando",
                    "La limite a été levée ; reprise en cours",
                    "사용 한도가 해제되어 작업을 재개합니다",
                    "Лимит снят. Работа возобновляется"
                ),
            );
            let again = plyfold_i18n::tr!(
                "利用上限が解けたので、上限で止まった指示を続けてください。止まったときの指示:\n{text}",
                "The usage limit has lifted. Carry on with the instruction that stopped at the limit:\n{text}",
                "用量上限已解除。请继续执行因上限而停止的指令：\n{text}",
                "El límite de uso se ha levantado. Continúa con la instrucción que se detuvo por el límite:\n{text}",
                "O limite de uso foi liberado. Continue com a instrução que parou no limite:\n{text}",
                "La limite d'utilisation a été levée. Poursuivez l'instruction qui s'est arrêtée à cause de la limite :\n{text}",
                "사용 한도가 해제되었습니다. 한도에 도달해 중단한 지시를 이어서 진행하세요:\n{text}",
                "Лимит использования снят. Продолжите выполнение прерванной инструкции:\n{text}"
            );
            self.start_checked_turn(id, &again, &attachments, Vec::new(), starting, crate::turn::Announce::No).await
        }
        .await;
        if let Err(e) = result {
            inner.resumes.lock().unwrap().remove(id);
            inner.notice_err(
                id,
                plyfold_i18n::tr!(
                    "自動再開に失敗しました: {e}",
                    "Could not resume by itself: {e}",
                    "无法自动继续：{e}",
                    "No se pudo reanudar automáticamente: {e}",
                    "Não foi possível retomar automaticamente: {e}",
                    "Impossible de reprendre automatiquement : {e}",
                    "자체적으로 다시 시작할 수 없음: {e}",
                    "Не удалось возобновить самостоятельно: {e}"
                ),
            );
        }
    }

    /// Send a prompt waiting on a limit now. False when none is waiting
    pub async fn resume_now(&self, id: &str) -> bool {
        let token = self.inner.resumes.lock().unwrap().get(id).filter(|e| e.at.is_some()).map(|e| e.token);
        match token {
            Some(t) => {
                self.fire_resume(id, t).await;
                true
            }
            None => false,
        }
    }

    /// Drop a prompt waiting on a limit, at the user's request. False when none was waiting
    pub fn cancel_resume(&self, id: &str) -> bool {
        let dropped = self.drop_resume(id);
        if dropped {
            self.inner.notice(
                id,
                plyfold_i18n::tr!(
                    "自動再開をキャンセルしました",
                    "The automatic resume was cancelled",
                    "已取消自动继续",
                    "Se canceló la reanudación automática",
                    "A retomada automática foi cancelada",
                    "La reprise automatique a été annulée",
                    "자동 재개가 취소되었습니다",
                    "Автоматическое возобновление отменено"
                ),
            );
        }
        dropped
    }

    pub(crate) fn drop_resume(&self, id: &str) -> bool {
        let waiting = self.inner.resumes.lock().unwrap().remove(id).is_some_and(|e| e.at.is_some());
        if waiting {
            self.inner.emit(EngineEvent::ResumeScheduled { session_id: id.into(), at: None });
        }
        waiting
    }

    /// Sessions whose prompt waits on a limit, and when it goes out (ms)
    pub fn scheduled_resumes(&self) -> Vec<(String, i64)> {
        self.inner.resumes.lock().unwrap().iter().filter_map(|(id, e)| e.at.map(|at| (id.clone(), at))).collect()
    }

    /// Settings → Sessions. Applies to Claude Code sessions started from now on
    pub fn set_subagents_via_plyfold(&self, on: bool) {
        self.inner.subagents_via_plyfold.store(on, Ordering::SeqCst);
    }

    /// Settings → Sessions. Turning it off drops the prompts already waiting
    pub fn set_resume_after_limit(&self, on: bool) {
        self.inner.resume_after_limit.store(on, Ordering::SeqCst);
        if !on {
            let ids: Vec<String> = self.inner.resumes.lock().unwrap().keys().cloned().collect();
            for id in ids {
                self.drop_resume(&id);
            }
        }
    }
}

/// A prompt to send again when the limit it hit lifts
pub(crate) struct PendingResume {
    pub(crate) text: String,
    pub(crate) attachments: Vec<Attachment>,
    /// How many times this prompt has waited on a limit; past MAX_RESUMES Plyfold stops trying
    pub(crate) attempts: u32,
    /// When it is sent (ms); None while the resumed turn is under way
    pub(crate) at: Option<i64>,
    /// The current wait: a newer one, or a cancel, leaves an older timer with nothing to do
    pub(crate) token: u64,
}

/// Waits on a limit for one prompt before giving up
const MAX_RESUMES: u32 = 6;

/// After the reset time, so the provider has caught up
const RESUME_SLACK_MS: i64 = 30_000;

/// When the message does not say when the limit lifts
const RESUME_GUESS_MS: i64 = 30 * 60_000;

/// A limit per minute that does not say when it lifts
const RESUME_SHORT_MS: i64 = 90_000;

/// A time as this machine shows it, for notes ("11/21 15:00")
fn local_time(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms).map(|ts| ts.to_zoned(jiff::tz::TimeZone::system()).strftime("%m/%d %H:%M").to_string()).unwrap_or_default()
}

/// Whether a turn ended on a rate or usage limit (of the key, not a fault in the work). `answer` is the turn's own
/// text: agents report some limits as a short message rather than an error, so only a short one counts
pub(crate) fn hit_limit(text: &str, answer: bool) -> bool {
    let t = text.trim().to_lowercase();
    const SIGNS: [&str; 9] = [
        "rate limit",
        "rate_limit",
        "usage limit",
        "quota",
        "credit balance",
        "insufficient_quota",
        "resource_exhausted",
        "too many requests",
        "out of credits",
    ];
    let sign = SIGNS.iter().any(|s| t.contains(s)) || t.contains("429");
    if !answer {
        return sign;
    }
    // A short answer that is the agent passing on an API error, or a plan's "limit reached … resets …" message
    // (an answer that merely talks about rate limits must not switch keys)
    t.chars().count() <= 600
        && ((t.starts_with("api error") && sign) || t.contains("usage limit reached") || (t.contains("limit reached") && t.contains("reset")))
}

/// Copy a conversation's files (those named after its id) between two profiles' data directories, at the same
/// relative paths. Links are not followed and nothing outside `from` is read
fn copy_conversation(from: &Path, to: &Path, acp_session_id: &str) -> std::io::Result<usize> {
    fn walk(dir: &Path, depth: usize, found: &mut Vec<PathBuf>, id: &str) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            let path = entry.path();
            if kind.is_dir() && depth < 6 {
                walk(&path, depth + 1, found, id);
            } else if kind.is_file() && entry.file_name().to_string_lossy().contains(id) {
                found.push(path);
            }
        }
    }
    // An id short enough to match unrelated names would copy the wrong files
    if acp_session_id.len() < 8 || acp_session_id.contains(['/', '\\']) {
        return Ok(0);
    }
    let mut found = Vec::new();
    walk(from, 0, &mut found, acp_session_id);
    for src in &found {
        let rel = src.strip_prefix(from).map_err(std::io::Error::other)?;
        let dest = to.join(rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(src, &dest)?;
    }
    Ok(found.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_is_told_from_an_answer_about_limits() {
        assert!(hit_limit(r#"API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}"#, true));
        assert!(hit_limit("Claude AI usage limit reached|1767225600", true));
        assert!(hit_limit("5-hour limit reached ∙ resets 3pm", true));
        assert!(hit_limit("Credit balance is too low", false));
        assert!(!hit_limit("I added a rate limit to the login route, so a client gets 429 after 10 tries.", true));
        assert!(!hit_limit(&format!("API Error: 429 rate_limit_error {}", "x".repeat(700)), true));
        assert!(!hit_limit("connection reset by peer", false));
    }

    #[test]
    fn a_conversation_is_copied_by_its_id_without_following_links() {
        let base = std::env::temp_dir().join(format!("plyfold-copy-conv-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (from, to) = (base.join("a"), base.join("b"));
        let sid = "0f6c1d2e-aaaa-bbbb-cccc-1234567890ab";
        std::fs::create_dir_all(from.join("projects/-w-repo")).unwrap();
        std::fs::write(from.join(format!("projects/-w-repo/{sid}.jsonl")), "conv").unwrap();
        std::fs::write(from.join("projects/-w-repo/other.jsonl"), "other").unwrap();
        assert_eq!(copy_conversation(&from, &to, sid).unwrap(), 1);
        assert_eq!(std::fs::read_to_string(to.join(format!("projects/-w-repo/{sid}.jsonl"))).unwrap(), "conv");
        assert!(!to.join("projects/-w-repo/other.jsonl").exists());
        assert_eq!(copy_conversation(&from, &to, "short").unwrap(), 0, "an id that would match too much is refused");
        #[cfg(unix)]
        {
            let outside = base.join("outside");
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::write(outside.join(format!("{sid}.secret")), "no").unwrap();
            std::os::unix::fs::symlink(&outside, from.join("linked")).unwrap();
            copy_conversation(&from, &to, sid).unwrap();
            assert!(!to.join("linked").exists(), "a linked directory is not followed");
        }
    }
}
