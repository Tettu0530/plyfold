//! Launch an `npx -y package@version` agent from npx's cache without npx itself
//!
//! `npx` stays alive for as long as the agent runs, holding about 10 MB per session for nothing. When npx has
//! already installed the exact version, the agent's own entry point is run with node instead, as npx would
//! have done. Anything else (no cache yet, a version range, extra npx options, Windows) goes through npx.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use serde_json::Value;

/// The node command and arguments that run the cached package, and the directory npx puts first on PATH
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Direct {
    pub args: Vec<String>,
    pub bin_dir: PathBuf,
}

/// For `npx -y name@1.2.3 rest…`, the cached entry point run with node, when npx has already installed it
pub fn direct(command: &str, args: &[String], cache: &Path) -> Option<Direct> {
    if Path::new(command).file_name()? != "npx" {
        return None;
    }
    let mut rest = args.iter();
    let spec = loop {
        let arg = rest.next()?;
        match arg.as_str() {
            "-y" | "--yes" => continue,
            // Other npx options (--package, -c, …) change what runs
            a if a.starts_with('-') => return None,
            a => break a,
        }
    };
    let (name, version) = split_spec(spec)?;
    let root = find_install(&cache.join("_npx"), spec)?;
    let package = root.join("node_modules").join(name);
    let manifest: Value = serde_json::from_slice(&std::fs::read(package.join("package.json")).ok()?).ok()?;
    if manifest.get("version")?.as_str()? != version {
        return None;
    }
    let entry = package.join(bin_entry(&manifest, name)?);
    if !entry.is_file() {
        return None;
    }
    let mut out = vec![entry.to_string_lossy().into_owned()];
    out.extend(rest.cloned());
    Some(Direct { args: out, bin_dir: root.join("node_modules").join(".bin") })
}

/// npm's cache directory: `npm_config_cache` when set, otherwise `~/.npm`
pub fn cache_dir(env_set: &[(String, String)]) -> Option<PathBuf> {
    let set = |key: &str| env_set.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| OsString::from(v));
    if let Some(dir) = set("npm_config_cache").or_else(|| std::env::var_os("npm_config_cache")) {
        return Some(PathBuf::from(dir));
    }
    let home = set("HOME").or_else(|| std::env::var_os("HOME"))?;
    Some(PathBuf::from(home).join(".npm"))
}

/// `@scope/name@1.2.3` → (`@scope/name`, `1.2.3`). Only an exact version: a range or tag could resolve to
/// something newer than what is cached, which npx would fetch
fn split_spec(spec: &str) -> Option<(&str, &str)> {
    let at = spec.rfind('@').filter(|&i| i > 0)?;
    let (name, version) = (&spec[..at], &spec[at + 1..]);
    let core = version.split(['-', '+']).next()?;
    let exact = core.split('.').count() == 3 && core.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    (exact && !name.is_empty()).then_some((name, version))
}

/// The npx install whose recorded packages are exactly this one
fn find_install(npx: &Path, spec: &str) -> Option<PathBuf> {
    std::fs::read_dir(npx).ok()?.flatten().map(|e| e.path()).find(|dir| {
        let Ok(bytes) = std::fs::read(dir.join("package.json")) else { return false };
        let Ok(v) = serde_json::from_slice::<Value>(&bytes) else { return false };
        v.pointer("/_npx/packages").and_then(Value::as_array).is_some_and(|p| p.len() == 1 && p[0].as_str() == Some(spec))
    })
}

/// The file npx runs: the only bin, or the one named after the package (without its scope)
fn bin_entry<'a>(manifest: &'a Value, name: &str) -> Option<&'a str> {
    match manifest.get("bin")? {
        Value::String(s) => Some(s),
        Value::Object(map) if map.len() == 1 => map.values().next()?.as_str(),
        Value::Object(map) => map.get(name.rsplit('/').next()?)?.as_str(),
        _ => None,
    }
}

// Used only on Unix (Windows always goes through npx), where the paths below are written with `/`
#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn install(cache: &Path, hash: &str, spec: &str, name: &str, version: &str, bin: Value) {
        let root = cache.join("_npx").join(hash);
        let package = root.join("node_modules").join(name);
        std::fs::create_dir_all(package.join("dist")).unwrap();
        std::fs::write(root.join("package.json"), serde_json::json!({ "_npx": { "packages": [spec] } }).to_string()).unwrap();
        std::fs::write(package.join("package.json"), serde_json::json!({ "version": version, "bin": bin }).to_string()).unwrap();
        std::fs::write(package.join("dist/index.js"), "").unwrap();
    }

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn runs_the_cached_entry_point_with_the_rest_of_the_arguments() {
        let dir = std::env::temp_dir().join(format!("plyfold-npx-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        install(&dir, "aaa", "@acp/agent@1.2.3", "@acp/agent", "1.2.3", serde_json::json!({ "agent": "dist/index.js" }));
        install(&dir, "bbb", "@acp/agent@1.2.2", "@acp/agent", "1.2.2", serde_json::json!({ "agent": "dist/index.js" }));

        let d = direct("npx", &args(&["-y", "@acp/agent@1.2.3", "--acp"]), &dir).unwrap();
        let root = dir.join("_npx/aaa/node_modules");
        assert_eq!(d.args, vec![root.join("@acp/agent/dist/index.js").to_string_lossy().into_owned(), "--acp".into()]);
        assert_eq!(d.bin_dir, root.join(".bin"));
        // A path to npx counts too
        assert!(direct("/usr/local/bin/npx", &args(&["--yes", "@acp/agent@1.2.3"]), &dir).is_some());

        // Not cached, a range or tag, other npx options, or not npx: npx handles it
        assert_eq!(direct("npx", &args(&["-y", "@acp/agent@1.2.4"]), &dir), None);
        assert_eq!(direct("npx", &args(&["-y", "@acp/agent@^1.2.3"]), &dir), None);
        assert_eq!(direct("npx", &args(&["-y", "@acp/agent@latest"]), &dir), None);
        assert_eq!(direct("npx", &args(&["-y", "@acp/agent"]), &dir), None);
        assert_eq!(direct("npx", &args(&["-y", "--package", "x", "@acp/agent@1.2.3"]), &dir), None);
        assert_eq!(direct("node", &args(&["-y", "@acp/agent@1.2.3"]), &dir), None);

        // A cache whose package is a different version than recorded is not trusted
        install(&dir, "ccc", "other@2.0.0", "other", "2.0.1", serde_json::json!("dist/index.js"));
        assert_eq!(direct("npx", &args(&["-y", "other@2.0.0"]), &dir), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn picks_the_bin_named_after_the_package_when_there_are_several() {
        let m = serde_json::json!({ "bin": { "codex": "bin/codex.js", "codex-acp": "dist/acp.js" } });
        assert_eq!(bin_entry(&m, "@agentclientprotocol/codex-acp"), Some("dist/acp.js"));
        assert_eq!(bin_entry(&serde_json::json!({ "bin": "cli.js" }), "x"), Some("cli.js"));
        assert_eq!(split_spec("pkg@1.0.0-beta.1"), Some(("pkg", "1.0.0-beta.1")));
        assert_eq!(split_spec("@scope/pkg"), None);
    }
}
