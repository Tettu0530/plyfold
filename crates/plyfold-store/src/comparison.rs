//! Comparisons: sessions started together from one prompt, their verification results, and the record kept once
//! one run was taken

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::{Store, StoreError, now_ms};

/// One run of a recorded comparison: a snapshot of its numbers, kept after its session is deleted
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ComparisonRun {
    pub session_id: String,
    pub profile: String,
    pub agent: String,
    pub branch: String,
    pub elapsed_ms: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens_available: Option<bool>,
    pub cost_amount: Option<f64>,
    pub cost_currency: Option<String>,
    pub files: i64,
    pub added: i64,
    pub removed: i64,
    /// None for older records, which kept counts without recording whether the diff could be read
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff_available: Option<bool>,
    /// How the verification commands went in this run's worktree (empty when none were run)
    pub checks: Vec<CheckRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_revision: Option<String>,
}

/// One verification command's outcome, kept with the comparison. Passing is evidence, not a verdict on quality
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct CheckRecord {
    pub command: String,
    /// "passed", "failed", "timeout", "interrupted", "not_run", "queued" (waiting for a slot) or "canceled" (stopped before it started)
    pub status: String,
    pub exit_code: Option<i32>,
    pub duration_ms: i64,
    /// The end of what it printed (the start is dropped when it was long)
    pub output: String,
    pub truncated: bool,
    /// What a plugin report read from it (counts and failures), when a plugin reads this command
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<serde_json::Value>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CandidateChecks {
    pub revision: String,
    pub results: Vec<CheckRecord>,
}

impl Store {
    pub fn save_candidate_checks(&self, id: &str, checks: &CandidateChecks) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO candidate_checks (session_id, revision, results) VALUES (?1, ?2, ?3)
             ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision, results = excluded.results",
            params![id, checks.revision, serde_json::to_string(&checks.results)?],
        )?;
        Ok(())
    }

    pub fn candidate_checks(&self, id: &str) -> Result<Option<CandidateChecks>, StoreError> {
        let conn = self.read_conn();
        let row: Option<(String, String)> = conn
            .prepare_cached("SELECT revision, results FROM candidate_checks WHERE session_id = ?1")?
            .query_row([id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((revision, results)) = row else { return Ok(None) };
        Ok(Some(CandidateChecks { revision, results: serde_json::from_str(&results)? }))
    }

    pub fn save_candidate_review_revision(&self, id: &str, revision: &str) -> Result<(), StoreError> {
        self.conn
            .lock()
            .unwrap()
            .prepare_cached("INSERT INTO candidate_review_revisions (session_id, revision) VALUES (?1, ?2)")?
            .execute(params![id, revision])?;
        Ok(())
    }

    pub fn candidate_review_revisions(&self, id: &str) -> Result<std::collections::HashMap<String, String>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn
            .prepare_cached("SELECT r.session_id, r.revision FROM candidate_review_revisions r JOIN sessions s ON s.id = r.session_id WHERE s.side_of = ?1")?;
        Ok(stmt.query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?)
    }
}

/// A comparison (sessions started together from one prompt) once one of its runs was taken
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ComparisonRecord {
    pub run_group: String,
    pub repo_path: Option<String>,
    pub title: String,
    /// What every run was asked
    pub instruction: String,
    /// When it was recorded (0 on the way in: the store fills in the time)
    pub recorded_at: i64,
    /// The session id of the run that was taken
    pub taken_session: Option<String>,
    pub taken_reason: Option<String>,
    /// The session that judged it, and the session id of the run it named
    pub verdict_session: Option<String>,
    pub verdict_run: Option<String>,
    pub runs: Vec<ComparisonRun>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComparisonOutcome {
    Passed,
    Failed,
    Incomplete,
    Unverified,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct ComparisonFilter {
    pub repo: Option<String>,
    pub profile: Option<String>,
    pub outcome: Option<ComparisonOutcome>,
    pub offset: usize,
}

#[derive(Serialize)]
pub struct ComparisonHistory {
    pub records: Vec<ComparisonRecord>,
    pub repositories: Vec<String>,
    pub profiles: Vec<String>,
    pub has_more: bool,
}

pub(crate) fn comparison_outcome(record: &ComparisonRecord) -> ComparisonOutcome {
    let Some(run) = record.runs.iter().find(|run| Some(run.session_id.as_str()) == record.taken_session.as_deref()) else {
        return ComparisonOutcome::Unverified;
    };
    if run.checks.is_empty() {
        ComparisonOutcome::Unverified
    } else if run.checks.iter().any(|check| check.status == "failed") {
        ComparisonOutcome::Failed
    } else if run.checks.iter().all(|check| check.status == "passed") {
        ComparisonOutcome::Passed
    } else {
        ComparisonOutcome::Incomplete
    }
}

fn row_to_comparison(r: &rusqlite::Row) -> rusqlite::Result<ComparisonRecord> {
    let runs: String = r.get(9)?;
    Ok(ComparisonRecord {
        run_group: r.get(0)?,
        repo_path: r.get(1)?,
        title: r.get(2)?,
        instruction: r.get(3)?,
        recorded_at: r.get(4)?,
        taken_session: r.get(5)?,
        taken_reason: r.get(6)?,
        verdict_session: r.get(7)?,
        verdict_run: r.get(8)?,
        // Older runs lack some fields. An unreadable runs list still leaves the comparison record accessible.
        runs: serde_json::from_str(&runs).unwrap_or_default(),
    })
}

/// The query `row_to_comparison` reads, newest first
macro_rules! comparison_rows {
    ($($filter:literal)?) => {
        concat!("SELECT run_group, repo_path, title, instruction, recorded_at, taken_session, taken_reason, verdict_session, verdict_run, runs FROM comparisons", $(" ", $filter,)? " ORDER BY recorded_at DESC, run_group")
    };
}
const COMPARISON_ROWS_ALL: &str = comparison_rows!();
const COMPARISON_ROWS_REPO: &str = comparison_rows!("WHERE repo_path = ?1");
const COMPARISON_ROWS_ALL_LIMIT: &str = concat!(comparison_rows!(), " LIMIT ?1");
const COMPARISON_ROWS_REPO_LIMIT: &str = concat!(comparison_rows!("WHERE repo_path = ?1"), " LIMIT ?2");

impl Store {
    /// Keep (or update) the record of a comparison. The first time it is recorded sets its time
    pub fn save_comparison(&self, rec: &ComparisonRecord) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let at = if rec.recorded_at > 0 { rec.recorded_at } else { now_ms() };
        let runs = serde_json::to_string(&rec.runs).expect("runs serialize");
        conn.prepare_cached(
            "INSERT INTO comparisons (run_group, repo_path, title, instruction, recorded_at, taken_session, taken_reason, verdict_session, verdict_run, runs)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(run_group) DO UPDATE SET repo_path=excluded.repo_path, title=excluded.title, instruction=excluded.instruction,
               taken_session=excluded.taken_session, taken_reason=CASE
                 WHEN comparisons.taken_session IS excluded.taken_session THEN coalesce(excluded.taken_reason, comparisons.taken_reason)
                 ELSE excluded.taken_reason END,
               verdict_session=excluded.verdict_session, verdict_run=excluded.verdict_run, runs=excluded.runs",
        )?
        .execute(params![
            rec.run_group,
            rec.repo_path,
            rec.title,
            rec.instruction,
            at,
            rec.taken_session,
            rec.taken_reason.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            rec.verdict_session,
            rec.verdict_run,
            runs
        ])?;
        Ok(())
    }

    /// Recorded comparisons, newest first. With `repo`, only that repository's
    pub fn list_comparisons(&self, repo: Option<&str>, limit: usize) -> Result<Vec<ComparisonRecord>, StoreError> {
        let conn = self.read_conn();
        let rows = match repo {
            Some(repo) => {
                conn.prepare_cached(COMPARISON_ROWS_REPO_LIMIT)?.query_map(params![repo, limit as i64], row_to_comparison)?.collect::<Result<Vec<_>, _>>()?
            }
            None => conn.prepare_cached(COMPARISON_ROWS_ALL_LIMIT)?.query_map(params![limit as i64], row_to_comparison)?.collect::<Result<Vec<_>, _>>()?,
        };
        Ok(rows)
    }

    pub fn comparison_history(&self, filter: &ComparisonFilter, limit: usize) -> Result<ComparisonHistory, StoreError> {
        let conn = self.read_conn();
        let repositories = conn
            .prepare_cached("SELECT DISTINCT repo_path FROM comparisons WHERE repo_path IS NOT NULL ORDER BY repo_path")?
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let profiles = conn
            .prepare_cached(
                "SELECT DISTINCT CASE WHEN type = 'object' THEN value ->> '$.profile' END AS profile FROM comparisons, json_each(
                CASE WHEN json_valid(runs) THEN runs ELSE '[]' END)
             WHERE typeof(profile) = 'text' AND profile != '' ORDER BY profile",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut stmt = match filter.repo {
            Some(_) => conn.prepare_cached(COMPARISON_ROWS_REPO)?,
            None => conn.prepare_cached(COMPARISON_ROWS_ALL)?,
        };
        let mut rows = match filter.repo.as_deref() {
            Some(repo) => stmt.query(params![repo])?,
            None => stmt.query([])?,
        };
        let mut records = Vec::new();
        let mut skipped = 0;
        while let Some(row) = rows.next()? {
            let record = row_to_comparison(row)?;
            if filter.profile.as_ref().is_some_and(|profile| !record.runs.iter().any(|run| &run.profile == profile))
                || filter.outcome.is_some_and(|outcome| comparison_outcome(&record) != outcome)
            {
                continue;
            }
            if skipped < filter.offset {
                skipped += 1;
                continue;
            }
            if records.len() == limit {
                return Ok(ComparisonHistory { records, repositories, profiles, has_more: true });
            }
            records.push(record);
        }
        Ok(ComparisonHistory { records, repositories, profiles, has_more: false })
    }

    pub fn set_comparison_reason(&self, group: &str, reason: &str) -> Result<(), StoreError> {
        let reason = Some(reason.trim()).filter(|reason| !reason.is_empty());
        let conn = self.conn.lock().unwrap();
        let updated = conn.prepare_cached("UPDATE comparisons SET taken_reason=?2 WHERE run_group=?1")?.execute(params![group, reason])?;
        if updated == 0 {
            return Err(StoreError::ComparisonNotFound);
        }
        Ok(())
    }

    pub fn delete_comparison(&self, run_group: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached("DELETE FROM comparisons WHERE run_group = ?1")?.execute(params![run_group])?;
        Ok(())
    }
}
