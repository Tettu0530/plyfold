//! The server as a program of its own. Only a development build can be told to leave Tailscale, the usual port and the
//! OS's credential store alone, so these tests are for one
#![cfg(all(unix, debug_assertions))]

use std::io::{BufRead as _, BufReader, Read as _, Write as _};
use std::net::TcpStream;
use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::process::{Child, Command, Output, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

const SECRET: &str = "sk-secret-value";

struct Server {
    child: Child,
    dir: tempfile::TempDir,
    port: u16,
    lines: Receiver<String>,
    said: String,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn plyfold(dir: &Path, port: u16, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_plyfold"));
    command.arg("--state-dir").arg(dir).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    command.env("PLYFOLD_REMOTE_PORT", port.to_string()).env("PLYFOLD_TAILSCALE", "/nonexistent").env("PLYFOLD_KEY_FILE", "1");
    command.env("LC_ALL", "C").env("SHELL", "/bin/sh").env_remove("PLYFOLD_DATA_DIR");
    command
}

fn text(output: &Output) -> String {
    format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))
}

impl Server {
    fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let mut child = plyfold(dir.path(), port, &["server", "run"]).stderr(Stdio::inherit()).spawn().unwrap();
        let (tx, lines) = channel();
        let out = child.stdout.take().unwrap();
        std::thread::spawn(move || BufReader::new(out).lines().map_while(Result::ok).try_for_each(|line| tx.send(line)));
        let mut server = Self { child, dir, port, lines, said: String::new() };
        server.wait_for("Listening on 127.0.0.1:");
        server
    }

    fn wait_for(&mut self, wanted: &str) {
        let until = Instant::now() + Duration::from_secs(30);
        while !self.said.contains(wanted) {
            let line = self.lines.recv_timeout(until.saturating_duration_since(Instant::now()));
            self.said += &format!("{}\n", line.unwrap_or_else(|_| panic!("no {wanted:?} in: {}", self.said)));
        }
    }

    fn command(&self, args: &[&str]) -> Command {
        plyfold(self.dir.path(), self.port, args)
    }

    fn ask(&self, args: &[&str]) -> Output {
        self.command(args).output().unwrap()
    }

    fn http(&self, request: &str, headers: &str, body: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        let host = format!("127.0.0.1:{}", self.port);
        let length = body.len();
        write!(
            stream,
            "{request} HTTP/1.1\r\nhost: {host}\r\norigin: http://{host}\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: {length}\r\n{headers}\r\n{body}"
        )
        .unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        answer
    }
}

#[test]
fn a_second_one_is_refused_and_the_first_stops_when_told() {
    let mut server = Server::start();
    let second = server.ask(&["server", "run"]);
    assert!(!second.status.success() && text(&second).contains("Another running Plyfold uses this folder"), "{}", text(&second));
    let status = text(&server.ask(&["server", "status"]));
    assert!(status.contains("Tailscale") || status.contains("Address"), "{status}");
    assert!(status.contains("not encrypted"), "{status}");

    let pid = server.child.id().to_string();
    assert!(Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
    let until = Instant::now() + Duration::from_secs(25);
    let ended = loop {
        if let Some(status) = server.child.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < until, "it did not stop");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(ended.success(), "{ended}");
    assert!(TcpStream::connect(("127.0.0.1", server.port)).is_err());
    let after = server.ask(&["server", "status"]);
    assert!(!after.status.success() && text(&after).contains("The server is not running"), "{}", text(&after));
}

#[test]
fn a_paired_device_waits_until_a_person_at_a_terminal_lets_it_in() {
    let mut server = Server::start();
    let mut pair = server.command(&["server", "pair"]).spawn().unwrap();
    let mut out = BufReader::new(pair.stdout.take().unwrap());
    let mut line = String::new();
    while !line.starts_with("Code: ") {
        line.clear();
        assert!(out.read_line(&mut line).unwrap() > 0, "no code");
    }
    let code: String = line["Code: ".len()..].chars().take(6).collect();
    let answer = server.http("POST /api/pair", "", &format!(r#"{{"code":"{code}"}}"#));
    assert!(answer.starts_with("HTTP/1.1 204"), "{answer}");
    let cookie = answer.lines().find_map(|l| l.strip_prefix("set-cookie: ")).unwrap().split(';').next().unwrap().to_string();
    let cookie = format!("cookie: {cookie}\r\n");
    server.wait_for("server approve ");

    // What is piped in is not a person
    assert!(!pair.wait().unwrap().success());
    let devices = text(&server.ask(&["server", "devices"]));
    assert!(devices.contains("Waiting to be approved"), "{devices}");
    let id = devices.split_whitespace().next().unwrap().to_string();
    let mut approve = server.command(&["server", "approve", &id]).stdin(Stdio::piped()).spawn().unwrap();
    let _ = approve.stdin.take().unwrap().write_all(b"3\nyes\n");
    let approved = approve.wait_with_output().unwrap();
    assert!(!approved.status.success() && text(&approved).contains("Run this in a terminal"), "{}", text(&approved));

    for path in ["/api/events", "/api/new", "/api/trash"] {
        let answer = server.http(&format!("GET {path}"), &cookie, "");
        assert!(answer.starts_with("HTTP/1.1 401") || answer.starts_with("HTTP/1.1 403"), "{path}: {answer}");
    }
}

#[test]
fn a_key_goes_to_the_servers_file_and_is_shown_nowhere() {
    let server = Server::start();
    let mut set = server.command(&["keys", "set", "work/ANTHROPIC_API_KEY"]).stdin(Stdio::piped()).spawn().unwrap();
    writeln!(set.stdin.take().unwrap(), "{SECRET}").unwrap();
    let set = set.wait_with_output().unwrap();
    assert!(set.status.success() && text(&set).contains("not encrypted") && !text(&set).contains(SECRET), "{}", text(&set));
    let file = server.dir.path().join("keys/keys.json");
    assert!(std::fs::read_to_string(&file).unwrap().contains(SECRET));
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    assert!(!text(&server.ask(&["server", "status"])).contains(SECRET));
    assert!(server.ask(&["keys", "delete", "work/ANTHROPIC_API_KEY"]).status.success());
    assert!(!file.exists());
    let said: Vec<String> = server.lines.try_iter().collect();
    assert!(!said.join("\n").contains(SECRET));
}

#[test]
fn a_folder_is_offered_once_added_and_one_that_brings_programs_only_after_a_person_trusts_it() {
    let server = Server::start();
    let home = tempfile::tempdir().unwrap();
    let git = |dir: &std::path::Path, args: &[&str]| assert!(Command::new("git").arg("-C").arg(dir).args(args).status().unwrap().success());
    let made = |name: &str| {
        let dir = std::fs::canonicalize(home.path()).unwrap().join(name);
        std::fs::create_dir(&dir).unwrap();
        git(&dir, &["init", "-q"]);
        dir.display().to_string()
    };
    let (plain, brings) = (made("plain"), made("brings"));
    git(brings.as_ref(), &["config", "core.fsmonitor", "./watch.sh"]);
    let list = || text(&server.ask(&["server", "repo", "list"]));
    assert!(!list().contains(&plain));

    let added = server.ask(&["server", "repo", "add", &plain]);
    assert!(added.status.success(), "{}", text(&added));
    // What is piped in is not a person
    let mut add = server.command(&["server", "repo", "add", &brings]).stdin(Stdio::piped()).spawn().unwrap();
    let _ = add.stdin.take().unwrap().write_all(b"yes\n");
    let refused = add.wait_with_output().unwrap();
    assert!(!refused.status.success() && text(&refused).contains("Run this in a terminal"), "{}", text(&refused));
    assert!(list().contains(&plain) && !list().contains(&brings), "{}", list());
    assert!(!server.ask(&["server", "repo", "add", &format!("{plain}/missing")]).status.success());

    assert!(server.ask(&["server", "repo", "remove", &plain]).status.success());
    assert!(!list().contains(&plain));
    assert!(std::path::Path::new(&plain).is_dir());
}

#[test]
fn what_makes_the_folder_makes_it_for_its_owner_only() {
    use std::os::unix::fs::PermissionsExt as _;
    let home = tempfile::tempdir().unwrap();
    let mode = |dir: &std::path::Path| std::fs::metadata(dir).unwrap().permissions().mode() & 0o777;
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();

    let first = home.path().join("a/state");
    let mut set = plyfold(&first, port, &["keys", "set", "work/ANTHROPIC_API_KEY"]).stdin(Stdio::piped()).spawn().unwrap();
    writeln!(set.stdin.take().unwrap(), "{SECRET}").unwrap();
    assert!(set.wait().unwrap().success());
    assert_eq!(mode(&first), 0o700);

    let second = home.path().join("b");
    let mut run = plyfold(&second, port, &["server", "run"]).spawn().unwrap();
    let mut said = String::new();
    BufReader::new(run.stdout.take().unwrap()).read_line(&mut said).unwrap();
    let _ = run.kill();
    let _ = run.wait();
    assert_eq!(mode(&second), 0o700, "{said}");
}
