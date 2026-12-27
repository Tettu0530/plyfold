//! Repositories git may run in: the ones the person trusted, and the ones a session was started in

use rusqlite::params;

use crate::{Store, StoreError, now_ms};

impl Store {
    pub fn is_repo_trusted(&self, path: &str) -> Result<bool, StoreError> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM trusted_repos WHERE path = ?1 AND unresolved = 0)", params![path], |r| r.get(0))?)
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
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT path FROM trusted_repos WHERE unresolved = 1")?;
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
