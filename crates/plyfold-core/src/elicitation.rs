use std::collections::BTreeMap;
use std::sync::atomic::Ordering;

use plyfold_acp::schema::{CreateElicitationRequest, ElicitationContentValue, ElicitationMode, ElicitationScope};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{CoreError, Engine, EngineEvent, Inner, Live, SessionStatus};

pub(super) struct PendingForm {
    request_id: Value,
    blocking: bool,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum FormAnswer {
    Accept { content: BTreeMap<String, ElicitationContentValue> },
    Decline,
}

impl Engine {
    /// A host may opt in when it can display forms and collect responses.
    pub fn enable_forms(&self) {
        self.inner.form_support.store(true, Ordering::SeqCst);
    }

    pub async fn answer_form(&self, id: &str, form_id: &str, answer: FormAnswer) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        let response = match answer {
            FormAnswer::Accept { content } => json!({"action": "accept", "content": content}),
            FormAnswer::Decline => json!({"action": "decline"}),
        };
        let form = live.forms.lock().unwrap().remove(form_id).ok_or(CoreError::FormClosed)?;
        let result = live.client.connection().respond(form.request_id, response).await;
        resolved(&self.inner, id, &live, form_id.to_string(), form.blocking);
        result.map_err(Into::into)
    }
}

pub(super) async fn request(inner: &Inner, id: &str, live: &Live, request_id: Value, params: Value) {
    let connection = live.client.connection();
    if !inner.form_support.load(Ordering::SeqCst) {
        let _ = live.client.respond_unsupported(request_id).await;
        return;
    }
    let blocking = params["_meta"]["codex"]["delivery"] != "async";
    let Ok(request) = serde_json::from_value::<CreateElicitationRequest>(params) else {
        let _ = connection.respond_error(request_id, -32602, "Expected an ACP form with an object schema").await;
        return;
    };
    let ElicitationMode::Form(form) = request.mode else {
        let _ = connection.respond_error(request_id, -32602, "Only ACP form elicitation is supported").await;
        return;
    };
    // Only live conversation panes can collect an answer. Background reviewers and setup have no form UI.
    if !matches!(form.scope, ElicitationScope::Session(ref scope) if scope.session_id.0.as_ref() == live.sid())
        || inner.store.get_session(id).is_ok_and(|rec| rec.review)
    {
        let _ = connection.respond(request_id, json!({"action": "decline"})).await;
        return;
    }
    let form_id = format!("form-{}", inner.perm_seq.fetch_add(1, Ordering::SeqCst));
    {
        let mut pending = live.forms.lock().unwrap();
        if live.in_turn.load(Ordering::SeqCst) && !live.replaying.load(Ordering::SeqCst) && !live.closing.load(Ordering::SeqCst) {
            pending.insert(form_id.clone(), PendingForm { request_id, blocking });
            if blocking {
                live.touch();
                live.stalled.store(false, Ordering::SeqCst);
                inner.set_status(id, SessionStatus::AwaitingPermission);
            }
            inner.emit(EngineEvent::FormRequested { session_id: id.into(), form_id, message: request.message, schema: json!(form.requested_schema) });
            return;
        }
    }
    let _ = connection.respond(request_id, json!({"action": "decline"})).await;
}

pub(super) fn withdraw(inner: &Inner, id: &str, live: &Live, request_id: &Value) {
    let mut forms = live.forms.lock().unwrap();
    let form_id = forms.iter().find(|(_, form)| &form.request_id == request_id).map(|(id, _)| id.clone());
    let pending = form_id.and_then(|form_id| forms.remove(&form_id).map(|form| (form_id, form)));
    drop(forms);
    if let Some((form_id, form)) = pending {
        resolved(inner, id, live, form_id, form.blocking);
    }
}

pub(super) async fn cancel_forms(inner: &Inner, id: &str, live: &Live) {
    let forms = std::mem::take(&mut *live.forms.lock().unwrap());
    for (form_id, form) in forms {
        let _ = live.client.connection().respond(form.request_id, json!({"action": "cancel"})).await;
        inner.emit(EngineEvent::FormResolved { session_id: id.into(), form_id });
    }
}

fn resolved(inner: &Inner, id: &str, live: &Live, form_id: String, blocking: bool) {
    inner.emit(EngineEvent::FormResolved { session_id: id.into(), form_id });
    if blocking {
        live.touch();
        continue_if_ready(inner, id, live);
    }
}

pub(super) fn waiting(live: &Live) -> bool {
    !live.permissions.lock().unwrap().is_empty() || live.forms.lock().unwrap().values().any(|form| form.blocking)
}

pub(super) fn continue_if_ready(inner: &Inner, id: &str, live: &Live) {
    if live.in_turn.load(Ordering::SeqCst) && !waiting(live) {
        inner.set_status(id, SessionStatus::Working);
    }
}
