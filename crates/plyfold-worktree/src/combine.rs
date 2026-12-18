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

pub(super) fn snapshot(wt: &Worktree) -> Result<String, WorktreeError> {
    verify(wt)?;
    if !crate::on_session_branch(wt) {
        return Err(WorktreeError::Op(plyfold_i18n::tr!(
            "候補の元のブランチをチェックアウトしてください",
            "Check out the candidate's original branch first",
            "请先检出候选的原始分支",
            "Cambia primero a la rama original del candidato",
            "Faça checkout da branch original do candidato primeiro",
            "Basculez d'abord sur la branche d'origine du candidat",
            "먼저 후보의 원본 브랜치를 확인해 보세요",
            "Сначала выберите оригинальную ветвь кандидата"
        )));
    }
    tree_of_dir(&wt.path)
}

/// A folder in a repository as it is now, untracked files included (ignored ones are not), as a git tree. Uses a
/// throwaway index, so the folder, its index and its branch are left as they are
pub(crate) fn tree_of_dir(dir: &Path) -> Result<String, WorktreeError> {
    let unmerged = git(dir, &["ls-files", "-u", "-z"])?;
    if !unmerged.is_empty() {
        return Err(conflicted());
    }
    folder_tree(dir)
}

fn conflicted() -> WorktreeError {
    WorktreeError::Op(plyfold_i18n::tr!(
        "候補に未解決の競合があります",
        "The candidate has unresolved conflicts",
        "候选中有未解决的冲突",
        "El candidato tiene conflictos sin resolver",
        "O candidato tem conflitos não resolvidos",
        "Le candidat présente des conflits non résolus",
        "후보에 해결하지 않은 충돌이 있습니다",
        "У кандидата есть неразрешённые конфликты"
    ))
}

/// The folder as a tree through a temporary index, without the unmerged check (write-tree refuses a conflicted index
/// anyway). Three git processes, since a turn waits on it
pub(crate) fn folder_tree(dir: &Path) -> Result<String, WorktreeError> {
    let temp = tempfile::tempdir()?;
    let index = temp.path().join("index");
    let original = git(dir, &["rev-parse", "--path-format=absolute", "--git-path", "index"])?;
    let with_index = || {
        let mut cmd = git_command();
        cmd.current_dir(dir).env("GIT_INDEX_FILE", &index);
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
            "此候选包含非 UTF-8 路径，无法选择更改",
            "No se pueden seleccionar cambios de este candidato porque una ruta no es UTF-8",
            "Não é possível selecionar alterações deste candidato porque um caminho não é UTF-8",
            "Impossible de sélectionner les modifications de ce candidat car un chemin n'est pas en UTF-8",
            "이 후보 항목에서 변경 사항을 선택할 수 없습니다. 왜냐하면 경로가 UTF-8 형식이 아니기 때문입니다.",
            "Не возможно выбрать изменения этого кандидата, поскольку путь не соответствует стандарту UTF-8."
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
            "候选的更改已更新，请重新加载文件并选择",
            "El candidato cambió. Recarga sus archivos y vuelve a hacer la selección",
            "O candidato mudou. Recarregue seus arquivos e faça a seleção novamente",
            "Le candidat a changé. Rechargez ses fichiers et refaites la sélection",
            "후보가 변경되었습니다. 파일을 다시 로드하고, 다시 선택을 해야 합니다.",
            "Кандидат изменил свои данные. Необходимо снова загрузить его файлы и произвести выбор."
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
