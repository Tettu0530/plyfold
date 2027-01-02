//! One Plyfold at a time for a folder of sessions: opening it closes what ran there before, so a second one, whether the
//! app or a server, would take the sessions from the first

use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const FILE: &str = "plyfold.lock";
/// One that is quitting, or starts itself again after an update, is gone this soon
const QUITTING: Duration = Duration::from_secs(5);

/// Another Plyfold has the folder
#[derive(Debug)]
pub struct InUse(PathBuf);

impl std::fmt::Display for InUse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let dir = self.0.display();
        f.write_str(&plyfold_i18n::tr!(
            "このフォルダーは、実行中の別の Plyfold が使用しています: {dir}。先にその Plyfold を終了してください",
            "Another running Plyfold uses this folder: {dir}. Quit that one first",
            "另一个正在运行的 Plyfold 正在使用此文件夹：{dir}。请先退出它",
            "Otro Plyfold en ejecución usa esta carpeta: {dir}. Ciérralo primero",
            "Outro Plyfold em execução usa esta pasta: {dir}. Encerre-o primeiro",
            "Un autre Plyfold en cours d'exécution utilise ce dossier : {dir}. Quittez-le d'abord",
            "실행 중인 다른 Plyfold가 이 폴더를 사용하고 있습니다: {dir}. 먼저 그쪽을 종료하세요",
            "Эту папку использует другой запущенный Plyfold: {dir}. Сначала закройте его"
        ))
    }
}

impl std::error::Error for InUse {}

/// Take the folder for as long as the file is kept. The system lets go of it however the program ends
pub(crate) async fn take(dir: &Path) -> Result<File, Box<dyn std::error::Error>> {
    take_within(dir, QUITTING).await
}

async fn take_within(dir: &Path, wait: Duration) -> Result<File, Box<dyn std::error::Error>> {
    std::fs::create_dir_all(dir)?;
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(dir.join(FILE))?;
    let since = Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(TryLockError::WouldBlock) if since.elapsed() < wait => tokio::time::sleep(Duration::from_millis(100)).await,
            Err(TryLockError::WouldBlock) => return Err(Box::new(InUse(dir.to_path_buf()))),
            // Some network folders cannot lock: better to start there than not at all
            Err(TryLockError::Error(error)) => {
                eprintln!("could not lock {}: {error}", dir.display());
                return Ok(file);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_folder_is_for_one_at_a_time() {
        let dir = tempfile::tempdir().unwrap();
        let first = take_within(dir.path(), Duration::ZERO).await.unwrap();
        let error = take_within(dir.path(), Duration::ZERO).await.unwrap_err();
        assert!(error.is::<InUse>() && error.to_string().contains(&dir.path().display().to_string()));
        // One that quits meanwhile is waited for
        let (next, ()) = tokio::join!(take_within(dir.path(), Duration::from_secs(5)), async {
            tokio::time::sleep(Duration::from_millis(150)).await;
            drop(first);
        });
        assert!(next.is_ok());
    }

    #[tokio::test]
    async fn a_second_host_is_refused_before_it_touches_anything() {
        let (host, dir) = crate::host::empty().await;
        let new = plyfold_store::NewSession { title: "t".into(), profile: "p".into(), ..Default::default() };
        let session = host.engine.store().create_session(new).unwrap();
        let options = crate::HostOptions {
            state_dir: dir.path().to_path_buf(),
            secrets: std::sync::Arc::new(plyfold_profile::MemoryStore::default()),
            window: std::sync::Arc::new(crate::NoWindow),
            tauri: "",
        };
        let error = crate::Host::open(options).await.err().unwrap();
        assert!(error.is::<InUse>(), "{error}");
        assert_eq!(host.engine.store().get_session(&session.id).unwrap().status, session.status);
    }
}
