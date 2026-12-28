//! Repositories git may run in: the ones the person trusted, and the ones a session was started in

use rusqlite::params;

use crate::{Store, StoreError, now_ms};

impl Store {
    pub fn is_repo_trusted(&self, path: &str) -> Result<bool, StoreError> {
        let conn = self.read_conn();
        Ok(conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM trusted_repos WHERE path = ?1 AND unresolved = 0)")?.query_row(params![path], |r| r.get(0))?)
    }

    pub fn trust_repos(&self, paths: &[String]) -> Result<(), StoreError> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for path in paths {
            tx.execute("INSERT INTO trusted_repos (path, trusted_at) VALUES (?1, ?2) ON CONFLICT(path) DO UPDATE SET unresolved = 0", params![path, now_ms()])?;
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
    pub fn resolve_trusted_repo(&self, folder: &str, repos: &[String]) -> Result<(), StoreError> {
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
        store.trust_repos(&["/repo/a".into()]).unwrap();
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
