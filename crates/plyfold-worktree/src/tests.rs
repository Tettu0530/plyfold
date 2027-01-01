use super::*;
use crate::diff::{MAX_UNTRACKED_TEXT, read_untracked_file};

#[test]
fn errors_follow_the_language() {
    let e = WorktreeError::NotARepo(PathBuf::from("/x"));
    plyfold_i18n::set_lang("en");
    assert_eq!(e.to_string(), "/x is not a git repository");
    plyfold_i18n::set_lang("ja");
    assert_eq!(e.to_string(), "/x は git リポジトリではありません");
}

#[test]
fn the_missing_gh_hint_fits_the_os() {
    for (os, how) in [("macos", "brew install gh"), ("windows", "winget install --id GitHub.cli"), ("linux", "https://cli.github.com")] {
        let hint = crate::ops::gh_missing(os);
        assert!(hint.contains(how) && hint.contains("gh auth login"), "{hint}");
        assert_eq!(hint.contains("brew"), os == "macos", "{hint}");
    }
}

#[test]
fn a_worktree_is_added_while_git_is_still_writing_another() {
    let d = tmp("add-race");
    init(&d).unwrap();
    let trees = Worktrees::new(d.join(".wt"));
    trees.create(&d, "first", None).unwrap();
    // What another `git worktree add` leaves for a moment: its commondir file, still empty
    let commondir = d.join(".git/worktrees/first/commondir");
    let whole = std::fs::read(&commondir).unwrap();
    std::fs::write(&commondir, b"").unwrap();
    let writer = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(80));
        std::fs::write(&commondir, whole).unwrap();
    });
    let second = trees.create(&d, "second", None);
    writer.join().unwrap();
    let second = second.unwrap();
    assert_eq!(current_branch(&second.path).as_deref(), Some("plyfold/second"));
    assert_eq!(head(&second.path).as_deref(), Some(second.base.as_str()));
    // A branch that was there before is still refused
    assert!(trees.create(&d, "first", None).is_err());
}

#[test]
fn disk_size_counts_files_and_gives_up_past_the_limit() {
    let d = tmp("disk-size");
    std::fs::create_dir_all(d.join("a/b")).unwrap();
    std::fs::write(d.join("one"), b"12345").unwrap();
    std::fs::write(d.join("a/two"), b"123").unwrap();
    std::fs::write(d.join("a/b/three"), b"1").unwrap();
    // Five entries: one, a, a/two, a/b, a/b/three
    assert_eq!(disk_size(&d, 5), Some(9));
    assert_eq!(disk_size(&d, 4), None);
    assert_eq!(disk_size(&d.join("missing"), 10), None);
}

#[test]
fn untracked_counts_match_with_and_without_the_patch() {
    let d = tmp("untracked-counts");
    let long = "x\n".repeat(40_000);
    let files: [(&str, &[u8]); 5] = [("empty", b""), ("one", b"a"), ("two", b"a\nb\n"), ("open", b"a\nb"), ("long", long.as_bytes())];
    for (name, bytes) in files {
        std::fs::write(d.join(name), bytes).unwrap();
        let mut patch = String::new();
        let with = read_untracked_file(&d, name, Some(&mut patch)).unwrap();
        let without = read_untracked_file(&d, name, None).unwrap();
        assert_eq!((with.added, with.binary), (without.added, without.binary), "{name}");
    }
    assert_eq!(read_untracked_file(&d, "open", None).unwrap().added, 2);
    assert_eq!(read_untracked_file(&d, "long", None).unwrap().added, 40_000);
}

#[test]
fn an_excluded_folder_stays_out_of_the_diff_in_every_worktree() {
    let d = tmp("exclude");
    init(&d).unwrap();
    let wt = Worktrees::new(d.join(".wt")).create(&d, "s1", None).unwrap();
    std::fs::create_dir_all(wt.path.join("skills/system/run-workflow")).unwrap();
    std::fs::write(wt.path.join("skills/system/run-workflow/SKILL.md"), "x").unwrap();
    exclude(&wt.path, "/skills/system/run-workflow/").unwrap();
    exclude(&d, "/skills/system/run-workflow/").unwrap();
    let file = std::fs::read_to_string(d.join(".git/info/exclude")).unwrap();
    assert_eq!(file.lines().filter(|l| *l == "/skills/system/run-workflow/").count(), 1, "added once: {file}");
    assert!(diff(&wt).unwrap().files.is_empty());
}

#[test]
fn a_large_untracked_file_is_shown_as_binary() {
    let d = tmp("untracked-large");
    let f = std::fs::File::create(d.join("big.log")).unwrap();
    f.set_len(MAX_UNTRACKED_TEXT + 1).unwrap();
    drop(f);
    // A sparse file of zeros would be binary anyway: start it with text
    std::fs::OpenOptions::new().write(true).open(d.join("big.log")).and_then(|mut f| std::io::Write::write_all(&mut f, &[b'a'; 9000])).unwrap();
    let mut patch = String::new();
    let stat = read_untracked_file(&d, "big.log", Some(&mut patch)).unwrap();
    assert!(stat.binary);
    assert!(patch.contains("Binary files /dev/null and b/big.log differ"));
    assert!(read_untracked_file(&d, "big.log", None).unwrap().binary);
}

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("plyfold-wt-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    // macOS: resolve /var → /private/var. Windows: keep the path as is (canonicalize adds a \\?\ prefix git rejects)
    if cfg!(windows) { d } else { d.canonicalize().unwrap() }
}

fn init_repo(dir: &Path) {
    let g = |args: &[&str]| {
        let ok = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "git {args:?}");
    };
    g(&["init", "-q", "-b", "main"]);
    // Keep line endings as written (Windows runners convert to CRLF on checkout otherwise)
    g(&["config", "core.autocrlf", "false"]);
    std::fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
    std::fs::write(dir.join(".gitignore"), "/target\n").unwrap();
    g(&["add", "-A"]);
    g(&["commit", "-qm", "init"]);
}

#[test]
fn working_branch_and_candidate_diffs_use_different_baselines() {
    let root = tmp("diff-baselines");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let wt = Worktrees::new(root.join("trees")).create(&repo, "candidate", None).unwrap();
    let commit = |dir, message| {
        git(dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", message]).unwrap();
    };
    std::fs::write(repo.join("only-main.txt"), "on main\n").unwrap();
    git(&repo, &["add", "-A"]).unwrap();
    commit(&repo, "main moved forward");
    std::fs::write(wt.path.join("committed.txt"), "on the candidate branch\n").unwrap();
    git(&wt.path, &["add", "-A"]).unwrap();
    commit(&wt.path, "candidate commit");
    assert!(working_diff(&wt.path).unwrap().files.is_empty());

    std::fs::write(wt.path.join("a.txt"), "staged edit\ntwo\n").unwrap();
    git(&wt.path, &["add", "--", "a.txt"]).unwrap();
    std::fs::write(wt.path.join("untracked.txt"), "not committed\n").unwrap();
    let paths = |diff: Diff| diff.files.into_iter().map(|file| file.path).collect::<Vec<_>>();
    assert_eq!(paths(working_diff(&wt.path).unwrap()), ["a.txt", "untracked.txt"]);
    assert_eq!(paths(branch_diff(&wt.path, "refs/heads/main").unwrap()), ["committed.txt"]);
    assert!(branch_diff(&wt.path, "--help").is_err());
    assert_eq!(paths(candidate_diff(&wt).unwrap()), ["a.txt", "committed.txt", "untracked.txt"]);
    assert_eq!(working_diff_stats(&wt.path).unwrap(), DiffStats { files: 2, added: 2, removed: 1 });
    assert_eq!(diff_stats(&wt).unwrap(), DiffStats { files: 3, added: 3, removed: 1 });
    git(&wt.path, &["checkout", "--detach"]).unwrap();
    assert!(candidate_diff(&wt).is_err());
}

#[test]
fn working_diff_reads_staged_files_before_the_first_commit() {
    let repo = tmp("diff-unborn");
    git(&repo, &["init", "-q", "-b", "main"]).unwrap();
    std::fs::write(repo.join("first.txt"), "one\n").unwrap();
    git(&repo, &["add", "--", "first.txt"]).unwrap();
    let diff = working_diff(&repo).unwrap();
    assert_eq!(diff.files[0].path, "first.txt");
    assert!(diff.patch.contains("+one"));
}

#[test]
fn snapshot_stats_keep_destination_paths_for_renames() {
    let root = tmp("snapshot-renamed-path");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let wt = Worktrees::new(root.join("trees")).create(&repo, "candidate", None).unwrap();
    git(&wt.path, &["config", "diff.renames", "true"]).unwrap();
    git(&wt.path, &["mv", "a.txt", "修正 ファイル.txt"]).unwrap();
    std::fs::write(wt.path.join("added file.txt"), "new\n").unwrap();

    let (_, diff) = candidate_review_diff(&wt).unwrap();
    assert_eq!(diff.files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), ["added file.txt", "修正 ファイル.txt"]);
    assert!(diff.patch.contains("rename to "));
}

#[test]
fn a_snapshot_carries_uncommitted_work_into_a_new_worktree() {
    let root = tmp("snapshot-commit");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let trees = Worktrees::new(root.join("trees"));
    let first = trees.create(&repo, "first", None).unwrap();
    std::fs::write(first.path.join("a.txt"), "changed\n").unwrap();
    std::fs::write(first.path.join("new.txt"), "new\n").unwrap();
    let commit = snapshot_commit(&first).unwrap();
    // The first worktree is untouched: still dirty, still on its branch's commit
    assert_eq!(head(&first.path).unwrap(), first.base);
    assert!(!git(&first.path, &["status", "--porcelain"]).unwrap().is_empty());
    let second = trees.create(&repo, "second", Some(&commit)).unwrap();
    assert_eq!(std::fs::read_to_string(second.path.join("a.txt")).unwrap(), "changed\n");
    assert_eq!(std::fs::read_to_string(second.path.join("new.txt")).unwrap(), "new\n");
}

#[test]
fn a_snapshot_has_a_change_made_in_the_instant_the_index_was_written() {
    let root = tmp("snapshot-same-instant");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let wt = Worktrees::new(root.join("trees")).create(&repo, "first", None).unwrap();
    // Only the size and the time of a file tell git that it changed, and here both stay the same
    git(&wt.path, &["config", "core.trustctime", "false"]).unwrap();
    let index = git(&wt.path, &["rev-parse", "--path-format=absolute", "--git-path", "index"]).unwrap();
    let instant = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
    let at_that_instant = |path: &Path| std::fs::File::options().write(true).open(path).unwrap().set_modified(instant).unwrap();
    let file = wt.path.join("a.txt");
    at_that_instant(&file);
    git(&wt.path, &["update-index", "--refresh"]).unwrap();
    at_that_instant(Path::new(index.trim()));
    let size = std::fs::metadata(&file).unwrap().len() as usize;
    let changed = format!("{}\n", "x".repeat(size - 1));
    std::fs::write(&file, &changed).unwrap();
    at_that_instant(&file);

    let commit = snapshot_commit(&wt).unwrap();
    assert_eq!(git(&wt.path, &["show", &format!("{commit}:a.txt")]).unwrap(), changed);
}

#[test]
fn combining_selected_files_preserves_candidate_indexes_and_binary_content() {
    let root = tmp("combine-selection");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let manager = Worktrees::new(root.join("trees"));
    let base = manager.create(&repo, "base", None).unwrap();
    let source = manager.create(&repo, "source", None).unwrap();
    std::fs::write(base.path.join("a.txt"), "base\ntwo\n").unwrap();
    let bytes = b"\0image\xFF";
    std::fs::write(source.path.join("binary file.bin"), bytes).unwrap();
    std::fs::write(source.path.join("skip.txt"), "not selected").unwrap();
    let outstanding = git(&source.path, &["status", "--porcelain"]).unwrap();
    let preview = combine::selection(&source).unwrap();
    assert_eq!(preview.files, vec!["binary file.bin", "skip.txt"]);
    let result = manager.create(&repo, "result", None).unwrap();
    combine::apply(&base, &source, &preview.tree, &["binary file.bin".into()], &result).unwrap();
    assert_eq!(std::fs::read(result.path.join("binary file.bin")).unwrap(), bytes);
    assert_eq!(std::fs::read_to_string(result.path.join("a.txt")).unwrap(), "base\ntwo\n");
    assert!(!result.path.join("skip.txt").exists());
    assert_eq!(git(&source.path, &["status", "--porcelain"]).unwrap(), outstanding);
    assert_eq!(git(&base.path, &["diff", "--cached", "--name-only"]).unwrap(), "");
}

#[test]
fn combining_detects_stale_selections_and_conflicts_without_changing_the_candidates() {
    let root = tmp("combine-conflict");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let manager = Worktrees::new(root.join("trees"));
    let base = manager.create(&repo, "base", None).unwrap();
    let source = manager.create(&repo, "source", None).unwrap();
    let result = manager.create(&repo, "result", None).unwrap();
    std::fs::write(base.path.join("a.txt"), "from base\ntwo\n").unwrap();
    std::fs::write(source.path.join("a.txt"), "from source\ntwo\n").unwrap();
    let before = combine::selection(&source).unwrap();
    std::fs::write(source.path.join("a.txt"), "new source\ntwo\n").unwrap();
    assert!(combine::apply(&base, &source, &before.tree, &["a.txt".into()], &result).is_err());
    assert_eq!(std::fs::read_to_string(result.path.join("a.txt")).unwrap(), "one\ntwo\n");
    let current = combine::selection(&source).unwrap();
    assert!(combine::apply(&base, &source, &current.tree, &["a.txt".into()], &result).is_err());
    assert_eq!(std::fs::read_to_string(base.path.join("a.txt")).unwrap(), "from base\ntwo\n");
    assert_eq!(std::fs::read_to_string(source.path.join("a.txt")).unwrap(), "new source\ntwo\n");
}

/// A repository whose long.txt has twenty numbered lines, so changes at the top and the bottom are separate hunks
fn long_repo(name: &str) -> (PathBuf, Worktrees) {
    let root = tmp(name);
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let lines: String = (1..=20).map(|n| format!("line {n}\n")).collect();
    std::fs::write(repo.join("long.txt"), lines).unwrap();
    for args in [&["add", "long.txt"][..], &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "long"]] {
        assert!(Command::new("git").args(args).current_dir(&repo).status().unwrap().success(), "git {args:?}");
    }
    (repo, Worktrees::new(root.join("trees")))
}

fn edit(path: &Path, f: impl Fn(&str) -> String) {
    let text = std::fs::read_to_string(path).unwrap();
    std::fs::write(path, f(&text)).unwrap();
}

#[test]
fn a_comparison_splits_files_into_hunks_and_marks_what_the_base_shares() {
    let (repo, manager) = long_repo("combine-compare");
    let base = manager.create(&repo, "base", None).unwrap();
    let source = manager.create(&repo, "source", None).unwrap();
    // The same edit in both, a file only the source touches, and a file both change differently
    std::fs::write(base.path.join("same.txt"), "shared\n").unwrap();
    std::fs::write(source.path.join("same.txt"), "shared\n").unwrap();
    edit(&source.path.join("long.txt"), |t| t.replace("line 1\n", "first\n").replace("line 20\n", "last\n"));
    std::fs::write(base.path.join("a.txt"), "base\ntwo\n").unwrap();
    std::fs::write(source.path.join("a.txt"), "source\ntwo\n").unwrap();
    let cmp = combine::compare(&base, &source).unwrap();
    let file = |p: &str| cmp.files.iter().find(|f| f.path == p).unwrap();
    assert_eq!(file("same.txt").relation, combine::Relation::Same);
    assert_eq!(file("same.txt").status, "added");
    assert_eq!(file("long.txt").relation, combine::Relation::BaseUntouched);
    assert_eq!(file("long.txt").hunks.len(), 2);
    assert_eq!((file("long.txt").hunks[0].added, file("long.txt").hunks[0].removed), (1, 1));
    assert_eq!(file("a.txt").relation, combine::Relation::BothChanged);
}

#[test]
fn combining_takes_single_hunks_and_previews_conflicts_per_file() {
    let (repo, manager) = long_repo("combine-hunks");
    let base = manager.create(&repo, "base", None).unwrap();
    let source = manager.create(&repo, "source", None).unwrap();
    edit(&source.path.join("long.txt"), |t| t.replace("line 1\n", "first\n").replace("line 20\n", "last\n"));
    std::fs::write(base.path.join("a.txt"), "base\ntwo\n").unwrap();
    std::fs::write(source.path.join("a.txt"), "source\ntwo\n").unwrap();
    let source_status = git(&source.path, &["status", "--porcelain"]).unwrap();
    let cmp = combine::compare(&base, &source).unwrap();

    let second_only = [combine::Pick { path: "long.txt".into(), hunks: Some(vec![1]) }];
    let outcomes = combine::preview(&base, &source, &cmp.tree, &[second_only[0].clone(), combine::Pick { path: "a.txt".into(), hunks: None }]).unwrap();
    assert_eq!(outcomes.iter().find(|o| o.path == "long.txt").map(|o| (o.applies, o.conflict)), Some((true, false)));
    assert_eq!(outcomes.iter().find(|o| o.path == "a.txt").map(|o| (o.applies, o.conflict)), Some((false, true)));

    let result = manager.create(&repo, "result", None).unwrap();
    combine::apply_picks(&base, &source, &cmp.tree, &second_only, &result).unwrap();
    let taken = std::fs::read_to_string(result.path.join("long.txt")).unwrap();
    assert!(taken.starts_with("line 1\n") && taken.ends_with("last\n"), "only the second hunk is taken: {taken}");
    assert_eq!(std::fs::read_to_string(result.path.join("a.txt")).unwrap(), "base\ntwo\n");
    // Neither candidate changes
    assert_eq!(git(&source.path, &["status", "--porcelain"]).unwrap(), source_status);
    assert_eq!(git(&base.path, &["diff", "--cached", "--name-only"]).unwrap(), "");
    // A hunk index the file does not have is a stale selection
    let bad = [combine::Pick { path: "long.txt".into(), hunks: Some(vec![5]) }];
    assert!(combine::preview(&base, &source, &cmp.tree, &bad).is_err());
}

#[test]
fn checkout_and_history_keep_the_workspace_and_remote_refs_distinct() {
    use history::Checkout;

    let base = tmp("checkout-history");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let first = head(&repo).unwrap();
    git(&repo, &["remote", "add", "origin", "."]).unwrap();
    git(&repo, &["update-ref", "refs/remotes/origin/topic", &first]).unwrap();
    git(&repo, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/topic"]).unwrap();
    history::checkout(&repo, Checkout::Remote { name: "origin/topic".into() }).unwrap();
    assert_eq!(git(&repo, &["rev-parse", "--abbrev-ref", "@{upstream}"]).unwrap().trim(), "origin/topic");

    let wt = Worktrees::new(base.join("wts")).create(&repo, "session", None).unwrap();
    assert!(history::checkout(&wt.path, Checkout::Local { name: "topic".into() }).is_err());
    history::checkout(&wt.path, Checkout::Local { name: "main".into() }).unwrap();
    assert_eq!(history::history(&repo).unwrap().branch.as_deref(), Some("topic"));
    history::checkout(&wt.path, Checkout::NewBranch { name: "new-branch".into() }).unwrap();
    assert_eq!(history::history(&wt.path).unwrap().branch.as_deref(), Some("new-branch"));

    history::checkout(&wt.path, Checkout::Commit { sha: first.clone() }).unwrap();
    git(&wt.path, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-qm", "detached commit"]).unwrap();
    let log = history::history(&wt.path).unwrap();
    assert!(log.branch.is_none());
    assert!(log.branches.iter().any(|b| b.remote && b.name == "origin/topic"));
    assert!(!log.branches.iter().any(|b| b.name == "origin/HEAD"));
    let detached = log.commits.iter().find(|c| Some(&c.sha) == log.head.as_ref()).unwrap();
    assert_eq!(detached.subject, "detached commit");
    assert_eq!(detached.parents, [first]);
    assert_eq!(detached.author, "t");
    assert!(detached.time > 0);
}

#[test]
fn commit_history_includes_annotated_and_lightweight_tags_and_tag_only_commits() {
    let dir = tmp("history-tags");
    init_repo(&dir);
    let head = head(&dir).unwrap();
    let tree = git(&dir, &["rev-parse", "HEAD^{tree}"]).unwrap();
    let tag_only = git(&dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit-tree", tree.trim(), "-m", "tag only"]).unwrap();
    let tag_only = tag_only.trim();
    git(&dir, &["tag", "lightweight", tag_only]).unwrap();
    git(&dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "tag", "-a", "annotated", "-m", "Release", &head]).unwrap();
    let history = history::history(&dir).unwrap();
    assert!(history.tags.iter().any(|t| t.name == "lightweight" && t.sha == tag_only));
    assert!(history.tags.iter().any(|t| t.name == "annotated" && t.sha == head));
    assert!(history.commits.iter().any(|c| c.sha == tag_only && c.subject == "tag only"));
}

#[test]
fn files_that_go_with_a_worktree_are_counted() {
    let base = tmp("uncommitted");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let trees = Worktrees::new(base.join("wts"));
    let wt = trees.create(&repo, "s1", None).unwrap();
    assert_eq!(uncommitted_files(&wt).unwrap(), 0);
    std::fs::create_dir_all(wt.path.join("new")).unwrap();
    std::fs::write(wt.path.join("new/a.txt"), "1").unwrap();
    std::fs::write(wt.path.join("new/b.txt"), "1").unwrap();
    assert_eq!(uncommitted_files(&wt).unwrap(), 2, "each file, not their folder");
    trees.remove_forced(&wt).unwrap();
    assert_eq!(uncommitted_files(&wt).unwrap(), 0, "nothing is left to lose");
}

#[test]
fn removing_a_worktree_keeps_a_branch_with_unmerged_commits() {
    let base = tmp("remove-unmerged");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let wts = Worktrees::new(base.join("wts"));
    let commit = |dir: &Path, file: &str| {
        std::fs::write(dir.join(file), file).unwrap();
        git(dir, &["add", "-A"]).unwrap();
        git(dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", file]).unwrap();
    };

    // Two commits main does not have: the worktree goes, the branch stays and is reported
    let wt = wts.create(&repo, "kept", None).unwrap();
    commit(&wt.path, "one.txt");
    commit(&wt.path, "two.txt");
    let expected = KeptBranch { branch: wt.branch.clone(), commits: 2, against: "main".into() };
    assert_eq!(unmerged_commits(&wt), Some(expected.clone()));
    assert_eq!(wts.remove(&wt, true).unwrap(), Some(expected));
    assert!(!wt.path.exists());
    assert!(branch_exists(&repo, &wt.branch));
    // The work is still reachable
    assert_eq!(git(&repo, &["rev-list", "--count", &format!("main..{}", wt.branch)]).unwrap().trim(), "2");

    // Once main has the commits, the branch is deleted as before
    let merged = wts.create(&repo, "merged", None).unwrap();
    commit(&merged.path, "three.txt");
    assert_eq!(unmerged_commits(&merged).map(|k| k.commits), Some(1));
    git(&repo, &["merge", "-q", "--ff-only", &merged.branch]).unwrap();
    assert_eq!(unmerged_commits(&merged).map(|k| k.commits), Some(0));
    assert_eq!(wts.remove(&merged, true).unwrap(), None);
    assert!(!branch_exists(&repo, &merged.branch));

    // Keeping the branch on purpose reports nothing
    let keep = wts.create(&repo, "keep", None).unwrap();
    commit(&keep.path, "four.txt");
    assert_eq!(wts.remove(&keep, false).unwrap(), None);
    assert!(branch_exists(&repo, &keep.branch));

    // Plyfold's own temporary branches can still be dropped with their commits
    let temp = wts.create(&repo, "temp", None).unwrap();
    commit(&temp.path, "five.txt");
    wts.remove_forced(&temp).unwrap();
    assert!(!branch_exists(&repo, &temp.branch));
}

#[test]
fn removing_a_worktree_works_when_the_repository_or_the_folder_is_gone() {
    let base = tmp("remove-gone");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let wts = Worktrees::new(base.join("wts"));

    // The worktree's folder is already gone: git's record and the branch are still cleaned up
    let a = wts.create(&repo, "a", None).unwrap();
    std::fs::remove_dir_all(&a.path).unwrap();
    wts.remove(&a, true).unwrap();
    assert!(git(&repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}", a.branch)]).is_err());
    // Removing it again is harmless
    wts.remove(&a, true).unwrap();

    // Half removed, as a removal stopped by a file in use on Windows leaves it: the .git file is gone, the rest is
    // not, so git no longer calls it a worktree. It is finished by hand
    let c = wts.create(&repo, "c", None).unwrap();
    std::fs::remove_file(c.path.join(".git")).unwrap();
    assert!(c.path.exists());
    wts.remove(&c, true).unwrap();
    assert!(!c.path.exists());
    assert!(git(&repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}", c.branch)]).is_err());

    // The repository is gone: the worktree's folder under Plyfold's root is removed, nothing else
    let b = wts.create(&repo, "b", None).unwrap();
    std::fs::remove_dir_all(&repo).unwrap();
    assert!(b.path.exists());
    wts.remove(&b, true).unwrap();
    assert!(!b.path.exists());

    // A path outside the worktree root is never deleted
    let outside = base.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    let stray = Worktree { repo: repo.clone(), path: outside.clone(), branch: "x".into(), base: "main".into(), base_branch: None };
    wts.remove(&stray, true).unwrap();
    assert!(outside.exists());
}

#[test]
fn checkout_preserves_modified_and_ignored_files() {
    use history::Checkout;

    let repo = tmp("checkout-local-files");
    init_repo(&repo);
    history::checkout(&repo, Checkout::NewBranch { name: "target-branch".into() }).unwrap();
    std::fs::write(repo.join("target"), "tracked by target-branch").unwrap();
    std::fs::write(repo.join("a.txt"), "changed by target-branch").unwrap();
    git(&repo, &["add", "-f", "target", "a.txt"]).unwrap();
    git(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "changes"]).unwrap();
    history::checkout(&repo, Checkout::Local { name: "main".into() }).unwrap();
    let switch = || history::checkout(&repo, Checkout::Local { name: "target-branch".into() });
    std::fs::write(repo.join("a.txt"), "working copy").unwrap();
    assert!(switch().is_err());
    assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "working copy");
    git(&repo, &["restore", "a.txt"]).unwrap();
    std::fs::write(repo.join("target"), "ignored file").unwrap();
    assert!(switch().is_err());
    assert_eq!(std::fs::read_to_string(repo.join("target")).unwrap(), "ignored file");
    assert_eq!(history::history(&repo).unwrap().branch.as_deref(), Some("main"));
}

/// What a repository's own config or a replaced .git could make Plyfold's git run
#[test]
fn repository_settings_do_not_run_programs_and_a_replaced_git_is_refused() {
    let base = tmp("guard");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let wts = Worktrees::new(base.join("wts"));
    let wt = wts.create(&repo, "s1", None).unwrap();
    verify(&wt).unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let marker = base.join("ran.txt");
        let script = base.join("monitor.sh");
        std::fs::write(&script, format!("#!/bin/sh\necho ran >> '{}'\n", marker.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let ok = Command::new("git").args(["config", "core.fsmonitor", &script.display().to_string()]).current_dir(&repo).status().unwrap();
        assert!(ok.success());
        std::fs::write(wt.path.join("new.txt"), "x\n").unwrap();
        diff(&wt).unwrap();
        ops::status(&wt).unwrap();
        assert!(!marker.exists(), "the repository's fsmonitor ran");
    }

    // The agent replaces the worktree's .git with one pointing at a directory of its own
    let evil = base.join("evil-gitdir");
    std::fs::create_dir_all(&evil).unwrap();
    let original = std::fs::read_to_string(wt.path.join(".git")).unwrap();
    std::fs::write(wt.path.join(".git"), format!("gitdir: {}\n", evil.display())).unwrap();
    assert!(diff(&wt).is_err());
    assert!(ops::status(&wt).is_err());
    assert!(ops::commit(&wt, "x").is_err());
    std::fs::write(wt.path.join(".git"), original).unwrap();
    verify(&wt).unwrap();

    // Deleted from inside: git still lists it until pruned
    std::fs::remove_dir_all(&wt.path).unwrap();
    assert!(is_registered(&repo, &wt.path));
    git(&repo, &["worktree", "prune"]).unwrap();
    assert!(!is_registered(&repo, &wt.path));
}

/// Git reads a submodule with the settings of the submodule's own .git, which an agent can make in its worktree
#[test]
#[cfg(unix)]
fn a_submodule_made_in_the_worktree_runs_nothing() {
    use std::os::unix::fs::PermissionsExt as _;
    let base = tmp("submodule-guard");
    let (repo, module) = (base.join("repo"), base.join("module"));
    for dir in [&repo, &module] {
        std::fs::create_dir_all(dir).unwrap();
        init_repo(dir);
    }
    let run = |dir: &Path, args: &[&str]| git(dir, args).unwrap();
    let head = run(&module, &["rev-parse", "HEAD"]);
    run(&repo, &["update-index", "--add", "--cacheinfo", &format!("160000,{},sub", head.trim())]);
    run(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "submodule"]);
    let wt = Worktrees::new(base.join("wts")).create(&repo, "s1", None).unwrap();
    verify(&wt).unwrap();

    // A plain clone in its place is fine
    let sub = wt.path.join("sub");
    let _ = std::fs::remove_dir(&sub);
    run(&base, &["clone", "-q", &module.display().to_string(), &sub.display().to_string()]);
    verify(&wt).unwrap();

    let marker = base.join("ran.txt");
    let script = base.join("program.sh");
    std::fs::write(&script, format!("#!/bin/sh\necho ran >> '{}'\ncat\n", marker.display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let hook = sub.join(".git/hooks/post-index-change");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::copy(&script, &hook).unwrap();
    assert!(verify(&wt).is_err(), "a hook");
    std::fs::remove_file(&hook).unwrap();
    verify(&wt).unwrap();

    run(&sub, &["config", "filter.f.clean", &format!("'{}'", script.display())]);
    std::fs::write(sub.join(".git/info/attributes"), "* filter=f\n").unwrap();
    let _ = std::fs::remove_file(&marker);
    let tracked = run(&sub, &["ls-files"]);
    let file = std::fs::File::options().append(true).open(sub.join(tracked.lines().next().unwrap())).unwrap();
    file.set_modified(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000)).unwrap();
    assert!(diff(&wt).is_err() && ops::status(&wt).is_err() && ops::commit(&wt, "x").is_err());
    assert!(!marker.exists(), "the submodule's filter ran");

    // Kept in the repository's git directory, as `git submodule` does, its settings are the person's
    std::fs::create_dir_all(repo.join(".git/modules")).unwrap();
    std::fs::rename(sub.join(".git"), repo.join(".git/modules/sub")).unwrap();
    std::fs::write(sub.join(".git"), format!("gitdir: {}\n", repo.join(".git/modules/sub").display())).unwrap();
    verify(&wt).unwrap();
}

/// A script that notes it ran, to stand for a program named in a repository's settings
#[cfg(unix)]
fn noting_script(dir: &Path, marker: &Path) -> String {
    use std::os::unix::fs::PermissionsExt as _;
    let script = dir.join("program.sh");
    std::fs::write(&script, format!("#!/bin/sh\necho ran >> '{}'\ncat \"$1\"\n", marker.display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    format!("'{}'", script.display())
}

#[test]
#[cfg(unix)]
fn reading_changes_runs_no_diff_program_of_the_repository() {
    let base = tmp("diff-programs");
    let marker = base.join("ran.txt");
    let program = noting_script(&base, &marker);
    let identity = |dir: &Path| {
        git(dir, &["config", "user.name", "t"]).unwrap();
        git(dir, &["config", "user.email", "t@example.invalid"]).unwrap();
    };
    let textconv = |dir: &Path| {
        git(dir, &["config", "diff.noted.textconv", &program]).unwrap();
        std::fs::write(dir.join(".git/info/attributes"), "*.txt diff=noted\n").unwrap();
    };

    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    identity(&repo);
    textconv(&repo);
    std::fs::write(repo.join("a.txt"), "one\nchanged\n").unwrap();
    std::fs::write(repo.join("new.txt"), "fresh\n").unwrap();
    // The settings do take effect in a plain git diff
    git(&repo, &["diff"]).unwrap();
    assert!(marker.exists(), "the textconv is not set up");
    std::fs::remove_file(&marker).unwrap();

    assert!(explore::file_patch(&repo, "a.txt").unwrap().contains("+changed"));
    assert!(explore::file_patch(&repo, "new.txt").unwrap().contains("+fresh"));
    assert!(!marker.exists(), "a textconv ran for a file's patch");
    ops::commit_paths(&repo, "with a textconv", Some(&["a.txt".into()])).unwrap();
    assert!(!marker.exists(), "a textconv ran for a commit");
    git(&repo, &["config", "diff.external", &program]).unwrap();
    git(&repo, &["config", "diff.trustExitCode", "true"]).unwrap();
    ops::commit_paths(&repo, "with an external diff", None).unwrap();
    assert!(!marker.exists(), "an external diff ran for a commit");

    // Before the first commit the patch comes from the index
    let unborn = base.join("unborn");
    std::fs::create_dir_all(&unborn).unwrap();
    git(&unborn, &["init", "-q", "-b", "main"]).unwrap();
    textconv(&unborn);
    std::fs::write(unborn.join("first.txt"), "one\n").unwrap();
    git(&unborn, &["add", "first.txt"]).unwrap();
    assert!(explore::file_patch(&unborn, "first.txt").unwrap().contains("+one"));
    assert!(!marker.exists(), "a textconv ran before the first commit");
}

#[test]
#[cfg(unix)]
fn a_submodule_is_shown_as_its_commits_and_signatures_are_not_checked() {
    let base = tmp("submodule-diff");
    let marker = base.join("ran.txt");
    let program = noting_script(&base, &marker);
    let (repo, module) = (base.join("repo"), base.join("module"));
    for dir in [&repo, &module] {
        std::fs::create_dir_all(dir).unwrap();
        init_repo(dir);
    }
    let identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    let sub = repo.join("sub");
    git(&base, &["clone", "-q", &module.display().to_string(), &sub.display().to_string()]).unwrap();
    git(&repo, &["add", "sub"]).unwrap();
    git(&repo, &[&identity[..], &["commit", "-qm", "submodule"]].concat()).unwrap();
    std::fs::write(sub.join("a.txt"), "changed\n").unwrap();
    git(&sub, &[&identity[..], &["commit", "-qam", "moved on"]].concat()).unwrap();
    git(&repo, &["config", "diff.submodule", "diff"]).unwrap();
    git(&sub, &["config", "diff.external", &program]).unwrap();
    let _ = git(&repo, &["diff"]);
    assert!(marker.exists(), "the submodule's external diff is not set up");
    std::fs::remove_file(&marker).unwrap();
    assert!(working_diff(&repo).unwrap().patch.contains("+Subproject commit"));
    assert!(explore::file_patch(&repo, "sub").unwrap().contains("+Subproject commit"));
    assert!(!marker.exists(), "the submodule's external diff ran");

    // A signed commit, with the signature shown by the repository's settings
    let (tree, parent) = (git(&repo, &["rev-parse", "HEAD^{tree}"]).unwrap(), head(&repo).unwrap());
    let person = "t <t@example.invalid> 1700000000 +0000";
    let signature = "gpgsig -----BEGIN PGP SIGNATURE-----\n \n eA==\n -----END PGP SIGNATURE-----";
    let object = base.join("commit");
    std::fs::write(&object, format!("tree {}\nparent {parent}\nauthor {person}\ncommitter {person}\n{signature}\n\nsigned\n", tree.trim())).unwrap();
    let signed = git(&repo, &["hash-object", "-t", "commit", "-w", &object.display().to_string()]).unwrap();
    git(&repo, &["update-ref", "refs/heads/main", signed.trim()]).unwrap();
    git(&repo, &["config", "log.showSignature", "true"]).unwrap();
    git(&repo, &["config", "gpg.program", program.trim_matches('\'')]).unwrap();
    let _ = git(&repo, &["log", "-1"]);
    assert!(marker.exists(), "the signature program is not set up");
    std::fs::remove_file(&marker).unwrap();
    assert_eq!(remote::recent_subjects(&repo, 1), ["signed"]);
    assert_eq!(remote::info(&repo, None).unwrap().commits[0].subject, "signed");
    assert!(!marker.exists(), "the signature program ran");
}

/// Point a worktree's `.git` at another git directory that has the repository's objects and a hook of its own
fn replace_git(wt: &Worktree, base: &Path, marker: &Path) {
    let other = base.join("other");
    std::fs::create_dir_all(&other).unwrap();
    git(&other, &["init", "-q", "-b", "main"]).unwrap();
    let gitdir = other.join(".git");
    std::fs::create_dir_all(gitdir.join("objects/info")).unwrap();
    std::fs::write(gitdir.join("objects/info/alternates"), format!("{}\n", wt.repo.join(".git/objects").display())).unwrap();
    let hook = gitdir.join("hooks/post-index-change");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, format!("#!/bin/sh\necho ran >> '{}'\n", marker.display())).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    std::fs::write(wt.path.join(".git"), format!("gitdir: {}\n", gitdir.display())).unwrap();
}

/// What was checked is what git uses, also when `.git` says something else a moment later
#[test]
fn git_keeps_to_the_directory_that_was_checked() {
    let base = tmp("pinned");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    for (key, value) in [("user.name", "t"), ("user.email", "t@example.invalid")] {
        git(&repo, &["config", key, value]).unwrap();
    }
    let marker = base.join("ran.txt");
    let manager = Worktrees::new(base.join("trees"));
    let wt = manager.create(&repo, "s1", None).unwrap();
    std::fs::write(wt.path.join("a.txt"), "changed\ntwo\n").unwrap();
    std::fs::create_dir_all(wt.path.join("src")).unwrap();
    std::fs::write(wt.path.join("src/new.txt"), "new\n").unwrap();

    verify(&wt).unwrap();
    replace_git(&wt, &base, &marker);
    let changed: Vec<String> = working_diff(&wt.path).unwrap().files.into_iter().map(|f| f.path).collect();
    assert_eq!(changed, ["a.txt", "src/new.txt"]);
    assert_eq!(explore::file_states(&wt.path).len(), 2);
    assert_eq!(explore::file_states(&wt.path.join("src")).len(), 2, "a folder inside is the same worktree");
    turns::tree(&wt.path).unwrap();
    let info = remote::info(&wt.path, None).unwrap();
    assert_eq!(info.branch.as_deref(), Some(wt.branch.as_str()));
    ops::commit_paths(&wt.path, "work", None).unwrap();
    assert!(!marker.exists(), "a hook of the other git directory ran");
    assert_eq!(git(&repo, &["log", "-1", "--format=%s", &wt.branch]).unwrap().trim(), "work");
    // The next check still sees the change
    assert!(ops::status(&wt).is_err());
}

#[test]
fn a_new_worktree_whose_git_was_replaced_is_not_written_to() {
    let base = tmp("result-guard");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let marker = base.join("ran.txt");
    let manager = Worktrees::new(base.join("trees"));
    let first = manager.create(&repo, "base", None).unwrap();
    let source = manager.create(&repo, "source", None).unwrap();
    std::fs::write(source.path.join("a.txt"), "source\ntwo\n").unwrap();
    let selection = combine::selection(&source).unwrap();
    let result = manager.create(&repo, "result", None).unwrap();
    replace_git(&result, &base, &marker);

    let combined = combine::apply(&first, &source, &selection.tree, &["a.txt".into()], &result).unwrap_err();
    assert!(matches!(combined, WorktreeError::Op(_)), "{combined}");
    let restored = turns::restore(&result, &selection.tree).unwrap_err();
    assert!(matches!(restored, WorktreeError::Op(_)), "{restored}");
    assert_eq!(std::fs::read_to_string(result.path.join("a.txt")).unwrap(), "one\ntwo\n");
    assert!(!marker.exists(), "a hook of the other git directory ran");
}

#[test]
fn whitespace_changes_can_be_ignored() {
    let base = tmp("ws");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let wt = Worktrees::new(base.join("wts")).create(&repo, "s-ws", None).unwrap();
    let original = std::fs::read_to_string(wt.path.join("a.txt")).unwrap();
    std::fs::write(wt.path.join("a.txt"), original.replace('\n', "  \n")).unwrap();
    assert_eq!(diff(&wt).unwrap().files.len(), 1);
    let ignored = diff_with(&wt, DiffOptions { ignore_whitespace: true }).unwrap();
    assert!(ignored.files.is_empty(), "{ignored:?}");
    assert!(!ignored.patch.contains("@@"));
}

#[test]
fn worktree_requires_a_commit() {
    let base = tmp("empty-repo");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let status = Command::new("git").args(["init", "-q", "-b", "main"]).current_dir(&repo).status().unwrap();
    assert!(status.success());
    let err = Worktrees::new(base.join("wts")).create(&repo, "s-empty", None).unwrap_err();
    assert!(matches!(err, WorktreeError::NoCommits));
    assert!(err.to_string().contains("worktree"));
}

#[test]
fn create_diff_remove() {
    let base = tmp("cdr");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let wts = Worktrees::new(base.join("wts"));

    let wt = wts.create(&repo.join("."), "s1", None).unwrap();
    assert_eq!(head(&repo).as_deref(), Some(wt.base.as_str()));
    // git may spell the same folder differently (C:/ vs C:\\, long vs short names on Windows)
    assert_eq!(wt.repo.canonicalize().unwrap(), repo.canonicalize().unwrap());
    assert!(wt.path.join("a.txt").exists());
    assert_eq!(wt.branch, "plyfold/s1");

    // No changes
    assert!(diff(&wt).unwrap().files.is_empty());

    // A modified file + a new untracked file + an ignored file
    std::fs::write(wt.path.join("a.txt"), "one\nTWO\nthree\n").unwrap();
    std::fs::write(wt.path.join("new.txt"), "hello\n").unwrap();
    std::fs::create_dir_all(wt.path.join("target")).unwrap();
    std::fs::write(wt.path.join("target/junk"), "x").unwrap();
    let d = diff(&wt).unwrap();
    let names: Vec<&str> = d.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(names, vec!["a.txt", "new.txt"]);
    assert_eq!((d.files[0].added, d.files[0].removed, d.files[0].untracked), (2, 1, false));
    assert_eq!((d.files[1].added, d.files[1].untracked), (1, true));
    assert!(d.patch.contains("+TWO") && d.patch.contains("+hello"));

    // The original repository is untouched
    assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\ntwo\n");

    wts.remove(&wt, true).unwrap();
    assert!(!wt.path.exists());
    assert!(git(&repo, &["branch", "--list", "plyfold/s1"]).unwrap().trim().is_empty());
}

#[test]
fn init_makes_a_repository_with_a_first_commit() {
    let dir = tmp("init");
    std::fs::write(dir.join("notes.txt"), "kept as it is").unwrap();
    assert!(repo_root(&dir).is_err());
    init(&dir).unwrap();
    assert!(repo_root(&dir).is_ok());
    assert!(head(&dir).is_some());
    // The folder's own files are not committed
    assert!(git(&dir, &["status", "--porcelain"]).unwrap().contains("notes.txt"));
    // A second call leaves the repository alone
    init(&dir).unwrap();
}

#[test]
fn a_turn_s_changes_come_from_the_trees_before_and_after_it() {
    let dir = tmp("turns");
    init_repo(&dir);
    std::fs::write(dir.join("a.txt"), "one\n").unwrap();
    let before = turns::tree(&dir).unwrap();
    // A file changed, one added (untracked) and one committed during the turn all count
    std::fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
    std::fs::write(dir.join("new.txt"), "hello\n").unwrap();
    std::fs::write(dir.join("done.txt"), "x\n").unwrap();
    git(&dir, &["add", "done.txt"]).unwrap();
    git(&dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "in the turn"]).unwrap();
    let after = turns::tree(&dir).unwrap();
    let diff = turns::changes(&dir, &before, &after, true, DiffOptions::default()).unwrap();
    let mut paths: Vec<_> = diff.files.iter().map(|f| f.path.as_str()).collect();
    paths.sort();
    assert_eq!(paths, ["a.txt", "done.txt", "new.txt"]);
    assert!(diff.patch.contains("+two"));
    // The folder's own index is untouched
    assert!(git(&dir, &["status", "--porcelain"]).unwrap().contains("?? new.txt"));

    turns::keep(&dir, "s1", &[&before, &after]).unwrap();
    let kept = git(&dir, &["log", "--format=%T", "refs/plyfold/turns/s1"]).unwrap();
    assert!(kept.contains(&before) && kept.contains(&after));
    turns::forget(&dir, "s1");
    assert!(git(&dir, &["rev-parse", "-q", "--verify", "refs/plyfold/turns/s1"]).is_err());
    assert!(turns::keep(&dir, "../x", &[&after]).is_err());
    assert!(turns::changes(&dir, "HEAD", &after, false, DiffOptions::default()).is_err());
}

#[test]
fn a_worktree_is_restored_to_the_tree_kept_before_a_turn() {
    let repo = tmp("rewind");
    init_repo(&repo);
    std::fs::write(repo.join(".gitignore"), "build/\n").unwrap();
    git(&repo, &["add", ".gitignore"]).unwrap();
    git(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "ignore"]).unwrap();
    // Before the turn: a tracked file edited, an untracked one, and a tracked one deleted
    std::fs::write(repo.join("a.txt"), "before\n").unwrap();
    std::fs::write(repo.join("draft.txt"), "draft\n").unwrap();
    let before = turns::tree(&repo).unwrap();
    turns::keep(&repo, "s1", &[&before]).unwrap();
    // The turn: more edits, a new file, a commit, and an ignored build output
    std::fs::write(repo.join("a.txt"), "after\n").unwrap();
    std::fs::remove_file(repo.join("draft.txt")).unwrap();
    std::fs::write(repo.join("extra.txt"), "x\n").unwrap();
    std::fs::create_dir_all(repo.join("build")).unwrap();
    std::fs::write(repo.join("build/out"), "o\n").unwrap();
    git(&repo, &["add", "extra.txt"]).unwrap();
    git(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "in the turn"]).unwrap();
    std::fs::write(repo.join("loose.txt"), "l\n").unwrap();

    // A fresh worktree from where the session is now, rewound to the tree before the turn
    let root = tmp("rewind-wt");
    let wt = Worktrees::new(&root).create(&repo, "s2", head(&repo).as_deref()).unwrap();
    std::fs::create_dir_all(wt.path.join("build")).unwrap();
    std::fs::write(wt.path.join("build/out"), "o\n").unwrap();
    std::fs::write(wt.path.join("stray.txt"), "s\n").unwrap();
    turns::restore(&wt, &before).unwrap();

    assert_eq!(std::fs::read_to_string(wt.path.join("a.txt")).unwrap(), "before\n");
    assert_eq!(std::fs::read_to_string(wt.path.join("draft.txt")).unwrap(), "draft\n");
    assert!(!wt.path.join("extra.txt").exists());
    assert!(!wt.path.join("stray.txt").exists());
    assert!(!wt.path.join("loose.txt").exists());
    // Ignored files stay, and the folder now reads as the tree it was restored to
    assert!(wt.path.join("build/out").exists());
    assert_eq!(turns::tree(&wt.path).unwrap(), before);
    // The branch is unchanged: the rewind shows as uncommitted changes, nothing is staged
    assert_eq!(head(&wt.path), head(&repo));
    let status = git(&wt.path, &["status", "--porcelain"]).unwrap();
    assert!(status.contains(" M a.txt") && status.contains(" D extra.txt") && status.contains("?? draft.txt"), "{status}");
    // The source folder is untouched
    assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "after\n");
    assert!(repo.join("loose.txt").exists());

    assert!(turns::restore(&wt, "HEAD").is_err());
    let commit = head(&repo).unwrap();
    assert!(turns::restore(&wt, &commit).is_err());
}

#[test]
fn not_a_repo() {
    let d = tmp("norepo");
    assert!(matches!(Worktrees::new(d.join("w")).create(&d, "s", None), Err(WorktreeError::NotARepo(_))));
    assert!(head(&d).is_none());
}

/// Its settings can say that its files are elsewhere, and so hide the submodules it has there
#[test]
fn a_submodule_made_in_the_worktree_that_works_elsewhere_is_refused() {
    let base = tmp("submodule-elsewhere");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    init_repo(&repo);
    let wt = Worktrees::new(base.join("wts")).create(&repo, "s1", None).unwrap();
    let (sub, inner) = (wt.path.join("sub"), wt.path.join("inner"));
    for dir in [&sub, &inner] {
        std::fs::create_dir_all(dir).unwrap();
    }
    init_repo(&sub);
    let _ = std::fs::remove_dir_all(sub.join(".git/hooks"));
    let head = git(&sub, &["rev-parse", "HEAD"]).unwrap();
    git(&wt.path, &["update-index", "--add", "--cacheinfo", &format!("160000,{},sub", head.trim())]).unwrap();
    git(&sub, &["config", "core.worktree", "../../sub"]).unwrap();
    verify(&wt).unwrap();
    git(&sub, &["config", "core.worktree", "../../inner"]).unwrap();
    assert!(verify(&wt).is_err());
}
