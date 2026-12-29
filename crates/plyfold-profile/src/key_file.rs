//! Keys in a file, for a server without a credential store: a Linux machine nobody signs in to at a screen usually has no
//! Secret Service. The file is not encrypted. Only its owner can read it, and it is used only while that is so

use std::collections::BTreeMap;
use std::io::{self, Read as _, Write as _};
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::private::{check_dir, open_private, private_dir};
use crate::{KeychainStore, ProfileError, SecretStore};

const DIR: &str = "keys";
const FILE: &str = "keys.json";
/// The Secret Service may ask for a password on a screen nobody looks at
const OS_ANSWERS: Duration = Duration::from_secs(5);

pub struct FileStore {
    path: PathBuf,
    /// A change reads the file and writes it again
    changing: Mutex<()>,
}

impl FileStore {
    pub fn open(state_dir: &Path) -> io::Result<Self> {
        let dir = state_dir.join(DIR);
        private_dir(&dir)?;
        let store = Self { path: dir.join(FILE), changing: Mutex::default() };
        // Say what is wrong with it now, not when an agent needs its key
        store.read()?;
        Ok(store)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Read each time: `plyfold keys` may have changed it meanwhile
    fn read(&self) -> io::Result<BTreeMap<String, String>> {
        check_dir(self.dir())?;
        let mut text = String::new();
        match open_private(&self.path) {
            Ok(mut file) => file.read_to_string(&mut text)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(error) => return Err(error),
        };
        // Without the parser's own words, which may quote a key
        serde_json::from_str(&text).map_err(|_| {
            let path = self.path.display();
            io::Error::other(plyfold_i18n::tr!(
                "キーのファイルを読めません（形式が正しくありません）: {path}",
                "Cannot read the file of keys, which is damaged: {path}",
                "无法读取密钥文件（格式不正确）：{path}",
                "No se puede leer el archivo de claves, está dañado: {path}",
                "Não é possível ler o arquivo de chaves, está danificado: {path}",
                "Impossible de lire le fichier de clés, il est endommagé : {path}",
                "키 파일을 읽을 수 없습니다(형식이 올바르지 않음): {path}",
                "Не удалось прочитать файл ключей, он повреждён: {path}"
            ))
        })
    }

    fn dir(&self) -> &Path {
        self.path.parent().unwrap_or(Path::new("."))
    }

    /// Whole or not at all
    fn write(&self, keys: &BTreeMap<String, String>) -> io::Result<()> {
        if keys.is_empty() {
            // Without a file, the OS's store is considered again at the next start
            return std::fs::remove_file(&self.path);
        }
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let tmp = self.dir().join(format!(".{FILE}.{}.{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let written = (|| {
            // Never one that is there already, nor what a link of that name leads to
            let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
            file.write_all(&serde_json::to_vec(keys)?)?;
            file.sync_all()?;
            std::fs::rename(&tmp, &self.path)
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        written?;
        // The new name outlasts a power cut too, where the file system can promise that
        let _ = std::fs::File::open(self.dir()).and_then(|dir| dir.sync_all());
        Ok(())
    }

    fn change<T>(&self, change: impl FnOnce(&mut BTreeMap<String, String>) -> T) -> io::Result<T> {
        let _changing = self.changing.lock().unwrap();
        let mut keys = self.read()?;
        let done = change(&mut keys);
        self.write(&keys)?;
        Ok(done)
    }
}

fn not_found(account: &str) -> ProfileError {
    let reason = plyfold_i18n::tr!("登録されていません", "Not found", "未找到", "No encontrado", "Não encontrado", "Introuvable", "찾을 수 없음", "Не найдено");
    ProfileError::Secret { account: account.into(), reason }
}

impl SecretStore for FileStore {
    fn get(&self, account: &str) -> Result<String, ProfileError> {
        self.read()?.remove(account).ok_or_else(|| not_found(account))
    }

    fn set(&self, account: &str, value: &str) -> Result<(), ProfileError> {
        Ok(self.change(|keys| _ = keys.insert(account.into(), value.into()))?)
    }

    fn delete(&self, account: &str) -> Result<(), ProfileError> {
        if !self.read()?.contains_key(account) {
            return Err(not_found(account));
        }
        Ok(self.change(|keys| _ = keys.remove(account))?)
    }
}

/// The store a server uses from its start to its end, and the file when it is one
pub struct ServerStore {
    pub secrets: Arc<dyn SecretStore>,
    pub file: Option<PathBuf>,
}

/// The OS's store, or on Linux the file where there is none that works. Once there are keys in the file it stays with
/// that: whether the Secret Service answers can differ from start to start, and the keys would come and go with it. This
/// waits for the OS: call it before anything else runs
pub fn server_store(state_dir: &Path, service: &str) -> io::Result<ServerStore> {
    // A development build can be told to use the file, to try it on another system
    let told = cfg!(debug_assertions) && std::env::var_os("PLYFOLD_KEY_FILE").is_some();
    let there = std::fs::symlink_metadata(state_dir.join(DIR).join(FILE)).is_ok();
    if told || (cfg!(target_os = "linux") && uses_file(there, || os_store_works(service))) {
        let store = FileStore::open(state_dir)?;
        let file = Some(store.path().to_path_buf());
        return Ok(ServerStore { secrets: Arc::new(store), file });
    }
    Ok(ServerStore { secrets: Arc::new(KeychainStore::new(service)), file: None })
}

fn uses_file(there: bool, os_works: impl FnOnce() -> bool) -> bool {
    there || !os_works()
}

/// Whether a value can be put in, read back and taken out
fn os_store_works(service: &str) -> bool {
    let store = KeychainStore::new(service);
    answers_within(OS_ANSWERS, move || {
        let account = format!("check/{}", std::process::id());
        let works = store.set(&account, "check").is_ok() && KeychainStore::new(&*store.service).get(&account).is_ok_and(|v| v == "check");
        let _ = store.delete(&account);
        works
    })
}

fn answers_within(wait: Duration, ask: impl FnOnce() -> bool + Send + 'static) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || tx.send(ask()));
    rx.recv_timeout(wait).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _, symlink};

    use super::*;

    fn mode(path: &Path) -> u32 {
        std::fs::symlink_metadata(path).unwrap().mode() & 0o777
    }

    fn loosen(path: &Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn keeps_keys_for_their_owner_only() {
        let root = tempfile::tempdir().unwrap();
        let store = FileStore::open(root.path()).unwrap();
        assert!(store.get("a/KEY").is_err() && store.delete("a/KEY").is_err());
        store.set("a/KEY", "one").unwrap();
        store.set("b/KEY", "two").unwrap();
        assert_eq!((mode(&root.path().join("keys")), mode(store.path())), (0o700, 0o600));
        // Another program reads the same
        let other = FileStore::open(root.path()).unwrap();
        other.set("a/KEY", "three").unwrap();
        assert_eq!((store.get("a/KEY").unwrap(), store.get("b/KEY").unwrap()), ("three".into(), "two".into()));
        store.delete("a/KEY").unwrap();
        store.delete("b/KEY").unwrap();
        assert!(!store.path().exists());
        assert_eq!(std::fs::read_dir(store.dir()).unwrap().count(), 0, "nothing is left beside it");
    }

    #[test]
    fn a_file_others_can_read_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let store = FileStore::open(root.path()).unwrap();
        store.set("a/KEY", "secret").unwrap();
        for bad in [0o640, 0o604, 0o660] {
            loosen(store.path(), bad);
            for error in [store.get("a/KEY").unwrap_err(), store.set("a/KEY", "x").unwrap_err()] {
                assert!(error.to_string().contains("chmod 600") && !error.to_string().contains("secret"), "{error}");
            }
            assert!(FileStore::open(root.path()).is_err());
        }
        loosen(store.path(), 0o600);
        assert_eq!(store.get("a/KEY").unwrap(), "secret");
        loosen(store.dir(), 0o755);
        assert!(store.get("a/KEY").unwrap_err().to_string().contains("chmod 700"));
        assert!(FileStore::open(root.path()).is_err());
    }

    #[test]
    fn a_link_is_neither_read_nor_written_through() {
        let root = tempfile::tempdir().unwrap();
        let store = FileStore::open(root.path()).unwrap();
        let elsewhere = root.path().join("elsewhere.json");
        std::fs::write(&elsewhere, r#"{"a/KEY":"planted"}"#).unwrap();
        loosen(&elsewhere, 0o600);
        symlink(&elsewhere, store.path()).unwrap();
        assert!(store.get("a/KEY").is_err() && store.set("a/KEY", "mine").is_err() && FileStore::open(root.path()).is_err());
        assert_eq!(std::fs::read_to_string(&elsewhere).unwrap(), r#"{"a/KEY":"planted"}"#);

        let other = tempfile::tempdir().unwrap();
        symlink(store.dir(), other.path().join("keys")).unwrap();
        assert!(FileStore::open(other.path()).is_err());
    }

    #[test]
    fn a_change_is_whole_or_not_at_all() {
        let root = tempfile::tempdir().unwrap();
        let store = FileStore::open(root.path()).unwrap();
        store.set("a/KEY", "old").unwrap();
        // A reader that has the file open keeps the old one whole: it is replaced, not written over
        let mut before = open_private(store.path()).unwrap();
        let inode = std::fs::metadata(store.path()).unwrap().ino();
        store.set("a/KEY", "new").unwrap();
        assert_ne!(std::fs::metadata(store.path()).unwrap().ino(), inode);
        let mut text = String::new();
        before.read_to_string(&mut text).unwrap();
        assert_eq!(text, r#"{"a/KEY":"old"}"#);
        // Where nothing can be written, what was there stays
        loosen(store.dir(), 0o500);
        if std::fs::write(store.dir().join("x"), "").is_err() {
            assert!(store.set("a/KEY", "lost").is_err());
        }
        loosen(store.dir(), 0o700);
        assert_eq!(store.get("a/KEY").unwrap(), "new");
    }

    #[test]
    fn a_damaged_file_is_not_quoted() {
        let root = tempfile::tempdir().unwrap();
        let store = FileStore::open(root.path()).unwrap();
        store.set("a/KEY", "x").unwrap();
        std::fs::write(store.path(), r#""sk-secret""#).unwrap();
        let error = store.get("a/KEY").unwrap_err().to_string();
        assert!(!error.contains("sk-secret"), "{error}");
    }

    #[test]
    fn the_file_is_used_where_the_os_has_no_store_and_stays_in_use() {
        assert!(uses_file(false, || false));
        assert!(!uses_file(false, || true));
        assert!(uses_file(true, || true));
        assert!(answers_within(Duration::from_secs(5), || true));
        let never = || {
            std::thread::sleep(Duration::from_secs(2));
            true
        };
        assert!(!answers_within(Duration::from_millis(20), never));
    }
}
