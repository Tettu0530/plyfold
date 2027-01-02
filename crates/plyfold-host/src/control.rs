//! How a terminal on this computer speaks to a running server (`plyfold server pair`, `approve` …): one question and one
//! answer, a line of JSON each, through a Unix socket. Whoever reaches it decides who gets in, so only the person the
//! server runs as may: the socket is in a folder nobody else can enter, and each side asks the system who the other is.
//! What is asked is done by the same functions the app's window calls

use std::io;
use std::os::unix::fs::{FileTypeExt as _, PermissionsExt as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use plyfold_core::repos::RepoSettings;
use plyfold_core::{CoreError, Engine};
use plyfold_i18n::tr;
use plyfold_profile::private::{own_uid, private_dir};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::Semaphore;

use crate::Host;
use crate::host::{CmdResult, data_dir, err};
use crate::remote::{self, Access, RemoteStatus};

const SOCKET: &str = "server.sock";
/// The system's own limit is 104 or 108 bytes, with one to end it
const MAX_PATH: usize = 100;
const MAX_ASKED: u64 = 64 * 1024;
const MAX_ANSWER: u64 = 4 * 1024 * 1024;
const ASKED_WITHIN: Duration = Duration::from_secs(10);
/// Removing a linked computer tells it so first, over the network
const ANSWERED_WITHIN: Duration = Duration::from_secs(90);
const MAX_AT_ONCE: usize = 16;

/// Without Debug, so that a key never ends up in a message
#[derive(Serialize, Deserialize)]
#[serde(tag = "ask", rename_all = "snake_case")]
pub enum Ask {
    Status,
    /// A new code (PairingCode). It lets nobody in: what comes with it waits to be approved
    Pair,
    /// Vec<RemoteDevice>
    Devices,
    Approve {
        id: String,
        access: Access,
    },
    Remove {
        id: String,
    },
    /// The file it is in, if it is one (Option<PathBuf>). The same for DeleteKey
    SetKey {
        account: String,
        value: String,
    },
    DeleteKey {
        account: String,
    },
    /// The folders a session can start in (Vec<String>)
    Repos,
    /// What the repository around the folder would have git run, if the person has not decided (Option<UntrustedRepo>)
    LookAtRepo {
        path: PathBuf,
    },
    /// Offer the folder. `trust`: the person was shown what LookAtRepo said, and trusts it
    AddRepo {
        path: PathBuf,
        trust: bool,
    },
    /// No longer offer it. Whether it is offered still, because sessions worked there (bool)
    RemoveRepo {
        path: PathBuf,
    },
}

/// What only the program around the host knows
#[derive(Clone, Serialize, Deserialize)]
pub struct Server {
    pub version: String,
    /// It has the page that phones open
    pub page: bool,
    /// Where keys are kept, when that is a file and not the OS's store
    pub key_file: Option<PathBuf>,
}

#[derive(Serialize, Deserialize)]
pub struct ServerStatus {
    #[serde(flatten)]
    pub server: Server,
    pub pid: u32,
    pub state_dir: PathBuf,
    pub remote: RemoteStatus,
}

/// The way in, until this is dropped
pub struct Control {
    path: PathBuf,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Control {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Answer the terminals of the person this runs as
pub fn open(host: &Arc<Host>, server: Server) -> io::Result<Control> {
    let path = socket_path(&host.data_dir)?;
    if let Some(dir) = path.parent() {
        private_dir(dir)?;
    }
    // Left by a server that was killed: `host` has the folder to itself. Anything else in its place stays
    if std::fs::symlink_metadata(&path).is_ok_and(|found| found.file_type().is_socket()) {
        std::fs::remove_file(&path)?;
    }
    let listener = UnixListener::bind(&path)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    let task = tokio::spawn(answer_all(listener, host.clone(), server, own_uid()));
    Ok(Control { path, task })
}

/// In the folder of sessions, so there is one to each. Where that path is too long for a socket, in the folder the system
/// has for such things
fn socket_path(data_dir: &Path) -> io::Result<PathBuf> {
    let path = data_dir.join("control").join(SOCKET);
    if path.as_os_str().len() <= MAX_PATH {
        return Ok(path);
    }
    let whole = std::fs::canonicalize(data_dir)?;
    let name = remote::hex(&Sha256::digest(whole.as_os_str().as_encoded_bytes())[..8]);
    let short = std::env::var_os("XDG_RUNTIME_DIR").map(|dir| Path::new(&dir).join(format!("plyfold-{name}")).join(SOCKET));
    short.filter(|p| p.is_absolute() && p.as_os_str().len() <= MAX_PATH).ok_or_else(|| {
        let path = path.display();
        io::Error::other(tr!(
            "パスが長すぎるため、サーバーの制御用ソケットを作成できません: {path}。--state-dir で、より短いパスを指定してください",
            "The path is too long for the socket that controls the server: {path}. Choose a shorter one with --state-dir",
            "路径过长，无法创建用于控制服务器的套接字：{path}。请用 --state-dir 指定更短的路径",
            "La ruta es demasiado larga para el socket que controla el servidor: {path}. Elige una más corta con --state-dir",
            "O caminho é longo demais para o socket que controla o servidor: {path}. Escolha um mais curto com --state-dir",
            "Le chemin est trop long pour le socket qui contrôle le serveur : {path}. Choisissez-en un plus court avec --state-dir",
            "경로가 너무 길어 서버 제어용 소켓을 만들 수 없습니다: {path}. --state-dir로 더 짧은 경로를 지정하세요",
            "Путь слишком длинный для сокета управления сервером: {path}. Укажите более короткий с помощью --state-dir"
        ))
    })
}

async fn answer_all(listener: UnixListener, host: Arc<Host>, server: Server, own: u32) {
    let places = Arc::new(Semaphore::new(MAX_AT_ONCE));
    loop {
        let Ok(place) = places.clone().acquire_owned().await else { return };
        match listener.accept().await {
            Ok((stream, _)) => {
                let (host, server) = (host.clone(), server.clone());
                tokio::spawn(async move {
                    let _ = answer(stream, &host, server, own).await;
                    drop(place);
                });
            }
            // Out of file descriptors, for one
            Err(_) => tokio::time::sleep(Duration::from_millis(200)).await,
        }
    }
}

async fn answer(mut stream: UnixStream, host: &Arc<Host>, server: Server, own: u32) -> io::Result<()> {
    // Another user gets no word, not even a refusal
    if stream.peer_cred()?.uid() != own {
        return Ok(());
    }
    let (read, mut write) = stream.split();
    let mut line = Vec::new();
    tokio::time::timeout(ASKED_WITHIN, BufReader::new(read.take(MAX_ASKED)).read_until(b'\n', &mut line)).await??;
    let done = match serde_json::from_slice(&line) {
        Ok(ask) => carry_out(host, server, ask).await,
        // Without the parser's words, which may quote a key. The two programs are of different versions, most likely
        Err(_) => Err(tr!(
            "サーバーがこの操作に対応していません。サーバーを再起動して、バージョンを一致させてください",
            "The server does not know this command. Restart it so that both are the same version",
            "服务器不支持此操作。请重启服务器，使两者版本一致",
            "El servidor no conoce esta orden. Reinícialo para que ambos tengan la misma versión",
            "O servidor não conhece este comando. Reinicie-o para que ambos fiquem na mesma versão",
            "Le serveur ne connaît pas cette commande. Redémarrez-le pour que les deux aient la même version",
            "서버가 이 명령을 지원하지 않습니다. 서버를 다시 시작하여 같은 버전으로 맞추세요",
            "Сервер не знает этой команды. Перезапустите его, чтобы версии совпали"
        )),
    };
    let answer = match done {
        Ok(value) => json!({ "ok": value }),
        Err(error) => json!({ "error": error }),
    };
    write.write_all(format!("{answer}\n").as_bytes()).await?;
    write.shutdown().await
}

async fn carry_out(host: &Arc<Host>, server: Server, ask: Ask) -> CmdResult<Value> {
    // An id that is not on the list would otherwise be passed over in silence
    let known = |id: &str| remote::remote_devices(host).into_iter().find(|d| d.id == id).ok_or_else(|| no_device(id));
    match ask {
        Ask::Status => {
            let remote = remote::remote_status(host).await?;
            value(ServerStatus { server, pid: std::process::id(), state_dir: host.state_dir.clone(), remote })
        }
        Ask::Pair => value(remote::remote_pair(host)?),
        Ask::Devices => value(remote::remote_devices(host)),
        Ask::Approve { id, access } => {
            known(&id)?;
            remote::remote_set_access(host, id.clone(), access)?;
            // It may have left meanwhile
            known(&id).map(|_| Value::Null)
        }
        Ask::Remove { id } => {
            known(&id)?;
            remote::remote_unpair(host, id).await.map(|()| Value::Null)
        }
        Ask::Repos => with_engine(host, |engine| Ok(remote::folders(engine))).await,
        Ask::LookAtRepo { path } => with_engine(host, move |engine| engine.untrusted_repo(&path)).await,
        Ask::AddRepo { path, trust } => with_engine(host, move |engine| add_repo(engine, &path, trust)).await,
        Ask::RemoveRepo { path } => with_engine(host, move |engine| remove_repo(engine, &path)).await,
        Ask::SetKey { account, value } => keep(host, server, move |secrets| secrets.set(&account, &value)).await,
        Ask::DeleteKey { account } => keep(host, server, move |secrets| secrets.delete(&account)).await,
    }
}

async fn with_engine<T: Serialize + Send + 'static>(host: &Host, act: impl FnOnce(&Engine) -> Result<T, CoreError> + Send + 'static) -> CmdResult<Value> {
    let engine = host.engine.clone();
    value(tokio::task::spawn_blocking(move || act(&engine)).await.map_err(err)?.map_err(err)?)
}

fn add_repo(engine: &Engine, path: &Path, trust: bool) -> Result<(), CoreError> {
    if !path.is_absolute() || !path.is_dir() {
        return Err(CoreError::NoFolder(path.display().to_string()));
    }
    if trust {
        engine.trust_repo(path)?;
    }
    engine.check_repo(path)?;
    let path = path.to_string_lossy();
    engine.set_repo_settings(&path, RepoSettings { added: true, ..engine.repo_settings(&path) })
}

fn remove_repo(engine: &Engine, path: &Path) -> Result<bool, CoreError> {
    let path = path.to_string_lossy();
    let settings = engine.repo_settings(&path);
    if settings.added {
        engine.set_repo_settings(&path, RepoSettings { added: false, ..settings })?;
    }
    Ok(engine.known_repos()?.iter().any(|known| *known == path))
}

type Kept = Result<(), plyfold_profile::ProfileError>;

/// Change the keys, and say where they are
async fn keep(host: &Host, server: Server, change: impl FnOnce(&dyn plyfold_profile::SecretStore) -> Kept + Send + 'static) -> CmdResult<Value> {
    let secrets = host.secrets.clone();
    tokio::task::spawn_blocking(move || change(&*secrets)).await.map_err(err)?.map_err(err)?;
    value(server.key_file)
}

fn value(from: impl Serialize) -> CmdResult<Value> {
    serde_json::to_value(from).map_err(err)
}

fn no_device(id: &str) -> String {
    tr!(
        "この ID のデバイスはありません: {id}",
        "There is no device with this ID: {id}",
        "没有此 ID 的设备：{id}",
        "No hay ningún dispositivo con este ID: {id}",
        "Não há nenhum dispositivo com este ID: {id}",
        "Aucun appareil n'a cet identifiant : {id}",
        "이 ID의 기기가 없습니다: {id}",
        "Нет устройства с таким ID: {id}"
    )
}

#[derive(Debug)]
pub enum AskError {
    /// Nothing answers for this folder
    NotRunning,
    Failed(String),
}

impl std::fmt::Display for AskError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotRunning => f.write_str(&tr!(
                "サーバーが起動していません。plyfold server run で起動してください",
                "The server is not running. Start it with: plyfold server run",
                "服务器未运行。请用 plyfold server run 启动",
                "El servidor no está en marcha. Inícialo con: plyfold server run",
                "O servidor não está em execução. Inicie-o com: plyfold server run",
                "Le serveur n'est pas lancé. Démarrez-le avec : plyfold server run",
                "서버가 실행 중이 아닙니다. plyfold server run으로 시작하세요",
                "Сервер не запущен. Запустите его командой: plyfold server run"
            )),
            Self::Failed(why) => f.write_str(why),
        }
    }
}

impl std::error::Error for AskError {}

/// Ask the server that runs with this state directory
pub async fn ask<T: DeserializeOwned>(state_dir: &Path, ask: &Ask) -> Result<T, AskError> {
    let failed = |error: io::Error| match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused => AskError::NotRunning,
        _ => AskError::Failed(error.to_string()),
    };
    let path = socket_path(&data_dir(state_dir)).map_err(failed)?;
    let stream = UnixStream::connect(&path).await.map_err(failed)?;
    ask_through(stream, ask, own_uid()).await
}

async fn ask_through<T: DeserializeOwned>(mut stream: UnixStream, ask: &Ask, own: u32) -> Result<T, AskError> {
    let failed = |error: io::Error| AskError::Failed(error.to_string());
    if stream.peer_cred().map_err(failed)?.uid() != own {
        return Err(AskError::Failed(tr!(
            "サーバーは別のユーザーが実行しています。サーバーと同じユーザーで実行してください",
            "The server runs as another user. Run this as the same user as the server",
            "服务器由其他用户运行。请以与服务器相同的用户运行此命令",
            "El servidor lo ejecuta otro usuario. Ejecuta esto con el mismo usuario que el servidor",
            "O servidor é executado por outro usuário. Execute isto com o mesmo usuário do servidor",
            "Le serveur est lancé par un autre utilisateur. Exécutez cette commande avec le même utilisateur que le serveur",
            "서버를 다른 사용자가 실행하고 있습니다. 서버와 같은 사용자로 실행하세요",
            "Сервер запущен другим пользователем. Выполните команду от имени того же пользователя"
        )));
    }
    let mut line = serde_json::to_vec(ask).map_err(|e| failed(e.into()))?;
    line.push(b'\n');
    let mut answer = Vec::new();
    let exchange = async {
        stream.write_all(&line).await?;
        stream.take(MAX_ANSWER).read_to_end(&mut answer).await
    };
    tokio::time::timeout(ANSWERED_WITHIN, exchange).await.map_err(|_| failed(io::ErrorKind::TimedOut.into()))?.map_err(failed)?;
    let mut answer: Value = serde_json::from_slice(&answer).map_err(|_| failed(io::ErrorKind::UnexpectedEof.into()))?;
    if let Some(error) = answer["error"].as_str() {
        return Err(AskError::Failed(error.into()));
    }
    serde_json::from_value(answer["ok"].take()).map_err(|e| AskError::Failed(e.to_string()))
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::MetadataExt as _;

    use super::*;
    use crate::remote::{PairingCode, RemoteDevice, served};

    fn server() -> Server {
        Server { version: "1".into(), page: false, key_file: None }
    }

    fn mode(path: &Path) -> u32 {
        std::fs::symlink_metadata(path).unwrap().mode() & 0o777
    }

    async fn post(address: &str, path: &str, cookie: Option<&str>, body: Value) -> reqwest::Response {
        let mut request =
            reqwest::Client::new().post(format!("{address}{path}")).header("content-type", "application/json").header("origin", address).body(body.to_string());
        if let Some(cookie) = cookie {
            request = request.header("cookie", cookie);
        }
        request.send().await.unwrap()
    }

    async fn get(address: &str, path: &str, cookie: &str) -> u16 {
        reqwest::Client::new().get(format!("{address}{path}")).header("cookie", cookie).send().await.unwrap().status().as_u16()
    }

    #[tokio::test]
    async fn only_this_person_can_reach_the_socket() {
        let (host, dir) = crate::host::empty().await;
        let control = open(&host, server()).unwrap();
        let path = control.path.clone();
        assert_eq!((mode(path.parent().unwrap()), mode(&path)), (0o700, 0o600));
        assert!(ask::<Vec<RemoteDevice>>(dir.path(), &Ask::Devices).await.unwrap().is_empty());
        drop(control);
        assert!(matches!(ask::<Value>(dir.path(), &Ask::Devices).await, Err(AskError::NotRunning)));

        // One that was killed left its socket
        drop(std::os::unix::net::UnixListener::bind(&path).unwrap());
        // A program that another test starts at this moment holds a copy of it until it runs
        let mut answer = ask::<Value>(dir.path(), &Ask::Devices).await;
        for _ in 0..100 {
            if matches!(answer, Err(AskError::NotRunning)) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
            answer = ask::<Value>(dir.path(), &Ask::Devices).await;
        }
        assert!(matches!(answer, Err(AskError::NotRunning)), "{answer:?}");
        drop(open(&host, server()).unwrap());
        // Something else in its place is not taken away
        std::fs::write(&path, "mine").unwrap();
        assert!(open(&host, server()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "mine");
        std::fs::remove_file(&path).unwrap();

        std::fs::set_permissions(path.parent().unwrap(), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(open(&host, server()).is_err());
    }

    #[tokio::test]
    async fn another_user_gets_no_answer_and_is_not_asked() {
        let (host, _dir) = crate::host::empty().await;
        let (mut theirs, ours) = UnixStream::pair().unwrap();
        theirs.write_all(b"{\"ask\":\"pair\"}\n").await.unwrap();
        answer(ours, &host, server(), own_uid() + 1).await.unwrap();
        let mut got = Vec::new();
        let _ = theirs.read_to_end(&mut got).await;
        assert!(got.is_empty());

        // Nor does a terminal tell anything to a server that is someone else's
        let (ours, mut theirs) = UnixStream::pair().unwrap();
        let key = Ask::SetKey { account: "a/KEY".into(), value: "secret".into() };
        assert!(ask_through::<Value>(ours, &key, own_uid() + 1).await.is_err());
        let _ = theirs.read_to_end(&mut got).await;
        assert!(got.is_empty());
    }

    #[tokio::test]
    async fn a_question_it_cannot_read_is_not_repeated() {
        let (host, _dir) = crate::host::empty().await;
        for asked in [&b"{\"ask\":\"set_key\",\"account\":\"a\",\"value\":[\"sk-secret\"]}\n"[..], b"sk-secret\n", b"\n"] {
            let (mut theirs, ours) = UnixStream::pair().unwrap();
            theirs.write_all(asked).await.unwrap();
            answer(ours, &host, server(), own_uid()).await.unwrap();
            let mut got = String::new();
            theirs.read_to_string(&mut got).await.unwrap();
            assert!(got.contains("error") && !got.contains("sk-secret"), "{got}");
        }
    }

    #[tokio::test]
    async fn a_device_gets_nothing_until_it_is_approved_here() {
        crate::install_tls();
        let (host, dir) = crate::host::empty().await;
        let _control = open(&host, server()).unwrap();
        let address = served(&host.remote).await;
        let state_dir = dir.path();

        let code: PairingCode = ask(state_dir, &Ask::Pair).await.unwrap();
        let wrong = if code.code == "000000" { "000001" } else { "000000" };
        assert!(!post(&address, "/api/pair", None, json!({ "code": wrong, "name": "Phone" })).await.status().is_success());
        assert!(ask::<Vec<RemoteDevice>>(state_dir, &Ask::Devices).await.unwrap().is_empty());
        let paired = post(&address, "/api/pair", None, json!({ "code": code.code, "name": "Phone" })).await;
        assert!(paired.status().is_success());
        let cookie = paired.headers()["set-cookie"].to_str().unwrap().split(';').next().unwrap().to_string();

        let devices: Vec<RemoteDevice> = ask(state_dir, &Ask::Devices).await.unwrap();
        let [phone] = &devices[..] else { panic!("one device") };
        assert!(!phone.approved && !phone.computer);
        let nothing = async || {
            for path in ["/api/events", "/api/new", "/api/computers", "/api/push"] {
                let status = get(&address, path, &cookie).await;
                assert!(matches!(status, 401 | 403), "{path}: {status}");
            }
        };
        nothing().await;

        // Another id lets nobody in
        assert!(ask::<Value>(state_dir, &Ask::Approve { id: "ffff".into(), access: Access::Full }).await.is_err());
        assert!(ask::<Value>(state_dir, &Ask::Remove { id: "ffff".into() }).await.is_err());
        nothing().await;

        let id = phone.id.clone();
        ask::<Value>(state_dir, &Ask::Approve { id: id.clone(), access: Access::View }).await.unwrap();
        assert_eq!(get(&address, "/api/events", &cookie).await, 200);
        // Reading only: it starts nothing
        assert_eq!(get(&address, "/api/new", &cookie).await, 403);
        ask::<Value>(state_dir, &Ask::Approve { id: id.clone(), access: Access::Operate }).await.unwrap();
        assert_eq!(get(&address, "/api/new", &cookie).await, 200);

        ask::<Value>(state_dir, &Ask::Remove { id }).await.unwrap();
        nothing().await;
    }

    #[tokio::test]
    async fn keys_go_to_the_servers_store() {
        let (host, dir) = crate::host::empty().await;
        let _control = open(&host, server()).unwrap();
        ask::<Value>(dir.path(), &Ask::SetKey { account: "work/KEY".into(), value: "v".into() }).await.unwrap();
        assert_eq!(host.secrets.get("work/KEY").unwrap(), "v");
        ask::<Value>(dir.path(), &Ask::DeleteKey { account: "work/KEY".into() }).await.unwrap();
        assert!(host.secrets.get("work/KEY").is_err());
        assert!(ask::<Value>(dir.path(), &Ask::DeleteKey { account: "work/KEY".into() }).await.is_err());
    }

    #[test]
    fn a_long_path_is_not_cut_short() {
        assert!(socket_path(Path::new("/home/someone/.local/share/plyfold")).unwrap().ends_with("control/server.sock"));
        let dir = tempfile::tempdir().unwrap();
        let long = dir.path().join("x".repeat(120));
        std::fs::create_dir(&long).unwrap();
        match socket_path(&long) {
            Ok(path) => assert!(path.as_os_str().len() <= MAX_PATH && path.ends_with(SOCKET)),
            Err(error) => assert!(error.to_string().contains("--state-dir")),
        }
    }
}
