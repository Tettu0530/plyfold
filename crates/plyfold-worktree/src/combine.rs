//! File-level composition using disposable indexes and a fresh worktree.

use std::io::Write;
use std::path::Path;
use std::process::Command;

use serde::Serialize;

use crate::{Worktree, WorktreeError, git, git_command, verify};

#[derive(Serialize)]
pub struct Selection {
    pub tree: String,
    pub files: Vec<String>,
}

fn output(command: &mut Command, operation: &str) -> Result<Vec<u8>, WorktreeError> {
    let out = command.output()?;
    if !out.status.success() {
        return Err(WorktreeError::Git { args: operation.into(), stderr: String::from_utf8_lossy(&out.stderr).trim().into() });
    }
    Ok(out.stdout)
}

fn snapshot(wt: &Worktree) -> Result<String, WorktreeError> {
    verify(wt)?;
    if !crate::on_session_branch(wt) {
        return Err(WorktreeError::Op(plyfold_i18n::tr!(
            "候補の元のブランチをチェックアウトしてください",
            "Check out the candidate's original branch first",
            "请先检出候选的原始分支"
        )));
    }
    let unmerged = git(&wt.path, &["ls-files", "-u", "-z"])?;
    if !unmerged.is_empty() {
        return Err(WorktreeError::Op(plyfold_i18n::tr!("候補に未解決の競合があります", "The candidate has unresolved conflicts", "候选中有未解决的冲突")));
    }
    let temp = tempfile::tempdir()?;
    let index = temp.path().join("index");
    let original = git(&wt.path, &["rev-parse", "--path-format=absolute", "--git-path", "index"])?;
    let with_index = || {
        let mut cmd = git_command();
        cmd.current_dir(&wt.path).env("GIT_INDEX_FILE", &index);
        cmd
    };
    match std::fs::copy(Path::new(original.trim_end_matches(['\r', '\n'])), &index) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            output(with_index().args(["read-tree", "HEAD"]), "read-tree")?;
        }
        Err(error) => return Err(error.into()),
    }
    output(with_index().args(["add", "-A", "--"]), "add to temporary index")?;
    let tree = output(with_index().arg("write-tree"), "write-tree")?;
    Ok(String::from_utf8_lossy(&tree).trim().into())
}

pub fn selection(wt: &Worktree) -> Result<Selection, WorktreeError> {
    let tree = snapshot(wt)?;
    let raw = output(git_command().current_dir(&wt.path).args(["diff-tree", "-r", "--no-renames", "--name-only", "-z", &wt.base, &tree]), "diff-tree")?;
    let files = String::from_utf8(raw).map_err(|_| {
        WorktreeError::Op(plyfold_i18n::tr!(
            "UTF-8 で表せないパスがあるため、この候補の変更を選べません",
            "Cannot select changes from this candidate because a path is not UTF-8",
            "此候选包含非 UTF-8 路径，无法选择更改"
        ))
    })?;
    Ok(Selection { tree, files: files.split('\0').filter(|path| !path.is_empty()).map(str::to_owned).collect() })
}

/// Prepare a combined result without modifying the candidates' indexes, branches or files.
/// The caller owns the fresh worktree and removes it on error.
pub fn apply(base: &Worktree, source: &Worktree, expected: &str, paths: &[String], result: &Worktree) -> Result<(), WorktreeError> {
    let selection = selection(source)?;
    if paths.is_empty() || selection.tree != expected || paths.iter().any(|path| !selection.files.contains(path)) {
        return Err(WorktreeError::Op(plyfold_i18n::tr!(
            "候補の変更が更新されました。ファイル一覧を読み直して選び直してください",
            "The candidate changed. Reload its files and make the selection again",
            "候选的更改已更新，请重新加载文件并选择"
        )));
    }
    let base_tree = snapshot(base)?;
    let patch = output(
        git_command()
            .current_dir(&source.path)
            .args([
                "--literal-pathspecs",
                "diff",
                "--binary",
                "--full-index",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                &source.base,
                &selection.tree,
                "--",
            ])
            .args(paths),
        "diff selected files",
    )?;
    let mut input = tempfile::NamedTempFile::new()?;
    input.write_all(&patch)?;
    git(&result.path, &["read-tree", "--reset", "-u", &base_tree])?;
    output(
        git_command().current_dir(&result.path).args(["apply", "--3way", "--index", "--whitespace=nowarn", "--"]).arg(input.path()),
        "apply selected changes",
    )?;
    Ok(())
}
