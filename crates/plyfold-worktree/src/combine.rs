//! Composition of comparison candidates using disposable indexes and a fresh worktree: whole files or single hunks
//! from one candidate on top of another, with what each file shares with the base candidate and a conflict preview.

use std::collections::HashSet;
use std::io::Write;
use std::path::Path;
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::{Worktree, WorktreeError, git, git_in, verify};

#[derive(Serialize)]
pub struct Selection {
    pub tree: String,
    pub files: Vec<String>,
}

/// A file's patch above this many bytes is offered whole, without its hunks
const MAX_HUNK_PATCH: usize = 256 * 1024;

/// One hunk of a source candidate's change to a file, as `git diff` prints it
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Hunk {
    /// The `@@ -a,b +c,d @@ context` line
    pub header: String,
    /// The hunk's lines with their ` `, `+`, `-` or `\` prefix
    pub lines: Vec<String>,
    pub added: u32,
    pub removed: u32,
}

/// How a file the source changed stands in the base candidate
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Relation {
    /// The base candidate has the same content: nothing to take
    Same,
    /// The base candidate left the file as it started, so the source's change applies as it is
    BaseUntouched,
    /// Both candidates changed the file, differently: taking the source's change may conflict
    BothChanged,
}

#[derive(Serialize, Clone, Debug)]
pub struct FileChange {
    pub path: String,
    /// `added`, `modified` or `deleted`
    pub status: &'static str,
    pub binary: bool,
    pub relation: Relation,
    /// Empty for a binary file or a patch too large to split: the file is taken whole
    pub hunks: Vec<Hunk>,
}

/// The source candidate's changes against the base candidate, file by file and hunk by hunk
#[derive(Serialize)]
pub struct Comparison {
    /// The source candidate's tree, to detect a change before combining
    pub tree: String,
    pub files: Vec<FileChange>,
}

/// What to take from one file: all of it (`hunks: None`) or the hunks at these indexes
#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct Pick {
    pub path: String,
    #[serde(default)]
    pub hunks: Option<Vec<usize>>,
}

/// Whether a picked file applies on top of the base candidate
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Outcome {
    pub path: String,
    pub applies: bool,
    /// It would leave conflict markers (rather than not apply at all)
    pub conflict: bool,
    pub message: Option<String>,
}

/// A file's section of a unified diff: the lines before its first hunk, then its hunks
struct Section {
    head: Vec<String>,
    hunks: Vec<Hunk>,
    binary: bool,
    bytes: usize,
}

fn parse_sections(patch: &str) -> Vec<Section> {
    let mut sections: Vec<Section> = Vec::new();
    for line in patch.split_inclusive('\n') {
        let line = line.strip_suffix('\n').unwrap_or(line);
        if line.starts_with("diff --git ") {
            sections.push(Section { head: vec![line.to_owned()], hunks: Vec::new(), binary: false, bytes: 0 });
            continue;
        }
        let Some(section) = sections.last_mut() else { continue };
        section.bytes += line.len() + 1;
        if line.starts_with("@@") && !section.binary {
            section.hunks.push(Hunk { header: line.to_owned(), lines: Vec::new(), added: 0, removed: 0 });
        } else if let Some(hunk) = section.hunks.last_mut() {
            if line.starts_with('+') {
                hunk.added += 1;
            } else if line.starts_with('-') {
                hunk.removed += 1;
            }
            hunk.lines.push(line.to_owned());
        } else {
            if line == "GIT binary patch" || line.starts_with("Binary files ") {
                section.binary = true;
            }
            section.head.push(line.to_owned());
        }
    }
    sections
}

fn status_of(head: &[String]) -> &'static str {
    if head.iter().any(|l| l.starts_with("new file mode")) {
        "added"
    } else if head.iter().any(|l| l.starts_with("deleted file mode")) {
        "deleted"
    } else {
        "modified"
    }
}

fn names(dir: &Path, from: &str, to: &str) -> Result<HashSet<String>, WorktreeError> {
    let raw = output(git_in(dir).args(["diff-tree", "-r", "--no-renames", "--name-only", "-z", from, to]), "diff-tree")?;
    Ok(String::from_utf8_lossy(&raw).split('\0').filter(|p| !p.is_empty()).map(str::to_owned).collect())
}

fn source_patch(source: &Worktree, tree: &str, paths: &[String]) -> Result<String, WorktreeError> {
    let raw = output(
        git_in(&source.path)
            .args([
                "--literal-pathspecs",
                "diff",
                "--binary",
                "--full-index",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                "--submodule=short",
                "--no-color",
                &source.base,
                tree,
                "--",
            ])
            .args(paths),
        "diff selected files",
    )?;
    Ok(String::from_utf8_lossy(&raw).into_owned())
}

/// The source candidate's changes, each file split into hunks and marked by how it stands in the base candidate
pub fn compare(base: &Worktree, source: &Worktree) -> Result<Comparison, WorktreeError> {
    let selection = selection(source)?;
    let base_tree = snapshot(base)?;
    let differs = names(&source.path, &base_tree, &selection.tree)?;
    let base_changed = names(&source.path, &source.base, &base_tree)?;
    let patch = source_patch(source, &selection.tree, &selection.files)?;
    let sections = parse_sections(&patch);
    if sections.len() != selection.files.len() {
        return Err(WorktreeError::Op(format!("git diff listed {} files, expected {}", sections.len(), selection.files.len())));
    }
    let files = selection
        .files
        .into_iter()
        .zip(sections)
        .map(|(path, section)| {
            let relation = if !differs.contains(&path) {
                Relation::Same
            } else if base_changed.contains(&path) {
                Relation::BothChanged
            } else {
                Relation::BaseUntouched
            };
            let whole = section.binary || section.bytes > MAX_HUNK_PATCH;
            FileChange { status: status_of(&section.head), binary: section.binary, relation, hunks: if whole { Vec::new() } else { section.hunks }, path }
        })
        .collect();
    Ok(Comparison { tree: selection.tree, files })
}

/// The patch for the picked files and hunks, in the order git printed them
fn picked_patch(source: &Worktree, expected: &str, picks: &[Pick]) -> Result<Vec<(String, String)>, WorktreeError> {
    let selection = selection(source)?;
    let stale = || {
        WorktreeError::Op(plyfold_i18n::tr!(
            "候補の変更が更新されました。ファイル一覧を再読み込みし、再度選択してください",
            "The candidate changed. Reload its files and make the selection again",
            "候选的更改已更新，请重新加载文件并选择",
            "El candidato cambió. Recarga sus archivos y vuelve a hacer la selección",
            "O candidato mudou. Recarregue seus arquivos e faça a seleção novamente",
            "Le candidat a changé. Rechargez ses fichiers et refaites la sélection",
            "후보가 변경되었습니다. 파일을 다시 로드하고, 다시 선택을 해야 합니다.",
            "Кандидат изменил свои данные. Необходимо снова загрузить его файлы и произвести выбор."
        ))
    };
    let picks: Vec<&Pick> = picks.iter().filter(|p| p.hunks.as_ref().is_none_or(|h| !h.is_empty())).collect();
    if picks.is_empty() || selection.tree != expected || picks.iter().any(|p| !selection.files.contains(&p.path)) {
        return Err(stale());
    }
    let paths: Vec<String> = selection.files.iter().filter(|f| picks.iter().any(|p| &p.path == *f)).cloned().collect();
    let sections = parse_sections(&source_patch(source, &selection.tree, &paths)?);
    if sections.len() != paths.len() {
        return Err(stale());
    }
    let mut out = Vec::new();
    for (path, section) in paths.into_iter().zip(sections) {
        let pick = picks.iter().find(|p| p.path == path).ok_or_else(stale)?;
        let whole = section.binary || section.bytes > MAX_HUNK_PATCH;
        let mut text = String::new();
        for line in &section.head {
            text.push_str(line);
            text.push('\n');
        }
        for (i, hunk) in section.hunks.iter().enumerate() {
            let take = match &pick.hunks {
                Some(chosen) if !whole => chosen.contains(&i),
                _ => true,
            };
            if take {
                text.push_str(&hunk.header);
                text.push('\n');
                for line in &hunk.lines {
                    text.push_str(line);
                    text.push('\n');
                }
            }
        }
        if let Some(chosen) = &pick.hunks
            && !whole
            && chosen.iter().any(|&i| i >= section.hunks.len())
        {
            return Err(stale());
        }
        out.push((path, text));
    }
    Ok(out)
}

/// Try the picked changes on a throwaway copy of the base candidate's index, file by file
pub fn preview(base: &Worktree, source: &Worktree, expected: &str, picks: &[Pick]) -> Result<Vec<Outcome>, WorktreeError> {
    let patches = picked_patch(source, expected, picks)?;
    let base_tree = snapshot(base)?;
    let temp = tempfile::tempdir()?;
    let index = temp.path().join("index");
    let with_index = || {
        let mut cmd = git_in(&base.path);
        cmd.env("GIT_INDEX_FILE", &index);
        cmd
    };
    output(with_index().args(["read-tree", &base_tree]), "read-tree")?;
    let mut outcomes = Vec::new();
    for (path, text) in patches {
        let file = temp.path().join("patch");
        std::fs::write(&file, text.as_bytes())?;
        let out = with_index().args(["apply", "--cached", "--3way", "--recount", "--whitespace=nowarn", "--"]).arg(&file).output()?;
        let unmerged = output(with_index().args(["--literal-pathspecs", "ls-files", "-u", "--"]).arg(&path), "ls-files")?;
        let conflict = !unmerged.is_empty();
        let message = (!out.status.success() && !conflict).then(|| String::from_utf8_lossy(&out.stderr).trim().to_owned());
        outcomes.push(Outcome { path, applies: out.status.success(), conflict, message });
    }
    Ok(outcomes)
}

/// Prepare a combined result from picked files and hunks, without modifying the candidates' indexes, branches or
/// files. The caller owns the fresh worktree and removes it on error.
pub fn apply_picks(base: &Worktree, source: &Worktree, expected: &str, picks: &[Pick], result: &Worktree) -> Result<(), WorktreeError> {
    let patches = picked_patch(source, expected, picks)?;
    let base_tree = snapshot(base)?;
    let mut input = tempfile::NamedTempFile::new()?;
    for (_, text) in &patches {
        input.write_all(text.as_bytes())?;
    }
    input.flush()?;
    verify(result)?;
    git(&result.path, &["read-tree", "--reset", "-u", &base_tree])?;
    output(git_in(&result.path).args(["apply", "--3way", "--index", "--recount", "--whitespace=nowarn", "--"]).arg(input.path()), "apply selected changes")?;
    Ok(())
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
        let mut cmd = git_in(dir);
        cmd.env("GIT_INDEX_FILE", &index);
        cmd
    };
    let original = Path::new(original.trim_end_matches(['\r', '\n']));
    // Read before the copy: an older time only makes git look at more files
    let written = std::fs::metadata(original).and_then(|m| m.modified());
    match std::fs::copy(original, &index) {
        // Git reads a file again when it is not older than the index, as it may have changed in the same instant.
        // A copy that looks newer would hide such a change
        Ok(_) => std::fs::File::options().write(true).open(&index)?.set_modified(written?)?,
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
    let raw = output(git_in(&wt.path).args(["diff-tree", "-r", "--no-renames", "--name-only", "-z", &wt.base, &tree]), "diff-tree")?;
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

/// Prepare a combined result from whole files, without modifying the candidates' indexes, branches or files.
/// The caller owns the fresh worktree and removes it on error.
pub fn apply(base: &Worktree, source: &Worktree, expected: &str, paths: &[String], result: &Worktree) -> Result<(), WorktreeError> {
    let picks: Vec<Pick> = paths.iter().map(|path| Pick { path: path.clone(), hunks: None }).collect();
    apply_picks(base, source, expected, &picks, result)
}
