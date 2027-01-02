//! `plyfold server`: Plyfold without a window, and the terminal in the window's place. `run` is the server; the others
//! ask a running one through its socket (plyfold_host::control). What the app asks on screen before a device gets in is
//! asked here

use std::io::{BufRead as _, IsTerminal as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, bail};
use clap::Subcommand;
use plyfold_core::UntrustedRepo;
use plyfold_host::control::{self, Ask, Server, ServerStatus, ask};
use plyfold_host::{Access, Host, HostOptions, InUse, PairingCode, RemoteDevice, RemoteStatus, Window};
use plyfold_i18n::tr;
use plyfold_worktree::trust::OwnProgram;
use serde_json::Value;
use tokio::sync::Notify;

use crate::page;

/// Agents get this long to end by themselves
const STOPPED_WITHIN: Duration = Duration::from_secs(20);

#[derive(Subcommand)]
pub enum ServerCmd {
    /// Run Plyfold without a window, for phones and linked computers, until Ctrl-C or SIGTERM
    Run,
    /// Show whether the server runs, how it is reached and where it keeps keys
    Status,
    /// Show the address and a code for a phone or another computer, and ask before it gets in
    Pair,
    /// List the devices
    Devices,
    /// Let a waiting device in, or change what a phone may do (asks here in the terminal)
    Approve { id: String },
    /// Remove a device
    Remove { id: String },
    /// Run the server as a systemd service of this user, which starts with the computer
    Install,
    /// Stop that service and remove it. Sessions and settings stay
    Uninstall,
    /// The folders a phone can start sessions in
    Repo {
        #[command(subcommand)]
        cmd: RepoCmd,
    },
}

#[derive(Subcommand)]
pub enum RepoCmd {
    /// List them
    List,
    /// Offer a folder before any session worked in it. Asks first if its Git settings run programs
    Add { folder: PathBuf },
    /// Take back what `add` did. The folder itself stays
    Remove { folder: PathBuf },
}

pub fn main(state_dir: &Path, cmd: ServerCmd) -> Result<()> {
    let state_dir = std::path::absolute(state_dir)?;
    speak_as_the_terminal();
    if matches!(cmd, ServerCmd::Run) {
        return run(state_dir);
    }
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    runtime.block_on(async {
        match cmd {
            ServerCmd::Run => unreachable!(),
            ServerCmd::Status => status(&state_dir).await,
            ServerCmd::Pair => pair(&state_dir).await,
            ServerCmd::Devices => devices(&state_dir).await,
            ServerCmd::Approve { id } => {
                let device = device(&state_dir, &id).await?;
                approve(&state_dir, &device).await
            }
            ServerCmd::Remove { id } => remove(&state_dir, &id).await,
            ServerCmd::Install => crate::service::install(&state_dir).await,
            ServerCmd::Uninstall => crate::service::uninstall(),
            ServerCmd::Repo { cmd } => repo(&state_dir, cmd).await,
        }
    })
}

/// Texts in the terminal's language
pub fn speak_as_the_terminal() {
    let set = ["LC_ALL", "LC_MESSAGES", "LANG"].iter().find_map(|name| std::env::var(name).ok().filter(|v| !v.is_empty()));
    plyfold_i18n::set_lang(set.as_deref().unwrap_or("en"));
}

/// Unlike println!, goes on when the terminal is gone
pub fn say(text: impl std::fmt::Display) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{text}").and_then(|()| out.flush());
}

/// The command to type for this state directory
pub fn command(state_dir: &Path, rest: &str) -> String {
    if state_dir == plyfold_profile::default_state_dir() {
        return format!("plyfold server {rest}");
    }
    format!("plyfold --state-dir '{}' server {rest}", state_dir.display().to_string().replace('\'', r"'\''"))
}

/// A device names itself: nothing in the name may move the cursor or turn the text around
fn plain(name: &str) -> String {
    let hidden = |c: char| c.is_control() || matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{61c}');
    name.chars().filter(|c| !hidden(*c)).collect()
}

struct Terminal {
    devices: Arc<Notify>,
}

impl Window for Terminal {
    fn emit(&self, event: &str, _: Value) {
        if event == "devices" {
            self.devices.notify_one();
        }
    }

    fn page(&self, file: &str) -> Option<Vec<u8>> {
        page::file(file)
    }

    fn theme_changed(&self, _: &str, _: Option<plyfold_core::themes::Theme>) {}

    fn session_renamed(&self, _: &str, _: &str) {}
}

fn run(state_dir: PathBuf) -> Result<()> {
    // First of all: whatever writes into the folder next would make it, for everyone to read
    own_folder(&state_dir)?;
    // Before any thread starts
    plyfold_host::adopt_login_path_in(&state_dir);
    let store = plyfold_profile::key_file::server_store(&state_dir, crate::KEYCHAIN_SERVICE)?;
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    let done = runtime.block_on(serve(&state_dir, store));
    // What still runs on its threads is not waited for
    runtime.shutdown_timeout(Duration::from_secs(2));
    done
}

/// Make the state directory for this person only. Conversations, attachments and worktrees are in it. One that is there
/// keeps its permissions, which may be meant so
pub fn own_folder(state_dir: &Path) -> std::io::Result<()> {
    if state_dir.exists() {
        return Ok(());
    }
    std::os::unix::fs::DirBuilderExt::mode(std::fs::DirBuilder::new().recursive(true), 0o700).create(state_dir)
}

/// What to do about a folder other users can look into
fn open_to_others(state_dir: &Path) -> Option<String> {
    let mode = std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(state_dir).ok()?.permissions());
    let path = state_dir.display().to_string().replace('\'', r"'\''");
    (mode & 0o077 != 0).then(|| {
        tr!(
            "このフォルダーのアクセス権では、ほかのユーザーが会話やファイルを閲覧できる可能性があります。アクセスを自分のみに制限するには: chmod 700 '{path}'",
            "With this folder's permissions, other users may be able to read conversations and files. To keep them to yourself: chmod 700 '{path}'",
            "按此文件夹的权限，其他用户可能会读取对话和文件。若只允许自己访问：chmod 700 '{path}'",
            "Con los permisos de esta carpeta, otros usuarios podrían leer las conversaciones y los archivos. Para que solo tú accedas: chmod 700 '{path}'",
            "Com as permissões desta pasta, outros usuários podem conseguir ler as conversas e os arquivos. Para que só você tenha acesso: chmod 700 '{path}'",
            "Avec les droits de ce dossier, d'autres utilisateurs pourraient lire les conversations et les fichiers. Pour vous les réserver : chmod 700 '{path}'",
            "이 폴더의 권한으로는 다른 사용자가 대화와 파일을 읽을 수 있습니다. 본인만 접근하게 하려면: chmod 700 '{path}'",
            "С правами этой папки другие пользователи могут прочитать беседы и файлы. Чтобы доступ был только у вас: chmod 700 '{path}'"
        )
    })
}

async fn serve(state_dir: &Path, store: plyfold_profile::key_file::ServerStore) -> Result<()> {
    let changed = Arc::new(Notify::new());
    let window = Arc::new(Terminal { devices: changed.clone() });
    let options = HostOptions { state_dir: state_dir.to_path_buf(), secrets: store.secrets, window, tauri: "" };
    let host = match Host::open(options).await {
        Ok(host) => host,
        Err(error) if error.is::<InUse>() => bail!(
            "{error}\n{}",
            tr!(
                "個別に実行するには、--state-dir で別のフォルダーを指定してください",
                "To run another one beside it, choose another folder with --state-dir",
                "若要同时运行另一个，请用 --state-dir 指定其他文件夹",
                "Para ejecutar otro a la vez, elige otra carpeta con --state-dir",
                "Para executar outro ao mesmo tempo, escolha outra pasta com --state-dir",
                "Pour en lancer un autre en parallèle, choisissez un autre dossier avec --state-dir",
                "다른 하나를 함께 실행하려면 --state-dir로 다른 폴더를 지정하세요",
                "Чтобы запустить ещё один, укажите другую папку с помощью --state-dir"
            )
        ),
        Err(error) => bail!("{error}"),
    };
    if let Some(language) = host.language() {
        plyfold_i18n::set_lang(&language);
    }
    let mut ends = Ends::new()?;
    let server = Server { version: env!("CARGO_PKG_VERSION").into(), page: page::BUILT_IN, key_file: store.file };
    say(format!("Plyfold Server {}", server.version));
    say(folder_line(state_dir));
    open_to_others(state_dir).into_iter().for_each(say);
    say(keys_line(server.key_file.as_deref()));
    if !server.page {
        say(page::missing());
    }
    let control = control::open(&host, server)?;
    host.serve();
    let watched = tokio::spawn(watch(host.clone(), state_dir.to_path_buf(), changed));

    ends.next().await;
    say(tr!(
        "終了処理中です。再度 Ctrl-C を押すと、強制終了します",
        "Stopping. Press Ctrl-C again to stop at once",
        "正在停止。再按一次 Ctrl-C 可立即停止",
        "Deteniendo. Pulsa Ctrl-C otra vez para detener de inmediato",
        "Parando. Pressione Ctrl-C de novo para parar imediatamente",
        "Arrêt en cours. Appuyez encore sur Ctrl-C pour arrêter immédiatement",
        "종료하는 중입니다. Ctrl-C를 다시 누르면 즉시 종료합니다",
        "Остановка. Нажмите Ctrl-C ещё раз, чтобы остановить сразу"
    ));
    watched.abort();
    drop(control);
    tokio::select! {
        _ = tokio::time::timeout(STOPPED_WITHIN, host.stop()) => Ok(()),
        () = ends.next() => std::process::exit(130),
    }
}

/// The signals that end the server
struct Ends {
    interrupt: tokio::signal::unix::Signal,
    terminate: tokio::signal::unix::Signal,
    hangup: Option<tokio::signal::unix::Signal>,
}

impl Ends {
    fn new() -> std::io::Result<Self> {
        use tokio::signal::unix::{SignalKind, signal};
        // The terminal it runs in was closed. With nohup, which sends the output elsewhere, it is to stay
        let hangup = if std::io::stdout().is_terminal() { Some(signal(SignalKind::hangup())?) } else { None };
        Ok(Self { interrupt: signal(SignalKind::interrupt())?, terminate: signal(SignalKind::terminate())?, hangup })
    }

    async fn next(&mut self) {
        let hangup = async {
            match &mut self.hangup {
                Some(signal) => signal.recv().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = self.interrupt.recv() => {}
            _ = self.terminate.recv() => {}
            _ = hangup => {}
        }
    }
}

/// Say when the server can be reached on this computer, and who waits to be let in
async fn watch(host: Arc<Host>, state_dir: PathBuf, changed: Arc<Notify>) {
    let mut told = None;
    loop {
        let (port, state) = host.listening();
        if told.as_ref() != Some(&state) {
            match &state {
                Ok(true) => {
                    say(listening_line(port));
                    let pair = command(&state_dir, "pair");
                    say(tr!(
                        "スマートフォンやほかのコンピューターを追加するには、別のターミナルで実行してください: {pair}",
                        "To add a phone or another computer, run in another terminal: {pair}",
                        "要添加手机或其他电脑，请在另一个终端中运行：{pair}",
                        "Para añadir un teléfono u otro equipo, ejecuta en otra terminal: {pair}",
                        "Para adicionar um telefone ou outro computador, execute em outro terminal: {pair}",
                        "Pour ajouter un téléphone ou un autre ordinateur, exécutez dans un autre terminal : {pair}",
                        "휴대폰이나 다른 컴퓨터를 추가하려면 다른 터미널에서 실행하세요: {pair}",
                        "Чтобы добавить телефон или другой компьютер, выполните в другом терминале: {pair}"
                    ));
                }
                Ok(false) => {}
                Err(error) => say(not_listening(Some(port), error)),
            }
            told = Some(state);
        }
        // Between looks: a port that was taken may be free by now
        if tokio::time::timeout(Duration::from_secs(1), changed.notified()).await.is_err() {
            continue;
        }
        for device in host.devices().iter().filter(|d| !d.approved) {
            say(format!("{}\n  {}", asks_line(device), command(&state_dir, &format!("approve {}", device.id))));
        }
    }
}

pub async fn status(state_dir: &Path) -> Result<()> {
    let status: ServerStatus = ask(state_dir, &Ask::Status).await?;
    say(format!("Plyfold Server {} (PID {})", status.server.version, status.pid));
    say(folder_line(&status.state_dir));
    open_to_others(&status.state_dir).into_iter().for_each(say);
    say(keys_line(status.server.key_file.as_deref()));
    if !status.server.page {
        say(page::missing());
    }
    match needs(&status.remote) {
        Some(needed) => say(needed),
        None => say(address_line(status.remote.address.as_deref().unwrap_or_default())),
    }
    let (all, waiting) = (status.remote.devices.len(), status.remote.devices.iter().filter(|d| !d.approved).count());
    say(tr!(
        "デバイス: {all} 台（承認待ち {waiting} 台）",
        "Devices: {all} ({waiting} waiting to be approved)",
        "设备：{all} 台（等待批准 {waiting} 台）",
        "Dispositivos: {all} ({waiting} a la espera de aprobación)",
        "Dispositivos: {all} ({waiting} aguardando aprovação)",
        "Appareils : {all} ({waiting} en attente d'approbation)",
        "기기: {all}대(승인 대기 {waiting}대)",
        "Устройства: {all} (ожидают одобрения: {waiting})"
    ));
    Ok(())
}

async fn devices(state_dir: &Path) -> Result<()> {
    let devices: Vec<RemoteDevice> = ask(state_dir, &Ask::Devices).await?;
    if devices.is_empty() {
        say(tr!(
            "デバイスはありません",
            "There are no devices",
            "没有设备",
            "No hay dispositivos",
            "Não há dispositivos",
            "Aucun appareil",
            "기기가 없습니다",
            "Устройств нет"
        ));
    }
    for d in devices {
        let kind = if d.computer {
            tr!("コンピューター", "Computer", "电脑", "Equipo", "Computador", "Ordinateur", "컴퓨터", "Компьютер")
        } else {
            tr!("スマートフォン", "Phone", "手机", "Teléfono", "Telefone", "Téléphone", "휴대폰", "Телефон")
        };
        let state = if d.approved { access_name(d.access) } else { waiting() };
        say(format!("{}  {kind}  {state}  {}", d.id, plain(&d.name)));
    }
    Ok(())
}

async fn device(state_dir: &Path, id: &str) -> Result<RemoteDevice> {
    let devices: Vec<RemoteDevice> = ask(state_dir, &Ask::Devices).await?;
    let Some(device) = devices.into_iter().find(|d| d.id == id) else {
        let list = command(state_dir, "devices");
        bail!(tr!(
            "この ID のデバイスはありません。一覧は次で確認できます: {list}",
            "There is no device with this ID. To see the list: {list}",
            "没有此 ID 的设备。查看列表：{list}",
            "No hay ningún dispositivo con este ID. Para ver la lista: {list}",
            "Não há nenhum dispositivo com este ID. Para ver a lista: {list}",
            "Aucun appareil n'a cet identifiant. Pour voir la liste : {list}",
            "이 ID의 기기가 없습니다. 목록 보기: {list}",
            "Нет устройства с таким ID. Список: {list}"
        ));
    };
    Ok(device)
}

async fn pair(state_dir: &Path) -> Result<()> {
    let mut told = None;
    let status = loop {
        let status: ServerStatus = ask(state_dir, &Ask::Status).await?;
        let Some(needed) = needs(&status.remote) else { break status };
        if told.as_ref() != Some(&needed) {
            say(&needed);
            told = Some(needed);
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    };
    if !status.server.page {
        say(page::missing());
    }
    let address = status.remote.address.unwrap_or_default();
    let before: Vec<String> = ask::<Vec<RemoteDevice>>(state_dir, &Ask::Devices).await?.into_iter().map(|d| d.id).collect();
    let code: PairingCode = ask(state_dir, &Ask::Pair).await?;
    if std::io::stdout().is_terminal()
        && let Some(qr) = qr(&address)
    {
        say(qr);
    }
    say(address_line(&address));
    let digits = &code.code;
    say(tr!(
        "コード: {digits}（10 分間有効）",
        "Code: {digits} (valid for 10 minutes)",
        "代码：{digits}（10 分钟内有效）",
        "Código: {digits} (válido durante 10 minutos)",
        "Código: {digits} (válido por 10 minutos)",
        "Code : {digits} (valable 10 minutes)",
        "코드: {digits}(10분 동안 유효)",
        "Код: {digits} (действует 10 минут)"
    ));
    say(tr!(
        "スマートフォンでは、QR コードを読み取るかアドレスを開いて、コードを入力してください。ほかのコンピューターでは、Plyfold Remote でコンピューターを追加し、アドレスとコードを入力してください。いずれも、同じ Tailscale アカウントでの接続が必要です。接続を待機しています…",
        "On a phone, scan the QR code or open the address, and enter the code. On another computer, add a computer in Plyfold's settings and enter the address and the code. Both need to be connected to the same Tailscale account. Waiting…",
        "在手机上，扫描二维码或打开地址，然后输入代码。在其他电脑上，在 Plyfold 设置中添加电脑，并输入地址和代码。两者都需要用同一 Tailscale 账号连接。正在等待…",
        "En un teléfono, escanea el código QR o abre la dirección e introduce el código. En otro equipo, añade un equipo en los ajustes de Plyfold e introduce la dirección y el código. Ambos deben estar conectados con la misma cuenta de Tailscale. Esperando…",
        "No telefone, leia o código QR ou abra o endereço e digite o código. Em outro computador, adicione um computador nas configurações do Plyfold e digite o endereço e o código. Ambos precisam estar conectados com a mesma conta do Tailscale. Aguardando…",
        "Sur un téléphone, scannez le code QR ou ouvrez l'adresse, puis saisissez le code. Sur un autre ordinateur, ajoutez un ordinateur dans les réglages de Plyfold et saisissez l'adresse et le code. Les deux doivent être connectés avec le même compte Tailscale. En attente…",
        "휴대폰에서는 QR 코드를 스캔하거나 주소를 열고 코드를 입력하세요. 다른 컴퓨터에서는 Plyfold 설정에서 컴퓨터를 추가하고 주소와 코드를 입력하세요. 둘 다 같은 Tailscale 계정으로 연결되어 있어야 합니다. 기다리는 중…",
        "На телефоне отсканируйте QR-код или откройте адрес и введите код. На другом компьютере добавьте компьютер в настройках Plyfold и введите адрес и код. Оба устройства должны быть подключены к одному аккаунту Tailscale. Ожидание…"
    ));
    let until = std::time::Instant::now() + Duration::from_secs(10 * 60);
    loop {
        let over = std::time::Instant::now() >= until;
        let devices: Vec<RemoteDevice> = ask(state_dir, &Ask::Devices).await?;
        if let Some(new) = devices.iter().find(|d| !d.approved && !before.contains(&d.id)) {
            return approve(state_dir, new).await;
        }
        if over {
            let again = command(state_dir, "pair");
            bail!(tr!(
                "コードの有効期限が切れました。再実行してください: {again}",
                "The code has expired. Run this again: {again}",
                "代码已过期。请重新运行：{again}",
                "El código ha caducado. Ejecuta de nuevo: {again}",
                "O código expirou. Execute de novo: {again}",
                "Le code a expiré. Exécutez à nouveau : {again}",
                "코드가 만료되었습니다. 다시 실행하세요: {again}",
                "Срок действия кода истёк. Выполните снова: {again}"
            ));
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// What the person at the terminal decided about a device
#[derive(Debug, PartialEq)]
enum Decision {
    Give(Access),
    Refuse,
    Later,
}

/// Ask what the app asks on screen. Nothing but a clear answer lets a device in
fn decide(device: &RemoteDevice, mut answer: impl FnMut(&str) -> Option<String>) -> Decision {
    let mut choose = |text: &str| answer(text).map(|a| a.trim().to_lowercase()).unwrap_or_default();
    if device.computer {
        say(tr!(
            "承認すると、このコンピューターと接続先のコンピューターが、相互にすべての操作を実行できるようになります。",
            "Approving lets this computer and the other one do everything on each other.",
            "批准后，这台电脑和对方电脑可以互相执行所有操作。",
            "Al aprobar, este equipo y el otro podrán hacer todo el uno en el otro.",
            "Ao aprovar, este computador e o outro poderão fazer tudo um no outro.",
            "Si vous approuvez, cet ordinateur et l'autre pourront tout faire l'un sur l'autre.",
            "승인하면 이 컴퓨터와 상대 컴퓨터가 서로 모든 작업을 할 수 있습니다.",
            "После одобрения этот и другой компьютер смогут выполнять друг на друге любые действия."
        ));
        let question = tr!(
            "yes: 承認 / r: 拒否 / Enter: 後で > ",
            "yes: approve / r: refuse / Enter: later > ",
            "yes：批准 / r：拒绝 / Enter：稍后 > ",
            "yes: aprobar / r: rechazar / Enter: más tarde > ",
            "yes: aprovar / r: recusar / Enter: depois > ",
            "yes : approuver / r : refuser / Entrée : plus tard > ",
            "yes: 승인 / r: 거부 / Enter: 나중에 > ",
            "yes: одобрить / r: отклонить / Enter: позже > "
        );
        return match choose(&question).as_str() {
            "yes" => Decision::Give(Access::Full),
            "r" => Decision::Refuse,
            _ => Decision::Later,
        };
    }
    let view = tr!(
        "会話と差分の閲覧",
        "Read conversations and diffs",
        "查看对话和差异",
        "Leer conversaciones y diferencias",
        "Ler conversas e diffs",
        "Lire les conversations et les diffs",
        "대화와 변경 내용 보기",
        "Читать беседы и изменения"
    );
    let risk = tr!(
        "エージェントを介して、このコンピューターでコマンドを実行できます。自分のデバイスにのみ許可してください。",
        "It can run commands on this computer, through the agent. Allow this only for your own devices.",
        "此设备可通过智能体在这台电脑上运行命令。请只对自己的设备开放。",
        "Puede ejecutar comandos en este equipo a través del agente. Permítelo solo en tus dispositivos.",
        "Ele pode executar comandos neste computador por meio do agente. Permita só nos seus dispositivos.",
        "Il peut exécuter des commandes sur cet ordinateur, via l'agent. Ne l'autorisez que pour vos propres appareils.",
        "에이전트를 통해 이 컴퓨터에서 명령을 실행할 수 있습니다. 내 기기에만 허용하세요.",
        "Оно может запускать команды на этом компьютере через агента. Разрешайте это только своим устройствам."
    );
    let full = tr!(
        "コンピューターから離れた場所でも、このデバイスからコミット、push、PR の作成、マージを実行できるようになります。",
        "It will be able to commit, push, create PRs and merge while you are away from the computer.",
        "即使你不在电脑旁，也可以用此设备提交、推送、创建 PR 和合并。",
        "Podrá hacer commit y push, crear PR y fusionar aunque no estés delante del equipo.",
        "Ele poderá fazer commit e push, criar PRs e mesclar mesmo com você longe do computador.",
        "Il pourra faire des commits et des push, créer des PR et fusionner même quand vous êtes loin de l'ordinateur.",
        "컴퓨터 앞에 없어도 이 기기에서 커밋, push, PR 생성, 병합을 할 수 있게 됩니다.",
        "С него можно будет делать коммиты и push, создавать PR и выполнять слияние, даже когда вы не у компьютера."
    );
    say(format!("  1  {}: {view}", access_name(Access::View)));
    say(format!("  2  {}: {risk}", access_name(Access::Operate)));
    say(format!("  3  {}: {full}", access_name(Access::Full)));
    let question = tr!(
        "1〜3: 権限の選択 / r: 拒否 / Enter: 変更なし > ",
        "1-3: what it may do / r: refuse / Enter: change nothing > ",
        "1-3：允许的范围 / r：拒绝 / Enter：不做更改 > ",
        "1-3: qué puede hacer / r: rechazar / Enter: no cambiar nada > ",
        "1-3: o que pode fazer / r: recusar / Enter: não mudar nada > ",
        "1-3 : ce qu'il peut faire / r : refuser / Entrée : ne rien changer > ",
        "1-3: 허용 범위 / r: 거부 / Enter: 변경 안 함 > ",
        "1-3: что разрешить / r: отклонить / Enter: ничего не менять > "
    );
    match choose(&question).as_str() {
        "1" => Decision::Give(Access::View),
        "2" => Decision::Give(Access::Operate),
        "3" => {
            say(&risk);
            say(&full);
            say(tr!(
                "push とマージは、同じリポジトリのほかの利用者にも影響します。\nこのデバイスを操作できる人は、誰でも同じ操作を実行できます。画面ロックを設定し、紛失した場合は登録を解除してください。",
                "Pushes and merges also reach the other people who use the repository.\nAnyone who can use the device can do the same. Protect it with a screen lock, and remove it if you lose it.",
                "推送和合并也会影响使用同一仓库的其他人。\n能使用此设备的人都可以执行同样的操作。请设置锁屏，如果设备丢失，请移除它。",
                "Los push y las fusiones también afectan a las demás personas que usan el repositorio.\nCualquiera que pueda usar el dispositivo podrá hacer lo mismo. Protégelo con un bloqueo de pantalla y, si lo pierdes, elimínalo.",
                "Pushes e merges também afetam as outras pessoas que usam o repositório.\nQualquer pessoa que possa usar o dispositivo poderá fazer o mesmo. Proteja-o com um bloqueio de tela e, se o perder, remova-o.",
                "Les push et les fusions touchent aussi les autres personnes qui utilisent le dépôt.\nToute personne pouvant utiliser l'appareil pourra en faire autant. Protégez-le par un verrouillage d'écran et, en cas de perte, retirez-le.",
                "push와 병합은 같은 저장소를 쓰는 다른 사람에게도 영향을 줍니다.\n이 기기를 쓸 수 있는 사람은 누구나 같은 작업을 할 수 있습니다. 화면 잠금을 설정하고, 잃어버리면 등록을 해제하세요.",
                "Push и слияние затрагивают и других людей, работающих с репозиторием.\nТо же самое сможет сделать любой, кто пользуется устройством. Включите блокировку экрана, а при потере удалите устройство."
            ));
            let sure = tr!(
                "このデバイスにフルアクセスを許可しますか？ 許可するには yes と入力してください > ",
                "Give this device full access? Type yes to give it > ",
                "要授予此设备完全访问权限吗？输入 yes 以授予 > ",
                "¿Dar acceso completo a este dispositivo? Escribe yes para darlo > ",
                "Dar acesso total a este dispositivo? Digite yes para dar > ",
                "Donner l'accès complet à cet appareil ? Tapez yes pour le donner > ",
                "이 기기에 전체 액세스를 허용할까요? 허용하려면 yes를 입력하세요 > ",
                "Дать этому устройству полный доступ? Введите yes, чтобы дать > "
            );
            if choose(&sure) == "yes" { Decision::Give(Access::Full) } else { Decision::Later }
        }
        "r" => Decision::Refuse,
        _ => Decision::Later,
    }
}

async fn approve(state_dir: &Path, device: &RemoteDevice) -> Result<()> {
    if device.approved {
        let (name, access) = (plain(&device.name), access_name(device.access));
        say(format!("{name}: {access}"));
        if device.computer {
            return Ok(());
        }
    } else {
        say(asks_line(device));
    }
    needs_terminal()?;
    let done = match decide(device, answer) {
        Decision::Give(access) => {
            ask::<Value>(state_dir, &Ask::Approve { id: device.id.clone(), access }).await?;
            let access = access_name(access);
            tr!(
                "許可しました: {access}",
                "Allowed: {access}",
                "已允许：{access}",
                "Permitido: {access}",
                "Permitido: {access}",
                "Autorisé : {access}",
                "허용했습니다: {access}",
                "Разрешено: {access}"
            )
        }
        Decision::Refuse => {
            ask::<Value>(state_dir, &Ask::Remove { id: device.id.clone() }).await?;
            removed()
        }
        Decision::Later if device.approved => unchanged(),
        Decision::Later => {
            let later = command(state_dir, &format!("approve {}", device.id));
            tr!(
                "承認されていません。後で承認するには: {later}",
                "It is not let in yet. To approve it later: {later}",
                "尚未允许。稍后批准：{later}",
                "Aún no tiene acceso. Para aprobarlo más tarde: {later}",
                "Ainda não tem acesso. Para aprovar depois: {later}",
                "Il n'a pas encore accès. Pour l'approuver plus tard : {later}",
                "아직 허용하지 않았습니다. 나중에 승인하려면: {later}",
                "Доступ пока не дан. Чтобы одобрить позже: {later}"
            )
        }
    };
    say(done);
    Ok(())
}

async fn remove(state_dir: &Path, id: &str) -> Result<()> {
    let device = device(state_dir, id).await?;
    needs_terminal()?;
    let name = plain(&device.name);
    say(if device.computer {
        tr!(
            "「{name}」との連携を解除しますか？ 接続先のコンピューターでも、このコンピューターの登録が解除されます。",
            "Unlink {name}? This computer is removed there too.",
            "要取消与“{name}”的关联吗？对方电脑上也会移除这台电脑。",
            "¿Desvincular {name}? Este equipo también se quitará allí.",
            "Desvincular {name}? Este computador também será removido lá.",
            "Dissocier {name} ? Cet ordinateur sera aussi retiré là-bas.",
            "{name}와(과)의 연결을 해제할까요? 상대 컴퓨터에서도 이 컴퓨터가 제거됩니다.",
            "Отключить {name}? Этот компьютер будет удалён и там."
        )
    } else {
        tr!(
            "「{name}」の登録を解除しますか？ 再度使用するには、コードの入力と承認が必要です。",
            "Unpair {name}? To use it again, it needs a new code and your approval.",
            "要取消与“{name}”的配对吗？再次使用需要重新输入代码并批准。",
            "¿Desvincular {name}? Para volver a usarlo hará falta un código nuevo y tu aprobación.",
            "Desparear {name}? Para usar de novo, será preciso um novo código e sua aprovação.",
            "Dissocier {name} ? Pour le réutiliser, il faudra un nouveau code et votre approbation.",
            "{name} 등록을 해제할까요? 다시 사용하려면 코드 입력과 승인이 필요합니다.",
            "Отключить {name}? Чтобы пользоваться им снова, понадобятся новый код и ваше подтверждение."
        )
    });
    let sure = answer("yes / Enter > ").is_some_and(|a| a.trim().eq_ignore_ascii_case("yes"));
    if sure {
        ask::<Value>(state_dir, &Ask::Remove { id: device.id }).await?;
    }
    say(if sure { removed() } else { unchanged() });
    Ok(())
}

async fn repo(state_dir: &Path, cmd: RepoCmd) -> Result<()> {
    match cmd {
        RepoCmd::List => {
            let folders: Vec<String> = ask(state_dir, &Ask::Repos).await?;
            if folders.is_empty() {
                let add = command(state_dir, "repo add <folder>");
                say(tr!(
                    "フォルダーがありません。追加するには: {add}",
                    "There are no folders yet. To add one: {add}",
                    "还没有文件夹。可用以下命令添加：{add}",
                    "Todavía no hay carpetas. Para añadir una: {add}",
                    "Ainda não há pastas. Para adicionar uma: {add}",
                    "Il n'y a pas encore de dossier. Pour en ajouter un : {add}",
                    "아직 폴더가 없습니다. 추가하려면: {add}",
                    "Папок пока нет. Чтобы добавить: {add}"
                ));
            }
            folders.iter().for_each(|folder| say(plain(folder)));
        }
        RepoCmd::Add { folder } => {
            let path = std::fs::canonicalize(&folder).map_err(|e| anyhow::anyhow!("{}: {e}", folder.display()))?;
            let undecided: Option<UntrustedRepo> = ask(state_dir, &Ask::LookAtRepo { path: path.clone() }).await?;
            if let Some(repo) = &undecided
                && !trusts(repo)?
            {
                say(unchanged());
                return Ok(());
            }
            ask::<Value>(state_dir, &Ask::AddRepo { path: path.clone(), trust: undecided.is_some() }).await?;
            let path = plain(&path.display().to_string());
            say(tr!(
                "追加しました: {path}",
                "Added: {path}",
                "已添加：{path}",
                "Añadida: {path}",
                "Adicionada: {path}",
                "Ajouté : {path}",
                "추가했습니다: {path}",
                "Добавлено: {path}"
            ));
        }
        RepoCmd::Remove { folder } => {
            // One that is gone can be removed too
            let path = std::fs::canonicalize(&folder).or_else(|_| std::path::absolute(&folder))?;
            let offered: bool = ask(state_dir, &Ask::RemoveRepo { path: path.clone() }).await?;
            let path = plain(&path.display().to_string());
            say(if offered {
                tr!(
                    "セッションまたは設定が存在するため、一覧に保持されます: {path}",
                    "It stays in the list, because it has sessions or settings: {path}",
                    "因为有会话或设置，它仍会留在列表中：{path}",
                    "Sigue en la lista porque tiene sesiones o ajustes: {path}",
                    "Continua na lista porque tem sessões ou configurações: {path}",
                    "Il reste dans la liste, car il a des sessions ou des réglages : {path}",
                    "세션이나 설정이 있어 목록에 남습니다: {path}",
                    "Остаётся в списке, так как есть сеансы или настройки: {path}"
                )
            } else {
                tr!(
                    "一覧から削除しました: {path}",
                    "Removed from the list: {path}",
                    "已从列表中移除：{path}",
                    "Quitada de la lista: {path}",
                    "Removida da lista: {path}",
                    "Retiré de la liste : {path}",
                    "목록에서 제거했습니다: {path}",
                    "Удалено из списка: {path}"
                )
            });
        }
    }
    Ok(())
}

/// Show what the repository would have git run, as the app does, and ask
fn trusts(repo: &UntrustedRepo) -> Result<bool> {
    needs_terminal()?;
    say(plain(&repo.path));
    say(if repo.unreadable {
        tr!(
            "このリポジトリの Git 設定を読み取れません。このコンピューターでプログラムが実行される可能性があります。",
            "This repository's Git settings could not be read. They may run programs on this computer.",
            "无法读取此仓库的 Git 设置。它可能会在这台电脑上运行程序。",
            "No se pudo leer la configuración de Git de este repositorio. Puede ejecutar programas en este equipo.",
            "Não foi possível ler as configurações do Git deste repositório. Elas podem executar programas neste computador.",
            "Impossible de lire les réglages Git de ce dépôt. Ils peuvent exécuter des programmes sur cet ordinateur.",
            "이 저장소의 Git 설정을 읽을 수 없습니다. 이 컴퓨터에서 프로그램을 실행할 수 있습니다.",
            "Не удалось прочитать настройки Git этого репозитория. Они могут запускать программы на этом компьютере."
        )
    } else {
        tr!(
            "このリポジトリの Git 設定により、このコンピューターでプログラムが実行されます。",
            "This repository's Git settings run programs on this computer.",
            "此仓库的 Git 设置会在这台电脑上运行程序。",
            "La configuración de Git de este repositorio ejecuta programas en este equipo.",
            "As configurações do Git deste repositório executam programas neste computador.",
            "Les réglages Git de ce dépôt exécutent des programmes sur cet ordinateur.",
            "이 저장소의 Git 설정은 이 컴퓨터에서 프로그램을 실행합니다.",
            "Настройки Git этого репозитория запускают программы на этом компьютере."
        )
    });
    for program in &repo.programs {
        say(match program {
            OwnProgram::Setting { key, value } => format!("  {} = {}", plain(key), plain(value)),
            OwnProgram::Hook { name } => format!("  hooks/{}", plain(name)),
        });
    }
    say(tr!(
        "このリポジトリを信頼しますか？",
        "Trust this repository?",
        "信任此仓库？",
        "¿Confiar en este repositorio?",
        "Confiar neste repositório?",
        "Faire confiance à ce dépôt ?",
        "이 저장소를 신뢰할까요?",
        "Доверять этому репозиторию?"
    ));
    Ok(answer("yes / Enter > ").is_some_and(|a| a.trim().eq_ignore_ascii_case("yes")))
}

fn answer(question: &str) -> Option<String> {
    let mut out = std::io::stdout().lock();
    let _ = write!(out, "{question}").and_then(|()| out.flush());
    let mut line = String::new();
    // End of input is no answer
    (std::io::stdin().lock().read_line(&mut line).ok()? > 0).then_some(line)
}

/// A person decides, not what is piped in
fn needs_terminal() -> Result<()> {
    if std::io::stdin().is_terminal() && std::io::stdout().is_terminal() {
        return Ok(());
    }
    bail!(tr!(
        "確認が必要なため、ターミナルで実行してください",
        "Run this in a terminal: it asks you to confirm",
        "需要你确认，请在终端中运行",
        "Ejecuta esto en una terminal: te pedirá confirmación",
        "Execute isto em um terminal: será pedida uma confirmação",
        "Exécutez cette commande dans un terminal : une confirmation vous sera demandée",
        "확인이 필요하므로 터미널에서 실행하세요",
        "Выполните в терминале: потребуется подтверждение"
    ))
}

/// What is still missing before a device can reach the server. None: nothing
fn needs(remote: &RemoteStatus) -> Option<String> {
    if !remote.listening {
        return Some(not_listening(None, remote.error.as_deref().unwrap_or("…")));
    }
    if remote.tailscale == "missing" {
        return Some(tr!(
            "Tailscale が見つかりません。このコンピューターとデバイスにインストールし、同じアカウントでログインしてください。",
            "Tailscale was not found. Install it on this computer and your device, and sign in with the same account.",
            "未找到 Tailscale。请在这台电脑和设备上安装，并用同一账号登录。",
            "No se encontró Tailscale. Instálalo en este equipo y en tu dispositivo, e inicia sesión con la misma cuenta.",
            "O Tailscale não foi encontrado. Instale-o neste computador e no dispositivo e entre com a mesma conta.",
            "Tailscale est introuvable. Installez-le sur cet ordinateur et sur l'appareil, puis connectez-vous avec le même compte.",
            "Tailscale을 찾을 수 없습니다. 이 컴퓨터와 기기에 설치하고 같은 계정으로 로그인하세요.",
            "Tailscale не найден. Установите его на этот компьютер и устройство и войдите в один аккаунт."
        ));
    }
    if remote.tailscale == "stopped" {
        return Some(tr!(
            "Tailscale に接続されていません。Tailscale を起動してログインしてください。",
            "Tailscale is not connected. Start it and sign in.",
            "Tailscale 未连接。请启动并登录。",
            "Tailscale no está conectado. Ábrelo e inicia sesión.",
            "O Tailscale não está conectado. Abra-o e entre na conta.",
            "Tailscale n'est pas connecté. Lancez-le et connectez-vous.",
            "Tailscale이 연결되어 있지 않습니다. 실행하고 로그인하세요.",
            "Tailscale не подключён. Запустите его и войдите."
        ));
    }
    if let Some(url) = &remote.consent {
        let hint = tr!(
            "Tailscale で、自分のデバイスからの接続を許可してください。許可が必要なのは初回のみです。許可後、自動的に続行します。",
            "Allow connections from your own devices in Tailscale. This is needed only once, and setup then continues by itself.",
            "请在 Tailscale 中允许来自自己设备的连接。只需允许一次，之后会自动继续。",
            "Permite en Tailscale las conexiones desde tus dispositivos. Solo hace falta una vez y después continúa automáticamente.",
            "Permita no Tailscale as conexões dos seus dispositivos. Isso só é necessário uma vez e depois continua automaticamente.",
            "Autorisez dans Tailscale les connexions depuis vos appareils. Une seule fois suffit, la suite est automatique.",
            "Tailscale에서 내 기기의 연결을 허용하세요. 처음 한 번만 필요하며, 허용하면 자동으로 계속됩니다.",
            "Разрешите в Tailscale подключения со своих устройств. Это нужно только один раз, дальше всё произойдёт само."
        );
        return Some(format!("{hint}\n  {url}"));
    }
    if let Some(why) = &remote.refused {
        let refused = tr!(
            "Tailscale が接続の設定を拒否しました。自動的に再試行しています。",
            "Tailscale refused the setup. Plyfold keeps trying.",
            "Tailscale 拒绝了设置。Plyfold 会继续重试。",
            "Tailscale rechazó la configuración. Plyfold lo sigue intentando.",
            "O Tailscale recusou a configuração. O Plyfold continua tentando.",
            "Tailscale a refusé la configuration. Plyfold continue d’essayer.",
            "Tailscale이 설정을 거부했습니다. 자동으로 다시 시도합니다.",
            "Tailscale отклонил настройку. Plyfold продолжает попытки."
        );
        return Some(format!("{refused}\n  {why}"));
    }
    if remote.warming {
        return Some(tr!(
            "証明書を準備しています。1 分程度かかる場合があります",
            "Preparing the certificate. This can take a minute",
            "正在准备证书，可能需要 1 分钟",
            "Preparando el certificado. Puede tardar un minuto",
            "Preparando o certificado. Pode levar um minuto",
            "Préparation du certificat. Cela peut prendre une minute",
            "인증서를 준비하고 있습니다. 1분 정도 걸릴 수 있습니다",
            "Подготовка сертификата. Это может занять минуту"
        ));
    }
    remote.address.is_none().then(|| {
        tr!(
            "Tailscale での接続を準備しています",
            "Getting ready to connect through Tailscale",
            "正在准备通过 Tailscale 连接",
            "Preparando la conexión por Tailscale",
            "Preparando a conexão pelo Tailscale",
            "Préparation de la connexion par Tailscale",
            "Tailscale로 연결할 준비를 하고 있습니다",
            "Подготовка подключения через Tailscale"
        )
    })
}

fn not_listening(port: Option<u16>, error: &str) -> String {
    let on = port.map(|port| format!(" (127.0.0.1:{port})")).unwrap_or_default();
    tr!(
        "接続を受け付けられません{on}: {error}。自動的に再試行しています",
        "Cannot accept connections{on}: {error}. Plyfold keeps trying",
        "无法接受连接{on}：{error}。Plyfold 会继续重试",
        "No se pueden aceptar conexiones{on}: {error}. Plyfold lo sigue intentando",
        "Não é possível aceitar conexões{on}: {error}. O Plyfold continua tentando",
        "Impossible d'accepter des connexions{on} : {error}. Plyfold continue d'essayer",
        "연결을 받을 수 없습니다{on}: {error}. 자동으로 다시 시도합니다",
        "Не удаётся принимать подключения{on}: {error}. Plyfold продолжает попытки"
    )
}

fn listening_line(port: u16) -> String {
    tr!(
        "127.0.0.1:{port} で待機しています。外部からは Tailscale 経由でのみ接続できます。このコンピューターの Tailscale 上の名前は、公開の証明書ログに記録されます。",
        "Listening on 127.0.0.1:{port}. From outside it is reached through Tailscale only. This computer's Tailscale name is recorded in public certificate logs.",
        "正在监听 127.0.0.1:{port}。外部只能通过 Tailscale 连接。这台电脑的 Tailscale 名称会记录在公开的证书日志中。",
        "Escuchando en 127.0.0.1:{port}. Desde fuera solo se accede a través de Tailscale. El nombre de este equipo en Tailscale queda en registros públicos de certificados.",
        "Escutando em 127.0.0.1:{port}. De fora, o acesso é só pelo Tailscale. O nome deste computador no Tailscale fica registrado em logs públicos de certificados.",
        "En écoute sur 127.0.0.1:{port}. De l'extérieur, l'accès passe uniquement par Tailscale. Le nom Tailscale de cet ordinateur est inscrit dans les journaux publics de certificats.",
        "127.0.0.1:{port}에서 대기 중입니다. 외부에서는 Tailscale을 통해서만 연결할 수 있습니다. 이 컴퓨터의 Tailscale 이름이 공개 인증서 로그에 기록됩니다.",
        "Ожидание подключений на 127.0.0.1:{port}. Извне доступ только через Tailscale. Имя этого компьютера в Tailscale попадёт в открытые журналы сертификатов."
    )
}

fn folder_line(state_dir: &Path) -> String {
    let dir = state_dir.display();
    tr!("フォルダー: {dir}", "Folder: {dir}", "文件夹：{dir}", "Carpeta: {dir}", "Pasta: {dir}", "Dossier : {dir}", "폴더: {dir}", "Папка: {dir}")
}

pub fn keys_line(file: Option<&Path>) -> String {
    let Some(file) = file.map(Path::display) else {
        return tr!(
            "キーの保存先: OS の資格情報ストア",
            "Keys are kept in: the OS credential store",
            "密钥保存位置：系统凭据存储",
            "Las claves se guardan en: el almacén de credenciales del sistema",
            "As chaves ficam em: armazenamento de credenciais do sistema",
            "Les clés sont conservées dans : le gestionnaire d'identifiants du système",
            "키 저장 위치: OS 자격 증명 저장소",
            "Ключи хранятся в: хранилище учётных данных ОС"
        );
    };
    tr!(
        "キーの保存先: {file}（暗号化なし。ほかのユーザーは読み取り不可）",
        "Keys are kept in: {file} (not encrypted; other users cannot read it)",
        "密钥保存位置：{file}（未加密，其他用户无法读取）",
        "Las claves se guardan en: {file} (sin cifrar; otros usuarios no pueden leerlo)",
        "As chaves ficam em: {file} (sem criptografia; outros usuários não podem ler)",
        "Les clés sont conservées dans : {file} (non chiffré ; les autres utilisateurs ne peuvent pas le lire)",
        "키 저장 위치: {file}(암호화되지 않음, 다른 사용자는 읽을 수 없음)",
        "Ключи хранятся в: {file} (не зашифровано; другие пользователи не могут прочитать)"
    )
}

fn address_line(address: &str) -> String {
    tr!(
        "アドレス: {address}",
        "Address: {address}",
        "地址：{address}",
        "Dirección: {address}",
        "Endereço: {address}",
        "Adresse : {address}",
        "주소: {address}",
        "Адрес: {address}"
    )
}

fn asks_line(device: &RemoteDevice) -> String {
    let name = plain(&device.name);
    if device.computer {
        return tr!(
            "{name} が、このコンピューターとの連携を要求しています。",
            "{name} asks to be linked with this computer.",
            "{name} 请求与这台电脑关联。",
            "{name} pide vincularse con este equipo.",
            "{name} pede para ser vinculado a este computador.",
            "{name} demande à être associé à cet ordinateur.",
            "{name}에서 이 컴퓨터와의 연결을 요청합니다.",
            "{name} просит связать его с этим компьютером."
        );
    }
    tr!(
        "{name} が登録の承認を待っています。",
        "{name} waits to be approved.",
        "{name} 正在等待批准。",
        "{name} espera la aprobación.",
        "{name} aguarda aprovação.",
        "{name} attend l'approbation.",
        "{name}이(가) 승인을 기다리고 있습니다.",
        "{name} ожидает одобрения."
    )
}

fn access_name(access: Access) -> String {
    match access {
        Access::View => {
            tr!("読み取り専用", "Read-only", "只读", "Solo lectura", "Somente leitura", "Lecture seule", "읽기 전용", "Только чтение")
        }
        Access::Operate => {
            tr!("読み書き", "Read and write", "读写", "Lectura y escritura", "Leitura e escrita", "Lecture et écriture", "읽기 및 쓰기", "Чтение и запись")
        }
        Access::Full => {
            tr!("フルアクセス", "Full access", "完全访问", "Acceso completo", "Acesso total", "Accès complet", "전체 액세스", "Полный доступ")
        }
    }
}

fn waiting() -> String {
    tr!(
        "承認待ち",
        "Waiting to be approved",
        "等待批准",
        "A la espera de aprobación",
        "Aguardando aprovação",
        "En attente d'approbation",
        "승인 대기",
        "Ожидает одобрения"
    )
}

fn removed() -> String {
    tr!("解除しました", "Removed", "已移除", "Eliminado", "Removido", "Retiré", "해제했습니다", "Удалено")
}

fn unchanged() -> String {
    tr!(
        "変更していません",
        "Nothing was changed",
        "未做更改",
        "No se ha cambiado nada",
        "Nada foi alterado",
        "Rien n'a été modifié",
        "변경하지 않았습니다",
        "Ничего не изменено"
    )
}

/// Black on white whatever the terminal's colours, since cameras want it so
fn qr(address: &str) -> Option<String> {
    let code = qrcode::QrCode::new(address).ok()?;
    let drawn = code.render::<qrcode::render::unicode::Dense1x2>().build();
    Some(drawn.lines().map(|line| format!("\x1b[38;5;16;48;5;231m{line}\x1b[0m")).collect::<Vec<_>>().join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device(computer: bool) -> RemoteDevice {
        RemoteDevice { id: "a".into(), name: "x".into(), created_at: 0, last_seen: 0, approved: false, access: Access::View, computer, notifies: false }
    }

    fn decided(computer: bool, answers: &[&str]) -> Decision {
        let mut answers = answers.iter();
        decide(&device(computer), |_| answers.next().map(|a| format!("{a}\n")))
    }

    #[test]
    fn only_a_clear_answer_lets_a_phone_in() {
        assert_eq!(decided(false, &["1"]), Decision::Give(Access::View));
        assert_eq!(decided(false, &["2"]), Decision::Give(Access::Operate));
        assert_eq!(decided(false, &["r"]), Decision::Refuse);
        for other in [&[][..], &[""], &["y"], &["yes"], &["12"], &["4"]] {
            assert_eq!(decided(false, other), Decision::Later, "{other:?}");
        }
    }

    #[test]
    fn full_access_is_asked_about_twice() {
        assert_eq!(decided(false, &["3", "yes"]), Decision::Give(Access::Full));
        for other in [&["3"][..], &["3", ""], &["3", "y"], &["3", "3"]] {
            assert_eq!(decided(false, other), Decision::Later, "{other:?}");
        }
    }

    #[test]
    fn a_computer_gets_in_by_yes_alone() {
        assert_eq!(decided(true, &["yes"]), Decision::Give(Access::Full));
        assert_eq!(decided(true, &["r"]), Decision::Refuse);
        for other in [&[][..], &[""], &["y"], &["1"], &["3"]] {
            assert_eq!(decided(true, other), Decision::Later, "{other:?}");
        }
    }

    #[test]
    fn a_name_cannot_change_what_the_terminal_shows() {
        assert_eq!(plain("My\x1b[2J \u{202e}Phone\r\n\u{200b}"), "My[2J Phone");
    }
}
