//! Model providers: what a plugin declares, and reading their models and usage

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A model provider a plugin declares
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Provider {
    pub id: String,
    pub name: String,
    /// Path of an SVG icon inside the plugin folder
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub key: Option<KeyHint>,
    /// Base URL per API family: `anthropic` (Claude Code), `openai` (Codex and OpenCode)
    pub endpoints: BTreeMap<String, String>,
    #[serde(default)]
    pub models: Option<ModelsSpec>,
    #[serde(default)]
    pub usage: Option<UsageSpec>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KeyHint {
    /// What a key starts with, shown as a placeholder
    #[serde(default)]
    pub prefix: Option<String>,
    /// Where to get a key
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelsSpec {
    pub url: String,
    /// JSON Pointer to the array of models (with `id`, unless a transform reads the response)
    #[serde(default)]
    pub list: Option<String>,
    /// JSON Pointer to a model's id, inside one entry
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    /// JSON Pointer to the array of effort levels a model accepts
    #[serde(default)]
    pub efforts: Option<String>,
    /// Path of a transform (schema 2) that turns the response into `[{ id, name?, efforts? }]`, instead of pointers
    #[serde(default)]
    pub transform: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UsageSpec {
    pub url: String,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub windows: Vec<UsageWindowSpec>,
    /// Path of a transform (schema 2) that turns the response into
    /// `{ plan?, windows: [{ minutes?, name?, used_percent, resets_at? }] }`, instead of pointers
    #[serde(default)]
    pub transform: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UsageWindowSpec {
    pub minutes: Option<u64>,
    pub used_percent: String,
    #[serde(default)]
    pub resets_at: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

/// A model a provider lists
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProviderModel {
    pub id: String,
    pub name: Option<String>,
    /// Effort levels it accepts, when the provider says
    pub efforts: Vec<String>,
}

/// The models in a provider's models response
pub fn read_models(spec: &ModelsSpec, v: &Value) -> Vec<ProviderModel> {
    let (Some(list_ptr), Some(id_ptr)) = (&spec.list, &spec.id) else { return Vec::new() };
    let Some(list) = v.pointer(list_ptr).and_then(Value::as_array) else { return Vec::new() };
    list.iter()
        .filter_map(|m| {
            let id = m.pointer(id_ptr)?.as_str()?.to_string();
            let name = spec.name.as_deref().and_then(|p| m.pointer(p)).and_then(Value::as_str).map(str::to_string);
            let efforts = spec
                .efforts
                .as_deref()
                .and_then(|p| m.pointer(p))
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            Some(ProviderModel { id, name, efforts })
        })
        .take(500)
        .collect()
}

/// The models a transform returned: `[{ id, name?, efforts? }]`; entries of another shape are skipped
pub fn models_from_transform(v: &Value) -> Result<Vec<ProviderModel>, String> {
    let list = v.as_array().ok_or("the models transform must return an array")?;
    Ok(list
        .iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?.trim();
            if id.is_empty() {
                return None;
            }
            let name = m.get("name").and_then(Value::as_str).map(str::to_string);
            let efforts =
                m.get("efforts").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            Some(ProviderModel { id: id.chars().take(200).collect(), name, efforts })
        })
        .take(500)
        .collect())
}

/// The usage a transform returned: `{ plan?, windows: [{ minutes?, name?, used_percent, resets_at? }] }`
pub fn usage_from_transform(v: &Value) -> Result<crate::quota::QuotaReport, String> {
    let windows = v.get("windows").and_then(Value::as_array).ok_or("the usage transform must return { windows: [...] }")?;
    let windows: Vec<crate::quota::QuotaWindow> = windows
        .iter()
        .filter_map(|w| {
            Some(crate::quota::QuotaWindow {
                minutes: w.get("minutes").and_then(Value::as_u64),
                used_percent: w.get("used_percent")?.as_f64().filter(|n| n.is_finite())?.clamp(0.0, 100.0),
                resets_at: w.get("resets_at").and_then(epoch_ms),
                name: w.get("name").and_then(Value::as_str).map(|s| s.chars().take(80).collect()),
            })
        })
        .take(8)
        .collect();
    let plan = v.get("plan").and_then(Value::as_str).map(|s| s.chars().take(80).collect());
    let status = if windows.is_empty() { crate::quota::QuotaStatus::Unavailable } else { crate::quota::QuotaStatus::Ready };
    Ok(crate::quota::QuotaReport { status, plan, windows, error: None })
}

/// The windows in a provider's usage response
pub fn read_usage(spec: &UsageSpec, v: &Value) -> crate::quota::QuotaReport {
    let number = |x: &Value| x.as_f64().or_else(|| x.as_str().and_then(|s| s.trim().parse().ok()));
    let windows: Vec<crate::quota::QuotaWindow> = spec
        .windows
        .iter()
        .filter_map(|w| {
            let used = number(v.pointer(&w.used_percent)?)?;
            Some(crate::quota::QuotaWindow {
                minutes: w.minutes,
                used_percent: used.clamp(0.0, 100.0),
                resets_at: w.resets_at.as_deref().and_then(|p| v.pointer(p)).and_then(epoch_ms),
                name: w.name.clone(),
            })
        })
        .collect();
    let plan = spec.plan.as_deref().and_then(|p| v.pointer(p)).and_then(Value::as_str).map(str::to_string);
    let status = if windows.is_empty() { crate::quota::QuotaStatus::Unavailable } else { crate::quota::QuotaStatus::Ready };
    crate::quota::QuotaReport { status, plan, windows, error: None }
}

/// Epoch seconds, epoch milliseconds or an RFC 3339 time, as epoch milliseconds
fn epoch_ms(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_f64() {
        // Seconds until the year 33658; anything larger is already milliseconds
        return Some(if n.abs() < 1e12 { (n * 1000.0) as i64 } else { n as i64 });
    }
    let s = v.as_str()?.trim();
    if let Ok(n) = s.parse::<f64>() {
        return epoch_ms(&Value::from(n));
    }
    s.parse::<jiff::Timestamp>().ok().map(|t| t.as_millisecond())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::tests::{plugin, tmp};
    use crate::plugins::{Approvals, PluginState, Scope, load, run_transform};

    #[test]
    fn reads_models_and_usage_by_pointer() {
        let models = ModelsSpec {
            url: "https://x.test/v1/models".into(),
            list: Some("/data".into()),
            id: Some("/id".into()),
            name: None,
            efforts: Some("/reasoning_efforts".into()),
            transform: None,
        };
        let v = serde_json::json!({ "data": [
            { "id": "deepseek-v4-pro-0813", "reasoning_efforts": ["none", "low", "high", "max"] },
            { "id": "glm-5.3" },
            { "name": "no id" }
        ] });
        let got = read_models(&models, &v);
        assert_eq!(got.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["deepseek-v4-pro-0813", "glm-5.3"]);
        assert_eq!(got[0].efforts, ["none", "low", "high", "max"]);

        let usage = UsageSpec {
            url: "https://x.test/usage".into(),
            plan: Some("/plan".into()),
            windows: vec![
                UsageWindowSpec { minutes: Some(300), used_percent: "/w5".into(), resets_at: Some("/r5".into()), name: None },
                UsageWindowSpec { minutes: Some(10080), used_percent: "/w7".into(), resets_at: Some("/r7".into()), name: None },
                UsageWindowSpec { minutes: None, used_percent: "/missing".into(), resets_at: None, name: None },
            ],
            transform: None,
        };
        let v = serde_json::json!({ "plan": "Pro", "w5": 12.5, "r5": "2026-12-16T10:00:00Z", "w7": "140", "r7": 1_781_600_000 });
        let r = read_usage(&usage, &v);
        assert_eq!(r.status, crate::quota::QuotaStatus::Ready);
        assert_eq!(r.plan.as_deref(), Some("Pro"));
        assert_eq!(r.windows.len(), 2);
        assert_eq!(r.windows[0].resets_at, Some(1_797_415_200_000));
        // Clamped to 100, and seconds read as such
        assert_eq!((r.windows[1].used_percent, r.windows[1].resets_at), (100.0, Some(1_781_600_000_000)));
        assert_eq!(read_usage(&usage, &serde_json::json!({})).status, crate::quota::QuotaStatus::Unavailable);
    }

    #[tokio::test]
    async fn reads_models_and_usage_through_a_transform() {
        let root = tmp("transform");
        let manifest = |schema: u32| {
            serde_json::json!({
                "schema": schema, "id": "spend", "name": "Spend",
                "providers": [{
                    "id": "spend", "name": "Spend", "endpoints": { "openai": "https://x.test/v1" },
                    "models": { "url": "https://x.test/v1/models", "transform": "models.js" },
                    "usage": { "url": "https://x.test/usage", "transform": "usage.js" }
                }]
            })
        };
        let files = [
            ("models.js", "function transform(r) { return r.items.filter((m) => m.enabled).map((m) => ({ id: m.slug, name: m.title })); }"),
            (
                "usage.js",
                "function transform(r) { return { plan: r.tier, windows: [{ minutes: 300, used_percent: r.spent / r.cap * 100, resets_at: r.reset }] }; }",
            ),
        ];
        let dir = plugin(&root, "spend", manifest(2), &files);
        let info = load(&dir, Scope::User, None, &Approvals::default());
        assert_eq!(info.state, PluginState::Loaded);
        let p = &info.providers[0];

        let raw = serde_json::json!({ "items": [{ "slug": "m-1", "title": "M One", "enabled": true }, { "slug": "m-2", "enabled": false }] });
        let out = run_transform(&dir, p.models.as_ref().unwrap().transform.as_deref().unwrap(), raw).await.unwrap();
        let models = models_from_transform(&out).unwrap();
        assert_eq!((models.len(), models[0].id.as_str(), models[0].name.as_deref()), (1, "m-1", Some("M One")));

        let raw = serde_json::json!({ "tier": "Team", "spent": 30, "cap": 120, "reset": "2026-12-16T10:00:00Z" });
        let out = run_transform(&dir, p.usage.as_ref().unwrap().transform.as_deref().unwrap(), raw).await.unwrap();
        let usage = usage_from_transform(&out).unwrap();
        assert_eq!((usage.plan.as_deref(), usage.windows[0].used_percent, usage.windows[0].resets_at), (Some("Team"), 25.0, Some(1_797_415_200_000)));
        assert!(usage_from_transform(&serde_json::json!([1])).is_err());

        // Schema 1 cannot name a transform, and a transform must be a .js file inside the folder
        let old = plugin(&root, "spend", manifest(1), &files);
        assert!(matches!(load(&old, Scope::User, None, &Approvals::default()).state, PluginState::Invalid(ref e) if e.contains("schema 2")));
        let mut outside = manifest(2);
        outside["providers"][0]["usage"]["transform"] = "../usage.js".into();
        let bad = plugin(&root, "spend", outside, &files);
        assert!(matches!(load(&bad, Scope::User, None, &Approvals::default()).state, PluginState::Invalid(_)));
    }
}
