use std::collections::BTreeMap;
use std::sync::atomic::Ordering;

use plyfold_acp::AcpError;
use plyfold_acp::schema::{
    CreateElicitationRequest, ElicitationContentValue, ElicitationMode, ElicitationScope, PermissionOptionKind, RequestPermissionRequest, ToolKind,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::live::Live;
use crate::{CoreError, Engine, EngineEvent, Inner, SessionStatus};

pub(super) struct PendingForm {
    request_id: Value,
    blocking: bool,
    /// Antigravity encodes a question as a permission request with these selectable IDs.
    choices: Option<Vec<String>>,
    /// The question, as shown to the person
    pub(super) message: String,
    /// Its fields (an object schema)
    pub(super) schema: Value,
}

impl PendingForm {
    async fn respond(self, live: &Live, response: Value) -> Result<(), AcpError> {
        if self.choices.is_some() {
            live.client.respond_permission(self.request_id, response["content"]["choice"].as_str()).await
        } else {
            live.client.connection().respond(self.request_id, response).await
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum FormAnswer {
    Accept { content: BTreeMap<String, ElicitationContentValue> },
    Decline,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum FormOutcome {
    Accept { content: BTreeMap<String, ElicitationContentValue> },
    Decline,
    Cancel,
    Withdrawn,
}

impl Engine {
    /// A host may opt in when it can display forms and collect responses.
    pub fn enable_forms(&self) {
        self.inner.form_support.store(true, Ordering::SeqCst);
    }

    pub async fn answer_form(&self, id: &str, form_id: &str, answer: FormAnswer) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        let (response, outcome) = match answer {
            FormAnswer::Accept { content } => (json!({"action": "accept", "content": content}), FormOutcome::Accept { content }),
            FormAnswer::Decline => (json!({"action": "decline"}), FormOutcome::Decline),
        };
        let form = {
            let mut pending = live.forms.lock().unwrap();
            let form = pending.get(form_id).ok_or(CoreError::FormClosed)?;
            if let Some(choices) = &form.choices
                && response["action"] == "accept"
                && !response["content"]["choice"].as_str().is_some_and(|choice| choices.iter().any(|id| id == choice))
            {
                return Err(CoreError::InvalidFormChoice);
            }
            pending.remove(form_id).expect("form was checked under the same lock")
        };
        let blocking = form.blocking;
        // Before the await: if this call is dropped while answering, the watchdog must not sleep on the old form
        if blocking {
            live.touch();
            live.watchdog_changed.notify_one();
        }
        let result = form.respond(&live, response).await;
        resolved(&self.inner, id, &live, form_id.to_string(), blocking, outcome);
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
    if !matches!(form.scope, ElicitationScope::Session(ref scope) if scope.session_id.0.as_ref() == live.sid()) {
        let _ = connection.respond(request_id, json!({"action": "decline"})).await;
        return;
    }
    let schema = json!(form.requested_schema);
    offer(inner, id, live, PendingForm { request_id, blocking, choices: None, message: request.message, schema }, None).await;
}

/// Antigravity's fixed-choice question shape. Ordinary permissions continue through the permission policy.
pub(super) fn is_antigravity_question(live: &Live, request: &RequestPermissionRequest) -> bool {
    let call = &request.tool_call;
    live.antigravity
        && call.tool_call_id.0.strip_prefix("interaction_").is_some_and(|id| id.len() == 8 && id.bytes().all(|ch| ch.is_ascii_hexdigit()))
        && matches!(call.fields.kind, None | Some(ToolKind::Other))
        && call.fields.raw_input.as_ref().is_none_or(|input| input.as_object().is_some_and(|fields| fields.is_empty()))
        && call.fields.locations.as_ref().is_none_or(Vec::is_empty)
        && !request.options.is_empty()
        && request.options.iter().all(|option| {
            let id = &option.option_id.0;
            option.kind == PermissionOptionKind::AllowOnce && !id.is_empty() && id.bytes().all(|ch| ch.is_ascii_digit())
        })
}

pub(super) async fn antigravity_question(inner: &Inner, id: &str, live: &Live, request_id: Value, request: &RequestPermissionRequest) {
    if request.session_id.0.as_ref() != live.sid() {
        let _ = live.client.respond_permission(request_id, None).await;
        return;
    }
    let mut choices = Vec::with_capacity(request.options.len());
    let mut options = Vec::with_capacity(request.options.len());
    for option in &request.options {
        let option_id = option.option_id.0.to_string();
        if choices.contains(&option_id) {
            let _ = live.client.respond_permission(request_id, None).await;
            return;
        }
        options.push(json!({"const": option_id, "title": option.name}));
        choices.push(option_id);
    }
    let schema = json!({
        "type": "object",
        "properties": {
            "choice": {
                "type": "string",
                "title": plyfold_i18n::tr!("選択肢", "Choices", "选项", "Opciones", "Opções", "Choix", "선택지", "Выбор вариантов"),
                "oneOf": options
            }
        },
        "required": ["choice"]
    });
    let message = request.tool_call.fields.title.clone().unwrap_or_default();
    let form = PendingForm { request_id, blocking: true, choices: Some(choices), message, schema };
    let tool_call_id = Some(request.tool_call.tool_call_id.0.to_string());
    offer(inner, id, live, form, tool_call_id).await;
}

async fn offer(inner: &Inner, id: &str, live: &Live, form: PendingForm, tool_call_id: Option<String>) {
    // Only live conversation panes can collect an answer. Background reviewers and setup have no form UI.
    if !inner.form_support.load(Ordering::SeqCst) || inner.store.get_session(id).is_ok_and(|rec| rec.review) {
        let _ = form.respond(live, json!({"action": "decline"})).await;
        return;
    }
    let form_id = format!("form-{}", inner.perm_seq.fetch_add(1, Ordering::SeqCst));
    {
        let mut pending = live.forms.lock().unwrap();
        if live.in_turn.load(Ordering::SeqCst) && !live.replaying.load(Ordering::SeqCst) && !live.closing.load(Ordering::SeqCst) {
            let blocking = form.blocking;
            let (message, schema) = (form.message.clone(), form.schema.clone());
            pending.insert(form_id.clone(), form);
            if blocking {
                live.touch();
                live.stalled.store(false, Ordering::SeqCst);
                inner.set_status(id, SessionStatus::AwaitingPermission);
            }
            inner.emit(EngineEvent::FormRequested { session_id: id.into(), form_id, tool_call_id, message, schema });
            return;
        }
    }
    let _ = form.respond(live, json!({"action": "decline"})).await;
}

pub(super) fn withdraw(inner: &Inner, id: &str, live: &Live, request_id: &Value) {
    let mut forms = live.forms.lock().unwrap();
    let form_id = forms.iter().find(|(_, form)| &form.request_id == request_id).map(|(id, _)| id.clone());
    let pending = form_id.and_then(|form_id| forms.remove(&form_id).map(|form| (form_id, form)));
    drop(forms);
    if let Some((form_id, form)) = pending {
        resolved(inner, id, live, form_id, form.blocking, FormOutcome::Withdrawn);
    }
}

pub(super) async fn cancel_forms(inner: &Inner, id: &str, live: &Live) {
    let forms = std::mem::take(&mut *live.forms.lock().unwrap());
    if forms.values().any(|form| form.blocking) {
        live.watchdog_changed.notify_one();
    }
    for (form_id, form) in forms {
        let _ = form.respond(live, json!({"action": "cancel"})).await;
        inner.emit(EngineEvent::FormResolved { session_id: id.into(), form_id, outcome: FormOutcome::Cancel });
    }
}

fn resolved(inner: &Inner, id: &str, live: &Live, form_id: String, blocking: bool, outcome: FormOutcome) {
    inner.emit(EngineEvent::FormResolved { session_id: id.into(), form_id, outcome });
    if blocking {
        live.touch();
        continue_if_ready(inner, id, live);
        live.watchdog_changed.notify_one();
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
