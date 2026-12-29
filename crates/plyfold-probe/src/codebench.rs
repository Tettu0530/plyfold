//! Coding benchmark
//!
//! Each route's agent solves small Rust tasks. Afterwards we restore the visible
//! tests and Cargo.toml, add the hidden tests, and grade by running `cargo test` ourselves.
//! The tasks are not randomly generated, but they are throwaway exercises with nothing confidential.

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::json;

use crate::config::Config;
use crate::handler::Policy;
use crate::scenario::{self, Opts};

const AGENT_TIMEOUT: Duration = Duration::from_secs(900);
/// Each run works in a folder of its own in here, `pfcode-<run>`. Outside Windows the path has no user or project name
fn runs() -> PathBuf {
    // Windows has no /tmp, and its own folder for temporary files is the user's alone
    if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") }
}
const TEST_TIMEOUT: Duration = Duration::from_secs(180);

struct TaskDef {
    id: &'static str,
    /// Total number of tests, hidden ones included
    total_tests: u32,
    files: &'static [(&'static str, &'static str)],
    hidden: &'static str,
}

macro_rules! task {
    ($id:literal, $total:expr, [$($path:literal),*]) => {
        TaskDef {
            id: $id,
            total_tests: $total,
            files: &[$(($path, include_str!(concat!("../codebench/", $id, "/", $path)))),*],
            hidden: include_str!(concat!("../codebench/", $id, "/hidden.rs")),
        }
    };
}

const TASKS: &[TaskDef] = &[
    task!("calc", 7, ["Cargo.toml", "README.md", "src/lib.rs", "tests/visible.rs"]),
    task!("lru", 8, ["Cargo.toml", "README.md", "src/lib.rs", "tests/visible.rs"]),
    task!("intervals", 7, ["Cargo.toml", "README.md", "src/lib.rs", "tests/visible.rs"]),
    task!("ini", 8, ["Cargo.toml", "README.md", "src/lib.rs", "tests/visible.rs"]),
];

const PROMPT: &str = "Solve the task for the Rust crate in this directory. The spec is in README.md. \
Make `cargo test` pass completely. Do not modify the files under tests/ or Cargo.toml. \
When you are done, report what you did in one or two sentences.";

#[derive(Debug, Serialize, serde::Deserialize, Clone, Default)]
pub struct CodeResult {
    pub task: String,
    pub passed: u32,
    pub total: u32,
    pub solved: bool,
    pub elapsed_ms: u128,
    pub tool_calls: u64,
    pub permission_requests: u64,
    pub stop_reason: Option<String>,
    /// Tests or Cargo.toml the agent modified (restored before grading)
    pub tampered: Vec<String>,
    pub models: BTreeSet<String>,
    pub error: Option<String>,
    pub workdir: PathBuf,
}

#[derive(Debug, Serialize, serde::Deserialize, Default)]
pub struct RouteResult {
    pub target: String,
    pub results: Vec<CodeResult>,
}

fn write_task(dir: &Path, task: &TaskDef) -> Result<()> {
    for (rel, content) in task.files {
        let p = dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap())?;
        std::fs::write(p, content)?;
    }
    // Commit the initial state so the agent can inspect it with git
    let git = |args: &[&str]| {
        std::process::Command::new("git")
            .args(["-c", "user.name=bench", "-c", "user.email=bench@example.invalid"])
            .args(args)
            .current_dir(dir)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
    };
    git(&["init", "-q"])?;
    std::fs::write(dir.join(".gitignore"), "/target\n")?;
    git(&["add", "-A"])?;
    git(&["commit", "-qm", "init"])?;
    Ok(())
}

/// Restore the tests and Cargo.toml, add the hidden tests and run them. Returns (tests passed, files that had been modified)
async fn grade(dir: &Path, task: &TaskDef) -> Result<(u32, Vec<String>)> {
    // Links the agent made are not followed: only files in the folder itself are written
    let is_link = |p: &Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.is_symlink());
    if is_link(&dir.join("tests")) {
        bail!("tests is a link");
    }
    let mut tampered = Vec::new();
    for (rel, content) in task.files {
        if *rel == "Cargo.toml" || rel.starts_with("tests/") {
            let p = dir.join(rel);
            if is_link(&p) || std::fs::read_to_string(&p).ok().as_deref() != Some(*content) {
                tampered.push(rel.to_string());
                if is_link(&p) {
                    std::fs::remove_file(&p)?;
                }
                std::fs::write(&p, content)?;
            }
        }
    }
    // Test files the agent added itself are not graded
    for entry in std::fs::read_dir(dir.join("tests"))? {
        let p = entry?.path();
        let name = p.file_name().unwrap().to_string_lossy().to_string();
        if name != "visible.rs" {
            tampered.push(format!("tests/{name} (added)"));
            let _ = std::fs::remove_file(&p);
        }
    }
    std::fs::write(dir.join("tests/hidden.rs"), task.hidden)?;

    let mut cmd = tokio::process::Command::new("cargo");
    // Grade only the visible and hidden tests (unit tests the agent added don't count)
    cmd.args(["test", "--no-fail-fast", "--test", "visible", "--test", "hidden"])
        .current_dir(dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let out = match tokio::time::timeout(TEST_TIMEOUT, cmd.output()).await {
        Ok(o) => o?,
        Err(_) => return Ok((0, tampered)), // did not finish in time (e.g. an O(n) LRU)
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut passed = 0;
    for line in text.lines().filter(|l| l.starts_with("test result:")) {
        if let Some(n) = line.split("ok.").nth(1).or_else(|| line.split("FAILED.").nth(1)) {
            passed += n.trim().split(' ').next().and_then(|x| x.parse::<u32>().ok()).unwrap_or(0);
        }
    }
    Ok((passed, tampered))
}

async fn run_task(cfg: &Config, target: &str, opts: &Opts, task: &TaskDef, root: &Path) -> CodeResult {
    let dir = root.join(target).join(task.id);
    let mut res = CodeResult { task: task.id.into(), total: task.total_tests, workdir: dir.clone(), ..Default::default() };
    if let Err(e) = std::fs::create_dir_all(&dir).map_err(anyhow::Error::from).and_then(|_| write_task(&dir, task)) {
        res.error = Some(format!("failed to set up the task: {e:#}"));
        return res;
    }
    let opts = Opts { cwd: Some(dir.clone()), ..opts.clone() };
    let started = Instant::now();
    let outcome: Result<Option<String>> = async {
        let s = scenario::start(cfg, target, &opts, &format!("code-{}", task.id)).await?;
        let new = s.new_session().await?;
        let sid = new["sessionId"].as_str().context("missing sessionId")?.to_string();
        let mode = if s.launch.agent == "codex" { "workspace-write" } else { "default" };
        let _ = s.conn.request_timeout("session/set_mode", json!({ "sessionId": sid, "modeId": mode }), Duration::from_secs(30)).await;
        let r = s.conn.request_timeout("session/prompt", json!({ "sessionId": sid, "prompt": [{ "type": "text", "text": PROMPT }] }), AGENT_TIMEOUT).await;
        {
            let stats = s.shared.stats.lock().unwrap();
            res.tool_calls = stats.updates.get("tool_call").copied().unwrap_or(0);
            res.permission_requests = stats.agent_requests.get("session/request_permission").copied().unwrap_or(0);
        }
        if let Some(m) = s.shared.turn.lock().unwrap().model.clone() {
            res.models.insert(m);
        }
        s.conn.shutdown().await;
        Ok(r?["stopReason"].as_str().map(str::to_string))
    }
    .await;
    res.elapsed_ms = started.elapsed().as_millis();
    match outcome {
        Ok(stop) => res.stop_reason = stop,
        Err(e) => res.error = Some(format!("{e:#}")),
    }
    match grade(&dir, task).await {
        Ok((passed, tampered)) => {
            res.passed = passed;
            res.tampered = tampered;
            res.solved = passed == task.total_tests;
        }
        Err(e) => res.error = Some(format!("grading failed: {e:#}")),
    }
    println!(
        "[{target}] {}: {}/{} {} {:.0}s {} tool calls{}{}",
        task.id,
        res.passed,
        res.total,
        if res.solved { "○" } else { "×" },
        res.elapsed_ms as f64 / 1000.0,
        res.tool_calls,
        if res.tampered.is_empty() { String::new() } else { format!(" modified: {}", res.tampered.join(", ")) },
        res.error.as_deref().map(|e| format!(" error: {e}")).unwrap_or_default()
    );
    res
}

pub async fn codebench(cfg: Arc<Config>, targets: Vec<String>, opts: Opts) -> Result<PathBuf> {
    let opts = Opts { quiet: true, policy: Policy::Allow, ..opts };
    let (stamp, root) = new_run(&runs())?;

    let mut handles = Vec::new();
    for t in targets.clone() {
        let cfg = cfg.clone();
        let opts = opts.clone();
        let root = root.clone();
        handles.push(tokio::spawn(async move {
            let mut rr = RouteResult { target: t.clone(), results: Vec::new() };
            for task in TASKS {
                rr.results.push(run_task(&cfg, &t, &opts, task, &root).await);
            }
            rr
        }));
    }
    let mut routes = Vec::new();
    for h in handles {
        routes.push(h.await?);
    }

    let md = report(&targets, &routes, &root);
    let dir = opts.root.join("probe-runs");
    let path = dir.join(format!("codebench-{stamp}.md"));
    std::fs::write(&path, &md)?;
    std::fs::write(dir.join(format!("codebench-{stamp}.json")), serde_json::to_string_pretty(&routes)?)?;
    println!("\n{md}");
    Ok(path)
}

fn report(targets: &[String], routes: &[RouteResult], root: &Path) -> String {
    let mut md = String::from("# Coding benchmark\n\n");
    let _ = writeln!(md, "| task | {} |", targets.join(" | "));
    let _ = writeln!(md, "|---|{}", "---|".repeat(targets.len()));
    for (i, task) in TASKS.iter().enumerate() {
        let cells: Vec<String> = routes
            .iter()
            .map(|r| {
                let x = &r.results[i];
                format!("{} {}/{} ({:.0}s, {} tools)", if x.solved { "○" } else { "×" }, x.passed, x.total, x.elapsed_ms as f64 / 1000.0, x.tool_calls)
            })
            .collect();
        let _ = writeln!(md, "| {} | {} |", task.id, cells.join(" | "));
    }
    let sum = |r: &RouteResult| {
        let solved = r.results.iter().filter(|x| x.solved).count();
        let passed: u32 = r.results.iter().map(|x| x.passed).sum();
        let total: u32 = r.results.iter().map(|x| x.total).sum();
        let secs: f64 = r.results.iter().map(|x| x.elapsed_ms as f64 / 1000.0).sum();
        format!("**{solved}/{} tasks, tests {passed}/{total}, {:.0}s total**", r.results.len(), secs)
    };
    let _ = writeln!(md, "| total | {} |", routes.iter().map(sum).collect::<Vec<_>>().join(" | "));
    let _ = writeln!(
        md,
        "| model name returned by the API | {} |",
        routes
            .iter()
            .map(|r| {
                let m: BTreeSet<String> = r.results.iter().flat_map(|x| x.models.iter().cloned()).collect();
                if m.is_empty() { "(unavailable)".into() } else { m.into_iter().collect::<Vec<_>>().join(", ") }
            })
            .collect::<Vec<_>>()
            .join(" | ")
    );

    let _ = writeln!(md, "\n## Notes\n");
    for r in routes {
        for x in &r.results {
            if !x.tampered.is_empty() {
                let _ = writeln!(md, "- **{}** {}: modified the tests or Cargo.toml ({})", r.target, x.task, x.tampered.join(", "));
            }
            if let Some(e) = &x.error {
                let _ = writeln!(md, "- **{}** {}: {e}", r.target, x.task);
            }
        }
    }
    let _ = writeln!(md, "\nWork folder: `{}`", root.display());

    md
}

/// A new run, and its folder in `runs`, which only this user can open. The name cannot be guessed: a folder of that name
/// is one a run made
fn new_run(runs: &Path) -> Result<(String, PathBuf)> {
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|e| anyhow::anyhow!("no random numbers: {e}"))?;
    let random: String = random.iter().map(|b| format!("{b:02x}")).collect();
    let run = format!("{}-{random}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs());
    let folder = runs.join(format!("pfcode-{run}"));
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(&folder).with_context(|| format!("cannot create {}", folder.display()))?;
    Ok((run, folder.canonicalize()?))
}

/// The work folder of the run a results file is from, told by its name (`codebench-<run>.json`, or a regraded one). Its
/// code is run, so it must still be the folder `new_run` made: this user's, and closed to others
fn run_folder(runs: &Path, json_path: &Path) -> Result<PathBuf> {
    let name = json_path.file_name().unwrap_or_default().to_string_lossy();
    let of_a_run = |run: &&str| {
        run.split_once('-').is_some_and(|(at, random)| {
            !at.is_empty() && at.bytes().all(|b| b.is_ascii_digit()) && random.len() == 32 && random.bytes().all(|b| b.is_ascii_hexdigit())
        })
    };
    let run = name.strip_prefix("codebench-").and_then(|n| n.split('.').next()).filter(of_a_run);
    let Some(run) = run else {
        bail!("cannot tell which run {} is from: expected a file named codebench-<run>.json, as this version names them", json_path.display())
    };
    let folder = runs.join(format!("pfcode-{run}"));
    let meta = std::fs::symlink_metadata(&folder).with_context(|| format!("the work folder of this run is gone: {}", folder.display()))?;
    #[cfg(unix)]
    let own = {
        use std::os::unix::fs::MetadataExt;
        meta.uid() == rustix::process::geteuid().as_raw() && meta.mode() & 0o077 == 0
    };
    #[cfg(not(unix))]
    let own = true;
    if !meta.is_dir() || !own {
        bail!("not regrading: {} is not the folder this run made", folder.display());
    }
    Ok(folder.canonicalize()?)
}

/// The folder to grade a result in. Grading writes to it and runs its code, so it must be one of the run's own, wherever
/// links lead. `run` is resolved
fn graded_folder(run: &Path, result: &CodeResult) -> Result<PathBuf> {
    let dir = result.workdir.canonicalize().with_context(|| format!("the work folder is gone: {}", result.workdir.display()))?;
    if dir == run || !dir.starts_with(run) {
        bail!("not regrading {}: it is outside this run's folder {}", result.workdir.display(), run.display());
    }
    Ok(dir)
}

/// Regrade only, keeping the work folders (for after fixing a grading bug)
pub async fn regrade(json_path: &Path) -> Result<PathBuf> {
    let text = std::fs::read_to_string(json_path)?;
    let mut routes: Vec<RouteResult> = serde_json::from_str(&text)?;
    let root = run_folder(&runs(), json_path)?;
    // All of them before the first is written to
    for x in routes.iter().flat_map(|r| &r.results) {
        graded_folder(&root, x)?;
    }
    for r in routes.iter_mut() {
        for x in r.results.iter_mut() {
            let task = TASKS.iter().find(|t| t.id == x.task).context("unknown task")?;
            let (passed, tampered) = grade(&graded_folder(&root, x)?, task).await?;
            x.passed = passed;
            x.total = task.total_tests;
            x.solved = passed == task.total_tests;
            // Files restored by the first grading won't show up again, so merge the lists
            for t in tampered {
                if !x.tampered.contains(&t) && !t.starts_with("tests/hidden.rs") {
                    x.tampered.push(t);
                }
            }
            x.tampered.retain(|t| !t.starts_with("tests/hidden.rs"));
        }
    }
    let targets: Vec<String> = routes.iter().map(|r| r.target.clone()).collect();
    let md = report(&targets, &routes, &root);
    let out = json_path.with_extension("regraded.md");
    std::fs::write(&out, &md)?;
    std::fs::write(json_path.with_extension("regraded.json"), serde_json::to_string_pretty(&routes)?)?;
    println!("{md}");
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("plyfold-codebench-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn a_results_file_names_its_run() {
        let runs = tmp("runs");
        let ((run, folder), (other, _)) = (new_run(&runs).unwrap(), new_run(&runs).unwrap());
        assert_ne!(run, other);
        for name in [format!("codebench-{run}.json"), format!("codebench-{run}.regraded.json")] {
            assert_eq!(run_folder(&runs, &Path::new("probe-runs").join(&name)).unwrap(), folder, "{name}");
        }
        std::fs::create_dir_all(runs.join("pfcode-123")).unwrap();
        let gone = format!("codebench-1-{}.json", "0".repeat(32));
        for name in ["codebench-123.json", "codebench-.json", "codebench-...json", "codebench-123x.json", "results.json", &gone] {
            assert!(run_folder(&runs, Path::new(name)).is_err(), "{name}");
        }
        let _ = std::fs::remove_dir_all(&runs);
    }

    #[cfg(unix)]
    #[test]
    fn only_a_folder_closed_to_others_is_a_run_s() {
        use std::os::unix::fs::PermissionsExt;
        let runs = tmp("closed");
        let (run, folder) = new_run(&runs).unwrap();
        let json = PathBuf::from(format!("codebench-{run}.json"));
        assert_eq!(std::fs::metadata(&folder).unwrap().permissions().mode() & 0o777, 0o700);
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(run_folder(&runs, &json).is_err(), "open to others");
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
        run_folder(&runs, &json).unwrap();
        let moved = runs.join("moved");
        std::fs::rename(&folder, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &folder).unwrap();
        assert!(run_folder(&runs, &json).is_err(), "a link");
        let _ = std::fs::remove_dir_all(&runs);
    }

    #[test]
    fn only_the_run_s_own_folders_are_graded() {
        let base = tmp("folders");
        let (run, own, other) = (base.join("123"), base.join("123/mock/calc"), base.join("other"));
        for dir in [&own, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let at = |workdir: PathBuf| graded_folder(&run, &CodeResult { workdir, ..Default::default() });
        assert_eq!(at(own.clone()).unwrap(), own);
        for dir in [other.clone(), run.clone(), run.join("mock/../../other"), base.join("none")] {
            assert!(at(dir.clone()).is_err(), "{}", dir.display());
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&other, run.join("mock/lru")).unwrap();
            let refused = at(run.join("mock/lru")).unwrap_err().to_string();
            assert!(refused.contains("outside this run's folder"), "{refused}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn regrading_leaves_a_folder_elsewhere_alone() {
        let base = tmp("elsewhere");
        let elsewhere = base.join("crate");
        std::fs::create_dir_all(elsewhere.join("tests")).unwrap();
        std::fs::write(elsewhere.join("tests/own.rs"), "").unwrap();
        // A run of its own, so that the folder is what is refused
        let (stamp, run) = new_run(&runs()).unwrap();
        let routes =
            [RouteResult { target: "mock".into(), results: vec![CodeResult { task: "calc".into(), workdir: elsewhere.clone(), ..Default::default() }] }];
        let json = base.join(format!("codebench-{stamp}.json"));
        std::fs::write(&json, serde_json::to_string(&routes).unwrap()).unwrap();
        let refused = regrade(&json).await.map(|_| ()).map_err(|e| e.to_string());
        let _ = std::fs::remove_dir(&run);
        assert!(refused.as_ref().is_err_and(|e| e.contains("not regrading")), "{refused:?}");
        assert!(elsewhere.join("tests/own.rs").exists() && !elsewhere.join("Cargo.toml").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn grading_does_not_write_through_links() {
        let base = tmp("links");
        let (dir, outside) = (base.join("calc"), base.join("outside"));
        for d in [&dir, &outside] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::os::unix::fs::symlink(&outside, dir.join("tests")).unwrap();
        assert!(grade(&dir, &TASKS[0]).await.is_err());
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&base);
    }
}
