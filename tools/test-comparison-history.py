#!/usr/bin/env python3
"""Launch a local desktop test of comparison history with disposable Git repositories."""

import argparse
from contextlib import closing
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "apps" / "desktop"
URL = "http://localhost:1420"
CHECK = "test -s mock-output.txt && printf 'mock-output.txt OK\\n'"


def make_repo(repo):
    repo.mkdir()
    (repo / "README.md").write_text("# Comparison history test\n", encoding="utf-8")
    (repo / ".gitignore").write_text(".plyfold-mock/\n", encoding="utf-8")
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True)
    for setting, value in [
        ("user.name", "Plyfold Test"),
        ("user.email", "plyfold-test@example.invalid"),
        ("commit.gpgsign", "false"),
        ("core.hooksPath", "/dev/null"),
    ]:
        subprocess.run(["git", "config", "--local", setting, value], cwd=repo, check=True)
    subprocess.run(["git", "add", "README.md", ".gitignore"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-qm", "Create test fixture"], cwd=repo, check=True)


def candidate(session_id, profile, status):
    run = {
        "session_id": session_id,
        "profile": profile,
        "agent": "mock",
        "elapsed_ms": 1400,
        "input_tokens": 250,
        "output_tokens": 120,
        "files": 1,
        "added": 3,
        "removed": 1,
    }
    if status:
        passed = status == "passed"
        run["checks"] = [{
            "command": CHECK,
            "status": status,
            "exit_code": 0 if passed else 1,
            "duration_ms": 10,
            "output": "mock-output.txt OK" if passed else "mock-output.txt missing",
        }]
    return run


def prepare(state):
    alpha, beta = state / "history-alpha", state / "history-beta"
    for repo in (alpha, beta):
        make_repo(repo)
    (state / "tmp").mkdir()
    (state / "config.toml").write_text(
        '[agents.mock]\ncommand = "plyfold-mock-agent"\n'
        '[profiles.history-a]\nagent = "mock"\n[profiles.history-b]\nagent = "mock"\n',
        encoding="utf-8",
    )
    (state / "settings.json").write_text(json.dumps({
        "language": "ja",
        "restore_panes": False,
        "cleanup_after_merge": True,
        "notify_turn_end": False,
        "notify_permission": False,
    }), encoding="utf-8")
    (state / "repos.json").write_text(json.dumps({
        str(repo): {"checks": [CHECK], "allow": ["edit"]} for repo in (alpha, beta)
    }), encoding="utf-8")
    data = state / "dev"
    data.mkdir()
    # Use the old schema so the app exercises its normal migration when it opens this database.
    with closing(sqlite3.connect(data / "plyfold.db")) as db, db:
        db.execute("""
            CREATE TABLE comparisons (
                run_group TEXT PRIMARY KEY, repo_path TEXT, title TEXT NOT NULL,
                instruction TEXT NOT NULL, recorded_at INTEGER NOT NULL, taken_session TEXT,
                verdict_session TEXT, verdict_run TEXT, runs TEXT NOT NULL
            )
        """)
        now = time.time_ns() // 1_000_000
        for index, (group, repo, title, selected, runs) in enumerate([
            ("sample-passed", alpha, "サンプル・検証成功", "sample-a",
             [candidate("sample-a", "history-a", "passed"), candidate("sample-b", "history-b", "failed")]),
            ("sample-failed", beta, "サンプル・検証失敗", "sample-d",
             [candidate("sample-c", "history-a", "passed"), candidate("sample-d", "history-b", "failed")]),
            ("sample-legacy", alpha, "サンプル・旧版の未検証履歴", "sample-e",
             [candidate("sample-e", "history-a", None)]),
        ]):
            db.execute(
                """INSERT INTO comparisons (run_group, repo_path, title, instruction, recorded_at, taken_session, runs)
                   VALUES (?, ?, ?, '', ?, ?, ?)""",
                (group, str(repo), title, now - index * 60_000, selected, json.dumps(runs)),
            )


def vite_ready():
    try:
        with urlopen(URL, timeout=1) as response:
            if b'<title>Plyfold</title>' not in response.read():
                raise RuntimeError(f"{URL} is already serving another app.")
            return True
    except URLError:
        return False


def launch(state):
    subprocess.run(["npm", "run", "artifact:prepare", "--", "--dev"], cwd=DESKTOP, check=True)
    subprocess.run(
        ["cargo", "build", "--locked", "-p", "plyfold-desktop", "-p", "plyfold-acp", "--bins"],
        cwd=ROOT, check=True,
    )
    metadata = json.loads(subprocess.check_output(
        ["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"], cwd=ROOT,
    ))
    binaries = Path(metadata["target_directory"]) / "debug"
    env = dict(os.environ, PLYFOLD_TEST_STATE_DIR=str(state), PLYFOLD_DATA_DIR=str(state / "dev"),
               PLYFOLD_MOCK_AGENT=str(binaries / "plyfold-mock-agent"), TMPDIR=str(state / "tmp"))

    vite = None
    try:
        if not vite_ready():
            vite = subprocess.Popen(["node", "node_modules/vite/bin/vite.js"], cwd=DESKTOP)
            deadline = time.monotonic() + 20
            while not vite_ready():
                if vite.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError("Vite could not start. Check that npm dependencies are installed.")
                time.sleep(0.25)
        return subprocess.run([binaries / "plyfold-desktop"], cwd=DESKTOP, env=env).returncode
    finally:
        if vite and vite.poll() is None:
            vite.terminate()
            vite.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reuse", type=Path, help="Reopen a previously prepared fixture directory")
    parser.add_argument("--prepare-only", action="store_true", help="Create the fixture without launching the app")
    args = parser.parse_args()
    if args.reuse:
        state = args.reuse.resolve()
        if not (state / ".plyfold-comparison-fixture").is_file():
            parser.error("--reuse must point to a directory created by this script")
    else:
        state = Path(tempfile.mkdtemp(prefix="plyfold-history-qa-", dir="/tmp")).resolve()
        prepare(state)
        (state / ".plyfold-comparison-fixture").touch()
    print(f"Test state: {state}\nTest repository: {state / 'history-alpha'}", flush=True)
    if args.prepare_only:
        return 0
    with (state / ".plyfold-comparison-fixture").open("r") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            parser.error("This fixture is already open")
        return launch(state)


if __name__ == "__main__":
    raise SystemExit(main())
