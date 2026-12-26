//! Reading what a check printed as counts and failures

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{PluginInfo, PluginState};

/// A verification report a plugin reads (schema 2): after a check whose command matches, its transform turns the
/// output and the named files into counts and failures
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReportSpec {
    pub id: String,
    pub name: String,
    /// Commands it reads, as typed or as their start ("cargo test" also matches "cargo test -p core")
    pub commands: Vec<String>,
    /// Files in the session's folder to pass along (a JUnit XML file, a JSON report), relative paths
    #[serde(default)]
    pub files: Vec<String>,
    /// Path of the transform in the plugin folder
    pub transform: String,
}

/// What a report transform found, kept with the check result
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckReport {
    /// The plugin's name for the report ("cargo test")
    pub name: String,
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
    pub failures: Vec<ReportFailure>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportFailure {
    pub name: String,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub line: Option<u32>,
}

/// What a command runs after moving into a folder: `cd web && npm test` is `npm test`
fn after_cd(command: &str) -> &str {
    let command = command.trim();
    let Some(rest) = command.strip_prefix("cd").filter(|r| r.starts_with([' ', '\t'])) else {
        return command;
    };
    let rest = rest.trim_start();
    // The folder is one word, which may be quoted or have escaped spaces
    let mut quote = None;
    let mut escaped = false;
    let end = rest.find(|c: char| {
        if escaped {
            escaped = false;
        } else if c == '\\' && quote != Some('\'') {
            escaped = true;
        } else if quote.is_some() {
            if quote == Some(c) {
                quote = None;
            }
        } else if c == '"' || c == '\'' {
            quote = Some(c);
        } else {
            return c.is_whitespace() || matches!(c, '&' | ';' | '|');
        }
        false
    });
    match end {
        Some(at) if at > 0 => rest[at..].trim_start().strip_prefix("&&").map_or(command, after_cd),
        _ => command,
    }
}

/// Whether a report reads this command: the same command, or the command followed by more arguments, also after a `cd`
fn reads_command(rep: &ReportSpec, command: &str) -> bool {
    let command = after_cd(command);
    rep.commands.iter().any(|c| {
        let c = c.trim();
        command == c || command.strip_prefix(c).is_some_and(|rest| rest.starts_with(char::is_whitespace))
    })
}

/// The first loaded plugin report that reads `command`, with the plugin's folder
pub fn report_for(plugins: &[PluginInfo], command: &str) -> Option<(PathBuf, ReportSpec)> {
    plugins
        .iter()
        .filter(|p| p.state == PluginState::Loaded)
        .find_map(|p| p.reports.iter().find(|r| reads_command(r, command)).map(|r| (PathBuf::from(&p.dir), r.clone())))
}

/// Largest file passed to a report transform
const MAX_REPORT_FILE: u64 = 1024 * 1024;

/// A report's files in the session folder: each as text, or null when missing, too large or outside the folder
pub fn report_files(root: &Path, files: &[String]) -> serde_json::Map<String, Value> {
    let root = root.canonicalize().ok();
    files
        .iter()
        .map(|rel| {
            let text = root.as_ref().and_then(|root| {
                let full = root.join(rel).canonicalize().ok()?;
                let meta = std::fs::metadata(&full).ok()?;
                (full.starts_with(root) && meta.is_file() && meta.len() <= MAX_REPORT_FILE).then(|| std::fs::read_to_string(&full).ok()).flatten()
            });
            (rel.clone(), text.map(Value::String).unwrap_or(Value::Null))
        })
        .collect()
}

/// What a report transform returned: `{ passed, failed, skipped?, failures?: [{ name, message?, file?, line? }] }`
pub fn report_from_transform(name: &str, v: &Value) -> Result<CheckReport, String> {
    let count = |k: &str| v.get(k).and_then(Value::as_u64).map(|n| n.min(u64::from(u32::MAX)) as u32);
    let (Some(passed), Some(failed)) = (count("passed"), count("failed")) else {
        return Err("the report transform must return { passed, failed }".into());
    };
    let text = |x: Option<&Value>, max: usize| x.and_then(Value::as_str).map(|s| s.chars().take(max).collect::<String>());
    let failures = v
        .get("failures")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|f| {
                    Some(ReportFailure {
                        name: text(f.get("name"), 300).filter(|n| !n.trim().is_empty())?,
                        message: text(f.get("message"), 2000),
                        file: text(f.get("file"), 300),
                        line: f.get("line").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()),
                    })
                })
                .take(200)
                .collect()
        })
        .unwrap_or_default();
    Ok(CheckReport { name: name.chars().take(80).collect(), passed, failed, skipped: count("skipped").unwrap_or(0), failures })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::tests::tmp;
    use crate::plugins::{Approvals, Scope, run_transform, scan};

    #[tokio::test]
    async fn reads_a_check_with_the_report_for_its_command() {
        let examples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/plugins");
        let found = scan(&examples, Scope::User, None, &Approvals::default());
        assert!(report_for(&found, "npm test").is_none());
        assert!(report_for(&found, "cargo tests").is_none());
        for command in ["cd core && cargo test", "cd 'my core'&&cargo test -q", "cd \"a && b\" && cargo test", "cd my\\ core && cd src && cargo test"] {
            assert!(report_for(&found, command).is_some(), "{command}");
        }
        for command in
            ["cd core", "cd && cargo test", "cd core || cargo test", "cd core; cargo test", "cd core && npm ci && cargo test", "cdx core && cargo test"]
        {
            assert!(report_for(&found, command).is_none(), "{command}");
        }
        let (dir, spec) = report_for(&found, "cargo test -p plyfold-core").unwrap();
        let output = "running 3 tests\n---- parse::reads_numbers stdout ----\n\nthread 'parse::reads_numbers' panicked at src/parse.rs:42:9:\nassertion failed: left == right\n\nfailures:\n    parse::reads_numbers\n\ntest result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out\n\ntest result: ok. 4 passed; 0 failed; 1 ignored; 0 measured\n";
        let out = run_transform(&dir, &spec.transform, serde_json::json!({ "command": "cargo test", "exit_code": 101, "output": output, "files": {} }))
            .await
            .unwrap();
        let report = report_from_transform(&spec.name, &out).unwrap();
        assert_eq!((report.passed, report.failed, report.skipped), (6, 1, 1));
        assert_eq!(
            report.failures,
            [ReportFailure {
                name: "parse::reads_numbers".into(),
                message: Some("assertion failed: left == right".into()),
                file: Some("src/parse.rs".into()),
                line: Some(42)
            }]
        );
        assert!(report_from_transform("x", &serde_json::json!({ "passed": 1 })).is_err());

        // Files stay inside the session's folder; a missing one is null
        let root = tmp("report-files");
        std::fs::create_dir_all(root.join("target")).unwrap();
        std::fs::write(root.join("target/junit.xml"), "<testsuite/>").unwrap();
        let files = report_files(&root, &["target/junit.xml".into(), "missing.xml".into(), "../outside.xml".into()]);
        assert_eq!(files["target/junit.xml"], "<testsuite/>");
        assert!(files["missing.xml"].is_null() && files["../outside.xml"].is_null());
    }
}
