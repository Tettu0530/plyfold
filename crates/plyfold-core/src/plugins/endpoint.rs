//! The models of a custom endpoint, asked of the endpoint itself: a profile needs one before its CLI can start

use serde_json::Value;

use super::fetch::{MODEL_NAME_MAX, get_json};
use super::provider::ProviderModel;

/// Read them with the key the profile's agent would send. `agent` decides which address is tried first
pub async fn endpoint_models(agent: &str, base_url: &str, key: &str) -> Result<Vec<ProviderModel>, String> {
    let key = key.trim();
    let mut headers = Vec::new();
    if !key.is_empty() {
        headers.push(format!("Authorization: Bearer {key}"));
        if base_url.trim().trim_end_matches('/').ends_with("/messages") {
            // The Anthropic SDK sends the key this way
            headers.push(format!("x-api-key: {key}"));
            headers.push("anthropic-version: 2023-06-01".into());
        }
    }
    let mut failed: Option<String> = None;
    for url in models_urls(agent, base_url)? {
        let error = match get_json(&url, &headers, true).await {
            Ok(v) => match read(&v) {
                models if models.is_empty() => "the response lists no models".to_string(),
                models => return Ok(models),
            },
            Err(e) => e,
        };
        // Why the likelier address failed says more, unless there is just nothing at it
        if failed.as_ref().is_none_or(|e| e.ends_with(" 404")) {
            failed = Some(error);
        }
    }
    Err(failed.unwrap_or_default())
}

/// Where a base URL's models may be listed, the likelier first
fn models_urls(agent: &str, base_url: &str) -> Result<Vec<String>, String> {
    let url = base_url.trim();
    let rest = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")).unwrap_or_default();
    let host = rest.split('/').next().unwrap_or_default();
    if host.is_empty() || host.contains('@') || url.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '?' | '#' | '\\')) {
        return Err(format!("{url}: not a plain http or https URL"));
    }
    let mut base = url.trim_end_matches('/');
    for tail in ["/chat/completions", "/messages", "/responses"] {
        base = base.strip_suffix(tail).unwrap_or(base);
    }
    let plain = format!("{base}/models");
    let last = base.rsplit('/').next().unwrap_or_default();
    if last.strip_prefix('v').is_some_and(|v| v.starts_with(|c: char| c.is_ascii_digit())) {
        return Ok(vec![plain]);
    }
    let versioned = format!("{base}/v1/models");
    // Claude Code adds /v1 to its base URL itself; the others are given it as part of theirs
    Ok(if agent == "claude" { vec![versioned, plain] } else { vec![plain, versioned] })
}

/// `{ data: [{ id }] }` as OpenAI and Anthropic answer, or `{ models: [...] }`, or the array alone
fn read(v: &Value) -> Vec<ProviderModel> {
    let Some(list) = [&v["data"], &v["models"], v].into_iter().find_map(Value::as_array) else { return Vec::new() };
    let mut out: Vec<ProviderModel> = Vec::new();
    for m in list {
        let text = |k: &str| m[k].as_str().map(str::trim).filter(|s| !s.is_empty());
        let Some(id) = m.as_str().or_else(|| text("id")).or_else(|| text("name")) else { continue };
        // A name the profile form would refuse is of no use
        let bad = |c: char| c.is_whitespace() || c.is_control() || c == '"' || c == '\\';
        if id.is_empty() || id.len() > MODEL_NAME_MAX || id.contains(bad) || out.iter().any(|o| o.id == id) {
            continue;
        }
        let name = text("display_name").or_else(|| text("name")).filter(|n| *n != id).map(|n| n.chars().take(200).collect());
        out.push(ProviderModel { id: id.into(), name, efforts: Vec::new() });
        if out.len() == 1000 {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn finds_the_models_of_each_kind_of_base() {
        let urls = |agent, base| models_urls(agent, base).unwrap();
        assert_eq!(urls("claude", "https://gw.test/api/"), ["https://gw.test/api/v1/models", "https://gw.test/api/models"]);
        assert_eq!(urls("codex", "https://gw.test/openai"), ["https://gw.test/openai/models", "https://gw.test/openai/v1/models"]);
        assert_eq!(urls("opencode", "http://localhost:11434/v1"), ["http://localhost:11434/v1/models"]);
        assert_eq!(urls("opencode", "https://gw.test/v1/messages"), ["https://gw.test/v1/models"]);
        for bad in ["", "gw.test", "ftp://gw.test", "https://", "https://u@gw.test", "https://gw.test/?a=b", "file:///etc/passwd"] {
            assert!(models_urls("claude", bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn reads_the_usual_answers() {
        let ids = |v: Value| read(&v).into_iter().map(|m| m.id).collect::<Vec<_>>();
        assert_eq!(ids(json!({ "data": [{ "id": "a" }, { "id": "a" }, { "id": "b c" }, { "x": 1 }, { "id": "org/b:free" }] })), ["a", "org/b:free"]);
        assert_eq!(ids(json!({ "models": [{ "name": "llama:8b" }] })), ["llama:8b"]);
        assert_eq!(ids(json!(["x", "y"])), ["x", "y"]);
        assert!(ids(json!({ "error": "no" })).is_empty());
        assert_eq!(read(&json!({ "data": [{ "id": "m", "display_name": "Model M" }] }))[0].name.as_deref(), Some("Model M"));
    }

    #[tokio::test]
    async fn goes_on_to_the_other_address_and_sends_the_key() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut asked = Vec::new();
            for (status, body) in [("404 Not Found", "{}"), ("200 OK", r#"{"data":[{"id":"m-1"}]}"#)] {
                let (mut s, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    let mut buf = [0; 1024];
                    let n = s.read(&mut buf).await.unwrap();
                    assert!(n > 0);
                    request.extend_from_slice(&buf[..n]);
                }
                asked.push(String::from_utf8(request).unwrap());
                let answer = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                s.write_all(answer.as_bytes()).await.unwrap();
            }
            asked
        });
        let models = endpoint_models("claude", &base, "k-1").await.unwrap();
        assert_eq!(models[0].id, "m-1");
        let asked = server.await.unwrap();
        assert!(asked[0].starts_with("GET /v1/models ") && asked[1].starts_with("GET /models "));
        assert!(asked[1].contains("Authorization: Bearer k-1"));
    }
}
