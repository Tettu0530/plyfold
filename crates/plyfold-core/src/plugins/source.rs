//! Lists a plugin reads to start a session from

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A list a plugin reads from a service (schema 5), such as a tracker's issues: a `.js` file in its folder with
/// `function handle(event)` that returns items to start a session from
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceSpec {
    pub id: String,
    pub name: String,
    pub script: String,
}

/// One item a source returned: what fills a new session's prompt
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourceItem {
    pub id: String,
    pub title: String,
    pub url: Option<String>,
    pub body: String,
}

/// The most items a source may return, and the longest title and body kept of each
pub const MAX_SOURCE_ITEMS: usize = 100;
const MAX_SOURCE_TITLE: usize = 200;
const MAX_SOURCE_BODY: usize = 16 * 1024;

/// What a source's handler returned, checked: `[{ id, title, url?, body? }]`
pub fn source_items(v: &Value) -> Result<Vec<SourceItem>, String> {
    let Some(rows) = v.as_array() else { return Err("the source did not return a list".into()) };
    let text = |row: &Value, k: &str| row.get(k).and_then(|x| x.as_str().map(str::to_string).or_else(|| x.as_u64().map(|n| n.to_string())));
    let clip = |t: &str, max: usize| {
        let t = t.trim();
        let mut end = t.len().min(max);
        while !t.is_char_boundary(end) {
            end -= 1;
        }
        t[..end].to_string()
    };
    let mut out = Vec::new();
    for (i, row) in rows.iter().take(MAX_SOURCE_ITEMS).enumerate() {
        let id = text(row, "id").filter(|x| !x.trim().is_empty()).ok_or(format!("item {i} has no id"))?;
        let title = text(row, "title").filter(|x| !x.trim().is_empty()).ok_or(format!("item {i} has no title"))?;
        let url = text(row, "url").filter(|u| u.starts_with("https://"));
        let body = text(row, "body").unwrap_or_default();
        out.push(SourceItem { id: clip(&id, 120), title: clip(&title, MAX_SOURCE_TITLE), url, body: clip(&body, MAX_SOURCE_BODY) });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::tests::{plugin, tmp};
    use crate::plugins::{Approvals, PluginState, Scope, load};

    #[test]
    fn reads_sources_and_their_items() {
        let root = tmp("sources");
        let manifest = |schema: u32, sources: Value| serde_json::json!({ "schema": schema, "id": "tracker", "name": "Tracker", "permissions": ["network:api.example.com"], "sources": sources });
        let handler = [("issues.js", "async function handle(event) { return []; }")];
        let sources = serde_json::json!([{ "id": "issues", "name": "Issues", "script": "issues.js" }]);
        let ok = load(&plugin(&root, "tracker", manifest(5, sources.clone()), &handler), Scope::User, None, &Approvals::default());
        assert_eq!(ok.state, PluginState::Loaded);
        assert_eq!(ok.sources[0].id, "issues");
        let reason = |manifest: Value| match load(&plugin(&root, "tracker", manifest, &handler), Scope::User, None, &Approvals::default()).state {
            PluginState::Invalid(r) => r,
            other => panic!("{other:?}"),
        };
        assert!(reason(manifest(4, sources)).contains("schema 5"));
        assert!(reason(manifest(5, serde_json::json!([{ "id": "Bad", "name": "x", "script": "issues.js" }]))).contains("lowercase"));
        assert!(reason(manifest(5, serde_json::json!([{ "id": "a", "name": "x", "script": "gone.js" }]))).contains("source \"a\""));

        let items = source_items(&serde_json::json!([
            { "id": 42, "title": "  Crash on start ", "url": "https://example.com/42", "body": "Steps" },
            { "id": "7", "title": "Plain", "url": "http://example.com/7" },
        ]))
        .unwrap();
        assert_eq!(items[0], SourceItem { id: "42".into(), title: "Crash on start".into(), url: Some("https://example.com/42".into()), body: "Steps".into() });
        assert_eq!(items[1].url, None);
        assert!(source_items(&serde_json::json!([{ "id": "1" }])).unwrap_err().contains("title"));
        assert!(source_items(&serde_json::json!({})).is_err());
    }
}
