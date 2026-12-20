//! Moves artifact workspaces out of Open Artifact's home.
//!
//! Earlier versions kept each session's workspace inside Open Artifact's home (`open-artifact/workspaces/<session>`).
//! Open Artifact refuses to create an artifact whose folder is inside its home, since the home holds its settings and
//! keys, so a session still using such a workspace could not create artifacts. The workspace moves beside the home
//! (`open-artifact-workspaces/<session>`) and the records that name its path are rewritten. A folder is renamed, which
//! keeps the device and inode Open Artifact checks, and nothing is changed unless every record can be rewritten first.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

/// Where session artifact workspaces live. Open Artifact refuses artifact roots inside its own home, so this sits beside it.
pub fn artifact_workspaces_root(data_dir: &Path) -> PathBuf {
    data_dir.join("open-artifact-workspaces")
}

/// Where earlier versions kept them, inside Open Artifact's home. Existing artifacts still point here.
pub fn legacy_artifact_workspaces_root(data_dir: &Path) -> PathBuf {
    data_dir.join("open-artifact").join("workspaces")
}

/// A session's artifact workspace: the current one, or the old location when it still holds something (it is moved at
/// startup, and stays only if that could not be done). An empty old folder is not used, since Open Artifact refuses to
/// create artifacts inside its home.
pub fn artifact_workspace(data_dir: &Path, id: &str) -> PathBuf {
    let legacy = legacy_artifact_workspaces_root(data_dir).join(id);
    let in_use = std::fs::read_dir(&legacy).is_ok_and(|mut entries| entries.next().is_some());
    if in_use { legacy } else { artifact_workspaces_root(data_dir).join(id) }
}

/// What a migration did
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Migrated {
    /// Workspaces with artifacts that were moved
    pub moved: usize,
    /// Empty workspaces that were removed (nothing in them to keep)
    pub removed: usize,
    /// Workspaces left where they were (the new place is taken, or something could not be read or moved)
    pub skipped: usize,
}

fn is_empty_dir(path: &Path) -> bool {
    fs::read_dir(path).map(|mut d| d.next().is_none()).unwrap_or(false)
}

/// Replace `old` at the start of a path string with `new` (the whole path or a parent folder of it)
fn swap_prefix(text: &str, old: &Path, new: &Path) -> Option<String> {
    let rest = Path::new(text).strip_prefix(old).ok()?;
    let moved = if rest.as_os_str().is_empty() { new.to_path_buf() } else { new.join(rest) };
    Some(moved.to_string_lossy().into_owned())
}

fn rewrite(value: &mut Value, pairs: &[(PathBuf, PathBuf)]) -> bool {
    match value {
        Value::String(text) => {
            for (old, new) in pairs {
                if let Some(moved) = swap_prefix(text, old, new) {
                    *text = moved;
                    return true;
                }
            }
            false
        }
        Value::Array(items) => items.iter_mut().fold(false, |any, item| rewrite(item, pairs) | any),
        Value::Object(map) => map.values_mut().fold(false, |any, item| rewrite(item, pairs) | any),
        _ => false,
    }
}

/// The JSON files in Open Artifact's home that can name a workspace: artifact records, trashed records and the sessions
fn record_files(home: &Path) -> Vec<PathBuf> {
    let mut files = vec![home.join("sessions.json")];
    for dir in ["artifacts", "trash"] {
        if let Ok(entries) = fs::read_dir(home.join(dir)) {
            files.extend(entries.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")));
        }
    }
    files.retain(|p| p.is_file());
    files
}

/// The rewritten text of each file that names the old workspace. Fails if a file cannot be read or parsed.
fn rewritten(files: &[PathBuf], pairs: &[(PathBuf, PathBuf)]) -> Option<Vec<(PathBuf, String, String)>> {
    let mut out = Vec::new();
    for file in files {
        let old = fs::read_to_string(file).ok()?;
        let mut value: Value = serde_json::from_str(&old).ok()?;
        if rewrite(&mut value, pairs) {
            let mut new = serde_json::to_string_pretty(&value).ok()?;
            new.push('\n');
            out.push((file.clone(), old, new));
        }
    }
    Some(out)
}

fn write_atomic(file: &Path, text: &str) -> std::io::Result<()> {
    let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&tmp, text)?;
    fs::rename(&tmp, file).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

/// Move the workspaces that earlier versions kept inside Open Artifact's home. Run it before Open Artifact starts.
pub fn migrate_legacy_artifact_workspaces(data_dir: &Path) -> Migrated {
    let mut report = Migrated::default();
    let legacy_root = legacy_artifact_workspaces_root(data_dir);
    let new_root = artifact_workspaces_root(data_dir);
    let home = data_dir.join("open-artifact");
    let Ok(entries) = fs::read_dir(&legacy_root) else {
        return report;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if is_empty_dir(&path) {
            if fs::remove_dir(&path).is_ok() {
                report.removed += 1;
            }
            continue;
        }
        let Some(name) = path.file_name() else { continue };
        let target = new_root.join(name);
        if target.exists() && !(target.is_dir() && is_empty_dir(&target)) {
            report.skipped += 1;
            continue;
        }
        let mut pairs = vec![(path.clone(), target.clone())];
        if let (Ok(real), Some(parent)) = (fs::canonicalize(&path), target.parent()) {
            // Records hold the real path Open Artifact resolved; the new folder's real path follows from its parent's
            if let (Ok(parent), true) = (fs::create_dir_all(parent).and_then(|_| fs::canonicalize(parent)), real != path) {
                pairs.push((real, parent.join(name)));
            }
        }
        let Some(changes) = rewritten(&record_files(&home), &pairs) else {
            report.skipped += 1;
            continue;
        };
        if target.exists() && fs::remove_dir(&target).is_err() {
            report.skipped += 1;
            continue;
        }
        if fs::create_dir_all(&new_root).and_then(|_| fs::rename(&path, &target)).is_err() {
            report.skipped += 1;
            continue;
        }
        let mut written = 0;
        let ok = changes.iter().all(|(file, _, new)| {
            let done = write_atomic(file, new).is_ok();
            written += usize::from(done);
            done
        });
        if !ok {
            // Put everything back so the artifacts keep working where they were
            for (file, old, _) in changes.iter().take(written) {
                let _ = write_atomic(file, old);
            }
            let _ = fs::rename(&target, &path);
            report.skipped += 1;
            continue;
        }
        report.moved += 1;
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn data_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("plyfold-ws-migrate-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("open-artifact/artifacts")).unwrap();
        fs::create_dir_all(dir.join("open-artifact/trash")).unwrap();
        dir
    }

    fn legacy(dir: &Path, id: &str) -> PathBuf {
        dir.join("open-artifact/workspaces").join(id)
    }

    fn put(path: &Path, value: &Value) {
        fs::write(path, serde_json::to_string_pretty(value).unwrap()).unwrap();
    }

    #[test]
    fn moves_a_workspace_with_artifacts_and_rewrites_the_records_that_name_it() {
        let dir = data_dir("move");
        let old = legacy(&dir, "s1");
        fs::create_dir_all(old.join("artifacts/deck")).unwrap();
        fs::write(old.join("artifacts/deck/index.html"), "hello").unwrap();
        let named = |ws: &Path| {
            json!({
                "id": "art_1",
                "root": ws.join("artifacts/deck"),
                "workspaceDirectory": {"root": ws, "device": "1", "inode": "2"},
                "owner": {"session": "s1", "workspace": ws},
                "title": "kept"
            })
        };
        put(&dir.join("open-artifact/artifacts/art_1.json"), &named(&old));
        put(&dir.join("open-artifact/trash/art_2.json"), &named(&old));
        put(&dir.join("open-artifact/sessions.json"), &json!({"sessions": {"plyfold:s1": {"workspace": old, "title": "t"}}}));

        let report = migrate_legacy_artifact_workspaces(&dir);
        assert_eq!(report, Migrated { moved: 1, removed: 0, skipped: 0 });

        let new = artifact_workspaces_root(&dir).join("s1");
        assert!(!old.exists());
        assert_eq!(fs::read_to_string(new.join("artifacts/deck/index.html")).unwrap(), "hello");
        let record: Value = serde_json::from_str(&fs::read_to_string(dir.join("open-artifact/artifacts/art_1.json")).unwrap()).unwrap();
        assert_eq!(record, named(&new));
        let trashed: Value = serde_json::from_str(&fs::read_to_string(dir.join("open-artifact/trash/art_2.json")).unwrap()).unwrap();
        assert_eq!(trashed, named(&new));
        let sessions: Value = serde_json::from_str(&fs::read_to_string(dir.join("open-artifact/sessions.json")).unwrap()).unwrap();
        assert_eq!(sessions["sessions"]["plyfold:s1"]["workspace"], json!(new));
        assert_eq!(sessions["sessions"]["plyfold:s1"]["title"], "t");
        // Running it again finds nothing to do
        assert_eq!(migrate_legacy_artifact_workspaces(&dir), Migrated::default());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn removes_empty_workspaces_and_leaves_other_records_alone() {
        let dir = data_dir("empty");
        fs::create_dir_all(legacy(&dir, "s1")).unwrap();
        let other = json!({"id": "art_9", "root": "/elsewhere/deck", "workspaceDirectory": {"root": "/elsewhere"}});
        put(&dir.join("open-artifact/artifacts/art_9.json"), &other);
        assert_eq!(migrate_legacy_artifact_workspaces(&dir), Migrated { moved: 0, removed: 1, skipped: 0 });
        assert!(!legacy(&dir, "s1").exists());
        let record: Value = serde_json::from_str(&fs::read_to_string(dir.join("open-artifact/artifacts/art_9.json")).unwrap()).unwrap();
        assert_eq!(record, other);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn leaves_a_workspace_alone_when_its_new_place_is_taken_or_a_record_cannot_be_read() {
        let dir = data_dir("skip");
        // The new place already holds something
        fs::create_dir_all(legacy(&dir, "s1").join("artifacts")).unwrap();
        fs::create_dir_all(artifact_workspaces_root(&dir).join("s1/artifacts")).unwrap();
        // An unreadable record stops the move before anything changes
        fs::create_dir_all(legacy(&dir, "s2").join("artifacts")).unwrap();
        fs::write(dir.join("open-artifact/artifacts/broken.json"), "{not json").unwrap();
        assert_eq!(migrate_legacy_artifact_workspaces(&dir), Migrated { moved: 0, removed: 0, skipped: 2 });
        assert!(legacy(&dir, "s1").join("artifacts").is_dir());
        assert!(legacy(&dir, "s2").join("artifacts").is_dir());
        assert!(!artifact_workspaces_root(&dir).join("s2").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn artifact_workspaces_sit_beside_open_artifact_home_unless_one_in_it_holds_artifacts() {
        let dir = std::env::temp_dir().join(format!("plyfold-ws-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let new = artifact_workspace(&dir, "s1");
        assert_eq!(new, dir.join("open-artifact-workspaces").join("s1"));
        assert!(!new.starts_with(dir.join("open-artifact")));
        // An empty folder left by an earlier version is not used
        std::fs::create_dir_all(dir.join("open-artifact").join("workspaces").join("s2")).unwrap();
        assert_eq!(artifact_workspace(&dir, "s2"), dir.join("open-artifact-workspaces").join("s2"));
        std::fs::create_dir_all(dir.join("open-artifact").join("workspaces").join("s2").join("artifacts")).unwrap();
        assert_eq!(artifact_workspace(&dir, "s2"), dir.join("open-artifact").join("workspaces").join("s2"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
