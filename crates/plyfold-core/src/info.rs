//! Session info: config options (model / effort / mode) and usage (tokens, context, speed, cost)
//!
//! Options that each agent names differently (Claude's `effort`, Codex's `reasoning_effort`, etc.)
//! are unified into one operation by their ACP `category` ([`Category`]).

use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Model,
    /// effort / reasoning_effort
    ThoughtLevel,
    Mode,
    Other,
}

impl Category {
    fn parse(s: Option<&str>) -> Self {
        match s {
            Some("model") => Self::Model,
            Some("thought_level") => Self::ThoughtLevel,
            Some("mode") => Self::Mode,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Choice {
    pub value: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ConfigOption {
    pub id: String,
    pub name: String,
    pub category: Category,
    pub current: Option<String>,
    pub choices: Vec<Choice>,
}

/// A slash command the agent offers (ACP available_commands_update)
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SlashCommand {
    pub name: String,
    pub description: String,
    /// What to type after the command, when it takes input
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub cached_read: u64,
    pub cached_write: u64,
    pub thought: u64,
    pub total: u64,
}

impl TokenUsage {
    fn from_json(v: &Value) -> Option<Self> {
        if !v.is_object() {
            return None;
        }
        let n = |k: &str| v[k].as_u64().unwrap_or(0);
        Some(Self {
            input: n("inputTokens"),
            output: n("outputTokens"),
            cached_read: n("cachedReadTokens"),
            cached_write: n("cachedWriteTokens"),
            thought: n("thoughtTokens"),
            total: n("totalTokens"),
        })
    }

    fn add(&mut self, o: &Self) {
        self.input += o.input;
        self.output += o.output;
        self.cached_read += o.cached_read;
        self.cached_write += o.cached_write;
        self.thought += o.thought;
        self.total += o.total;
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Cost {
    pub amount: f64,
    pub currency: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct TurnStats {
    pub usage: Option<TokenUsage>,
    pub elapsed_ms: u64,
    /// Time until the first character arrives
    pub ttft_ms: Option<u64>,
    /// Output tokens per second over the full turn, including waits and tool calls
    pub tokens_per_sec: Option<f64>,
    /// If true, estimated from the character count because no token count was available
    pub estimated: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct LiveTurn {
    pub started_at_ms: i64,
    pub elapsed_ms: u64,
    pub ttft_ms: Option<u64>,
    pub streamed_chars: u64,
    /// Estimated output tokens (characters ÷ 4) per second since the turn started
    pub est_tokens_per_sec: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct SessionInfo {
    pub config: Vec<ConfigOption>,
    /// Legacy modes (for agents whose configOptions have no mode)
    pub modes: Vec<Choice>,
    pub current_mode: Option<String>,
    pub context_used: Option<u64>,
    pub context_size: Option<u64>,
    pub cost: Option<Cost>,
    /// Model name the API actually returned (only for agents that report it)
    pub reported_model: Option<String>,
    pub last_turn: Option<TurnStats>,
    pub total: TokenUsage,
    pub live: Option<LiveTurn>,
    /// Slash commands the agent offers
    pub commands: Vec<SlashCommand>,
    pub supports_steering: bool,
    /// A running command can be sent to the background (asked of the agent right after it starts)
    pub supports_background: bool,
    /// The mode stays as Plyfold set it (see `options::mode_locked`); set when the info is read or sent
    pub mode_locked: bool,
}

impl SessionInfo {
    pub fn option(&self, cat: Category) -> Option<&ConfigOption> {
        self.config.iter().find(|o| o.category == cat)
    }

    /// From the session/new or session/load response
    pub(crate) fn apply_session_response(&mut self, r: &Value) {
        if let Some(opts) = r.get("configOptions").filter(|v| v.is_array()) {
            self.config = parse_config(opts);
        }
        if let Some(modes) = r.get("modes").filter(|v| v.is_object()) {
            self.modes = modes["availableModes"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|m| Choice {
                    value: m["id"].as_str().unwrap_or_default().into(),
                    name: m["name"].as_str().unwrap_or_default().into(),
                    description: m["description"].as_str().map(str::to_owned),
                })
                .collect();
            self.current_mode = modes["currentModeId"].as_str().map(str::to_string);
        }
    }

    pub(crate) fn set_config(&mut self, opts: &Value) {
        if opts.is_array() {
            self.config = parse_config(opts);
        }
    }

    /// Apply the info-related parts of a session/update. Returns true if anything changed (an agent resends the same
    /// options and commands often, and each change goes to the window in full)
    pub(crate) fn apply_update(&mut self, u: &Value) -> bool {
        match u["sessionUpdate"].as_str() {
            Some("usage_update") => {
                let before = (self.context_used, self.context_size, self.cost.clone(), self.reported_model.clone());
                // Some agents report 0 at the start of each message, before the count is in: the context never really
                // empties (the system prompt alone takes some), so a 0 keeps the last real figure
                self.context_used = u["used"].as_u64().filter(|&n| n > 0 || self.context_used.is_none()).or(self.context_used);
                self.context_size = u["size"].as_u64().or(self.context_size);
                if let Some(amount) = u["cost"]["amount"].as_f64() {
                    self.cost = Some(Cost { amount, currency: u["cost"]["currency"].as_str().unwrap_or("USD").into() });
                }
                if let Some(m) = u["_meta"]["_claude/model"].as_str() {
                    self.reported_model = Some(m.into());
                }
                before != (self.context_used, self.context_size, self.cost.clone(), self.reported_model.clone())
            }
            Some("config_option_update") => {
                let before = (self.config.clone(), self.modes.clone(), self.current_mode.clone());
                self.set_config(&u["configOptions"]);
                before != (self.config.clone(), self.modes.clone(), self.current_mode.clone())
            }
            Some("available_commands_update") => {
                let commands = parse_commands(&u["availableCommands"]);
                let changed = commands != self.commands;
                self.commands = commands;
                changed
            }
            Some("current_mode_update") => {
                let id = u["currentModeId"].as_str().map(str::to_string);
                let changed = self.current_mode != id;
                self.current_mode = id.clone();
                if let Some(o) = self.config.iter_mut().find(|o| o.category == Category::Mode) {
                    o.current = id;
                }
                changed
            }
            _ => false,
        }
    }
}

fn parse_commands(v: &Value) -> Vec<SlashCommand> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| {
            // Some agents include the leading slash in the name
            let name = c["name"].as_str()?.trim().trim_start_matches('/');
            (!name.is_empty()).then(|| SlashCommand {
                name: name.into(),
                description: c["description"].as_str().unwrap_or_default().trim().into(),
                hint: c["input"]["hint"].as_str().map(str::trim).filter(|h| !h.is_empty()).map(str::to_string),
            })
        })
        .collect()
}

fn parse_config(opts: &Value) -> Vec<ConfigOption> {
    opts.as_array()
        .into_iter()
        .flatten()
        .map(|o| ConfigOption {
            id: o["id"].as_str().unwrap_or_default().into(),
            name: o["name"].as_str().or(o["id"].as_str()).unwrap_or_default().into(),
            category: Category::parse(o["category"].as_str()),
            current: o["currentValue"].as_str().map(str::to_string),
            choices: flatten_choices(&o["options"]),
        })
        .collect()
}

/// Choices may be nested in groups ({ group, options: [...] })
fn flatten_choices(v: &Value) -> Vec<Choice> {
    let mut out = Vec::new();
    for item in v.as_array().into_iter().flatten() {
        if let Some(inner) = item.get("options").filter(|x| x.is_array()) {
            out.extend(flatten_choices(inner));
        } else if let Some(value) = item["value"].as_str() {
            out.push(Choice {
                value: value.into(),
                name: item["name"].as_str().unwrap_or(value).into(),
                description: item["description"].as_str().map(str::to_owned),
            });
        }
    }
    out
}

/// Timing for a single turn
pub(crate) struct TurnClock {
    pub started: Instant,
    started_at_ms: i64,
    pub first_token: Option<Instant>,
    pub chars: u64,
}

impl TurnClock {
    pub fn new() -> Self {
        Self { started: Instant::now(), started_at_ms: jiff::Timestamp::now().as_millisecond(), first_token: None, chars: 0 }
    }

    pub fn on_text(&mut self, text: &str) {
        self.first_token.get_or_insert_with(Instant::now);
        self.chars += text.chars().count() as u64;
    }

    pub fn live(&self) -> LiveTurn {
        let ttft = self.first_token.map(|t| t.duration_since(self.started));
        let elapsed_ms = self.started.elapsed().as_millis() as u64;
        let secs = elapsed_ms as f64 / 1000.0;
        let est = (self.chars > 0 && secs >= 0.5).then_some(self.chars as f64 / 4.0 / secs);
        LiveTurn {
            started_at_ms: self.started_at_ms,
            elapsed_ms,
            ttft_ms: ttft.map(|d| d.as_millis() as u64),
            streamed_chars: self.chars,
            est_tokens_per_sec: est,
        }
    }

    pub fn finish(&self, usage: &Value) -> TurnStats {
        let usage = TokenUsage::from_json(usage);
        let elapsed_ms = self.started.elapsed().as_millis() as u64;
        let secs = elapsed_ms as f64 / 1000.0;
        let (tps, estimated) = match usage.map(|u| u.output) {
            Some(out) if out > 0 && secs >= 0.2 => (Some(out as f64 / secs), false),
            _ if self.chars > 0 && secs >= 0.2 => (Some(self.chars as f64 / 4.0 / secs), true),
            _ => (None, false),
        };
        TurnStats { usage, elapsed_ms, ttft_ms: self.first_token.map(|t| t.duration_since(self.started).as_millis() as u64), tokens_per_sec: tps, estimated }
    }
}

impl SessionInfo {
    pub(crate) fn finish_turn(&mut self, stats: TurnStats) {
        if let Some(u) = &stats.usage {
            self.total.add(u);
        }
        self.last_turn = Some(stats);
        self.live = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_real_shapes() {
        let mut info = SessionInfo::default();
        // Codex's shape (effort is named reasoning_effort)
        info.apply_session_response(&json!({
            "configOptions": [
                {"id": "model", "name": "Model", "category": "model", "currentValue": "gpt-a",
                 "options": [{"value": "gpt-a", "name": "A"}, {"group": "more", "options": [{"value": "gpt-b", "name": "B"}]}]},
                {"id": "reasoning_effort", "category": "thought_level", "currentValue": "low", "options": [{"value": "low"}, {"value": "high"}]},
                {"id": "fast-mode", "category": "model_config", "currentValue": "off", "options": [{"value": "off"}, {"value": "on"}]},
                {"id": "approval", "category": "mode", "currentValue": "plan",
                 "options": [{"value": "plan", "name": "Plan", "description": "Plan before editing"}, {"value": "build"}]}
            ],
            "modes": {"currentModeId": "default", "availableModes": [{"id": "default", "name": "Default", "description": "Use default permissions"}]}
        }));
        let model = info.option(Category::Model).unwrap();
        assert_eq!(model.choices.iter().map(|c| c.value.as_str()).collect::<Vec<_>>(), ["gpt-a", "gpt-b"]);
        assert_eq!(info.option(Category::ThoughtLevel).unwrap().id, "reasoning_effort");
        assert_eq!(info.config[2].category, Category::Other);
        assert_eq!(info.current_mode.as_deref(), Some("default"));
        let mode = info.option(Category::Mode).unwrap();
        assert_eq!(mode.choices[0].description.as_deref(), Some("Plan before editing"));
        assert!(mode.choices[1].description.is_none());
        assert_eq!(info.modes[0].description.as_deref(), Some("Use default permissions"));

        assert!(info.apply_update(&json!({"sessionUpdate": "usage_update", "used": 9256, "size": 200000,
            "cost": {"amount": 0.12, "currency": "USD"}, "_meta": {"_claude/model": "real-model"}})));
        assert_eq!((info.context_used, info.context_size), (Some(9256), Some(200000)));
        // A 0 between real figures does not empty the meter
        info.apply_update(&json!({"sessionUpdate": "usage_update", "used": 0, "size": 200000}));
        assert_eq!(info.context_used, Some(9256));
        info.apply_update(&json!({"sessionUpdate": "usage_update", "used": 12000, "size": 200000}));
        assert_eq!(info.context_used, Some(12000));
        assert_eq!(info.cost.as_ref().unwrap().amount, 0.12);
        assert_eq!(info.reported_model.as_deref(), Some("real-model"));
        assert!(!info.apply_update(&json!({"sessionUpdate": "agent_message_chunk"})));
    }

    #[test]
    fn turn_stats_prefer_tokens_and_fall_back_to_chars() {
        let mut clock = TurnClock::new();
        clock.started -= std::time::Duration::from_secs(8);
        assert!(clock.live().est_tokens_per_sec.is_none());
        clock.on_text(&"x".repeat(16_000));
        let live = clock.live();
        let expected_live = 4_000.0 / (live.elapsed_ms as f64 / 1000.0);
        assert_eq!(live.est_tokens_per_sec, Some(expected_live));
        let exact = clock.finish(&json!({"inputTokens": 10, "outputTokens": 4400, "totalTokens": 4410}));
        let expected_exact = 4_400.0 / (exact.elapsed_ms as f64 / 1000.0);
        assert!(!exact.estimated);
        assert_eq!(exact.tokens_per_sec, Some(expected_exact));
        let est = clock.finish(&Value::Null);
        let expected_est = 4_000.0 / (est.elapsed_ms as f64 / 1000.0);
        assert!(est.estimated && est.usage.is_none());
        assert_eq!(est.tokens_per_sec, Some(expected_est));

        let mut info = SessionInfo::default();
        info.finish_turn(exact.clone());
        info.finish_turn(exact);
        assert_eq!(info.total.output, 8800);
    }

    #[test]
    fn reads_available_commands() {
        let mut info = SessionInfo::default();
        let u = serde_json::json!({"sessionUpdate": "available_commands_update", "availableCommands": [
            {"name": "compact", "description": "Clear history but keep a summary", "input": {"hint": "instructions"}},
            {"name": "/review", "description": "Review changes"},
            {"name": "", "description": "broken"}
        ]});
        assert!(info.apply_update(&u));
        // The same list again is not a change, so the full info is not sent to the window again
        assert!(!info.apply_update(&u));
        assert_eq!(info.commands.len(), 2);
        assert_eq!(info.commands[0].hint.as_deref(), Some("instructions"));
        assert_eq!(info.commands[1].name, "review");
        assert_eq!(info.commands[1].hint, None);
    }
}
