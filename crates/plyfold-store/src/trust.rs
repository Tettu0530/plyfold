//! Repositories git may run in: the ones the person trusted, and the ones a session was started in

use rusqlite::{OptionalExtension, params};

use crate::{Store, StoreError, now_ms};

/// A repository to trust, by its folder, and which git directory it had then (see plyfold_worktree::trust::identity)
pub type Trusted = (String, Option<String>);

impl Store {
    pub fn is_repo_trusted(&self, path: &str) -> Result<bool, StoreError> {
        Ok(self.trusted_repo(path)?.is_some())
    }

    /// The git directory a trusted repository had, if that is known. None: it is not trusted
    pub fn trusted_repo(&self, path: &str) -> Result<Option<Option<String>>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT git_dir FROM trusted_repos WHERE path = ?1 AND unresolved = 0")?;
        Ok(stmt.query_row(params![path], |r| r.get(0)).optional()?)
    }

    pub fn trust_repos(&self, repos: &[Trusted]) -> Result<(), StoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for (path, git_dir) in repos {
            tx.execute(
                "INSERT INTO trusted_repos (path, trusted_at, git_dir) VALUES (?1, ?2, ?3)
                     ON CONFLICT(path) DO UPDATE SET unresolved = 0, git_dir = excluded.git_dir",
                params![path, now_ms(), git_dir],
            )?;
        }
        Ok(tx.commit()?)
    }

    /// Folders sessions worked in before repositories were trusted, whose main repository is not known yet
    pub fn unresolved_trusted_repos(&self) -> Result<Vec<String>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT path FROM trusted_repos WHERE unresolved = 1")?;
        let paths = stmt.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?;
        Ok(paths)
    }

    /// Trust `repos`, what the unresolved `folder` turned out to belong to, in its place
    pub fn resolve_trusted_repo(&self, folder: &str, repos: &[Trusted]) -> Result<(), StoreError> {
        self.trust_repos(repos)?;
        self.conn.lock().unwrap().execute("DELETE FROM trusted_repos WHERE path = ?1 AND unresolved = 1", params![folder])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::Store;

    #[test]
    fn is_repo_trusted_reads_without_acquiring_the_write_connection() {
        let dir = std::env::temp_dir().join(format!("plyfold-trust-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("trust.db")).unwrap();
        store.trust_repos(&[("/repo/a".into(), None)]).unwrap();
        // Hold the write lock while checking trust: read_conn() must succeed immediately in WAL mode
        {
            let _write_guard = store.conn.lock().unwrap();
            assert!(store.is_repo_trusted("/repo/a").unwrap());
            assert!(!store.is_repo_trusted("/repo/b").unwrap());
            assert!(store.unresolved_trusted_repos().unwrap().is_empty());
        }
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
