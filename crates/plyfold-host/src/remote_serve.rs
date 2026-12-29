//! How this person's devices reach the Remote server: `tailscale serve` on this computer, set up and taken back by
//! Plyfold. Only ever inside their own network. What else they serve with Tailscale is left alone, and so is an address
//! they opened to the internet (Funnel).

use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::platform;

/// The ports Tailscale can serve HTTPS on that need no thought. A development build leaves the first to the installed app
const PORTS: &[u16] = if cfg!(debug_assertions) { &[8443, 10443] } else { &[443, 8443, 10443] };
const ANSWER: Duration = Duration::from_secs(10);

pub(crate) enum Network {
    Missing,
    Stopped,
    /// `address`: where Tailscale passes requests on to this server, without https://
    Ready {
        name: String,
        address: Option<String>,
        serve: Value,
    },
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) enum Reach {
    Trying,
    Ready,
    /// The person first has to allow serving in their network, on this page of Tailscale's
    Consent(String),
    Refused(String),
}

fn command(args: &[&str]) -> Option<tokio::process::Command> {
    let places: &[&str] = if cfg!(target_os = "macos") {
        &["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"]
    } else if cfg!(windows) {
        &["C:\\Program Files\\Tailscale\\tailscale.exe"]
    } else {
        &["/usr/bin/tailscale", "/usr/local/bin/tailscale"]
    };
    // To try Remote without touching this computer's Tailscale, a development build can be given another program
    let other = if cfg!(debug_assertions) { std::env::var("PLYFOLD_TAILSCALE").ok() } else { None };
    let program = match &other {
        Some(program) => Some(program.as_str()).filter(|p| Path::new(p).is_file())?,
        None => places.iter().find(|p| Path::new(p).is_file())?,
    };
    let mut command = tokio::process::Command::from(platform::command(program));
    // The macOS app's binary is the app itself unless told to act as the command line tool
    command.args(args).env("TAILSCALE_BE_CLI", "1").stdin(Stdio::null()).kill_on_drop(true);
    Some(command)
}

pub(crate) async fn json(args: &[&str]) -> Option<Value> {
    let output = tokio::time::timeout(Duration::from_secs(5), command(args)?.output()).await.ok()?.ok()?;
    Some(serde_json::from_slice(&output.stdout).unwrap_or(Value::Null))
}

pub(crate) async fn look(port: u16) -> Network {
    let Some(status) = json(&["status", "--json"]).await else { return Network::Missing };
    let name = status["Self"]["DNSName"].as_str().unwrap_or_default().trim_end_matches('.').to_string();
    if status["BackendState"] != "Running" || name.is_empty() {
        return Network::Stopped;
    }
    let serve = json(&["serve", "status", "--json"]).await.unwrap_or_default();
    let address = served_at(&serve, &name, port).map(|p| if p == 443 { name.clone() } else { format!("{name}:{p}") });
    Network::Ready { name, address, serve }
}

fn is_ours(handlers: &Value, port: u16) -> bool {
    let target = handlers["/"]["Proxy"].as_str();
    target.is_some_and(|t| t == format!("http://127.0.0.1:{port}") || t == format!("http://localhost:{port}"))
}

/// The port of this computer's Tailscale name that leads here. One open to the internet does not count
fn served_at(serve: &Value, name: &str, port: u16) -> Option<u16> {
    let web = serve["Web"].as_object()?;
    let mut found: Vec<u16> = web
        .iter()
        .filter(|(at, site)| is_ours(&site["Handlers"], port) && serve["AllowFunnel"][at.as_str()] != true)
        .filter_map(|(at, _)| at.strip_prefix(name)?.strip_prefix(':')?.parse().ok())
        .collect();
    found.sort_unstable();
    found.first().copied()
}

/// A port nothing else of theirs uses. One that leads here under the computer's former name is as good as free
fn free_port(serve: &Value, port: u16) -> Option<u16> {
    let end = |p: u16| format!(":{p}");
    let sites = |p: u16| serve["Web"].as_object().into_iter().flatten().filter(move |(at, _)| at.ends_with(&end(p)));
    PORTS.iter().copied().find(|p| {
        let funnel = serve["AllowFunnel"].as_object().into_iter().flatten().any(|(at, on)| at.ends_with(&end(*p)) && *on == true);
        let only_ours =
            sites(*p).count() > 0 && sites(*p).all(|(_, s)| is_ours(&s["Handlers"], port) && s["Handlers"].as_object().is_some_and(|h| h.len() == 1));
        !funnel && (serve["TCP"][p.to_string()].is_null() || only_ours)
    })
}

pub(crate) async fn serve(network: &Network, port: u16) -> Reach {
    let Network::Ready { serve, .. } = network else { return Reach::Trying };
    let Some(at) = free_port(serve, port) else {
        return Reach::Refused(format!("tailscale serve: {PORTS:?}"));
    };
    let (done, said) = run(&["serve", "--bg", &format!("--https={at}"), &format!("http://127.0.0.1:{port}")]).await;
    if done { Reach::Ready } else { refusal(&said) }
}

/// Take back what `serve` set up, and nothing else
pub(crate) async fn withdraw(port: u16) {
    if let Network::Ready { name, serve, .. } = look(port).await
        && let Some(at) = served_at(&serve, &name, port)
    {
        run(&["serve", &format!("--https={at}"), "--set-path=/", "off"]).await;
    }
}

/// Ask for the page once, so its certificate is there when the phone does
pub(crate) async fn warm(address: &str) {
    let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(90)).build();
    if let Ok(client) = client {
        let _ = client.get(format!("https://{address}/")).send().await;
    }
}

/// Whether it went well, and what it said. Tailscale waits for the person's consent without ending, so what it says is
/// read as it comes
async fn run(args: &[&str]) -> (bool, String) {
    let Some(mut command) = command(args) else { return (false, String::new()) };
    let mut child = match command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
        Ok(child) => child,
        Err(error) => return (false, error.to_string()),
    };
    let said = Arc::new(Mutex::new(Vec::new()));
    let (out, err) = (child.stdout.take(), child.stderr.take());
    let all = async {
        tokio::join!(gather(out, &said), gather(err, &said));
        child.wait().await.is_ok_and(|s| s.success())
    };
    let done = tokio::time::timeout(ANSWER, all).await.unwrap_or(false);
    let said = String::from_utf8_lossy(&said.lock().unwrap()).trim().to_string();
    (done, said)
}

async fn gather(from: Option<impl AsyncRead + Unpin>, into: &Mutex<Vec<u8>>) {
    let Some(mut from) = from else { return };
    let mut part = [0; 1024];
    while let Ok(n @ 1..) = from.read(&mut part).await {
        into.lock().unwrap().extend_from_slice(&part[..n]);
    }
}

fn refusal(said: &str) -> Reach {
    match said.split_whitespace().find(|w| w.starts_with("https://login.tailscale.com/")) {
        Some(url) => Reach::Consent(url.to_string()),
        None => Reach::Refused(said.chars().take(500).collect()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const NAME: &str = "pc.example.ts.net";

    fn site(target: &str) -> Value {
        json!({ "Handlers": { "/": { "Proxy": target } } })
    }

    #[test]
    fn finds_where_it_is_served_and_never_on_the_internet() {
        let mut serve = json!({
            "TCP": { "443": { "HTTPS": true }, "8443": { "HTTPS": true } },
            "Web": { "pc.example.ts.net:443": site("http://127.0.0.1:3000"), "pc.example.ts.net:8443": site("http://127.0.0.1:47820") },
        });
        assert_eq!(served_at(&serve, NAME, 47820), Some(8443));
        assert_eq!(served_at(&serve, "other.example.ts.net", 47820), None);
        assert_eq!(served_at(&Value::Null, NAME, 47820), None);
        serve["AllowFunnel"] = json!({ "pc.example.ts.net:8443": true });
        assert_eq!(served_at(&serve, NAME, 47820), None);
        assert_eq!(free_port(&serve, 47820), Some(10443));
    }

    #[test]
    fn leaves_what_else_is_served_alone() {
        assert_eq!(free_port(&json!({}), 47820), Some(PORTS[0]));
        let first = PORTS[0].to_string();
        let taken = |sites: Value| json!({ "TCP": { first.as_str(): { "HTTPS": true } }, "Web": sites });
        let at = |name: &str| format!("{name}:{first}");
        assert_eq!(free_port(&taken(json!({})), 47820), Some(PORTS[1]), "raw TCP");
        assert_eq!(free_port(&taken(json!({ at(NAME): site("http://127.0.0.1:3000") })), 47820), Some(PORTS[1]));
        // The computer was renamed in Tailscale
        assert_eq!(free_port(&taken(json!({ at("old.example.ts.net"): site("http://127.0.0.1:47820") })), 47820), Some(PORTS[0]));
        let mut shared = site("http://127.0.0.1:47820");
        shared["Handlers"]["/wiki"] = json!({ "Proxy": "http://127.0.0.1:3000" });
        assert_eq!(free_port(&taken(json!({ at("old.example.ts.net"): shared })), 47820), Some(PORTS[1]));
    }

    #[test]
    fn tells_a_missing_consent_from_a_refusal() {
        let said = "\nServe is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=n1\n";
        assert_eq!(refusal(said), Reach::Consent("https://login.tailscale.com/f/serve?node=n1".into()));
        assert_eq!(refusal("see https://login.tailscale.com.evil.example/x"), Reach::Refused("see https://login.tailscale.com.evil.example/x".into()));
    }
}
