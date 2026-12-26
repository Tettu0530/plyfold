//! Installing a plugin from a `.plyfold-plugin` package

use std::path::{Path, PathBuf};

use serde::Serialize;

use super::folder::read_inside;
use super::{Approvals, MAX_BYTES, MAX_FILES, MAX_MANIFEST, PluginInfo, PluginState, Scope, load, user_dir, valid_name};

/// A package unpacked and checked, waiting to be installed
#[derive(Debug, Clone, Serialize)]
pub struct PackagePreview {
    pub token: String,
    pub plugin: PluginInfo,
    /// The version already installed under the same id ("" when it has none); None when it is new
    pub installed: Option<String>,
}

/// The file extension of a packaged plugin
pub const PACKAGE_EXT: &str = "plyfold-plugin";

/// Where packages are unpacked before they are installed
fn staging_dir(state_dir: &Path) -> PathBuf {
    state_dir.join("plugin-staging")
}

/// Unpack a `.plyfold-plugin` (a zip of one plugin folder) into a staging folder of its own and check it as a user
/// plugin. The plugin's files may sit at the top of the archive or inside one folder. Returns the staged folder,
/// named after the plugin id, and what it declares
pub fn stage_package(state_dir: &Path, package: &Path, token: &str) -> Result<(PathBuf, PluginInfo), String> {
    if !valid_name(token) {
        return Err("invalid staging token".into());
    }
    let meta = std::fs::metadata(package).map_err(|e| format!("{}: {e}", package.display()))?;
    // A zip of at most MAX_BYTES of content cannot be much larger than that
    if meta.len() > 2 * MAX_BYTES {
        return Err(format!("the package is larger than {} MB", 2 * MAX_BYTES / 1024 / 1024));
    }
    let file = std::fs::File::open(package).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("not a plugin package: {e}"))?;
    let root = staging_dir(state_dir).join(token);
    let _ = std::fs::remove_dir_all(&root);
    let unpacked = root.join("unpacked");
    std::fs::create_dir_all(&unpacked).map_err(|e| e.to_string())?;
    let result = unpack(&mut zip, &unpacked).and_then(|()| {
        let top = package_top(&unpacked)?;
        let manifest: serde_json::Value = serde_json::from_str(&read_inside(&top, "plugin.json", MAX_MANIFEST)?).map_err(|e| format!("plugin.json: {e}"))?;
        let id = manifest.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        if !valid_name(&id) {
            return Err("plugin.json: `id` must be lowercase letters, digits and dashes".into());
        }
        // Kept apart from the unpack folder, so no id can collide with it
        let staged = root.join("ready").join(&id);
        std::fs::create_dir_all(root.join("ready")).map_err(|e| e.to_string())?;
        std::fs::rename(&top, &staged).map_err(|e| e.to_string())?;
        let info = load(&staged, Scope::User, None, &Approvals::default());
        match &info.state {
            PluginState::Loaded => Ok((staged, info)),
            PluginState::Invalid(reason) => Err(reason.clone()),
            other => Err(format!("unexpected state {other:?}")),
        }
    });
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&root);
    }
    result
}

fn unpack(zip: &mut zip::ZipArchive<std::fs::File>, into: &Path) -> Result<(), String> {
    use std::io::Read;
    let mut files = 0usize;
    let mut total = 0u64;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
        // Names that would leave the folder, and links, are refused outright
        let shown = entry.name().map(|n| n.into_owned()).unwrap_or_default();
        let rel = entry.enclosed_name().ok_or_else(|| format!("unsafe path in the package: {shown}"))?;
        if entry.is_symlink() {
            return Err(format!("the package contains a link: {shown}"));
        }
        let out = into.join(&rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        // Archive tool litter is skipped rather than counted
        let name = rel.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if name == ".DS_Store" || rel.components().any(|c| c.as_os_str() == "__MACOSX") {
            continue;
        }
        files += 1;
        if files > MAX_FILES {
            return Err(format!("the package has more than {MAX_FILES} files"));
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        // Read at most what is left of the budget, whatever size the entry claims
        let left = MAX_BYTES - total;
        let mut data = Vec::new();
        (&mut entry).take(left + 1).read_to_end(&mut data).map_err(|e| e.to_string())?;
        total += data.len() as u64;
        if total > MAX_BYTES {
            return Err(format!("the package unpacks to more than {} MB", MAX_BYTES / 1024 / 1024));
        }
        std::fs::write(&out, data).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The folder holding plugin.json: the top of the archive, or its only folder
fn package_top(unpacked: &Path) -> Result<PathBuf, String> {
    if unpacked.join("plugin.json").is_file() {
        return Ok(unpacked.to_path_buf());
    }
    let entries: Vec<PathBuf> = std::fs::read_dir(unpacked).map_err(|e| e.to_string())?.flatten().map(|e| e.path()).collect();
    match entries.as_slice() {
        [only] if only.is_dir() && only.join("plugin.json").is_file() => Ok(only.clone()),
        _ => Err("the package has no plugin.json at its top or in its only folder".into()),
    }
}

/// Move a staged plugin into the user's plugin folder, replacing an installed one with the same id
pub fn install_staged(state_dir: &Path, staged: &Path) -> Result<PathBuf, String> {
    let id = staged.file_name().ok_or("bad staging folder")?.to_owned();
    let dir = user_dir(state_dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let target = dir.join(&id);
    let root = staged.parent().and_then(Path::parent).ok_or("bad staging folder")?;
    if target.exists() {
        // Move the old copy aside first, so a failed move leaves one of them in place
        let old = root.join("replaced");
        let _ = std::fs::remove_dir_all(&old);
        std::fs::rename(&target, &old).map_err(|e| e.to_string())?;
        if let Err(e) = std::fs::rename(staged, &target) {
            let _ = std::fs::rename(&old, &target);
            return Err(e.to_string());
        }
    } else {
        std::fs::rename(staged, &target).map_err(|e| e.to_string())?;
    }
    let _ = std::fs::remove_dir_all(root);
    Ok(target)
}

/// Drop a staged package that was not installed
pub fn discard_staged(state_dir: &Path, token: &str) {
    if valid_name(token) {
        let _ = std::fs::remove_dir_all(staging_dir(state_dir).join(token));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::discover;
    use crate::plugins::tests::tmp;

    fn package(path: &Path, files: &[(&str, &str)]) {
        use std::io::Write;
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (name, body) in files {
            zip.start_file(*name, opts).unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }

    fn manifest(version: &str) -> String {
        serde_json::json!({ "schema": 1, "id": "notes", "name": "Notes", "version": version,
            "commands": [{ "name": "notes", "prompt": "p.md" }] })
        .to_string()
    }

    #[test]
    fn installs_and_replaces_a_package() {
        let state = tmp("package");
        let file = state.join("notes.plyfold-plugin");
        // Files inside one folder, with archive litter that is skipped
        package(&file, &[("notes/plugin.json", &manifest("0.1.0")), ("notes/p.md", "one"), ("__MACOSX/notes/._p.md", "x")]);
        let (staged, info) = stage_package(&state, &file, "t1").unwrap();
        assert_eq!((info.id.as_str(), info.version.as_deref()), ("notes", Some("0.1.0")));
        install_staged(&state, &staged).unwrap();
        // A newer version at the top of the archive replaces it
        package(&file, &[("plugin.json", &manifest("0.2.0")), ("p.md", "two")]);
        let (staged, _) = stage_package(&state, &file, "t2").unwrap();
        install_staged(&state, &staged).unwrap();
        let found = discover(&state, &[], &Approvals::default());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].version.as_deref(), Some("0.2.0"));
        assert_eq!(std::fs::read_to_string(user_dir(&state).join("notes/p.md")).unwrap(), "two");
        assert!(!staging_dir(&state).join("t1").exists() && !staging_dir(&state).join("t2").exists());
    }

    #[test]
    fn refuses_unsafe_or_broken_packages() {
        let state = tmp("package-bad");
        let file = state.join("bad.plyfold-plugin");
        let cases: Vec<(Vec<(String, String)>, &str)> = vec![
            (vec![("../evil".into(), "x".into())], "unsafe path"),
            (vec![("readme.md".into(), "x".into())], "no plugin.json"),
            (vec![("plugin.json".into(), "{".into())], "plugin.json"),
            (vec![("plugin.json".into(), manifest("0.1.0"))], "p.md"),
            ((0..=MAX_FILES).map(|i| (format!("f{i}"), String::new())).collect(), "more than"),
        ];
        for (files, want) in cases {
            let refs: Vec<(&str, &str)> = files.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
            package(&file, &refs);
            let err = stage_package(&state, &file, "bad").unwrap_err();
            assert!(err.contains(want), "{want}: {err}");
            assert!(!staging_dir(&state).join("bad").exists());
        }
        std::fs::write(&file, "not a zip").unwrap();
        assert!(stage_package(&state, &file, "bad").unwrap_err().contains("not a plugin package"));
        assert!(user_dir(&state).read_dir().map(|mut d| d.next().is_none()).unwrap_or(true));
    }
}
